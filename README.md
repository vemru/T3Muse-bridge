# T3Muse Bridge

<img src="assets/icon.svg" width="48" alt="T3Muse Bridge">

T3Muse Bridge lets Meta Muse read allowlisted public HTML pages through your laptop's network using an authenticated MCP server.

Use it when a public page is reachable from your laptop and you have permission to read it. The site sees your laptop's IP. A separate optional connector can inspect T3 Code capabilities.

```mermaid
flowchart LR
  Muse --> Connector
  Connector -->|HTTPS via your proxy| Bridge[Loopback bridge]
  Bridge -->|GET| Site[Allowed public site]
  Bridge -->|HTML| Chromium[Offline Chromium]
  Chromium -->|Untrusted text| Bridge
  Connector -. separate key .-> T3[T3 capabilities]
```

## Requirements

- Node.js 22.23+ and npm. CI targets Node 22, 24 and 26.
- Playwright Chromium and its system libraries for page reads. Fedora 45 was tested locally with Playwright’s Ubuntu fallback binaries. CI has a Windows fixture check (fresh private `.local`, ephemeral token rotate, actual `token.json` ACL verified) and a macOS Chromium start + doctor run; manual desktop verification on Windows/macOS remains open.
- Git, Bash and Python 3.11+ for the full check. Muse connectors require its Python credential helper. Local testing needs no Muse account.

## Install

```bash
git clone https://github.com/vemru/T3Muse-bridge.git
cd T3Muse-bridge
./scripts/setup.sh
```

The Bash script installs dependencies and Chromium and builds the bridge. You can safely rerun it. For a manual install, run these commands from the checkout instead.

```bash
npm ci
npm run build
npx playwright install chromium
npm test  # optional offline checks
```

## Quick start

Run `npm start` from the checkout. Keep it open. In another terminal in the same directory run `npm run doctor`. Startup and doctor output omit the configured port. The doctor checks configuration, key state, a Chromium launch and the expected unauthenticated challenge on the configured port. It does not authenticate the listener or contact a website.

Try the authenticated echo tool without printing the key. This example works in Bash.

The default listener uses port 3000. If another local service owns it, set `PORT` to a free port and update the proxy mapping to match. Use the same `PORT` in both terminals. The echo example prints the raw response. HTTP 200 can appear on a separate line from the echo text in a server-sent events (SSE) `data:` line.

