// Offline HTTP/MCP regression tests for dist/index.js createApp() (release spec):
// loopback only, x-bridge-key required on GET /health and POST /mcp, 16kb JSON
// body limit, Origin/Host validation, MCP tools/call echo smoke, error paths,
// and graceful shutdown (server.close()). Loopback only; these calls never navigate.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distHref = (name, q = "") => pathToFileURL(path.join(repoRoot, "dist", name)).href + q;
const ENV_KEYS = [
  "PORT",
  "BRIDGE_AUTH_TOKEN",
  "BRIDGE_HEADER_NAME",
  "ALLOWED_DOMAINS",
  "ALLOWED_HOSTS",
  "TOKEN_TTL_DAYS",
  "IDLE_TIMEOUT_MS",
  "MAX_SESSION_MS",
  "POWER_TOOLS_ENABLED",
  "POWER_TOKEN",
  "POWER_HEADER_NAME",
  "POWER_SOCKET_PATH",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedCwd = process.cwd();

let tmpDir;
let server;
let port;
let base;
let token;
let closed = false;
let sessionId = null;
let initPromise = null;

function headerToken(tok = token) {
  return { "x-bridge-key": tok };
}

function parsePayload(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Streamable HTTP commonly answers with SSE: `data: {...}` lines.
    const dataLines = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // keep looking for a parseable data line
      }
    }
    return null;
  }
}

async function postRaw(pathname, body, { headers = {}, rawBody = false } = {}) {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: rawBody ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, payload: parsePayload(text) };
}

const INIT_BODY = {
  jsonrpc: "2.0",
  id: 9001,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "offline-node-test", version: "1.0.0" },
  },
};

async function ensureSession() {
  if (!initPromise) {
    initPromise = (async () => {
      const r = await postRaw("/mcp", INIT_BODY, { headers: headerToken() });
      sessionId = r.headers.get("mcp-session-id");
      if (sessionId) {
        await postRaw(
          "/mcp",
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { headers: { ...headerToken(), "mcp-session-id": sessionId } },
        );
      }
      return r;
    })();
  }
  return initPromise;
}

async function rpc(body, { headers = {} } = {}) {
  await ensureSession();
  const h = { ...headerToken(), ...headers };
  if (sessionId) h["mcp-session-id"] = sessionId;
  return postRaw("/mcp", body, { headers: h });
}

function toolText(payload) {
  const content = payload?.result?.content;
  if (Array.isArray(content)) return content.map((c) => c?.text ?? "").join("\n");
  return payload?.error?.message ?? "";
}

function isToolError(payload) {
  return payload?.result?.isError === true || !!payload?.error;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-http-test-"));
  process.chdir(tmpDir);
  process.env.XDG_STATE_HOME = fs.realpathSync(tmpDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.PORT = "3000";

  const auth = await import("../dist/auth.js");
  auth.ensureToken();
  token = auth.currentToken();
  const indexMod = await import(distHref("index.js"));
  assert.equal(typeof indexMod.createApp, "function", "dist/index.js must export createApp()");
  const app = indexMod.createApp();
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (server && !closed) {
    await new Promise((resolve) => server.close(() => resolve()));
    closed = true;
  }
  process.chdir(savedCwd);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("http auth: x-bridge-key required on /health and /mcp", () => {
  test("GET /health with the valid token returns 200 status ok", async () => {
    const res = await fetch(`${base}/health`, { headers: headerToken() });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.equal(body.status, "ok");
  });

  test("GET /health without a token is rejected 401", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 401);
    await res.text();
  });

  test("GET /health with wrong tokens (same and different length) is 401", async () => {
    const sameLength = token.slice(0, -1) + (token.endsWith("x") ? "y" : "x");
    for (const wrong of [sameLength, "definitely-wrong", ""]) {
      const res = await fetch(`${base}/health`, { headers: headerToken(wrong) });
      assert.equal(res.status, 401, `wrong token ${JSON.stringify(wrong)} must be 401`);
      await res.text();
    }
  });

  test("POST /mcp initialize without/with wrong token is 401", async () => {
    const noTok = await postRaw("/mcp", INIT_BODY);
    assert.equal(noTok.status, 401);
    const badTok = await postRaw("/mcp", INIT_BODY, { headers: headerToken("definitely-wrong") });
    assert.equal(badTok.status, 401);
  });
});

