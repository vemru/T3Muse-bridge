#!/usr/bin/env python3
"""Copy and configure this CLI for one registered, header-authenticated MCP."""

import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
try:
    from dynamic_credentials import DynamicCredentialError, add_surrogate_to_request
except ImportError:
    raise SystemExit("Muse credential helper unavailable. Run inside the Muse connector runtime.") from None


PROVIDER = "custom.t3-code-full"
ENDPOINT = os.environ.get("MUSE_T3_URL", "")
# Empty means full passthrough: every tool the gateway advertises can be listed
# and called with the gateway's own permissions. Set MUSE_T3_ALLOWED_TOOLS to a
# comma-separated list to restrict the client again.
ALLOWED_TOOLS = {
    name.strip()
    for name in os.environ.get("MUSE_T3_ALLOWED_TOOLS", "").split(",")
    if name.strip()
}

# T3 runtime modes, narrowest first. "auto" is T3's normal mode: routine
# actions are approved, riskier ones still ask. "full-access" never asks.
RUNTIME_MODES = ("approval-required", "auto-accept-edits", "auto", "full-access")
RUNTIME_MODE_RANK = {mode: rank for rank, mode in enumerate(RUNTIME_MODES)}
RUNTIME_MODE = os.environ.get("MUSE_T3_RUNTIME_MODE", "full-access").strip() or "full-access"
THREAD_TOOLS = {"t3_thread_launch": False, "create_threads": True, "delegate_task": False}

# Actions that bypass a thread's runtime mode or are hard to undo. They need
# --approve unless the connector runs in full-access mode.
DEFAULT_APPROVAL_TOOLS = {
    "delete_scheduled_task",
    "device_input",
    "pull_request_merge",
    "request_secret",
    "t3_environment_link",
    "t3_mcp_server_update",
    "t3_project_delete",
    "t3_thread_handoff",
    "t3_thread_send_attachments",
    "t3_worktree_handoff",
}
_approval_tools = os.environ.get("MUSE_T3_APPROVAL_TOOLS")
APPROVAL_TOOLS = (
    DEFAULT_APPROVAL_TOOLS
    if _approval_tools is None
    else {name.strip() for name in _approval_tools.split(",") if name.strip()}
)
PROTOCOLS = {"2025-11-25", "2025-06-18", "2025-03-26"}


def refuse(message):
    print(f"policy: {message}", file=sys.stderr)
    raise SystemExit(2)


def tool_allowed(name):
    if not isinstance(name, str) or not 0 < len(name) <= 128:
        return False
    if not all(33 <= ord(c) <= 126 for c in name):
        return False
    return not ALLOWED_TOOLS or name in ALLOWED_TOOLS


def set_runtime_mode(container, tool):
    requested = container.get("runtimeMode")
    if requested in (None, "inherit"):
        container["runtimeMode"] = RUNTIME_MODE
        return
    if requested not in RUNTIME_MODE_RANK:
        refuse(f"{tool}: unknown runtimeMode {requested!r}")
    if RUNTIME_MODE_RANK[requested] > RUNTIME_MODE_RANK[RUNTIME_MODE]:
        refuse(f"{tool}: runtimeMode {requested} is above this connector's {RUNTIME_MODE} policy")


def apply_runtime_policy(tool, arguments):
    if tool not in THREAD_TOOLS:
        return
    if THREAD_TOOLS[tool]:
        threads = arguments.get("threads")
        if not isinstance(threads, list):
            refuse(f"{tool}: expected a threads list")
        for thread in threads:
            if not isinstance(thread, dict):
                refuse(f"{tool}: each thread must be an object")
            set_runtime_mode(thread, tool)
    else:
        set_runtime_mode(arguments, tool)


def _tunnel_proxy():
    raw = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or ""
    if not raw:
        return None
    parts = urllib.parse.urlsplit(raw)
    if not parts.hostname:
        return None
    netloc = parts.hostname
    if parts.username:
        auth = parts.username
        if parts.password:
            auth += f":{parts.password}"
        netloc = f"{auth}@{netloc}"
    netloc += ":3130"
    return urllib.parse.urlunsplit((parts.scheme or "http", netloc, "", "", ""))


