import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const WAKE_PATH = "/sys/class/rtc/rtc0/wakealarm";
const UPTIME_PATH = "/proc/uptime";
const SUPPLY_PATH = "/sys/class/power_supply";
const PENDING_PATH = "/run/muse-power/pending.json";
const DEFAULT_SOCKET = "/run/muse-power/control.sock";
const RTCWAKE = "/usr/bin/rtcwake";
const SYSTEMCTL = "/usr/bin/systemctl";
const SYSTEMD_RUN = "/usr/bin/systemd-run";
const UNIT = "muse-power-pending";
const REMOVE = "/usr/bin/rm";
const DELAY_S = 8;
const MIN_LEAD_S = 120;
const MAX_LEAD_S = 1209600;
const MAX_REQUEST = 512;

export type HelperReply = ({ ok: true } & Record<string, unknown>) | { ok: false; error: string };

export type RunResult = { code: number; stdout: string; stderr: string };

export type HelperDeps = {
  now: () => number;
  readText: (path: string) => string | null;
  readDir: (path: string) => string[];
  writeText: (path: string, value: string) => void;
  run: (file: string, args: string[]) => Promise<RunResult>;
};

const OPS = new Set(["status", "arm", "suspend", "poweroff", "cancel"]);

function pendingKind(deps: HelperDeps): "suspend" | "poweroff" | null {
  const raw = deps.readText(PENDING_PATH);
  if (!raw?.trim()) return null;
  try {
    const kind = JSON.parse(raw)?.kind;
    return kind === "suspend" || kind === "poweroff" ? kind : null;
  } catch {
    return null;
  }
}

// The RTC may run in local time (/etc/adjtime says LOCAL), in which case the
// kernel reports wakealarm as local-wall-clock-as-epoch, shifted by the zone.
function rtcShift(deps: HelperDeps): number {
  const adjtime = deps.readText("/etc/adjtime")?.trim().split("\n");
  if (adjtime?.[2]?.trim() !== "LOCAL") return 0;
  return -new Date(deps.now()).getTimezoneOffset() * 60;
}

function readWake(deps: HelperDeps): number | null {
  const raw = deps.readText(WAKE_PATH)?.trim();
  if (!raw) return null;
  const epoch = Number.parseInt(raw, 10);
  return Number.isInteger(epoch) && epoch > 0 ? epoch : null;
}

function powerState(deps: HelperDeps): { ac: boolean | null; battery: number | null } {
  const entries = deps.readDir(SUPPLY_PATH);
  if (entries.length === 0) return { ac: null, battery: null };
  let ac: boolean | null = null;
  const capacities: number[] = [];
  for (const name of entries) {
    if (name.startsWith("BAT")) {
      const value = Number.parseInt(deps.readText(`${SUPPLY_PATH}/${name}/capacity`) ?? "", 10);
      if (Number.isInteger(value)) capacities.push(value);
    } else if (name.startsWith("A")) {
      const online = deps.readText(`${SUPPLY_PATH}/${name}/online`)?.trim();
      if (online === "1") ac = true;
      else if (online === "0") ac = ac === true;
    }
  }
  const battery =
    capacities.length === 0
      ? null
      : Math.round(capacities.reduce((a, b) => a + b, 0) / capacities.length);
  return { ac, battery };
}

async function arm(deps: HelperDeps, epoch: number): Promise<HelperReply> {
  const result = await deps.run(RTCWAKE, ["-m", "no", "-t", String(epoch)]);
  if (result.code !== 0) return { ok: false, error: "rtc_failed" };
  const readback = readWake(deps);
  if (readback !== epoch && readback !== epoch + rtcShift(deps))
    return { ok: false, error: "rtc_failed" };
  return { ok: true, wake_epoch: epoch };
}

