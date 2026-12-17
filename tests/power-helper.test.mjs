// Offline tests for dist/power-helper.js handleHelperRequest(): fixed ops only,
// strict epochs, injectable exec/read so no root, RTC or systemd is touched.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.TZ = "Asia/Kolkata";
const mod = await import(
  pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "power-helper.js"),
  ).href
);
const handle = mod.handleHelperRequest;
const nowMs = new Date("2026-12-16T09:00:00+05:30").getTime();
const now = Math.floor(nowMs / 1000);

function deps(overrides = {}) {
  const files = new Map([
    ["/sys/class/rtc/rtc0/wakealarm", "\n"],
    ["/proc/uptime", "3600.00 1.00\n"],
  ]);
  const calls = [];
  return {
    calls,
    files,
    now: () => nowMs,
    readText: (p) => (files.has(p) ? files.get(p) : null),
    readDir: () => [],
    writeText: (p, v) => files.set(p, v),
    run: async (file, args) => {
      calls.push([file, ...args]);
      if (args[0] === "is-active") return { code: 3, stdout: "inactive\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    ...overrides,
  };
}

test("rejects malformed JSON and unknown ops", async () => {
  const d = deps();
  assert.deepEqual(await handle("{", d), { ok: false, error: "bad_json" });
  assert.deepEqual(await handle('{"v":1,"op":"shell","cmd":"rm -rf /"}', d), {
    ok: false,
    error: "bad_op",
  });
  assert.deepEqual(await handle('{"v":2,"op":"status"}', d), { ok: false, error: "bad_json" });
  assert.deepEqual(await handle("[]", d), { ok: false, error: "bad_json" });
  assert.equal(d.calls.length, 0);
});

test("rejects extra keys and oversized payloads", async () => {
  const d = deps();
  assert.deepEqual(await handle('{"v":1,"op":"status","path":"/etc/shadow"}', d), {
    ok: false,
    error: "bad_op",
  });
  assert.deepEqual(await handle("x".repeat(600), d), { ok: false, error: "bad_json" });
});

test("rejects non-integer, too-soon and too-far epochs", async () => {
  const d = deps();
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch: now + 60.5 }), d), {
    ok: false,
    error: "bad_epoch",
  });
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch: now + 60 }), d), {
    ok: false,
    error: "too_soon",
  });
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch: now + 15 * 86400 }), d), {
    ok: false,
    error: "too_far",
  });
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm" }), d), {
    ok: false,
    error: "bad_epoch",
  });
  assert.equal(d.calls.length, 0);
});

test("arm writes the alarm and reads it back", async () => {
  const d = deps();
  const epoch = now + 3600;
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    d.files.set("/sys/class/rtc/rtc0/wakealarm", `${epoch}\n`);
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch }), d), {
    ok: true,
    wake_epoch: epoch,
  });
  assert.deepEqual(d.calls[0], ["/usr/bin/rtcwake", "-m", "no", "-t", String(epoch)]);
});

test("arm fails when the readback does not match", async () => {
  const d = deps();
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch: now + 3600 }), d), {
    ok: false,
    error: "rtc_failed",
  });
});

test("suspend and poweroff schedule a delayed transient unit", async () => {
  const epoch = now + 3600;
  for (const op of ["suspend", "poweroff"]) {
    const d = deps();
    d.run = async (file, args) => {
      d.calls.push([file, ...args]);
      if (file === "/usr/bin/rtcwake") d.files.set("/sys/class/rtc/rtc0/wakealarm", `${epoch}\n`);
      return { code: 0, stdout: "", stderr: "" };
    };
    const reply = await handle(JSON.stringify({ v: 1, op, epoch }), d);
    assert.equal(reply.ok, true, `${op} must succeed`);
    assert.equal(reply.fires_in_s, 8);
    const scheduled = d.calls.find(([file]) => file === "/usr/bin/systemd-run");
    assert.ok(scheduled, `${op} must schedule a transient unit`);
    assert.ok(scheduled.includes("--on-active=8"));
    assert.ok(scheduled.includes("--unit=muse-power-pending"));
    assert.ok(
      scheduled.some((arg) => arg.startsWith("--property=ExecStopPost=/usr/bin/rm -f ")),
      `${op} must clear its pending marker when the unit ends`,
    );
    assert.equal(d.files.get("/run/muse-power/pending.json"), `{"kind":"${op}"}`);
  }
});

test("poweroff without a wake time schedules but never arms", async () => {
  const d = deps();
  const reply = await handle('{"v":1,"op":"poweroff"}', d);
  assert.equal(reply.ok, true);
  assert.equal(reply.wake_epoch, null);
  assert.equal(
    d.calls.some(([file]) => file === "/usr/bin/rtcwake"),
    false,
  );
  assert.ok(
    d.calls.some(([file, ...args]) => file === "/usr/bin/systemd-run" && args.includes("poweroff")),
  );
});

