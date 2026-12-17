import { createConnection } from "node:net";

export type PowerOp = "status" | "arm" | "suspend" | "poweroff" | "cancel";

export type HelperReply = ({ ok: true } & Record<string, unknown>) | { ok: false; error: string };

export const POWER_UNAVAILABLE =
  "Power helper unavailable. Install it with: sudo scripts/install-power-helper.sh";

const STAMP = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function stamp(epoch: number): string {
  const parts: Record<string, string> = {};
  for (const part of STAMP.formatToParts(new Date(epoch * 1000))) parts[part.type] = part.value;
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} IST`;
}

function delta(epoch: number, nowMs: number): string {
  const minutes = Math.max(0, Math.round((epoch * 1000 - nowMs) / 60000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `in ${hours}h ${minutes % 60}m` : `in ${minutes}m`;
}

export function describeWake(epoch: number, nowMs: number): string {
  return `${stamp(epoch)} (${delta(epoch, nowMs)})`;
}

/** One request over the helper socket. Transport failures never throw. */
export async function callPowerHelper(
  socketPath: string,
  op: PowerOp,
  epoch?: number,
  timeoutMs = 3000,
): Promise<HelperReply> {
  return await new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const finish = (reply: HelperReply) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reply);
    };
    const socket = createConnection({ path: socketPath });
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: "unavailable" }));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ v: 1, op, ...(epoch === undefined ? {} : { epoch }) })}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      if (buffer.length > 2048) finish({ ok: false, error: "failed" });
      else if (buffer.includes("\n")) {
        try {
          const parsed: unknown = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
          if (parsed && typeof parsed === "object" && "ok" in parsed) finish(parsed as HelperReply);
          else finish({ ok: false, error: "failed" });
        } catch {
          finish({ ok: false, error: "failed" });
        }
      }
    });
    socket.on("end", () => finish({ ok: false, error: "failed" }));
    socket.on("error", () => finish({ ok: false, error: "unavailable" }));
  });
}

export function formatArmed(reply: HelperReply, nowMs: number): string {
  if (!reply.ok || typeof reply.wake_epoch !== "number")
    return `Could not arm the wake alarm (${reply.ok ? "failed" : reply.error}). Nothing was scheduled.`;
  return `Wake armed for ${describeWake(reply.wake_epoch, nowMs)}`;
}

export function formatStatus(reply: HelperReply, nowMs: number): string {
  if (!reply.ok) return POWER_UNAVAILABLE;
  const lines: string[] = [];
  const ac = reply.ac_online;
  const battery = reply.battery_percent;
  const source = ac === true ? "on AC" : ac === false ? "on battery" : "power source unknown";
  lines.push(battery === null ? `Power: ${source}` : `Power: ${source} ${battery}%`);
  const uptime = typeof reply.uptime_s === "number" ? reply.uptime_s : 0;
  const days = Math.floor(uptime / 86400);
  const hours = Math.floor((uptime % 86400) / 3600);
  const minutes = Math.floor((uptime % 3600) / 60);
  lines.push(
    `Up: ${days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`}`,
  );
  lines.push(`Local time: ${stamp(Math.floor(nowMs / 1000))}`);
  if (reply.wake_consumed === true) lines.push("Wake alarm: last alarm already used");
  else if (typeof reply.wake_epoch === "number")
    lines.push(`Wake alarm: ${describeWake(reply.wake_epoch, nowMs)}`);
  else lines.push("Wake alarm: none");
  if (reply.pending === "suspend") lines.push("Suspend pending");
  if (reply.pending === "poweroff") lines.push("Poweroff pending");
  return lines.join("\n");
}
