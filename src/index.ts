import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import express, { type ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { chromium } from "playwright";
import { z } from "zod";
import {
  currentToken,
  ensureToken,
  isPowerMutation,
  revokeToken,
  rotateToken,
  verifyPowerKey,
  verifyToken,
} from "./auth.js";
import { CONFIG } from "./config.js";
import { createRequestAudit, fingerprint, logShutdown, toolAudit } from "./logger.js";
import { stopPlaywright } from "./playwright-manager.js";
import { generatePowerToken } from "./power-token.js";
import { createProxyServer } from "./proxy-server.js";

const limit = 16384;
const base = `http://127.0.0.1:${CONFIG.PORT}`;
const rpc = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number().int()]).optional(),
  method: z.enum(["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"]),
  params: z.record(z.string(), z.unknown()).optional(),
});

export function createApp() {
  const app = express();
  const requestAudit = createRequestAudit();
  app.disable("x-powered-by");
  const handler = createMcpHandler(() => createProxyServer(), { maxRequestBodySize: limit });
  const dispatch = toNodeHandler(handler, {
    maxRequestBodySize: limit,
    onerror: () => {},
  });
  app.locals.close = () => handler.close();
  app.locals.lastActivity = Date.now();
  app.use((req, res, next) => {
    const started = performance.now();
    const peer = req.socket.remoteAddress ?? null;
    const bridgeKey = fingerprint(req.headers[CONFIG.BRIDGE_HEADER_NAME]);
    const powerKey = fingerprint(req.headers[CONFIG.POWER_HEADER_NAME]);
    res.locals.auditTool = null;
    res.locals.auditTarget = null;
    res.once("close", () => {
      const status = res.writableFinished ? res.statusCode : 499;
      const reason = res.locals.toolOutcome?.reason ?? "accepted";
      const denied = status >= 400 || reason !== "accepted";
      const safeReasons: Record<number, string> = {
        400: "malformed_request",
        401: "bridge_auth",
        403: res.locals.powerDenied ? "power_auth" : "host_or_origin",
        499: "client_disconnected",
        404: "unknown_route",
        405: "method_not_allowed",
        413: "body_too_large",
        415: "content_type",
        429: "rate_limited",
      };
      requestAudit({
        timestamp: new Date().toISOString(),
        duration_ms: Math.round(performance.now() - started),
        status,
        decision: denied ? "deny" : "allow",
        reason: status >= 400 ? (safeReasons[status] ?? "request_failed") : reason,
        tool: res.locals.auditTool,
        target_hostname: res.locals.auditTarget,
        peer_ip: peer,
        bridge_key_fingerprint: bridgeKey,
        power_key_fingerprint: powerKey,
      });
    });
    res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    const port = req.socket.localPort;
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, ...CONFIG.ALLOWED_HOSTS];
    if (
      req.headers.origin !== undefined ||
      !allowedHosts.includes((req.headers.host ?? "").toLowerCase())
    ) {
      return res.sendStatus(403);
    }
    next();
  });
  // One budget for the whole bridge, independent of forwarded client headers.
  app.use(
    rateLimit({
      windowMs: CONFIG.RATE_LIMIT_WINDOW_MS,
      limit: CONFIG.RATE_LIMIT_MAX_REQUESTS,
      keyGenerator: () => "loopback",
      legacyHeaders: false,
      standardHeaders: "draft-7",
      handler: (_req, res) => {
        res.status(429).send("Rate limit exceeded");
      },
    }),
  );
  app.use((req, res, next) => {
    if (!verifyToken(req.headers[CONFIG.BRIDGE_HEADER_NAME])) {
      return res.set("WWW-Authenticate", 'Bridge realm="muse-laptop-bridge"').sendStatus(401);
    }
    next();
  });
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.post(
    ["/", "/mcp"],
    express.json({ limit, inflate: false, strict: true }),
    async (req, res) => {
      if (!req.is("application/json")) return res.sendStatus(415);
      const body = rpc.safeParse(req.body);
      if (!body.success) return res.sendStatus(400);
      const call = body.data.params?.name;
      const knownTools = [
        "echo",
        "browser_navigate",
        "browser_snapshot",
        "laptop_status",
        "laptop_schedule_wake",
        "laptop_sleep",
        "laptop_poweroff",
        "laptop_cancel_wake",
      ];
      if (
        body.data.method === "tools/call" &&
        typeof call === "string" &&
        knownTools.includes(call)
      )
        res.locals.auditTool = call;
      if (res.locals.auditTool === "browser_navigate") {
        const raw = body.data.params?.arguments;
        const candidate =
          raw && typeof raw === "object" ? (raw as Record<string, unknown>).url : null;
        try {
          if (typeof candidate === "string") {
            const host = new URL(candidate).hostname.toLowerCase();
            if (CONFIG.ALLOWED_DOMAINS.includes(host)) res.locals.auditTarget = host;
          }
        } catch {
          /* invalid targets are never recorded */
        }
      }
      if (
        body.data.method === "tools/call" &&
        isPowerMutation(call) &&
        !verifyPowerKey(req.headers[CONFIG.POWER_HEADER_NAME])
      ) {
        res.locals.powerDenied = true;
        return res.sendStatus(403);
      }
      delete req.headers[CONFIG.POWER_HEADER_NAME];
      app.locals.lastActivity = Date.now();
      req.headers.accept = "application/json, text/event-stream";
      // Keep the access key out of SDK request metadata and diagnostics.
      delete req.headers[CONFIG.BRIDGE_HEADER_NAME];
      if (body.data.method === "tools/call") {
        const outcome = { reason: "invalid_tool_call" as const };
        res.locals.toolOutcome = outcome;
        await toolAudit.run(outcome, () => dispatch(req, res, body.data));
      } else {
        await dispatch(req, res, body.data);
      }
    },
  );
  app.all(["/", "/mcp", "/health"], (_req, res) => res.sendStatus(405));
  app.use((_req, res) => res.sendStatus(404));
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const status = z
      .object({ status: z.union([z.literal(400), z.literal(413), z.literal(415)]) })
      .safeParse(error);
    const code = status.success ? status.data.status : 500;
    res.sendStatus(code);
  };
  app.use(errors);
  return app;
}

