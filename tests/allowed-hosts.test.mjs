// Offline tests for ALLOWED_HOSTS (exact Host opt-in on top of loopback):
// configured bare tailnet Host reaches auth (401), unconfigured/other Host
// and any Origin (including empty) are 403, malformed config is rejected,
// and the default stays loopback-only ([]).
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distHref = (name) => pathToFileURL(path.join(repoRoot, "dist", name)).href;
const ENV_KEYS = [
  "PORT",
  "BRIDGE_AUTH_TOKEN",
  "BRIDGE_HEADER_NAME",
  "ALLOWED_DOMAINS",
  "ALLOWED_HOSTS",
  "TOKEN_TTL_DAYS",
  "IDLE_TIMEOUT_MS",
  "MAX_SESSION_MS",
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const savedCwd = process.cwd();
const CONFIGURED = "bridge.example.test";
const OTHER = "other.example.test";

let tmpDir;
let server;
let port;
let parseConfig;

function rawStatus({ host, origin }) {
  return new Promise((resolve, reject) => {
    const headers = { host };
    if (origin !== undefined) headers.origin = origin;
    const req = http.request(
      { host: "127.0.0.1", port, path: "/mcp", method: "GET", headers },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-allowed-hosts-test-"));
  process.chdir(tmpDir);
  process.env.XDG_STATE_HOME = fs.realpathSync(tmpDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.PORT = "3000";
  process.env.ALLOWED_HOSTS = CONFIGURED;
  const cfg = await import(distHref("config.js"));
  parseConfig = cfg.parseConfig;
  const auth = await import(distHref("auth.js"));
  auth.ensureToken();
  const indexMod = await import(distHref("index.js"));
  const app = indexMod.createApp();
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.on("error", reject);
  });
  port = server.address().port;
});

after(async () => {
  if (server?.listening) await new Promise((r) => server.close(() => r()));
  process.chdir(savedCwd);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("ALLOWED_HOSTS parseConfig", () => {
  test("default (unset) is empty = loopback-only unchanged", () => {
    assert.deepEqual(parseConfig({}).ALLOWED_HOSTS, []);
    assert.deepEqual(parseConfig({ ALLOWED_HOSTS: undefined }).ALLOWED_HOSTS, []);
  });

  test("parses exact hostnames, trims and lowercases entries", () => {
    assert.deepEqual(parseConfig({ ALLOWED_HOSTS: CONFIGURED }).ALLOWED_HOSTS, [CONFIGURED]);
    assert.deepEqual(
      parseConfig({ ALLOWED_HOSTS: ` ${CONFIGURED.toUpperCase()} , example.com ` }).ALLOWED_HOSTS,
      [CONFIGURED, "example.com"],
    );
  });

  test("rejects malformed entries", () => {
    const bad = [
      "",
      "   ",
      "*",
      `*.${CONFIGURED.split(".").slice(1).join(".")}`,
      `https://${CONFIGURED}`,
      `${CONFIGURED}:443`,
      `${CONFIGURED}/bridge/mcp`,
      `${CONFIGURED},`,
      `,${CONFIGURED}`,
      `${CONFIGURED},,example.com`,
      "-bad.example.com",
      "bad-.example.com",
      "bad..example.com",
      "bad_host.example.com",
      "127.0.0.1",
      "localhost",
      "foo.localhost",
      `${"a".repeat(64)}.example.com`,
      "example.com.",
    ];
    for (const value of bad) {
      assert.throws(
        () => parseConfig({ ALLOWED_HOSTS: value }),
        undefined,
        `ALLOWED_HOSTS=${JSON.stringify(value)} must throw`,
      );
    }
  });
});

describe("ALLOWED_HOSTS Host gate (no auth token sent)", () => {
  test("configured exact Host (bare, as Tailscale Serve forwards) reaches auth: 401", async () => {
    assert.equal(await rawStatus({ host: CONFIGURED }), 401);
  });

  test("configured Host with the listener port is not the bare value: 403", async () => {
    assert.equal(await rawStatus({ host: `${CONFIGURED}:${port}` }), 403);
  });

  test("loopback Host values still reach auth: 401", async () => {
    assert.equal(await rawStatus({ host: `127.0.0.1:${port}` }), 401);
    assert.equal(await rawStatus({ host: `localhost:${port}` }), 401);
  });

  test("unconfigured / other hosts are 403 (exact match only)", async () => {
    for (const host of [
      "evil.example",
      OTHER,
      `sub.${CONFIGURED}`,
      `${CONFIGURED}:8080`,
      `${CONFIGURED}.evil.example`,
    ]) {
      assert.equal(await rawStatus({ host }), 403, `Host ${host} must be 403`);
    }
  });

  test("any Origin header is 403, even on the configured host (incl. empty)", async () => {
    assert.equal(await rawStatus({ host: CONFIGURED, origin: `https://${CONFIGURED}` }), 403);
    assert.equal(await rawStatus({ host: CONFIGURED, origin: "" }), 403);
    assert.equal(
      await rawStatus({ host: `127.0.0.1:${port}`, origin: "https://evil.example" }),
      403,
    );
  });
});
