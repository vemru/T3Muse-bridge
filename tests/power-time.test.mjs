// Offline regression tests for dist/power-time.js: local wall-clock wake times
// (HH:MM and YYYY-MM-DDTHH:MM), next-occurrence rollover, and the 2 minute to
// 14 day bounds. No RTC, no root.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.TZ = "Asia/Kolkata";
const mod = await import(
  pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "power-time.js"),
  ).href
);
const { resolveWakeEpoch } = mod;
// 2026-12-16 09:00:00 IST
const now = new Date("2026-12-16T09:00:00+05:30").getTime();
const at = (iso) => Math.floor(new Date(iso).getTime() / 1000);

test("HH:MM later today stays today", () => {
  assert.deepEqual(resolveWakeEpoch("21:30", now), {
    ok: true,
    epoch: at("2026-12-16T21:30:00+05:30"),
  });
});

test("HH:MM inside the 2 minute lead is refused", () => {
  assert.deepEqual(resolveWakeEpoch("09:01", now), { ok: false, code: "too_soon" });
});

test("HH:MM already passed rolls to tomorrow", () => {
  assert.deepEqual(resolveWakeEpoch("07:00", now), {
    ok: true,
    epoch: at("2026-12-17T07:00:00+05:30"),
  });
});

test("a time exactly now rolls to tomorrow", () => {
  assert.deepEqual(resolveWakeEpoch("09:00", now), {
    ok: true,
    epoch: at("2026-12-17T09:00:00+05:30"),
  });
});

test("absolute local datetime is accepted", () => {
  assert.deepEqual(resolveWakeEpoch("2026-12-17T07:00", now), {
    ok: true,
    epoch: at("2026-12-17T07:00:00+05:30"),
  });
});

test("absolute datetime in the past is refused", () => {
  assert.deepEqual(resolveWakeEpoch("2026-12-15T07:00", now), { ok: false, code: "past" });
});

test("malformed input is refused, never defaulted", () => {
  for (const bad of ["7", "25:00", "07:60", "07:00 ", "tomorrow", "2026-12-17", ""]) {
    assert.deepEqual(resolveWakeEpoch(bad, now), { ok: false, code: "format" }, bad);
  }
});

test("impossible calendar dates are refused", () => {
  assert.deepEqual(resolveWakeEpoch("2027-02-30T07:00", now), { ok: false, code: "format" });
});

test("the 14 day ceiling is enforced", () => {
  assert.deepEqual(resolveWakeEpoch("2027-01-05T07:00", now), { ok: false, code: "too_far" });
  assert.equal(resolveWakeEpoch("2026-12-30T07:00", now).ok, true);
});
