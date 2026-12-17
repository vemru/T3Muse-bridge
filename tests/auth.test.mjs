// Offline regression tests for dist/auth.js (release spec):
// sync ensureToken(), currentToken(): string|undefined, verifyToken(input),
// rotateToken(), revokeToken(). Token persisted at <cwd>/.local/token.json
// as { token: string, expiresAt: number (epoch ms) }.
// Every scenario runs in an isolated temp cwd with isolated key state,
// so the repository's real .local/token.json is never read or written.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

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
const tmpDirs = [];

function freshDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-auth-test-"));
  tmpDirs.push(dir);
  process.chdir(dir);
  return dir;
}

function tokenFile(dir = process.cwd()) {
  return path.join(dir, ".local", "token.json");
}

function seedTokenFile(dir, contents) {
  const file = tokenFile(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 0600 matters: the hardened reader rejects group/world-readable files.
  fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents), {
    mode: 0o600,
  });
}

function readTokenFile(dir = process.cwd()) {
  return JSON.parse(fs.readFileSync(tokenFile(dir), "utf8"));
}

// Isolated files per scenario: chdir happens before the dynamic import so any
// cwd-relative resolution (dotenv, .local/token.json) lands in the temp dir.
async function freshAuth(seed) {
  const dir = freshDir();
  if (seed !== undefined) seedTokenFile(dir, seed);
  const mod = await import("../dist/auth.js");
  assert.equal(typeof mod.ensureToken, "function", "dist/auth.js must export ensureToken()");
  assert.equal(typeof mod.currentToken, "function", "dist/auth.js must export currentToken()");
  assert.equal(typeof mod.verifyToken, "function", "dist/auth.js must export verifyToken(input)");
  assert.equal(typeof mod.rotateToken, "function", "dist/auth.js must export rotateToken()");
  assert.equal(typeof mod.revokeToken, "function", "dist/auth.js must export revokeToken()");
  return { auth: mod, dir };
}

// Return values of ensure/rotate are convenient but the persisted state is
// the contract: if a string is returned it must match currentToken().
function assertConsistentReturn(returned, current) {
  if (returned !== undefined) assert.equal(returned, current);
}

function assertUsableFutureToken(token, dir) {
  assert.equal(typeof token, "string", "token must be a string");
  assert.ok(token.length >= 32, `token should be long/high-entropy, got length ${token.length}`);
  const stored = readTokenFile(dir);
  assert.equal(stored.token, token, "persisted token must match the active token");
  assert.equal(typeof stored.expiresAt, "number", "expiresAt must be numeric epoch ms");
  assert.ok(Number.isFinite(stored.expiresAt));
  const now = Date.now();
  assert.ok(stored.expiresAt > now, "expiresAt must be in the future");
  assert.ok(
    stored.expiresAt < now + 366 * 24 * 60 * 60 * 1000,
    "expiresAt should be a sane TTL (<= ~1 year)",
  );
  if (process.platform !== "win32") {
    const mode = fs.statSync(tokenFile(dir)).mode;
    assert.equal(mode & 0o077, 0, "token file must not be group/world accessible");
  }
}

before(() => {
  // No BRIDGE_AUTH_TOKEN baseline: auth.js imports config.js, whose import-time
  // parse rejects short/malformed env tokens. Random issuance is exercised.
  for (const k of ENV_KEYS) delete process.env[k];
});

