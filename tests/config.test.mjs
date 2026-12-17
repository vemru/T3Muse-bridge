// Offline regression tests for dist/config.js (release spec):
// parseConfig(env), PORT 1..65535, ALLOWED_DOMAINS comma-separated exact
// hosts, default reddit.com,www.reddit.com,amazon.com,www.amazon.com.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distUrl = (name, query = "") => pathToFileURL(path.join(repoRoot, "dist", name)).href + query;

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
let configMod;

function requireParseConfig() {
  assert.equal(
    typeof configMod?.parseConfig,
    "function",
    "dist/config.js must export parseConfig(env)",
  );
}

function parseConfig(env) {
  requireParseConfig();
  return configMod.parseConfig(env);
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-config-test-"));
  // Isolate dotenv: no .env in the temp cwd, and our env wins over any parent env.
  process.chdir(tmpDir);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.PORT = "3000";
  // NOTE: no BRIDGE_AUTH_TOKEN in the baseline env. The hardened config
  // rejects malformed/short env tokens at import time (CONFIG parse).
  configMod = await import(distUrl("config.js"));
});

after(() => {
  process.chdir(savedCwd);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("config.parseConfig PORT", () => {
  test("defaults: PORT is the documented 3000 and a number", () => {
    const cfg = parseConfig({});
    assert.equal(typeof cfg.PORT, "number");
    assert.equal(cfg.PORT, 3000);
  });

  test("undefined PORT falls back to the default", () => {
    assert.equal(parseConfig({ PORT: undefined }).PORT, 3000);
  });

  test("accepts boundary and typical ports", () => {
    assert.equal(parseConfig({ PORT: "1" }).PORT, 1);
    assert.equal(parseConfig({ PORT: "65535" }).PORT, 65535);
    assert.equal(parseConfig({ PORT: "8080" }).PORT, 8080);
    assert.equal(parseConfig({ PORT: 8080 }).PORT, 8080);
  });

  test("rejects out-of-range ports", () => {
    requireParseConfig();
    for (const bad of ["0", "-1", "65536", "999999"]) {
      assert.throws(() => parseConfig({ PORT: bad }), /port/i, `PORT=${bad} must throw`);
    }
  });

  test("rejects non-numeric and non-integer ports", () => {
    requireParseConfig();
    for (const bad of ["abc", "", "30.5", "80 80", "http"]) {
      assert.throws(
        () => parseConfig({ PORT: bad }),
        undefined,
        `PORT=${JSON.stringify(bad)} must throw`,
      );
    }
  });
});

describe("config.parseConfig ALLOWED_DOMAINS", () => {
  test("defaults to the four exact production hosts", () => {
    assert.deepEqual(parseConfig({}).ALLOWED_DOMAINS, [
      "reddit.com",
      "www.reddit.com",
      "amazon.com",
      "www.amazon.com",
    ]);
  });

  test("parses a single explicit host", () => {
    assert.deepEqual(parseConfig({ ALLOWED_DOMAINS: "example.com" }).ALLOWED_DOMAINS, [
      "example.com",
    ]);
  });

  test("comma-splits and trims whitespace around entries", () => {
    assert.deepEqual(
      parseConfig({ ALLOWED_DOMAINS: "a.example,  b.example ,c.example" }).ALLOWED_DOMAINS,
      ["a.example", "b.example", "c.example"],
    );
  });

  test("rejects empty segments from trailing or doubled commas (fail closed)", () => {
    // An empty entry is not a valid exact host; silently dropping it could
    // mask a truncated operator supplied allowlist.
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "a.example,,b.example," }));
  });

  test("normalises hosts to lowercase", () => {
    assert.deepEqual(parseConfig({ ALLOWED_DOMAINS: "WWW.Reddit.COM" }).ALLOWED_DOMAINS, [
      "www.reddit.com",
    ]);
  });

  test("rejects an empty allowlist instead of failing open or closed silently", () => {
    requireParseConfig();
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "" }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "   " }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: ", ," }));
  });

  test("rejects wildcard entries (exact hosts only)", () => {
    requireParseConfig();
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "*" }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "*.reddit.com" }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "reddit.com,*" }));
  });

  test("rejects entries that are URLs or carry a port/path, not bare hosts", () => {
    requireParseConfig();
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "https://reddit.com" }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "reddit.com:8443" }));
    assert.throws(() => parseConfig({ ALLOWED_DOMAINS: "reddit.com/r/test" }));
  });
});