test("poweroff without a wake time clears a previously armed alarm", async () => {
  const d = deps();
  const stale = now + 3600;
  d.files.set("/sys/class/rtc/rtc0/wakealarm", `${stale}\n`);
  const reply = await handle('{"v":1,"op":"poweroff"}', d);
  assert.equal(reply.ok, true);
  assert.equal(reply.wake_epoch, null);
  assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), "0");
});

test("a second suspend while one is pending is refused", async () => {
  const d = deps();
  d.readText = (p) =>
    p === "/run/muse-power/pending.json"
      ? '{"kind":"suspend"}'
      : p === "/proc/uptime"
        ? "3600.00 1.00\n"
        : null;
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "suspend", epoch: now + 3600 }), d), {
    ok: false,
    error: "already_pending",
  });
});

test("cancel clears both timer and service and the alarm", async () => {
  const d = deps();
  d.files.set("/sys/class/rtc/rtc0/wakealarm", `${now + 3600}\n`);
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), {
    ok: true,
    cleared: { wake: true, pending: false },
  });
  assert.ok(d.calls.some((c) => c.includes("muse-power-pending.timer")));
  assert.ok(d.calls.some((c) => c.includes("muse-power-pending.service")));
});

test("cancel reports too_late once the unit is active", async () => {
  const d = deps();
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    return { code: 0, stdout: args.includes("is-active") ? "active" : "", stderr: "" };
  };
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "too_late" });
});

test("cancel with nothing scheduled succeeds and says so", async () => {
  const d = deps();
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), {
    ok: true,
    cleared: { wake: false, pending: false },
  });
});

test("cancel stops an active waiting timer when the service is not running", async () => {
  const d = deps();
  const alarm = `${now + 3600}\n`;
  d.files.set("/sys/class/rtc/rtc0/wakealarm", alarm);
  d.files.set("/run/muse-power/pending.json", '{"kind":"suspend"}');
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    // The timer is waiting (active); only the service is probed and it is idle.
    if (args[0] === "is-active")
      return {
        code: 3,
        stdout: args[1].endsWith(".service") ? "inactive\n" : "active\n",
        stderr: "",
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), {
    ok: true,
    cleared: { wake: true, pending: true },
  });
  assert.ok(d.calls.some((c) => c[1] === "stop" && c[2] === "muse-power-pending.timer"));
  assert.equal(
    d.calls.some((c) => c[1] === "is-active" && c[2] === "muse-power-pending.timer"),
    false,
    "the waiting timer must never block cancellation",
  );
  assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), "0");
  assert.equal(d.files.get("/run/muse-power/pending.json"), "");
});

test("cancel refuses to stop a running or activating service", async () => {
  for (const state of ["active", "activating"]) {
    const d = deps();
    const alarm = `${now + 3600}\n`;
    d.files.set("/sys/class/rtc/rtc0/wakealarm", alarm);
    d.files.set("/run/muse-power/pending.json", '{"kind":"suspend"}');
    d.run = async (file, args) => {
      d.calls.push([file, ...args]);
      return { code: 0, stdout: args[0] === "is-active" ? `${state}\n` : "", stderr: "" };
    };
    assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "too_late" });
    assert.equal(
      d.calls.some((c) => c[1] === "stop"),
      false,
      `${state} service must not be stopped`,
    );
    assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), alarm);
    assert.equal(d.files.get("/run/muse-power/pending.json"), '{"kind":"suspend"}');
  }
});

test("cancel leaves the alarm and marker when a stop fails", async () => {
  for (const failing of ["muse-power-pending.timer", "muse-power-pending.service"]) {
    const d = deps();
    const alarm = `${now + 3600}\n`;
    d.files.set("/sys/class/rtc/rtc0/wakealarm", alarm);
    d.files.set("/run/muse-power/pending.json", '{"kind":"suspend"}');
    d.run = async (file, args) => {
      d.calls.push([file, ...args]);
      if (args[0] === "is-active") return { code: 3, stdout: "inactive\n", stderr: "" };
      if (args[1] === failing)
        return { code: 1, stdout: "", stderr: `Failed to stop ${failing}: Access denied` };
      return { code: 0, stdout: "", stderr: "" };
    };
    assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "failed" });
    assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), alarm);
    assert.equal(d.files.get("/run/muse-power/pending.json"), '{"kind":"suspend"}');
  }
});

test("cancel rechecks the service after the timer stops to close the race", async () => {
  const d = deps();
  const alarm = `${now + 3600}\n`;
  d.files.set("/sys/class/rtc/rtc0/wakealarm", alarm);
  d.files.set("/run/muse-power/pending.json", '{"kind":"suspend"}');
  let probes = 0;
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    if (args[0] === "is-active") {
      probes += 1;
      return probes === 1
        ? { code: 3, stdout: "inactive\n", stderr: "" }
        : { code: 0, stdout: "activating\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "too_late" });
  assert.equal(
    d.calls.some((c) => c[1] === "stop" && c[2] === "muse-power-pending.service"),
    false,
    "the service that won the race must not be stopped",
  );
  assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), alarm);
  assert.equal(d.files.get("/run/muse-power/pending.json"), '{"kind":"suspend"}');
});

