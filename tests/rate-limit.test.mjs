// Offline rate-limit test for dist/index.js createApp() (release spec):
// 60 requests/minute shared across clients. Dedicated process + fresh server so the
// limiter bucket starts empty. Loopback only, no navigation.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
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
  "TOKEN_TTL_DAYS",
  "IDLE_TIMEOUT_MS",
  "MAX_SESSION_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedCwd = process.cwd();

let tmpDir;
let server;
let base;
let token;
let closed = false;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-rate-test-"));
  process.chdir(tmpDir);
  process.env.XDG_STATE_HOME = fs.realpathSync(tmpDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.PORT = "3000";

  const auth = await import("../dist/auth.js");
  auth.ensureToken();
  token = auth.currentToken();
  const indexMod = await import(distHref("index.js"));
  const app = indexMod.createApp();
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  base = `http://127.0.0.1:${server.address().port}`;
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

describe("http rate limit: 60 requests/minute", () => {
  test("the 61st rapid authenticated MCP request is rejected 429", {
    timeout: 30_000,
  }, async () => {
    const statuses = [];
    let first429Body = "";
    for (let i = 0; i < 70; i++) {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "x-bridge-key": token,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9100 + i,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "offline-node-test", version: "1.0.0" },
          },
        }),
      });
      const text = await res.text();
      statuses.push(res.status);
      if (res.status === 429 && !first429Body) first429Body = text;
    }

    const okCount = statuses.filter((s) => s === 200).length;
    const first429 = statuses.indexOf(429);
    assert.equal(statuses[0], 200, "first request in a fresh window must succeed");
    assert.equal(
      okCount,
      60,
      `expected exactly 60 allowed requests, statuses=${JSON.stringify(statuses)}`,
    );
    assert.equal(first429, 60, "the 61st request (index 60) must be the first 429");
    assert.ok(
      statuses.slice(61).every((s) => s === 429),
      "requests after the limit must stay 429 within the window",
    );
    assert.match(first429Body, /rate/i, "429 body should explain the rate limit");
  });
});

test("forwarded addresses and invalid credentials share the pre-auth budget", async (t) => {
  const { createApp } = await import("../dist/index.js");
  const app = createApp();
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(async () => {
    await new Promise((resolve) => listener.close(resolve));
    await app.locals.close();
  });
  const url = `http://127.0.0.1:${listener.address().port}`;
  for (let i = 1; i <= 60; i++) {
    const response = await fetch(`${url}/health`, {
      headers: { "X-Forwarded-For": `192.0.2.${i}` },
    });
    assert.equal(response.status, 401);
    await response.text();
  }
  const blocked = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bridge-key": token },
    body: "{",
  });
  assert.equal(blocked.status, 429);
  const retry = Number(blocked.headers.get("retry-after"));
  assert.ok(retry > 0 && retry <= 60);
  await blocked.text();
});
