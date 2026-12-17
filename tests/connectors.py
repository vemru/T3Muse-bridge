"""Offline connector contract tests with a stand-in for Muse's broker."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

broker = types.ModuleType("dynamic_credentials")
broker.DynamicCredentialError = RuntimeError
broker.add_surrogate_to_request = lambda *args, **kwargs: None
sys.modules["dynamic_credentials"] = broker


class Connectors(unittest.TestCase):
    def test_templates(self):
        paths = sorted(Path("muse-connectors").glob("*/bin/client.py"))
        self.assertEqual(len(paths), 3)
        for path in paths:
            spec = importlib.util.spec_from_file_location("connector", path)
            client = importlib.util.module_from_spec(spec)
            with patch.dict(os.environ, {}, clear=True):
                spec.loader.exec_module(client)
                with self.assertRaises(client.McpError):
                    client.Client()
                for url in ["http://example.org/mcp", "https://user@example.org/mcp",
                            "https://example.org/mcp?foo=1", "https://example.org:8443/mcp"]:
                    client.ENDPOINT = url
                    with self.assertRaises(client.McpError):
                        client.Client()
                client.ENDPOINT = "https://example.org/mcp"
                with self.assertRaises(client.McpError):
                    client.NoRedirect().redirect_request(None, None, 302, "", {}, "")
                with self.assertRaises(client.McpError):
                    client.Client.decode(b"x" * 1048577, 1)
                self.assertEqual(client.Client.decode(
                    b'{"jsonrpc":"2.0","id":1,"result":{}}', 1), {})
                t3 = "t3-code" in str(path)
                if t3:
                    expected = "full-access" if str(path).endswith("custom.t3-code-full/bin/client.py") else "auto"
                    self.assertEqual(client.RUNTIME_MODE, expected)
                target = "orchestrator_capabilities" if t3 else "echo"
                with tempfile.TemporaryDirectory() as work, contextlib.chdir(work), \
                     patch.object(client.Client, "send") as send, \
                     contextlib.redirect_stdout(io.StringIO()) as output, \
                     contextlib.redirect_stderr(io.StringIO()):
                    init = {"protocolVersion":"2025-11-25", "capabilities":{"tools":{}}}
                    listing = {"tools": [{"name": target}, {"name": "write"},
                                         {"name": "t3_thread_list"}]}
                    send.side_effect = [init, None, listing, init, None, {"content": []},
                                        init, None, {"content": []}]
                    Path("args.json").write_text('{"prompt":"x"}' if t3 else "{}")
                    sys.argv = ["client.py", "list-tools"]
                    self.assertEqual(client.main(), 0)
                    listed = [tool["name"] for tool in json.loads(output.getvalue())["tools"]]
                    self.assertEqual(listed, [target, "write", "t3_thread_list"] if t3 else [target])
                    sys.argv = ["client.py", "call-tool", "--name", target,
                                "--arguments-file", "args.json"]
                    self.assertEqual(client.main(), 0)
                    sys.argv[-1] = "../args.json"
                    with self.assertRaises(SystemExit):
                        client.main()
                    if not t3:
                        sys.argv = ["client.py", "call-tool", "--name", "write",
                                    "--arguments-file", "args.json"]
                        with self.assertRaises(SystemExit):
                            client.main()
                    else:
                        sys.argv = ["client.py", "call-tool", "--name", "write",
                                    "--arguments-file", "args.json"]
                        self.assertEqual(client.main(), 0)
                    self.assertEqual(send.call_count, 9 if t3 else 6)

    def test_t3_client_can_be_restricted(self):
        path = next(p for p in Path("muse-connectors").glob("*/bin/client.py")
                    if "custom.t3-code-fedora-key" in str(p))
        spec = importlib.util.spec_from_file_location("connector_restricted", path)
        client = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MUSE_T3_ALLOWED_TOOLS": "orchestrator_capabilities"},
                        clear=True):
            spec.loader.exec_module(client)
            self.assertEqual(client.ALLOWED_TOOLS, {"orchestrator_capabilities"})
            client.ENDPOINT = "https://example.org/mcp"
            with tempfile.TemporaryDirectory() as work, contextlib.chdir(work), \
                 patch.object(client.Client, "send") as send, \
                 contextlib.redirect_stdout(io.StringIO()) as output, \
                 contextlib.redirect_stderr(io.StringIO()):
                init = {"protocolVersion":"2025-11-25", "capabilities":{"tools":{}}}
                send.side_effect = [init, None,
                                    {"tools": [{"name": "orchestrator_capabilities"},
                                               {"name": "write"}]}]
                Path("args.json").write_text("{}")
                sys.argv = ["client.py", "list-tools"]
                self.assertEqual(client.main(), 0)
                self.assertEqual(json.loads(output.getvalue())["tools"],
                                 [{"name": "orchestrator_capabilities"}])
                sys.argv = ["client.py", "call-tool", "--name", "write",
                            "--arguments-file", "args.json"]
                with self.assertRaises(SystemExit):
                    client.main()


    def test_browser_connector_power_key_is_optional(self):
        path = next(p for p in Path("muse-connectors").glob("*/bin/client.py")
                    if "custom.fedora-mcp" in str(p))
        key = "A" * 43

        spec = importlib.util.spec_from_file_location("connector_power_off", path)
        off = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {}, clear=True):
            spec.loader.exec_module(off)
            self.assertEqual(off.power_header("laptop_sleep"), {})
            self.assertNotIn("laptop_sleep", off.ALLOWED_TOOLS)
            self.assertIn("laptop_status", off.ALLOWED_TOOLS)

        spec = importlib.util.spec_from_file_location("connector_power_on", path)
        on = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MUSE_POWER_KEY": key}, clear=True):
            spec.loader.exec_module(on)
            self.assertEqual(on.power_header("laptop_sleep"), {"x-power-key": key})
            self.assertEqual(on.power_header("echo"), {})
            self.assertIn("laptop_sleep", on.ALLOWED_TOOLS)
            self.assertIn("laptop_status", on.ALLOWED_TOOLS)

        spec = importlib.util.spec_from_file_location("connector_power_bad", path)
        bad = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MUSE_POWER_KEY": "short"}, clear=True):
            with self.assertRaises(RuntimeError):
                spec.loader.exec_module(bad)

    def test_t3_runtime_mode_and_approval_policy(self):
        path = next(p for p in Path("muse-connectors").glob("*/bin/client.py")
                    if "custom.t3-code-fedora-key" in str(p))
        spec = importlib.util.spec_from_file_location("connector_policy", path)
        client = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {}, clear=True):
            spec.loader.exec_module(client)
            self.assertEqual(client.RUNTIME_MODE, "auto")
            client.ENDPOINT = "https://example.org/mcp"
            init = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}}}
            with tempfile.TemporaryDirectory() as work, contextlib.chdir(work), \
                 patch.object(client.Client, "send") as send, \
                 contextlib.redirect_stdout(io.StringIO()), \
                 contextlib.redirect_stderr(io.StringIO()):
                send.side_effect = [init, None, {"content": []}]
                Path("args.json").write_text(json.dumps({"threads": [
                    {"prompt": "a"},
                    {"prompt": "b", "runtimeMode": "approval-required"},
                ]}))
                sys.argv = ["client.py", "call-tool", "--name", "create_threads",
                            "--arguments-file", "args.json"]
                self.assertEqual(client.main(), 0)
                params = send.call_args_list[-1][0][1]
                self.assertEqual(params["arguments"]["threads"][0]["runtimeMode"], "auto")
                self.assertEqual(params["arguments"]["threads"][1]["runtimeMode"],
                                 "approval-required")

                Path("args.json").write_text('{"runtimeMode": "full-access"}')
                sys.argv = ["client.py", "call-tool", "--name", "delegate_task",
                            "--arguments-file", "args.json"]
                with self.assertRaises(SystemExit):
                    client.main()

                Path("args.json").write_text('{"pullNumber": 1}')
                sys.argv = ["client.py", "call-tool", "--name", "pull_request_merge",
                            "--arguments-file", "args.json"]
                with self.assertRaises(SystemExit):
                    client.main()
                sys.argv.append("--approve")
                send.side_effect = [init, None, {"content": []}]
                self.assertEqual(client.main(), 0)

    def test_t3_full_access_mode(self):
        path = next(p for p in Path("muse-connectors").glob("*/bin/client.py")
                    if "custom.t3-code-full" in str(p))
        spec = importlib.util.spec_from_file_location("connector_full", path)
        client = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {}, clear=True):
            spec.loader.exec_module(client)
            self.assertEqual(client.RUNTIME_MODE, "full-access")
            client.ENDPOINT = "https://example.org/mcp"
            init = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}}}
            with tempfile.TemporaryDirectory() as work, contextlib.chdir(work), \
                 patch.object(client.Client, "send") as send, \
                 contextlib.redirect_stdout(io.StringIO()), \
                 contextlib.redirect_stderr(io.StringIO()):
                send.side_effect = [init, None, {"content": []}]
                Path("args.json").write_text('{"pullNumber": 1}')
                sys.argv = ["client.py", "call-tool", "--name", "pull_request_merge",
                            "--arguments-file", "args.json"]
                self.assertEqual(client.main(), 0)
                Path("args.json").write_text('{"prompt": "x"}')
                sys.argv = ["client.py", "call-tool", "--name", "t3_thread_launch",
                            "--arguments-file", "args.json"]
                send.side_effect = [init, None, {"content": []}]
                self.assertEqual(client.main(), 0)
                params = send.call_args_list[-1][0][1]
                self.assertEqual(params["arguments"]["runtimeMode"], "full-access")

    def test_t3_rejects_unknown_runtime_mode(self):
        path = next(p for p in Path("muse-connectors").glob("*/bin/client.py")
                    if "t3-code" in str(p))
        spec = importlib.util.spec_from_file_location("connector_bad_mode", path)
        client = importlib.util.module_from_spec(spec)
        with patch.dict(os.environ, {"MUSE_T3_RUNTIME_MODE": "yolo"}, clear=True):
            spec.loader.exec_module(client)
            client.ENDPOINT = "https://example.org/mcp"
            with tempfile.TemporaryDirectory() as work, contextlib.chdir(work), \
                 contextlib.redirect_stderr(io.StringIO()):
                Path("args.json").write_text("{}")
                sys.argv = ["client.py", "call-tool", "--name", "t3_thread_launch",
                            "--arguments-file", "args.json"]
                with self.assertRaises(SystemExit):
                    client.main()


if __name__ == "__main__":
    unittest.main()