async function schedule(deps: HelperDeps, op: "suspend" | "poweroff", epoch?: number) {
  if (pendingKind(deps)) return { ok: false as const, error: "already_pending" };
  if (epoch !== undefined) {
    const armed = await arm(deps, epoch);
    if (!armed.ok) return armed;
  } else if (op === "poweroff" && readWake(deps) !== null) {
    // POWEROFF-NOWAKE promises no wake alarm, so clear any previously armed one.
    deps.writeText(WAKE_PATH, "0");
  }
  const target =
    op === "suspend" ? [RTCWAKE, "-m", "mem", "-t", String(epoch)] : [SYSTEMCTL, "poweroff"];
  const result = await deps.run(SYSTEMD_RUN, [
    `--on-active=${DELAY_S}`,
    `--unit=${UNIT}`,
    "--collect",
    // The unit finishes after resume or shutdown; drop the marker then so the
    // next call is not stuck on already_pending for the rest of the boot.
    `--property=ExecStopPost=${REMOVE} -f ${PENDING_PATH}`,
    ...target,
  ]);
  if (result.code !== 0) return { ok: false as const, error: "failed" };
  deps.writeText(PENDING_PATH, JSON.stringify({ kind: op }));
  return { ok: true as const, wake_epoch: epoch ?? null, fires_in_s: DELAY_S };
}

// The timer being active is the normal "waiting" state and is exactly what
// cancel exists to stop. Only a service that already runs the action is late.
const LIVE_SERVICE_STATES = new Set(["active", "activating", "reloading"]);

async function probeService(deps: HelperDeps): Promise<"live" | "idle" | "uncertain"> {
  const state = await deps.run(SYSTEMCTL, ["is-active", `${UNIT}.service`]);
  const value = state.stdout.trim();
  if (LIVE_SERVICE_STATES.has(value)) return "live";
  if (state.code === 3 && (value === "inactive" || value === "failed")) return "idle";
  if (state.code === 4 && (value === "inactive" || value === "unknown")) return "idle";
  return "uncertain";
}

async function stopUnit(deps: HelperDeps, unit: string): Promise<"ok" | "absent" | "failed"> {
  const result = await deps.run(SYSTEMCTL, ["stop", unit]);
  if (result.code === 0) return "ok";
  return result.code === 5 && result.stderr.includes(`Unit ${unit} not loaded`)
    ? "absent"
    : "failed";
}

async function cancel(deps: HelperDeps) {
  const initial = await probeService(deps);
  if (initial === "live") return { ok: false as const, error: "too_late" };
  if (initial === "uncertain") return { ok: false as const, error: "failed" };

  // Stop the waiting timer first: the probe above can go stale while the timer
  // fires, so the service must be checked again after the timer is gone.
  if ((await stopUnit(deps, `${UNIT}.timer`)) === "failed")
    return { ok: false as const, error: "failed" };

  const current = await probeService(deps);
  if (current === "live") return { ok: false as const, error: "too_late" };
  if (current === "uncertain") return { ok: false as const, error: "failed" };

  // The service is idle, so stopping it cannot interrupt a suspend or poweroff.
  if ((await stopUnit(deps, `${UNIT}.service`)) === "failed")
    return { ok: false as const, error: "failed" };

  const wake = readWake(deps) !== null;
  const pending = pendingKind(deps) !== null;
  // util-linux 2.42 rejects -t 0; clearing the sysfs alarm is the supported way.
  if (wake) deps.writeText(WAKE_PATH, "0");
  deps.writeText(PENDING_PATH, "");
  return { ok: true as const, cleared: { wake, pending } };
}

function validateEpoch(value: unknown, deps: HelperDeps): HelperReply | number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    return { ok: false, error: "bad_epoch" };
  const now = Math.floor(deps.now() / 1000);
  if (value - now < MIN_LEAD_S) return { ok: false, error: "too_soon" };
  if (value - now > MAX_LEAD_S) return { ok: false, error: "too_far" };
  return value;
}

