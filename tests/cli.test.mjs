import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("CLI startup, port collision, live key replacement, revoke and bounded shutdown", {
  timeout: 60000,
}, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "bridge-cli-"));
  const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const env = {
    ...process.env,
    PORT: String(port),
    XDG_STATE_HOME: cwd,
    MAX_SESSION_MS: "45000",
    IDLE_TIMEOUT_MS: "40000",
  };
  for (const key of [
    "BRIDGE_AUTH_TOKEN",
    "BRIDGE_HEADER_NAME",
    "TOKEN_TTL_DAYS",
    "ALLOWED_DOMAINS",
  ])
    delete env[key];
  const readKey = () => JSON.parse(readFileSync(join(cwd, ".local", "token.json"), "utf8")).token;
  const cli = (args, overrides = {}) =>
    spawnSync(process.execPath, [entry, ...args], {
      cwd,
      env: { ...env, ...overrides },
      encoding: "utf8",
      timeout: 15000,
    });
  const server = spawn(process.execPath, [entry], { cwd, env });
  const exit = once(server, "exit");
  let logs = "";
  server.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await exit;
    rmSync(cwd, { recursive: true, force: true });
  });
  const first = await Promise.race([once(server.stdout, "data"), exit.then(() => [])]);
  assert.equal(String(first[0]).trim(), "Listening on loopback");
  const key = readKey();
  const status = async (value) =>
    (
      await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { "x-bridge-key": value },
        signal: AbortSignal.timeout(3000),
      })
    ).status;
  assert.equal(await status(key), 200);
  const other = cli([]);
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Port in use/);
  const rotation = cli(["rotate"]);
  assert.equal(rotation.status, 0);
  const next = readKey();
  assert.equal(await status(key), 401);
  assert.equal(await status(next), 200);
  const revoke = cli(["revoke"]);
  assert.equal(revoke.status, 0);
  assert.equal(await status(next), 401);
  assert.equal(cli([]).status, 1);
  const bad = cli([], { PORT: "invalid" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Invalid configuration: PORT/);
  for (const value of [key, next])
    assert.ok(
      ![logs, other.stderr, rotation.stdout, revoke.stdout, bad.stderr].join("").includes(value),
    );
  server.kill("SIGTERM");
  const [code] = await exit;
  if (process.platform !== "win32") assert.equal(code, 0);
});
