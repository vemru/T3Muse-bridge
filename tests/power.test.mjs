// Offline tests for dist/power.js: unix-socket client against a throwaway
// socket, friendly formatting, and the unavailable path. No RTC, no root.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const mod = await import(
  pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "power.js"))
    .href
);
const { callPowerHelper, describeWake, formatStatus, formatArmed, POWER_UNAVAILABLE } = mod;

let tmp;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-power-test-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function testEndpoint(name) {
  if (process.platform === "win32") return path.join("\\\\.\\pipe\\", path.basename(tmp) + name);
  return path.join(tmp, name);
}

const nowMs = new Date("2026-12-16T09:00:00+05:30").getTime();
const wakeEpoch = Math.floor(new Date("2026-12-17T07:00:00+05:30").getTime() / 1000);

test("callPowerHelper sends one newline-delimited request and parses the reply", async () => {
  const socketPath = testEndpoint("p.sock");
  const seen = [];
  const server = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      seen.push(chunk.toString());
      socket.end('{"ok":true,"wake_epoch":1765935600}\n');
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const reply = await callPowerHelper(socketPath, "arm", 1765935600);
  assert.deepEqual(reply, { ok: true, wake_epoch: 1765935600 });
  assert.equal(seen[0], '{"v":1,"op":"arm","epoch":1765935600}\n');
  await new Promise((resolve) => server.close(resolve));
});

test("callPowerHelper resolves to unavailable when the socket is missing", async () => {
  const reply = await callPowerHelper(testEndpoint("absent.sock"), "status");
  assert.deepEqual(reply, { ok: false, error: "unavailable" });
});

test("callPowerHelper gives up on a silent socket", async () => {
  const socketPath = testEndpoint("silent.sock");
  const open = new Set();
  const server = net.createServer((socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  const started = Date.now();
  const reply = await callPowerHelper(socketPath, "status", undefined, 150);
  assert.deepEqual(reply, { ok: false, error: "unavailable" });
  assert.ok(Date.now() - started < 2000);
  for (const socket of open) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
});

test("describeWake prints local time and a human delta", () => {
  assert.equal(describeWake(wakeEpoch, nowMs), "Thu 17 Dec 2026, 07:00 IST (in 22h 0m)");
});

test("formatStatus names a consumed alarm and a pending action", () => {
  const text = formatStatus(
    {
      ok: true,
      now: Math.floor(nowMs / 1000),
      uptime_s: 3600,
      wake_epoch: null,
      wake_consumed: true,
      pending: "suspend",
      ac_online: false,
      battery_percent: 78,
    },
    nowMs,
  );
  assert.match(text, /battery 78%/);
  assert.match(text, /last alarm already used/);
  assert.match(text, /Suspend pending/);
});

test("formatStatus shows a live alarm and AC", () => {
  const text = formatStatus(
    {
      ok: true,
      now: Math.floor(nowMs / 1000),
      uptime_s: 3600,
      wake_epoch: wakeEpoch,
      wake_consumed: false,
      pending: null,
      ac_online: true,
      battery_percent: null,
    },
    nowMs,
  );
  assert.match(text, /on AC/);
  assert.match(text, /Thu 17 Dec 2026, 07:00 IST/);
  assert.doesNotMatch(text, /pending/);
});

test("formatArmed reports success and failure without leaking input", () => {
  assert.equal(
    formatArmed({ ok: true, wake_epoch: wakeEpoch }, nowMs),
    "Wake armed for Thu 17 Dec 2026, 07:00 IST (in 22h 0m)",
  );
  assert.equal(
    formatArmed({ ok: false, error: "rtc_failed" }, nowMs),
    "Could not arm the wake alarm (rtc_failed). Nothing was scheduled.",
  );
  assert.match(POWER_UNAVAILABLE, /install-power-helper\.sh/);
});