/** One request line in, one reply out. Never throws, never echoes input. */
export async function handleHelperRequest(raw: string, deps: HelperDeps): Promise<HelperReply> {
  try {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_REQUEST)
      return { ok: false, error: "bad_json" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "bad_json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return { ok: false, error: "bad_json" };
    const request = parsed as Record<string, unknown>;
    if (request.v !== 1) return { ok: false, error: "bad_json" };
    if (typeof request.op !== "string" || !OPS.has(request.op))
      return { ok: false, error: "bad_op" };
    if (!Object.keys(request).every((key) => key === "v" || key === "op" || key === "epoch"))
      return { ok: false, error: "bad_op" };

    const op = request.op;
    if (op === "status") {
      if (request.epoch !== undefined) return { ok: false, error: "bad_epoch" };
      const now = Math.floor(deps.now() / 1000);
      const raw = readWake(deps);
      const shift = rtcShift(deps);
      const wake = raw === null ? null : shift === 0 ? raw : raw - shift;
      const { ac, battery } = powerState(deps);
      return {
        ok: true,
        now,
        uptime_s: Math.floor(Number.parseFloat(deps.readText(UPTIME_PATH) ?? "0") || 0),
        wake_epoch: wake,
        wake_consumed: wake !== null && wake <= now,
        pending: pendingKind(deps),
        ac_online: ac,
        battery_percent: battery,
      };
    }

    if (op === "cancel") {
      if (request.epoch !== undefined) return { ok: false, error: "bad_epoch" };
      return await cancel(deps);
    }

    if (op === "poweroff" && request.epoch === undefined) return await schedule(deps, "poweroff");

    const epoch = validateEpoch(request.epoch, deps);
    if (typeof epoch !== "number") return epoch;
    if (op === "arm") return await arm(deps, epoch);
    return await schedule(deps, op === "suspend" ? "suspend" : "poweroff", epoch);
  } catch {
    return { ok: false, error: "failed" };
  }
}

function defaultDeps(): HelperDeps {
  return {
    now: () => Date.now(),
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    readDir: (path) => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
    writeText: (path, value) => writeFileSync(path, value),
    run: async (file, args) => {
      try {
        const { stdout, stderr } = await exec(file, args, { timeout: 5000 });
        return { code: 0, stdout, stderr };
      } catch (error) {
        const failure = error as { code?: number; stdout?: string; stderr?: string };
        return {
          code: typeof failure.code === "number" ? failure.code : 1,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? "",
        };
      }
    },
  };
}

function log(op: unknown, reply: HelperReply) {
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      action: "power_helper",
      op: typeof op === "string" && OPS.has(op) ? op : "unknown",
      ok: reply.ok,
      ...(reply.ok ? {} : { error: reply.error }),
    }),
  );
}

async function main() {
  process.umask(0o077);
  const socketPath = process.env.POWER_SOCKET_PATH ?? DEFAULT_SOCKET;
  const deps = defaultDeps();
  const dir = socketPath.slice(0, socketPath.lastIndexOf("/"));
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o750 });
  if (existsSync(socketPath)) unlinkSync(socketPath);
  const server = createServer((socket) => {
    socket.setTimeout(2000, () => socket.destroy());
    let buffer = "";
    let done = false;
    const answer = async (line: string) => {
      done = true;
      const reply = await handleHelperRequest(line, deps);
      let op: unknown;
      try {
        op = JSON.parse(line).op;
      } catch {
        op = undefined;
      }
      log(op, reply);
      socket.end(`${JSON.stringify(reply)}\n`);
    };
    socket.on("data", (chunk) => {
      if (done) return;
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline >= 0) void answer(buffer.slice(0, newline));
      else if (buffer.length > MAX_REQUEST) void answer("");
    });
    socket.on("error", () => socket.destroy());
  });
  server.listen(socketPath, () => chmodSync(socketPath, 0o660));
  process.once("SIGTERM", () => server.close(() => process.exit(0)));
  process.once("SIGINT", () => server.close(() => process.exit(0)));
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  void main();