test("cancel refuses to clear state when the service probe is uncertain", async () => {
  for (const uncertainProbe of [1, 2]) {
    const d = deps();
    const alarm = `${now + 3600}\n`;
    d.files.set("/sys/class/rtc/rtc0/wakealarm", alarm);
    d.files.set("/run/muse-power/pending.json", '{"kind":"suspend"}');
    let probes = 0;
    d.run = async (file, args) => {
      d.calls.push([file, ...args]);
      if (args[0] === "is-active") {
        probes += 1;
        return probes === uncertainProbe
          ? { code: 0, stdout: "maintenance\n", stderr: "" }
          : { code: 3, stdout: "inactive\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "failed" });
    const stops = d.calls.filter((c) => c[1] === "stop");
    if (uncertainProbe === 1) assert.equal(stops.length, 0);
    else assert.deepEqual(stops, [["/usr/bin/systemctl", "stop", "muse-power-pending.timer"]]);
    assert.equal(
      d.calls.some((c) => c[1] === "stop" && c[2] === "muse-power-pending.service"),
      false,
    );
    assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), alarm);
    assert.equal(d.files.get("/run/muse-power/pending.json"), '{"kind":"suspend"}');
  }
});

test("cancel fails closed on empty or failed service probes", async () => {
  for (const [code, stdout] of [
    [1, ""],
    [0, ""],
    [1, "inactive"],
    [3, "deactivating"],
  ]) {
    const d = deps();
    d.run = async (_file, args) => {
      d.calls.push(args);
      return { code, stdout, stderr: "" };
    };
    assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), { ok: false, error: "failed" });
    assert.equal(d.calls.length, 1);
  }
});

test("cancel tolerates absent units and still clears state", async () => {
  const d = deps();
  d.files.set("/sys/class/rtc/rtc0/wakealarm", `${now + 3600}\n`);
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    if (args[0] === "is-active") return { code: 4, stdout: "inactive\n", stderr: "" };
    return {
      code: 5,
      stdout: "",
      stderr: `Failed to stop ${args[1]}: Unit ${args[1]} not loaded.`,
    };
  };
  assert.deepEqual(await handle('{"v":1,"op":"cancel"}', d), {
    ok: true,
    cleared: { wake: true, pending: false },
  });
  assert.equal(d.files.get("/sys/class/rtc/rtc0/wakealarm"), "0");
});

test("status reports a past alarm as consumed and a future one as live", async () => {
  const past = deps();
  past.files.set("/sys/class/rtc/rtc0/wakealarm", `${now - 600}\n`);
  assert.equal((await handle('{"v":1,"op":"status"}', past)).wake_consumed, true);

  const future = deps();
  future.files.set("/sys/class/rtc/rtc0/wakealarm", `${now + 3600}\n`);
  const reply = await handle('{"v":1,"op":"status"}', future);
  assert.equal(reply.wake_consumed, false);
  assert.equal(reply.wake_epoch, now + 3600);
  assert.equal(reply.uptime_s, 3600);
  assert.equal(reply.now, now);
});

test("status reads power supply entries", async () => {
  const d = deps();
  d.readDir = () => ["AC", "BAT0", "BAT1"];
  d.readText = (p) => {
    if (p === "/sys/class/power_supply/AC/online") return "1\n";
    if (p === "/sys/class/power_supply/BAT0/capacity") return "80\n";
    if (p === "/sys/class/power_supply/BAT1/capacity") return "60\n";
    if (p === "/sys/class/rtc/rtc0/wakealarm") return "\n";
    if (p === "/proc/uptime") return "3600.00 1.00\n";
    return null;
  };
  const reply = await handle('{"v":1,"op":"status"}', d);
  assert.equal(reply.ac_online, true);
  assert.equal(reply.battery_percent, 70);
});

test("any thrown error becomes a fixed failed code", async () => {
  const d = deps();
  d.run = async () => {
    throw new Error("boom /etc/secret");
  };
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch: now + 3600 }), d), {
    ok: false,
    error: "failed",
  });
});

test("a LOCAL-time RTC readback is accepted and reported as the real epoch", async () => {
  const shift = -new Date(nowMs).getTimezoneOffset() * 60;
  assert.equal(shift, 19800);
  const epoch = now + 3600;
  const d = deps();
  d.readText = (p) => {
    if (p === "/etc/adjtime") return "0.0 0 0.0\n0\nLOCAL\n";
    if (p === "/sys/class/rtc/rtc0/wakealarm") return `${d.files.get(p) ?? ""}`;
    if (p === "/proc/uptime") return "3600.00 1.00\n";
    return null;
  };
  d.run = async (file, args) => {
    d.calls.push([file, ...args]);
    if (file === "/usr/bin/rtcwake")
      d.files.set("/sys/class/rtc/rtc0/wakealarm", `${epoch + shift}\n`);
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.deepEqual(await handle(JSON.stringify({ v: 1, op: "arm", epoch }), d), {
    ok: true,
    wake_epoch: epoch,
  });

  const status = await handle('{"v":1,"op":"status"}', d);
  assert.equal(status.wake_epoch, epoch);
  assert.equal(status.wake_consumed, false);
});
