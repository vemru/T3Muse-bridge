import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { auditStateDirectory, RequestAuditFile } from "./audit-file.js";

export type RequestAudit = {
  timestamp: string;
  duration_ms: number;
  status: number;
  decision: "allow" | "deny";
  reason: string;
  tool: string | null;
  target_hostname: string | null;
  peer_ip: string | null;
  bridge_key_fingerprint: string | null;
  power_key_fingerprint: string | null;
};

export function fingerprint(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

// Only the fixed fields assembled by the HTTP middleware reach either sink.
export function createRequestAudit() {
  let file: RequestAuditFile | undefined;
  const unavailable = () => console.error('{"event":"audit_file_unavailable"}');
  // POSIX modes cannot enforce an owner-only Windows ACL.
  if (process.platform !== "win32") {
    try {
      file = new RequestAuditFile({ directory: auditStateDirectory() });
    } catch {
      unavailable();
    }
  }
  return (record: RequestAudit) => {
    const line = JSON.stringify({ event: "request", ...record });
    console.error(line);
    try {
      file?.append(`${line}\n`);
    } catch {
      file = undefined;
      unavailable();
    }
  };
}

// A tool must explicitly succeed. SDK validation failures never enter its handler.
export const toolAudit = new AsyncLocalStorage<{
  reason: "invalid_tool_call" | "accepted" | "tool_error" | "url_policy";
}>();

export function logShutdown() {
  console.error(
    JSON.stringify({ time: new Date().toISOString(), action: "shutdown", status: 200 }),
  );
}