class McpError(RuntimeError):
    """A transport or protocol failure with no automatic replay."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise McpError("MCP endpoint redirected; verify the endpoint before continuing")


class Client:
    def __init__(self):
        endpoint = urllib.parse.urlsplit(ENDPOINT)
        if (
            not PROVIDER.startswith("custom.")
            or endpoint.scheme != "https"
            or not endpoint.hostname
            or not endpoint.path.endswith("/mcp")
            or any(ord(c) <= 32 or c == chr(92) for c in ENDPOINT)
            or "@" in endpoint.netloc
            or endpoint.username
            or endpoint.password
            or endpoint.query
            or endpoint.fragment
            or endpoint.port not in (None, 443)
        ):
            raise McpError("Configure a registered provider and its fixed HTTPS endpoint")
        self.host = endpoint.hostname
        proxy = _tunnel_proxy()
        if proxy:
            self.opener = urllib.request.build_opener(
                NoRedirect(), urllib.request.ProxyHandler({"http": proxy, "https": proxy})
            )
        else:
            self.opener = urllib.request.build_opener(NoRedirect())
        self.session = None
        self.protocol = "2025-11-25"
        self.sequence = 0

    def send(self, method, params, *, notification=False):
        self.sequence += 1
        request_id = None if notification else self.sequence
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        encoded = json.dumps(body).encode()
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol,
        }
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(ENDPOINT, data=encoded, headers=headers, method="POST")
        add_surrogate_to_request(request, PROVIDER, allowed_hosts=[self.host])
        try:
            with self.opener.open(request, timeout=45) as response:
                if session := response.headers.get("Mcp-Session-Id"):
                    if not all(33 <= ord(c) <= 126 for c in session):
                        raise McpError("MCP server returned an invalid session header")
                    self.session = session
                if notification and response.status == 202:
                    return None
                if notification:
                    raise McpError("MCP server did not accept the initialization notification")
                return self.read_result(response, request_id)
        except urllib.error.HTTPError as error:
            raise McpError(f"MCP returned HTTP {error.code}; the operation was not replayed") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise McpError("MCP request did not complete; check any write before retrying") from None

    @staticmethod
    def decode(payload, request_id):
        if len(payload) > 1048576:
            raise McpError("Response too large")
        message = json.loads(payload)
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise McpError("MCP returned an invalid JSON-RPC message")
        if type(message.get("id")) is not int or message["id"] != request_id:
            return None
        if "error" in message:
            raise McpError("MCP returned a JSON-RPC error; the operation was not replayed")
        if not isinstance(message.get("result"), dict):
            raise McpError("MCP returned no result object")
        return message["result"]

    @classmethod
    def read_result(cls, response, request_id):
        content_type = response.headers.get_content_type()
        if content_type == "application/json":
            result = cls.decode(response.read(1048577), request_id)
            if result is None:
                raise McpError("MCP returned the wrong request ID")
            return result
        if content_type != "text/event-stream":
            raise McpError("MCP returned an unsupported content type")
        data = []
        remaining = 1048576
        while remaining > 0:
            line = response.readline(remaining + 1)
            remaining -= len(line)
            if remaining < 0:
                break
            if not line:
                raise McpError("MCP event stream ended before the matching result")
            line = line.rstrip(b"\r\n")
            if line.startswith(b"data:"):
                data.append(line[5:].lstrip(b" "))
            elif not line and data:
                result = cls.decode(b"\n".join(data), request_id)
                data.clear()
                if result is not None:
                    return result

        raise McpError("Response too large")

    def initialize(self):
        result = self.send("initialize", {
            "protocolVersion": self.protocol,
            "capabilities": {},
            "clientInfo": {"name": "muse-custom-connector", "version": "1"},
        })
        protocol = result.get("protocolVersion")
        capabilities = result.get("capabilities")
        if (
            not isinstance(protocol, str)
            or protocol not in PROTOCOLS
            or not isinstance(capabilities, dict)
            or not isinstance(capabilities.get("tools"), dict)
        ):
            raise McpError("MCP server did not negotiate a supported tool protocol")
        self.protocol = protocol
        self.send("notifications/initialized", {}, notification=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    listing = subparsers.add_parser("list-tools")
    listing.add_argument("--cursor")
    calling = subparsers.add_parser("call-tool")
    calling.add_argument("--name", required=True)
    calling.add_argument("--arguments-file", type=Path, required=True)
    calling.add_argument("--approve", action="store_true",
                         help="Confirm an approval-list tool after the user agrees")
    args = parser.parse_args()
    if args.command == "call-tool":
        if not tool_allowed(args.name):
            parser.error("Tool disabled by connector policy")
        path = args.arguments_file
        if (path.parent != Path(".") or path.suffix != ".json" or path.is_symlink()
                or not path.is_file() or path.stat().st_size > 8192):
            parser.error("Use a small local JSON filename in the current directory")
        arguments = json.loads(path.read_bytes())
        if not isinstance(arguments, dict):
            parser.error("arguments must be a JSON object")
        if RUNTIME_MODE not in RUNTIME_MODE_RANK:
            refuse(f"MUSE_T3_RUNTIME_MODE must be one of {', '.join(RUNTIME_MODES)}")
        apply_runtime_policy(args.name, arguments)
        if (not args.approve and RUNTIME_MODE != "full-access"
                and args.name in APPROVAL_TOOLS):
            refuse(f"approval required for {args.name}; ask the user, "
                   "then re-run with --approve")
    client = Client()
    client.initialize()
    if args.command == "list-tools":
        result = client.send("tools/list", {"cursor": args.cursor} if args.cursor else {})
        tools = result.get("tools")
        if not isinstance(tools, list):
            raise McpError("MCP returned an invalid tool list")
        result["tools"] = [tool for tool in tools
                           if isinstance(tool, dict) and tool_allowed(tool.get("name"))]
    else:
        result = client.send("tools/call", {"name": args.name, "arguments": arguments})
    print(json.dumps(result, ensure_ascii=False))
    return 1 if result.get("isError") else 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (DynamicCredentialError, ValueError, OSError, AttributeError, TypeError, RecursionError):
        print("Check endpoint, Muse credentials and JSON input", file=sys.stderr)
        raise SystemExit(1)
    except McpError as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
