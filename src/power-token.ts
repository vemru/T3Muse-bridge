import { randomBytes } from "node:crypto";

/** A fresh power key. Printed once; never written to disk. */
export function generatePowerToken(): string {
  return randomBytes(32).toString("base64url");
}