describe("config.parseConfig BRIDGE_AUTH_TOKEN format", () => {
  test("absent env token is allowed (auth module owns token issuance)", () => {
    requireParseConfig();
    const cfg = parseConfig({});
    assert.equal(cfg.BRIDGE_AUTH_TOKEN, undefined);
  });

  test("accepts a 43-128 char [A-Za-z0-9_-] token", () => {
    const ok = `Ab9_-${"x".repeat(50)}`;
    assert.equal(parseConfig({ BRIDGE_AUTH_TOKEN: ok }).BRIDGE_AUTH_TOKEN, ok);
    assert.equal(parseConfig({ BRIDGE_AUTH_TOKEN: "a".repeat(43) }).BRIDGE_AUTH_TOKEN.length, 43);
    assert.equal(parseConfig({ BRIDGE_AUTH_TOKEN: "a".repeat(128) }).BRIDGE_AUTH_TOKEN.length, 128);
  });

  test("rejects short, overlong, or bad-charset env tokens", () => {
    requireParseConfig();
    for (const bad of [
      "short",
      "test-smoke-token-secret-xyz",
      "a".repeat(129),
      "has spaces in it padding padding padding xyz",
      "plus+sign/token/with/slashes/aaaaaaaaaaaaaaaaaaaa",
    ]) {
      assert.throws(
        () => parseConfig({ BRIDGE_AUTH_TOKEN: bad }),
        undefined,
        `token ${JSON.stringify(bad)} must throw`,
      );
    }
  });
});

describe("config.parseConfig object hygiene", () => {
  test("ignores unknown env keys", () => {
    const cfg = parseConfig({ PORT: "3000", TOTALLY_UNKNOWN_KEY: "x" });
    assert.equal(cfg.PORT, 3000);
  });

  test("returns a fresh object/array each call (mutation does not leak)", () => {
    const first = parseConfig({});
    first.ALLOWED_DOMAINS.push("evil.example");
    first.PORT = 1;
    const second = parseConfig({});
    assert.equal(second.PORT, 3000);
    assert.deepEqual(second.ALLOWED_DOMAINS, [
      "reddit.com",
      "www.reddit.com",
      "amazon.com",
      "www.amazon.com",
    ]);
  });
});

describe("config.parseConfig power settings", () => {
  test("power tools are off by default", () => {
    const cfg = parseConfig({ PORT: "3000" });
    assert.equal(cfg.POWER_TOOLS_ENABLED, false);
    assert.equal(cfg.POWER_SOCKET_PATH, "/run/muse-power/control.sock");
    assert.equal(cfg.POWER_HEADER_NAME, "x-power-key");
    assert.equal(cfg.POWER_TOKEN, undefined);
  });

  test("enabling power tools without a token is refused", () => {
    assert.throws(() => parseConfig({ PORT: "3000", POWER_TOOLS_ENABLED: "true" }), /POWER_TOKEN/);
  });

  test("enabling power tools accepts a 43-character token", () => {
    const cfg = parseConfig({
      PORT: "3000",
      POWER_TOOLS_ENABLED: "true",
      POWER_TOKEN: "A".repeat(43),
    });
    assert.equal(cfg.POWER_TOOLS_ENABLED, true);
    assert.equal(cfg.POWER_TOKEN, "A".repeat(43));
  });

  test("malformed power tokens and header names are refused", () => {
    assert.throws(() =>
      parseConfig({ PORT: "3000", POWER_TOOLS_ENABLED: "true", POWER_TOKEN: "short" }),
    );
    assert.throws(() => parseConfig({ PORT: "3000", POWER_HEADER_NAME: "power-key" }));
    assert.throws(() => parseConfig({ PORT: "3000", POWER_SOCKET_PATH: "relative.sock" }));
  });

  test("generatePowerToken returns a unique 43-character url-safe token", async () => {
    const { generatePowerToken } = await import(distUrl("power-token.js"));
    const a = generatePowerToken();
    const b = generatePowerToken();
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a, b);
  });
});
