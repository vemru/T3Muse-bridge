import { isIP } from "node:net";
import { config } from "dotenv";
import { z } from "zod";

config({ quiet: true });
const milliseconds = z.coerce.number().int().positive().max(2147483647);
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .refine((value) => !isIP(value) && !value.endsWith(".localhost"));
const schema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BRIDGE_HEADER_NAME: z
    .string()
    .toLowerCase()
    .regex(/^x-[a-z0-9-]{1,60}$/)
    .refine((name) => !name.startsWith("x-forwarded-"))
    .default("x-bridge-key"),
  BRIDGE_AUTH_TOKEN: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43,128}$/)
    .optional(),
  TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(90),
  ALLOWED_DOMAINS: z
    .string()
    .default("reddit.com,www.reddit.com,amazon.com,www.amazon.com")
    .transform((s) => s.split(","))
    .pipe(z.array(domain).min(1).max(100)),
  // Exact Host values allowed besides loopback (e.g. a tailnet Serve name).
  // Unset = [] (loopback only); any set value must be valid exact hostnames.
  ALLOWED_HOSTS: z
    .string()
    .optional()
    .transform((s) => (s === undefined ? [] : s.split(",")))
    .pipe(z.array(domain).max(100)),
  IDLE_TIMEOUT_MS: milliseconds.default(900000),
  MAX_SESSION_MS: milliseconds.default(3600000),
  POWER_TOOLS_ENABLED: z
    .string()
    .optional()
    .transform((s) => s === "true")
    .pipe(z.boolean()),
  POWER_SOCKET_PATH: z
    .string()
    .trim()
    .startsWith("/")
    .max(200)
    .default("/run/muse-power/control.sock"),
  POWER_HEADER_NAME: z
    .string()
    .toLowerCase()
    .regex(/^x-[a-z0-9-]{1,60}$/)
    .default("x-power-key"),
  POWER_TOKEN: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43,128}$/)
    .optional(),
});
export function parseConfig(env: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(env);
  if (!parsed.success)
    throw new Error(
      "Invalid configuration: " +
        parsed.error.issues.map((i) => i.path[0]).join(", ") +
        ". See .env.example",
    );
  if (parsed.data.POWER_TOOLS_ENABLED && !parsed.data.POWER_TOKEN)
    throw new Error("Invalid configuration: POWER_TOKEN. See .env.example");
  return { ...parsed.data, RATE_LIMIT_WINDOW_MS: 60000, RATE_LIMIT_MAX_REQUESTS: 60 };
}
function loadConfig() {
  try {
    return parseConfig(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid configuration");
    process.exit(1);
  }
}
export const CONFIG = loadConfig();
