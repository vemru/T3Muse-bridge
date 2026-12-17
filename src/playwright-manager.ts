import { lookup } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { TextDecoder } from "node:util";
import { type Browser, type BrowserContext, chromium } from "playwright";
import { sanitizeText, validateTargetUrl } from "./policy.js";

const FETCH_TIMEOUT_MS = 10_000;
const RENDER_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "muse-laptop-bridge/0.1.0";

/**
 * Typed, static failure for a page whose sanitized text contains no
 * readable content beyond the untrusted-content markers. The message is
 * fixed text: it never forwards upstream, page, or runtime error details.
 */
export class NoReadableTextError extends Error {
  constructor() {
    super("No readable text was found on the page. The page may require JavaScript.");
    this.name = "NoReadableTextError";
  }
}

/**
 * True when sanitized text has content beyond the wrapper markers and
 * other synthetic markers sanitizeText can emit on its own. Whitespace-
 * and control-only input sanitizes to an empty body, so it lands here.
 */
export function hasReadableText(sanitized: string): boolean {
  const body = sanitized
    .replace("[UNTRUSTED_PAGE_CONTENT]", "")
    .replace("[/UNTRUSTED_PAGE_CONTENT]", "")
    .replaceAll("[MARKER_REMOVED]", "")
    .replaceAll("[TRUNCATED]", "")
    .trim();
  return body.length > 0;
}

/**
 * True only for globally routable IPv4 addresses.
 * Rejects loopback, private space, link-local, CGNAT, documentation and
 * benchmarking ranges, the unspecified block, multicast, and reserved space.
 */
function isPublicIPv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4) return false;
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  const c = parts[2] ?? -1;
  const d = parts[3] ?? -1;
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 0) return false; // 0.0.0.0/8 "this" network
  if (a === 10) return false; // private 10.0.0.0/8
  if (a === 127) return false; // loopback 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false; // private 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 special-purpose
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false; // private 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast 224.0.0.0/4, reserved 240.0.0.0/4, broadcast
  return true;
}

/**
 * Resolves the hostname once and returns a pinned public IPv4 address.
 * Every returned A record must be public; a single non-public record
 * refuses the whole resolution so a mixed answer cannot steer the
 * connection toward a private target.
 */
async function resolvePublicIPv4(hostname: string): Promise<string> {
  let results: Array<{ address: string; family: number }>;
  try {
    results = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error(`DNS resolution failed for host '${hostname}'`);
  }
  const ipv4 = results.filter((r) => r.family === 4).map((r) => r.address);
  if (ipv4.length === 0) {
    throw new Error(
      `No IPv4 address found for host '${hostname}' (IPv4-pinned fetch requires one)`,
    );
  }
  for (const ip of ipv4) {
    if (!isPublicIPv4(ip)) {
      throw new Error(
        `Refusing to connect: host '${hostname}' resolved to non-public IPv4 address ${ip}`,
      );
    }
  }
  const first = ipv4[0];
  if (first === undefined) {
    throw new Error(`No IPv4 address found for host '${hostname}'`);
  }
  return first;
}

interface PinnedResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * One HTTPS GET to a pinned IP literal.
 * The TCP endpoint is the pinned IPv4 address; TLS SNI and certificate
 * identity use the real hostname via `servername`. Because the host given
 * to the connector is already an IP literal, the system resolver is never
 * consulted again for this connection, which closes the resolve-then-
 * connect rebinding window. No intermediary agent is configured and
 * success requires a valid certificate chain for the hostname.
 */