describe("http MCP smoke over loopback", () => {
  test("initialize succeeds with a valid token", async () => {
    const r = await postRaw("/mcp", INIT_BODY, { headers: headerToken() });
    assert.equal(r.status, 200);
    assert.equal(typeof r.payload?.result?.protocolVersion, "string");
    assert.equal(typeof r.payload?.result?.serverInfo?.name, "string");
  });

  test("default list contains exactly the browser connector tools and no T3 or power tools", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 9010, method: "tools/list", params: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(r.payload.result.tools.map((t) => t.name).sort(), [
      "browser_navigate",
      "browser_snapshot",
      "echo",
    ]);
  });

  test("audit separates HTTP status from tool decisions and never logs raw input", async (t) => {
    await ensureSession();
    const lines = [];
    t.mock.method(console, "error", (line) => lines.push(line));
    const call = (id, name, args) =>
      rpc({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
    const badKey = "invalid-private-marker";
    await postRaw(
      "/mcp?private-marker",
      {},
      {
        headers: {
          ...headerToken(badKey),
          "x-forwarded-for": "192.0.2.42",
        },
      },
    );
    await Promise.all([
      call(9300, "echo", { message: "private-marker" }),
      call(9301, "browser_navigate", { url: "http://reddit.com/private-marker?private-marker" }),
      call(9302, "private-marker", {}),
      call(9303, "browser_navigate", {
        url: "https://private-marker@private-marker.invalid/",
      }),
    ]);
    await rpc(
      {
        jsonrpc: "2.0",
        id: 9304,
        method: "tools/call",
        params: { name: "laptop_sleep", arguments: {} },
      },
      { headers: { "x-power-key": badKey } },
    );
    assert.equal(lines.length, 6);
    if (process.platform !== "win32") {
      const file = path.join(tmpDir, "muse-laptop-bridge", "requests.jsonl");
      const persisted = fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-6);
      assert.deepEqual(persisted, lines);
    }
    const entries = lines.map((line) => JSON.parse(line));
    for (const line of lines) {
      assert.ok(
        !line.includes(token) && !line.includes("private-marker") && !line.includes("192.0.2.42"),
      );
    }
    for (const entry of entries) {
      assert.equal(entry.event, "request");
      assert.equal(entry.peer_ip, "127.0.0.1");
      assert.ok(Number.isFinite(Date.parse(entry.timestamp)) && entry.duration_ms >= 0);
    }
    const hash = (key) => createHash("sha256").update(key).digest("hex").slice(0, 8);
    assert.equal(entries[0].bridge_key_fingerprint, hash(badKey));
    assert.equal(entries[0].reason, "bridge_auth");
    assert.equal(entries[0].status, 401);
    const echo = entries.find((e) => e.tool === "echo");
    assert.equal(echo.bridge_key_fingerprint, hash(token));
    assert.equal(echo.decision, "allow");
    assert.equal(entries.filter((e) => e.decision === "deny").length, 5);
    const blocked = entries.filter((e) => e.reason === "url_policy");
    assert.equal(blocked.length, 2);
    assert.ok(blocked.every((e) => e.status === 200 && e.tool === "browser_navigate"));
    assert.deepEqual(blocked.map((e) => e.target_hostname).sort(), [null, "reddit.com"]);
    assert.ok(entries.some((e) => e.reason === "invalid_tool_call" && e.tool === null));
    assert.equal(entries.at(-1).reason, "power_auth");
    assert.equal(entries.at(-1).power_key_fingerprint, hash(badKey));
  });

  test("tools/call echo round-trips the message", async () => {
    const r = await rpc({
      jsonrpc: "2.0",
      id: 9011,
      method: "tools/call",
      params: { name: "echo", arguments: { message: "offline-smoke-123" } },
    });
    assert.equal(r.status, 200);
    assert.equal(r.payload?.result?.isError, undefined);
    assert.ok(toolText(r.payload).includes("offline-smoke-123"));
  });

  test("tools/call echo with a missing message is an error, not a crash", async () => {
    const r = await rpc({
      jsonrpc: "2.0",
      id: 9012,
      method: "tools/call",
      params: { name: "echo", arguments: {} },
    });
    assert.ok(r.status >= 400 || isToolError(r.payload), "missing echo message must error");
  });
});

