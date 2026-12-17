// biome-ignore-all lint/suspicious/noControlCharactersInRegex: explicitly remove terminal and Unicode controls from hostile input.
import * as net from "node:net";
import { CONFIG } from "./config.js";

const MAX_URL_LENGTH = 8192;
const MAX_SANITIZED_CHARS = 8000;
const UNTRUSTED_START = "[UNTRUSTED_PAGE_CONTENT]";
const UNTRUSTED_END = "[/UNTRUSTED_PAGE_CONTENT]";
const TRUNCATED_MARK = "[TRUNCATED]";

// Validate path segments before URL normalisation can discard dot segments.
export function validateTargetUrl(raw: string): { ok: boolean; url?: URL; reason?: string } {
  const blocked = { ok: false, reason: "Expected an allowlisted public HTTPS URL" };
  if (
    typeof raw !== "string" ||
    raw.length > MAX_URL_LENGTH ||
    !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(raw) ||
    /[\s\p{Cc}\\]/u.test(raw)
  )
    return blocked;
  try {
    const url = new URL(raw);
    if (net.isIP(url.hostname) || !CONFIG.ALLOWED_DOMAINS.includes(url.hostname)) return blocked;
    const path = raw.split(/[?#]/, 1)[0].split("/").slice(3);
    for (const segment of path) {
      const decoded = decodeURIComponent(segment);
      if (decoded === "." || decoded === ".." || /[/\\\p{Cc}]|%[a-f0-9]{2}/iu.test(decoded))
        return blocked;
    }
    url.hash = "";
    return { ok: true, url };
  } catch {
    return blocked;
  }
}
function redactSecrets(text: string): string {
  let out = text;
  // Credentials embedded in URLs.
  out = out.replace(/\b(https?:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[REDACTED]@");
  // Authorization schemes.
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  // key=value / key: value secrets (quoted or bare values).
  out = out.replace(
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token|session[_-]?id|cookie)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1$2[REDACTED]",
  );
  // JWT-shaped tokens.
  out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_TOKEN]");
  // Email addresses.
  out = out.replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");
  // Avoid exposing long opaque keys, including unlabelled credentials.
  return out.replace(/[A-Za-z0-9_+/-]{40,}={0,2}/g, "[REDACTED]");
}

export function sanitizeText(text: string): string {
  let out = typeof text === "string" ? text.slice(0, 16000).normalize("NFC") : "";

  out = out.replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "");
  out = out.replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, "");
  out = out.replace(/\u001B[@-Z\\-_]/g, "");

  out = out.replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g,
    "",
  );

  out = out.replace(/\[(?:\/?)UNTRUSTED[^\]\n]*\]/gi, "[MARKER_REMOVED]");

  out = redactSecrets(out);

  out = out
    .replace(/\r\n|\r/g, "\n")
    .replace(/[ \t\f\v\u00A0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const prefix = `${UNTRUSTED_START}\n`;
  const suffix = `\n${UNTRUSTED_END}`;
  const budget = MAX_SANITIZED_CHARS - prefix.length - suffix.length;
  let body = out;
  if (body.length > budget || (typeof text === "string" && text.length > 16000)) {
    body = body.slice(0, Math.max(0, budget - TRUNCATED_MARK.length)) + TRUNCATED_MARK;
  }
  return `${prefix}${body}${suffix}`;
}
