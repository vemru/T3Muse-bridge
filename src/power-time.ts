export const MIN_LEAD_S = 120;
export const MAX_LEAD_S = 1209600;

export type WakeResolution =
  { ok: true; epoch: number } | { ok: false; code: "format" | "past" | "too_soon" | "too_far" };

const SHORT = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FULL = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/;

/** Resolve a local wall-clock wake time to whole epoch seconds. */
export function resolveWakeEpoch(when: string, nowMs: number): WakeResolution {
  if (typeof when !== "string") return { ok: false, code: "format" };
  const full = FULL.exec(when);
  let epoch: number;
  if (full) {
    const [, y, mo, d, h, mi] = full;
    const year = Number(y);
    const month = Number(mo);
    const day = Number(d);
    const date = new Date(year, month - 1, day, Number(h), Number(mi), 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
      return { ok: false, code: "format" };
    epoch = date.getTime();
  } else {
    const short = SHORT.exec(when);
    if (!short) return { ok: false, code: "format" };
    const now = new Date(nowMs);
    const date = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      Number(short[1]),
      Number(short[2]),
      0,
      0,
    );
    if (date.getTime() <= nowMs) date.setDate(date.getDate() + 1);
    epoch = date.getTime();
  }
  if (epoch <= nowMs) return { ok: false, code: "past" };
  if (epoch - nowMs < MIN_LEAD_S * 1000) return { ok: false, code: "too_soon" };
  if (epoch - nowMs > MAX_LEAD_S * 1000) return { ok: false, code: "too_far" };
  return { ok: true, epoch: Math.floor(epoch / 1000) };
}