describe("http error paths and body limits", () => {
  test("malformed JSON body is rejected 400", async () => {
    const r = await postRaw("/mcp", "{not-json", { headers: headerToken(), rawBody: true });
    assert.equal(r.status, 400);
  });

  test("a body that is not valid JSON-RPC is rejected", async () => {
    const r = await rpc({ id: 9013, method: "tools/list" });
    assert.ok(
      r.status === 400 || !!r.payload?.error,
      `expected 400/JSON-RPC error, got ${r.status}`,
    );
  });

  function rpcBodyOfTotalSize(totalBytes, build) {
    const overhead = Buffer.byteLength(build(""));
    return build("u".repeat(Math.max(0, totalBytes - overhead)));
  }

  // NOTE: padded via initialize clientInfo, not echo: the echo tool caps its
  // message well below 16kb, so an echo-padded under-limit body would fail
  // tool-schema validation instead of proving the transport limit.
  const initBodyOfSize = (pad) => ({
    jsonrpc: "2.0",
    id: 9014,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: `offline-node-test-${pad}`, version: "1.0.0" },
    },
  });

  test("a JSON body well under 16kb is accepted", async () => {
    const body = rpcBodyOfTotalSize(8000, (pad) => JSON.stringify(initBodyOfSize(pad)));
    assert.ok(Buffer.byteLength(body) < 16 * 1024);
    const r = await postRaw("/mcp", body, { headers: headerToken(), rawBody: true });
    assert.equal(r.status, 200);
    assert.equal(typeof r.payload?.result?.protocolVersion, "string");
  });

  test("a JSON body over 16kb is rejected 413 before dispatch", async () => {
    const body = rpcBodyOfTotalSize(32 * 1024, (pad) => JSON.stringify(initBodyOfSize(pad)));
    assert.ok(Buffer.byteLength(body) > 16 * 1024);
    const r = await postRaw("/mcp", body, { headers: headerToken(), rawBody: true });
    assert.equal(r.status, 413);
  });

  test("unknown route with a valid token is 404", async () => {
    const res = await fetch(`${base}/definitely-not-a-route`, { headers: headerToken() });
    assert.equal(res.status, 404);
    await res.text();
  });
});

describe("http Origin/Host validation", () => {
  test("a cross-origin Origin header is rejected 403 even with a valid token", async () => {
    const r = await postRaw("/mcp", INIT_BODY, {
      headers: { ...headerToken(), Origin: "https://evil.example" },
    });
    assert.equal(r.status, 403);
  });

  test("a spoofed non-loopback Host header is rejected 403 even with a valid token", async () => {
    const payload = JSON.stringify(INIT_BODY);
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...headerToken(),
            host: "evil.example",
            "Content-Length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
    assert.equal(status, 403);
  });
});

describe("http shutdown", () => {
  test("server.close() completes and the port stops answering", { timeout: 10_000 }, async () => {
    assert.equal(server.listening, true);
    await new Promise((resolve) => server.close(() => resolve()));
    closed = true;
    assert.equal(server.listening, false);
    await assert.rejects(fetch(`${base}/health`, { headers: headerToken() }));
  });
});