function httpsGetOnce(
  target: URL,
  pinnedIp: string,
  deadlineEpochMs: number,
): Promise<PinnedResponse> {
  return new Promise<PinnedResponse>((resolve, reject) => {
    const remainingMs = deadlineEpochMs - Date.now();
    if (remainingMs <= 0) {
      reject(new Error("Upstream fetch deadline exceeded"));
      return;
    }

    let settled = false;
    let killer: ReturnType<typeof setTimeout> | undefined;
    const clearKiller = (): void => {
      if (killer !== undefined) clearTimeout(killer);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearKiller();
      reject(err);
    };
    const succeed = (value: PinnedResponse): void => {
      if (settled) return;
      settled = true;
      clearKiller();
      resolve(value);
    };

    const req = https.request(
      {
        protocol: "https:",
        host: pinnedIp,
        port: 443,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        servername: target.hostname,
        headers: {
          host: target.hostname,
          accept: "text/html,application/xhtml+xml",
          "accept-encoding": "identity",
          connection: "close",
          "user-agent": USER_AGENT,
        },
        agent: false,
        family: 4,
        rejectUnauthorized: true,
        timeout: remainingMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const declared = Number(res.headers["content-length"] ?? "");
        if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
          fail(new Error(`Upstream response exceeds the ${MAX_RESPONSE_BYTES} byte cap`));
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) {
            fail(new Error(`Upstream response exceeds the ${MAX_RESPONSE_BYTES} byte cap`));
            req.destroy();
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => succeed({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", (err: Error) => fail(err));
      },
    );

    // Absolute deadline across the whole redirect chain, independent of
    // per-socket inactivity, so a slow-drip response cannot hold the call.
    killer = setTimeout(() => {
      fail(new Error("Upstream fetch deadline exceeded"));
      req.destroy();
    }, remainingMs);
    killer.unref();

    req.on("timeout", () => {
      fail(new Error("Upstream fetch timed out"));
      req.destroy();
    });
    req.on("error", (err: Error) => fail(err));
    req.end();
  });
}

/**
 * Follows redirects manually. Every hop, including each redirect target,
 * is re-validated and re-pinned before its request is issued, so a bound
 * hop count and an overall deadline bound the whole chain.
 */
async function fetchPinned(initial: URL): Promise<{ finalUrl: URL; html: string }> {
  const deadline = Date.now() + FETCH_TIMEOUT_MS;
  let current: URL = initial;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = validateTargetUrl(current.href);
    if (!check.ok || check.url === undefined) {
      throw new Error(`Security Policy Violation: ${check.reason ?? "invalid target URL"}`);
    }
    const validated = check.url;
    const pinnedIp = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("DNS timeout")),
        Math.max(1, deadline - Date.now()),
      );
      resolvePublicIPv4(validated.hostname)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
    const res = await httpsGetOnce(validated, pinnedIp, deadline);

    if (REDIRECT_STATUSES.has(res.status)) {
      if (hop === MAX_REDIRECTS) {
        throw new Error("Too many redirects");
      }
      const locationHeader = res.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (location === undefined || location === "") {
        throw new Error(`Redirect response (HTTP ${res.status}) without a Location header`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, validated);
      } catch {
        throw new Error("Invalid redirect Location header");
      }
      const nextCheck = validateTargetUrl(nextUrl.href);
      if (!nextCheck.ok || nextCheck.url === undefined) {
        throw new Error(
          `Security Policy Violation: redirect blocked: ${nextCheck.reason ?? "invalid redirect target"}`,
        );
      }
      current = nextCheck.url;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Upstream returned HTTP ${res.status}`);
    }
    const encoding = (res.headers["content-encoding"] ?? "").toLowerCase();
    if (encoding !== "" && encoding !== "identity") {
      throw new Error(`Unsupported content-encoding '${encoding}'`);
    }
    const contentType = (res.headers["content-type"] ?? "").toLowerCase();
    if (
      contentType.split(";")[0].trim() !== "text/html" ||
      res.headers["content-disposition"]?.toLowerCase().includes("attachment")
    ) {
      throw new Error(`Unsupported content type '${contentType}': only text/html is rendered`);
    }
    const charsetMatch = /charset=([^;]+)/i.exec(contentType);
    const charset = charsetMatch?.[1]?.trim().replaceAll('"', "") ?? "utf-8";
    let html: string;
    try {
      html = new TextDecoder(charset, { fatal: false }).decode(res.body);
    } catch {
      html = new TextDecoder("utf-8", { fatal: false }).decode(res.body);
    }
    return { finalUrl: validated, html };
  }
  throw new Error("Too many redirects");
}

let browser: Browser | null = null;
let stopping = false;
let currentSnapshot: string = sanitizeText("");

async function ensureBrowser(): Promise<Browser> {
  if (browser?.isConnected()) {
    return browser;
  }
  browser = await chromium.launch({
    headless: true,
    timeout: 10000,
    args: ["--disable-dev-shm-usage"],
  });
  return browser;
}

async function navigateInternal(rawUrl: string): Promise<string> {
  const check = validateTargetUrl(rawUrl);
  if (!check.ok || check.url === undefined) {
    throw new Error(`Security Policy Violation: ${check.reason ?? "invalid target URL"}`);
  }

  const { html } = await fetchPinned(check.url);
  if (stopping) throw new Error("Stopping");
  const activeBrowser = await ensureBrowser();
  if (stopping) {
    await activeBrowser.close();
    throw new Error("Stopping");
  }

  // Fresh ephemeral context per navigation: JavaScript and all network
  // access are disabled, downloads are refused, service workers are
  // blocked, and the context is closed (destroying its in-memory cookie
  // and storage state) in the finally below. No profile directory on
  // disk is configured, so nothing persists between calls.
  const context: BrowserContext = await activeBrowser.newContext({
    javaScriptEnabled: false,
    offline: true,
    acceptDownloads: false,
    serviceWorkers: "block",
  });
  try {
    // Belt and braces on top of the offline context: abort every request
    // the page might attempt, including subresources and document loads.
    await context.route("**/*", async (route) => {
      await route.abort();
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded", timeout: RENDER_TIMEOUT_MS });

    // Read rendered text only. Never fall back to serialising the HTML.
    const visibleText = await page.evaluate(() => {
      for (const element of Array.from(
        document.querySelectorAll(
          "input,textarea,select,option,button,[contenteditable],iframe,object,embed,script,style,noscript,template",
        ),
      ))
        element.remove();
      // biome-ignore lint/performance/useDomNodeTextContent: hidden text must not be returned.
      return document.body.innerText.slice(0, 16001);
    });
    const sanitized = sanitizeText(visibleText);
    if (!hasReadableText(sanitized)) {
      currentSnapshot = sanitizeText("");
      throw new NoReadableTextError();
    }
    currentSnapshot = sanitized;
    return currentSnapshot;
  } finally {
    await context.close().catch(() => undefined);
  }
}

// Reject overlapping work instead of building an unbounded queue.
let busy = false;
export async function navigate(url: string): Promise<string> {
  if (busy) throw new Error("Browser busy");
  busy = true;
  currentSnapshot = sanitizeText("");
  try {
    return await navigateInternal(url);
  } finally {
    busy = false;
  }
}
export function snapshot(): string {
  return currentSnapshot;
}
export async function stopPlaywright(): Promise<void> {
  stopping = true;
  const active = browser;
  browser = null;
  currentSnapshot = sanitizeText("");
  await active?.close().catch(() => undefined);
}