after(() => {
  process.chdir(savedCwd);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("auth token lifecycle", () => {
  test("currentToken() is undefined when no token exists yet", async () => {
    const { auth } = await freshAuth();
    assert.equal(auth.currentToken(), undefined);
    assert.equal(auth.verifyToken("anything"), false);
  });

  test("ensureToken() creates .local/token.json with {token, expiresAt numeric ms}", async () => {
    const { auth, dir } = await freshAuth();
    const returned = auth.ensureToken();
    const current = auth.currentToken();
    assertConsistentReturn(returned, current);
    assertUsableFutureToken(current, dir);
  });

  test("ensureToken() is idempotent while the token is valid", async () => {
    const { auth, dir } = await freshAuth();
    const first = auth.ensureToken();
    const firstStored = readTokenFile(dir);
    const second = auth.ensureToken();
    assertConsistentReturn(first, firstStored.token);
    assertConsistentReturn(second, firstStored.token);
    assert.equal(auth.currentToken(), firstStored.token);
    assert.deepEqual(
      readTokenFile(dir),
      firstStored,
      "second ensureToken() must not rewrite the token",
    );
  });

  test("verifyToken accepts only the exact current token", async () => {
    const { auth } = await freshAuth();
    const token = auth.ensureToken() ?? auth.currentToken();
    assert.equal(auth.verifyToken(token), true);
    const sameLengthWrong = token.slice(0, -1) + (token.endsWith("x") ? "y" : "x");
    assert.equal(sameLengthWrong.length, token.length);
    assert.equal(auth.verifyToken(sameLengthWrong), false);
    assert.equal(auth.verifyToken(`${token}extra`), false);
    assert.equal(auth.verifyToken(token.slice(1)), false);
    assert.equal(auth.verifyToken(""), false);
  });

  test("verifyToken returns false (never throws) for non-string input", async () => {
    const { auth } = await freshAuth();
    auth.ensureToken();
    for (const bad of [undefined, null, 42, true, {}, [], Buffer.from("x")]) {
      assert.equal(auth.verifyToken(bad), false, `verifyToken(${String(bad)}) must be false`);
    }
  });

  test("rotateToken() replaces the token and invalidates the old one", async () => {
    const { auth, dir } = await freshAuth();
    const oldToken = auth.ensureToken() ?? auth.currentToken();
    assert.equal(auth.verifyToken(oldToken), true);
    const returned = auth.rotateToken();
    const current = auth.currentToken();
    assertConsistentReturn(returned, current);
    assert.notEqual(current, oldToken);
    assertUsableFutureToken(current, dir);
    assert.equal(auth.verifyToken(oldToken), false, "rotated-away token must not verify");
    assert.equal(auth.verifyToken(current), true);
  });

  test("revokeToken() clears the active token (tombstone); only rotateToken() recovers", async () => {
    const { auth, dir } = await freshAuth();
    const oldToken = auth.ensureToken() ?? auth.currentToken();
    assert.equal(auth.verifyToken(oldToken), true);
    auth.revokeToken();
    assert.equal(auth.currentToken(), undefined);
    assert.equal(auth.verifyToken(oldToken), false);
    if (fs.existsSync(tokenFile(dir))) {
      assert.notEqual(
        readTokenFile(dir).token,
        oldToken,
        "revoked token must not remain persisted",
      );
    }
    // Fail-closed: a restart/ensure must not resurrect a revoked token.
    assert.throws(() => auth.ensureToken(), /expired, revoked or unsafe/i);
    auth.rotateToken();
    const fresh = auth.currentToken();
    assert.notEqual(fresh, oldToken);
    assertUsableFutureToken(fresh, dir);
    assert.equal(auth.verifyToken(fresh), true);
    assert.equal(auth.verifyToken(oldToken), false);
  });

  test("revokeToken() with no token present is a no-op, not an error", async () => {
    const { auth } = await freshAuth();
    assert.doesNotThrow(() => auth.revokeToken());
    assert.equal(auth.currentToken(), undefined);
  });

  test("two isolated installs mint different tokens", async () => {
    const a = await freshAuth();
    const tokenA = a.auth.ensureToken() ?? a.auth.currentToken();
    const b = await freshAuth();
    const tokenB = b.auth.ensureToken() ?? b.auth.currentToken();
    assert.notEqual(tokenA, tokenB);
  });
});

describe("auth corrupt / expired persisted state", () => {
  test("an expired persisted token is not current; ensureToken() fails closed, rotateToken() recovers", async () => {
    const expiredToken = "e".repeat(64);
    const { auth, dir } = await freshAuth({
      token: expiredToken,
      expiresAt: Date.now() - 60_000,
    });
    assert.equal(auth.currentToken(), undefined, "expired token must not be reported current");
    assert.equal(auth.verifyToken(expiredToken), false);
    assert.throws(() => auth.ensureToken(), /expired, revoked or unsafe/i);
    auth.rotateToken();
    const minted = auth.currentToken();
    assert.notEqual(minted, expiredToken);
    assertUsableFutureToken(minted, dir);
    assert.equal(auth.verifyToken(minted), true);
    assert.equal(auth.verifyToken(expiredToken), false);
  });

  test("malformed JSON in token.json: currentToken() is undefined, ensureToken() fails closed, rotate repairs", async () => {
    const { auth, dir } = await freshAuth("{not json");
    let current;
    assert.doesNotThrow(() => {
      current = auth.currentToken();
    });
    assert.equal(current, undefined);
    assert.throws(() => auth.ensureToken(), /expired, revoked or unsafe/i);
    auth.rotateToken();
    assertUsableFutureToken(auth.currentToken(), dir);
  });

  test("loose token-file permissions: POSIX rejection, Windows lifecycle", async () => {
    const token = "q".repeat(64);
    const { auth, dir } = await freshAuth({
      token,
      expiresAt: Date.now() + 60_000,
    });
    fs.chmodSync(tokenFile(dir), 0o644);
    if (process.platform !== "win32") {
      assert.equal(
        auth.currentToken(),
        undefined,
        "group/world-readable token file must not be trusted",
      );
      assert.equal(auth.verifyToken(token), false);
    } else {
      // Windows: chmod only toggles the read-only bit and stat.mode carries
      // no POSIX 0o077 semantics (ACLs govern access), so dist/auth.js
      // deliberately skips the mode check on win32. Assert that contract
      // instead of skipping the test: the valid token stays usable, and
      // rotation still replaces it and invalidates the old one.
      assert.equal(fs.statSync(tokenFile(dir)).isFile(), true);
      assert.equal(auth.currentToken(), token);
      assert.equal(auth.verifyToken(token), true);
      auth.rotateToken();
      const fresh = auth.currentToken();
      assert.notEqual(fresh, token);
      assertUsableFutureToken(fresh, dir);
      assert.equal(auth.verifyToken(fresh), true);
      assert.equal(auth.verifyToken(token), false);
    }
  });

  test("wrong-typed persisted fields are treated as no usable token", async () => {
    const future = Date.now() + 60_000;
    const seeds = [
      { token: 12345, expiresAt: future },
      { token: "v".repeat(64), expiresAt: String(future) },
      { token: "v".repeat(64), expiresAt: new Date(future).toISOString() },
      { expiresAt: future },
      { token: "v".repeat(64) },
      { token: "", expiresAt: future },
    ];
    for (const seed of seeds) {
      const { auth, dir } = await freshAuth(seed);
      assert.equal(
        auth.currentToken(),
        undefined,
        `seed ${JSON.stringify(seed)} must not yield a current token`,
      );
      assert.throws(() => auth.ensureToken(), /expired, revoked or unsafe/i);
      auth.rotateToken();
      assertUsableFutureToken(auth.currentToken(), dir);
    }
  });

  test("a valid unexpired persisted token is honoured by the store", async () => {
    const token = "p".repeat(64);
    const expiresAt = Date.now() + 60_000;
    const { auth } = await freshAuth({ token, expiresAt });
    assert.equal(auth.currentToken(), token);
    assert.equal(auth.verifyToken(token), true);
    assert.equal(auth.ensureToken() ?? auth.currentToken(), token);
  });
});