// The Linux helper requires a Unix socket path. Windows uses named pipes.
describe("http power tools (opt-in)", { skip: process.platform === "win32" }, () => {
  const PLAIN_TOKEN = "D".repeat(43);
  const POWER_TOKEN = "A".repeat(43);
  const BRIDGE_TOKEN = "C".repeat(43);
  const dirs = [];
  const children = [];
  let fake;
  let seen;
  let plain;
  let power;
  let plainSession = null;
  let powerSession = null;

  async function freePort() {
    return await new Promise((resolve) => {
      const probe = http.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const chosen = probe.address().port;
        probe.close(() => resolve(chosen));
      });
    });
  }

  async function startChild(token, extraEnv) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-power-http-"));
    dirs.push(dir);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [path.join(repoRoot, "dist", "index.js")], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), BRIDGE_AUTH_TOKEN: token, ...extraEnv },
      stdio: "ignore",
    });
    children.push(child);
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        const res = await fetch(`${base}/health`, { headers: { "x-bridge-key": token } });
        await res.text();
        if (res.status === 200) break;
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) throw new Error("power bridge child did not start");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { base, token };
  }

  before(async () => {
    const socketPath = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "bridge-power-sock-")),
      "power.sock",
    );
    dirs.push(path.dirname(socketPath));
    seen = [];
    fake = net.createServer((socket) => {
      socket.once("data", (chunk) => {
        seen.push(chunk.toString());
        socket.end('{"ok":true,"wake_epoch":1765935600}\n');
      });
    });
    await new Promise((resolve) => fake.listen(socketPath, resolve));
    plain = await startChild(PLAIN_TOKEN, {});
    power = await startChild(BRIDGE_TOKEN, {
      POWER_TOOLS_ENABLED: "true",
      POWER_TOKEN,
      POWER_SOCKET_PATH: socketPath,
    });
  });

  after(async () => {
    for (const child of children) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    if (fake) await new Promise((resolve) => fake.close(resolve));
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function childPost(which, body, headers = {}) {
    const target = which === "power" ? power : plain;
    const session = which === "power" ? powerSession : plainSession;
    const res = await fetch(`${target.base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-bridge-key": target.token,
        ...(session ? { "mcp-session-id": session } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const fresh = res.headers.get("mcp-session-id");
    if (fresh) {
      if (which === "power") powerSession = fresh;
      else plainSession = fresh;
    }
    return { status: res.status, payload: parsePayload(text), text };
  }

  async function childList(which) {
    const session = which === "power" ? powerSession : plainSession;
    if (!session) {
      await childPost(which, INIT_BODY);
      await childPost(which, { jsonrpc: "2.0", method: "notifications/initialized" });
    }
    const r = await childPost(which, {
      jsonrpc: "2.0",
      id: 7001,
      method: "tools/list",
      params: {},
    });
    return (r.payload?.result?.tools ?? []).map((tool) => tool.name);
  }

  async function postPower(name, args) {
    return await childPost(
      "power",
      { jsonrpc: "2.0", id: 7002, method: "tools/call", params: { name, arguments: args } },
      { "x-power-key": POWER_TOKEN },
    );
  }

  test("power tools are absent by default", async () => {
    assert.deepEqual((await childList("plain")).sort(), [
      "browser_navigate",
      "browser_snapshot",
      "echo",
    ]);
  });

  test("power opt-in adds exactly five tools and never enables T3", async () => {
    const names = await childList("power");
    assert.deepEqual(names.sort(), [
      "browser_navigate",
      "browser_snapshot",
      "echo",
      "laptop_cancel_wake",
      "laptop_poweroff",
      "laptop_schedule_wake",
      "laptop_sleep",
      "laptop_status",
    ]);
  });

  test("poweroff refuses any confirm word except the two exact values", async () => {
    const before = seen.length;
    for (const confirm of ["", "poweroff", "YES", "POWEROFF NOW"]) {
      const r = await postPower("laptop_poweroff", { when: "07:00", confirm });
      assert.match(toolText(r.payload), /Refused/, `confirm ${JSON.stringify(confirm)}`);
    }
    assert.equal(seen.length, before, "a refused poweroff must not reach the helper");
  });

  test("POWEROFF-NOWAKE schedules without a wake time", async () => {
    const r = await postPower("laptop_poweroff", { confirm: "POWEROFF-NOWAKE" });
    assert.doesNotMatch(toolText(r.payload), /Refused/);
    const sent = JSON.parse(seen.at(-1));
    assert.equal(sent.op, "poweroff");
    assert.equal(sent.epoch, undefined);
  });

  test("mutating power calls need the power key", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 7003,
      method: "tools/call",
      params: { name: "laptop_sleep", arguments: {} },
    };
    const missing = await childPost("power", body);
    assert.equal(missing.status, 403);
    const wrong = await childPost("power", body, { "x-power-key": "B".repeat(43) });
    assert.equal(wrong.status, 403);
  });

  test("read-only power status needs only the bridge key", async () => {
    const r = await childPost("power", {
      jsonrpc: "2.0",
      id: 7004,
      method: "tools/call",
      params: { name: "laptop_status", arguments: {} },
    });
    assert.notEqual(r.status, 403);
  });

  test("a valid power key reaches the helper with the suspend op", async () => {
    // Keep the mock wake request outside the two-minute minimum at any test time.
    const hour = (new Date().getHours() + 6) % 24;
    const when = String(hour).padStart(2, "0") + ":00";
    const r = await postPower("laptop_sleep", { when });
    assert.equal(r.status, 200);
    const sent = JSON.parse(seen.at(-1));
    assert.equal(sent.v, 1);
    assert.equal(sent.op, "suspend");
    assert.ok(Number.isInteger(sent.epoch));
  });
});