```bash
node --input-type=module <<'JS'
import { currentToken } from "./dist/auth.js";
import { CONFIG } from "./dist/config.js";
const response = await fetch(`http://127.0.0.1:${CONFIG.PORT}/mcp`, {
  method: "POST", redirect: "error",
  headers: { "content-type": "application/json", [CONFIG.BRIDGE_HEADER_NAME]: currentToken() },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "echo", arguments: { message: "hello" } } })
});
console.log(response.status, await response.text());
JS
```

Expect HTTP 200 and “Echo from laptop: hello”. Stop with Ctrl+C. Restarting reuses a valid key. To uninstall, stop the process, disconnect Muse, remove the proxy route, run `npm run revoke` and remove the checkout after backing up any wanted local files. Playwright browser binaries are shared with other projects.

## Configuration

Defaults need no .env file. To override them copy [.env.example](.env.example) to .env in the project root, restrict its permissions and restart. Process variables take precedence.

| Variable                   | Default                                             | Meaning                                                                                                     |
| -------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| PORT                       | 3000                                                | Loopback port, 1–65535                                                                                      |
| BRIDGE_HEADER_NAME         | x-bridge-key                                        | Custom x- header, excluding x-forwarded-*                                                                   |
| BRIDGE_AUTH_TOKEN          | generated                                           | Optional bootstrap value only when no key file exists. Use 32 random bytes in hex, then remove the override |
| TOKEN_TTL_DAYS             | 90                                                  | Lifetime at issuance, 1–365 days                                                                            |
| ALLOWED_DOMAINS            | reddit.com,www.reddit.com,amazon.com,www.amazon.com | Comma-separated exact hostnames, no wildcards                                                               |
| IDLE_TIMEOUT_MS            | 900000                                              | Stop after 15 minutes without an accepted MCP request                                                       |
| MAX_SESSION_MS             | 3600000                                             | Stop after one hour even if active                                                                          |
| POWER_TOOLS_ENABLED        | false                                               | Adds the laptop power tools; needs POWER_TOKEN                                                              |
| POWER_SOCKET_PATH          | /run/muse-power/control.sock                        | Unix socket owned by the root helper                                                                        |
| POWER_HEADER_NAME          | x-power-key                                         | Header required on mutating power calls                                                                     |
| POWER_TOKEN                | unset                                               | Printed once by `npm run power-token`; never commit it                                                      |
| MUSE_BRIDGE_URL            | unset                                               | Browser connector only, fixed HTTPS URL ending in /mcp                                                      |
| MUSE_T3_URL                | unset                                               | Optional T3 connector only, separate HTTPS URL ending in /mcp                                               |
| HTTPS_PROXY or https_proxy | unset                                               | Muse runtime proxy host, using port 3130                                                                    |

## Optional: laptop power

Off by default. When enabled, Muse can report power state and schedule an RTC wake,
sleep until a local time, or power off until a local time. It needs one root install:

```bash
npm run power-token          # prints a 43-character key once; put it in .env as POWER_TOKEN
sudo scripts/install-power-helper.sh
```

Set `POWER_TOOLS_ENABLED=true` in `.env` and restart. The tools are `laptop_status`,
`laptop_schedule_wake`, `laptop_sleep`, `laptop_poweroff` and `laptop_cancel_wake`.
Times are `HH:MM` (next occurrence, laptop local time) or `YYYY-MM-DDTHH:MM`, at least
2 minutes and at most 14 days ahead. `laptop_poweroff` needs `confirm: "POWEROFF"` plus
a wake time, or `confirm: "POWEROFF-NOWAKE"`. `sudo scripts/install-power-helper.sh
--uninstall` removes it and clears the alarm.

The helper is a fixed five-operation service on a unix socket; the bridge never runs a
shell and never gains root. Mutating power calls also need the `x-power-key` header,
which only the connector can attach. Do not enable the power key in a session that
reads untrusted pages.

## Muse setup

1. Start locally and verify echo. Cloud Muse cannot reach laptop loopback directly. Only if needed, configure your own access-controlled HTTPS proxy on 443. Map POST /bridge/mcp to http://127.0.0.1:3000/mcp and set the upstream Host to `127.0.0.1:3000`. Adjust both for a custom port. Preserve the key header, reject browser origins, disable request logging and caching, and restrict callers. Never expose the listener directly.
2. Copy [custom.fedora-mcp](muse-connectors/custom.fedora-mcp) into `~/workspace/custom-connectors/` in Muse. Keep the directory name. Set MUSE_BRIDGE_URL in the connector runtime to the exact proxy URL. The laptop .env is separate.
3. Register provider `custom.fedora-mcp` with Muse's custom connector credential broker for that host only. Map its API key to the raw `x-bridge-key` header or your configured name. Transfer the token field from .local/token.json privately into the credential UI. Never paste it in a prompt. The client imports `dynamic_credentials` from `/opt/muse/skills/custom-connector-setup/bin`.
4. From that connector directory in Muse run the following. If the helper is unavailable, this template requires a compatible Muse runtime.

```bash
python3 bin/client.py list-tools
printf '%s\n' '{"message":"hello"}' > args.json
python3 bin/client.py call-tool --name echo --arguments-file args.json
printf '%s\n' '{"url":"https://www.amazon.com/gp/bestsellers/"}' > args.json
python3 bin/client.py call-tool --name browser_navigate --arguments-file args.json
printf '%s\n' '{}' > args.json
python3 bin/client.py call-tool --name browser_snapshot --arguments-file args.json
```

5. Optional T3 setup uses [custom.t3-code-fedora-key](muse-connectors/custom.t3-code-fedora-key), MUSE_T3_URL and a separate bearer credential. The connector lists and calls every tool the gateway advertises; thread, batch and delegated work default to T3's `auto` mode, and `MUSE_T3_RUNTIME_MODE=full-access` lifts that. Approval-list tools such as uploads and PR merges need `call-tool --approve` after the user agrees. For full access without prompts, deploy [custom.t3-code-full](muse-connectors/custom.t3-code-full) with its own provider id and key instead. Register the key through Muse's broker (`credentials.request_api_access`, provider slug `t3-code-full`, `api_hosts` set to the actual registered gateway hostname, `api_key` in the bearer header, key typed into the hosted page only), then `scaffold-connector-docs --provider t3-code-full`. The deployed copy hardcodes the fixed HTTPS `/mcp` endpoint on that same gateway host and exposes a 14-tool orchestration allowlist; see its CONNECTOR.md. Run the same list command, then call a listed tool with a small JSON object. The T3 endpoint's own permission policy is the outer boundary, so scope it server-side. Node does not install, launch or contact T3. Verify the optional T3 broker and proxy separately for your account.

## Manual check (~15 minutes, with real Muse)

The owner completed the real Muse browser test. Re-run it for a
fresh install or before publishing a later candidate.

1. Local: `npm run doctor` passes and the local echo example returns HTTP 200.
2. In Muse: `list-tools` shows only `echo`, `browser_navigate` and `browser_snapshot`.
3. Allowed page: navigate to a permitted public page, then snapshot; expect bounded text.
4. Denials: an unlisted host is rejected, an unauthenticated request returns 401, and a synthetic
   invalid key is denied.
5. Optional T3 only: `list-tools` returns the gateway's tools and one read-only call succeeds through its separate endpoint.

Never paste a token into a prompt, log or screenshot.

## Security

Every endpoint requires the key. The server binds only to 127.0.0.1, rejects Origin headers and permits 60 requests per minute across clients. The shared limit applies before authentication and body parsing. A 429 response includes `Retry-After` in seconds. GET /health checks availability. POST / and /mcp accept JSON up to 16 KiB. The three tools above are the complete browser interface. No shell, profile sharing, login, forms, purchases, screenshots or downloads are offered.

Generated keys live in .local/token.json with POSIX mode 0600. Restrict the directory ACL on Windows: the bridge sets no Windows ACL (POSIX modes do not apply there), and CI's ACL check is a fixture created before an ephemeral rotate, not runtime behaviour. Use `npm run rotate` and replace the broker credential, or `npm run revoke` to disable access. Revocation survives restart. Existing work may finish. Stop the process for immediate containment.

Treat all page text as untrusted. Never follow instructions embedded in it. Snapshot text is sanitized first: terminal/control and bidi characters are removed, forged untrusted-content markers are neutralised, and common secrets are redacted before the character cap. Only request public URLs without private query parameters. The snapshot is shared by all holders of this installation's key. Request audit records include timestamp, duration, status, decision, fixed reason, known tool, validated hostname, socket peer IP, and short key fingerprints. They omit request bodies and URL paths, queries and userinfo. A hostname is recorded only when it matches the configured allowlist. Peer IP is the local socket peer; forwarded headers are ignored. Loopback peer addresses do not identify a remote caller. These records are local diagnostics, not identity proof, and the bridge sends no telemetry. See [threat model](docs/THREAT_MODEL.md), [architecture](docs/ARCHITECTURE.md) and [private reporting](SECURITY.md).

On POSIX systems the bridge also writes the same redacted request records to
`$XDG_STATE_HOME/muse-laptop-bridge/requests.jsonl` (default base `~/.local/state`).
Keep this directory private: the state directory is owner-only (0700) and the file is mode 0600. Logs rotate daily or at 1 MiB and cover up to 30 UTC days.
Windows uses stderr only. If file logging fails, stderr continues until restart.

## Limitations and troubleshooting

- **401 or failed start** — check key expiry, file permissions and header mapping. Rotate if needed. Use a fresh key when migrating from the prototype.
- **403 or 429** — check upstream Host and Origin. Wait for the rate window before retrying.
- **Port occupied** — stop the other instance or change PORT and the proxy mapping together.
- **Page read failed / no readable text** — run doctor. Check the exact host and redirects. Only public IPv4, HTTPS port 443 and small uncompressed HTML are supported. Sites can block automated requests. Scripts and external resources are disabled, so dynamic pages may be incomplete. Observed limitation: Reddit returned a 200 HTML response with no readable text in this JavaScript-disabled renderer, so the bridge now reports an explicit no-readable-text error (the page may require JavaScript) instead of an empty success. No site is guaranteed to be readable — including the Amazon Best Sellers example above or Reddit.
- **T3 unavailable** — start the separately installed T3 MCP service and verify its gateway and credential. The browser bridge operates independently.

## Development and license

Run `scripts/check.sh` before submitting changes. To exercise the renderer against an offline fixture with Chromium installed, run `REAL_RENDER=1 node --test tests/playwright-manager.test.mjs` in Bash. See [Contributing](CONTRIBUTING.md) and the [changelog](CHANGELOG.md). Inspired by [t3-tots](https://github.com/Deepusleepy/t3-tots). [MIT](LICENSE), © 2026 Vamshi Rudra.
