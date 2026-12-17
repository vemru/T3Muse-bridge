import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { z } from "zod";
import { CONFIG } from "./config.js";

const file = ".local/token.json";
const record = z
  .object({
    token: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
    expiresAt: z.number().int().positive(),
  })
  .strict();
function secureDirectory() {
  mkdirSync(".local", { recursive: true, mode: 0o700 });
  if (!lstatSync(".local").isDirectory()) throw new Error("Unsafe token directory");
  chmodSync(".local", 0o700);
}
function issue(token = randomBytes(32).toString("hex")) {
  return `${JSON.stringify({ token, expiresAt: Date.now() + CONFIG.TOKEN_TTL_DAYS * 86400000 })}\n`;
}
// A tombstone prevents restart or an old environment value undoing revocation.
function replace(data: string) {
  secureDirectory();
  const temp = `${file}.${randomBytes(12).toString("hex")}`;
  writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}
export function rotateToken() {
  replace(issue());
}
export function revokeToken() {
  replace('{"revoked":true}\n');
}
export function ensureToken() {
  secureDirectory();
  if (!existsSync(file))
    writeFileSync(file, issue(CONFIG.BRIDGE_AUTH_TOKEN), { mode: 0o600, flag: "wx" });
  if (!currentToken()) throw new Error("Token expired, revoked or unsafe. Run npm run rotate");
}
export function currentToken(): string | undefined {
  try {
    if (!lstatSync(".local").isDirectory()) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 || (process.platform !== "win32" && stat.mode & 0o077))
      return;
    const data = record.parse(JSON.parse(readFileSync(file, "utf8")));
    if (data.expiresAt > Date.now()) return data.token;
  } catch {
    return undefined;
  }
}
function digest(value: string) {
  return createHash("sha256").update(value).digest();
}
export function verifyToken(input: unknown) {
  const expected = currentToken();
  return (
    !!expected && typeof input === "string" && timingSafeEqual(digest(input), digest(expected))
  );
}

const POWER_MUTATIONS = new Set([
  "laptop_schedule_wake",
  "laptop_sleep",
  "laptop_poweroff",
  "laptop_cancel_wake",
]);

/** True only for a mutating power call carrying the configured power key. */
export function isPowerMutation(name: unknown): boolean {
  return typeof name === "string" && POWER_MUTATIONS.has(name);
}

export function verifyPowerKey(input: unknown) {
  const expected = CONFIG.POWER_TOKEN;
  return (
    !!expected && typeof input === "string" && timingSafeEqual(digest(input), digest(expected))
  );
}