async function doctor() {
  // A different application could own this port. Probe its challenge without credentials.
  let reachable = false;
  try {
    const response = await fetch(`${base}/health`, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    reachable =
      response.status === 401 &&
      response.headers.get("www-authenticate") === 'Bridge realm="muse-laptop-bridge"';
    await response.body?.cancel();
  } catch {
    /* Report unreachable below. */
  }
  const token = !!currentToken();
  let installed = false;
  try {
    const browser = await chromium.launch({ timeout: 10000 });
    await browser.close();
    installed = true;
  } catch {
    /* Avoid Playwright error text containing local paths. */
  }
  console.log(
    `Config valid\nToken: ${token ? "valid" : "missing, expired, revoked or unsafe"}\nChromium: ${installed ? "ready" : "unavailable, run npx playwright install chromium"}\nBridge challenge: ${reachable ? "reachable" : "unavailable, check npm start"}`,
  );
  if (!reachable || !token || !installed) process.exitCode = 1;
}

function serve() {
  ensureToken();
  const app = createApp();
  const server = createServer(
    { headersTimeout: 10000, requestTimeout: 30000, keepAliveTimeout: 5000 },
    app,
  );
  const started = Date.now();
  let stopping = false;
  const timer = setInterval(() => {
    const now = Date.now();
    if (
      now - started >= CONFIG.MAX_SESSION_MS ||
      now - app.locals.lastActivity >= CONFIG.IDLE_TIMEOUT_MS
    )
      void stop();
  }, 500).unref();
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    setTimeout(() => process.exit(1), 10000).unref();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await Promise.allSettled([closed, app.locals.close(), stopPlaywright()]);
    logShutdown();
  }
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(
      error.code === "EADDRINUSE"
        ? "Port in use. Stop the other instance or set PORT."
        : "Unable to bind loopback listener.",
    );
    process.exitCode = 1;
    void stop();
  });
  server.listen(CONFIG.PORT, "127.0.0.1", () => console.log("Listening on loopback"));
}
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    switch (process.argv[2]) {
      case undefined:
      case "serve":
        serve();
        break;
      case "doctor":
        await doctor();
        break;
      case "rotate":
        rotateToken();
        console.log("Token rotated");
        break;
      case "revoke":
        revokeToken();
        console.log("Token revoked");
        break;
      case "power-token":
        console.log(generatePowerToken());
        break;
      default:
        console.error("Expected serve, doctor, rotate, revoke or power-token");
        process.exitCode = 1;
    }
  } catch {
    console.error(
      "Check .local permissions and token state. Run npm run rotate for an expired or revoked key.",
    );
    process.exitCode = 1;
  }
}
