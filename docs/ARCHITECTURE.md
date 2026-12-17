# Architecture and attack surface

```mermaid
flowchart LR
  M[Muse] --> C[Python connector and credential broker]
  C -->|optional HTTPS 443| P[Owner managed proxy]
  P -->|loopback| B[Node MCP bridge]
  B -->|validated HTTPS GET| W[Allowed public site]
  B --> R[Isolated offline Chromium]
  R -->|untrusted text| B
  B -->|fixed ops, unix socket| H[Root power helper]
  H -->|RTC alarm, suspend, poweroff| L[Laptop]
  C -. separate opt-in credential .-> T[T3 Code MCP]
```

## Folder structure

- `src/` — TypeScript MCP bridge: `index.ts` (startup, HTTP routes, shared express-rate-limit middleware, doctor), `proxy-server.ts` (MCP tool registration), `policy.ts` (allowlisted host, DNS and TLS fetch), `playwright-manager.ts` (offline Chromium), `auth.ts` (token lifecycle), `config.ts` (env schema), `logger.ts`, and `power*.ts` (opt-in power tools, time parsing, token, root helper).
- `tests/` — offline `*.test.mjs` Node tests and `connectors.py` Python connector tests; fake tokens only.
- `muse-connectors/` — independently deployable Python 3.11+ templates: `custom.fedora-mcp` (browser), `custom.t3-code-fedora-key` (supervised T3) and `custom.t3-code-full` (full-access T3), each with `connector.yaml`, `CONNECTOR.md` and `bin/client.py`.
- `scripts/` — `setup.sh` for dependencies, build and Chromium, `check.sh` release gate, secret/private-word scans, power-helper installer, package smoke test, branch-protection setup, `make-public-candidate.sh` (local-only single-commit `main` candidate; neutral rehearsal defaults, explicit paired noreply identity required for a retained exact-path `--output-dir`; public repository `vemru/T3Muse-bridge`, npm package `t3muse-bridge`; never publishes).
- `docs/` — architecture, threat model, decisions, roadmap, CI/CD.
- `.github/workflows/` — CI, CodeQL, gitleaks, dependency review, release.

## Earlier designs (not shipped)

Earlier experimental designs are not part of this release. Shipped code has no unauthenticated
browser subprocess or persistent browser profile, no wildcard hosts, and no direct T3 calls
originating in Node. Local configuration, tokens, profiles and captures stay outside Git, and
Muse endpoints are runtime-configured per deployment. See the release boundary below.

## Release boundary

The browser connector forwards a registered key through an optional operator-managed HTTPS proxy. Only loopback is bound. Node validates the request before dispatch. No direct T3 calls originate in Node. The optional T3 connector has its own privileges and endpoint.

### Release inventory

- GET /health and JSON POST / or /mcp on 127.0.0.1:3000 (PORT overrides). An authenticated client can initialize, notify initialization, ping, list tools or call echo, browser_navigate and browser_snapshot. The MCP SDK validates method parameters and Zod validates tool inputs. No inbound browser-control port remains.
- The process reads .env and .local/token.json relative to the working directory. Rotation uses a sibling temporary file. On POSIX `.local` is mode 0700 and the token file 0600 (checked on read); on Windows POSIX modes set no ACL and the runtime changes none — CI instead creates a fresh private `.local` fixture (current-user SID, `(OI)(CI)F`, inheritance disabled) before rotating an ephemeral test token and verifies the actual `.local/token.json` ACL. The repo-local `.chrome-profile/` was verified ignored/untracked/unused and removed in Step 7; the ignore rule remains and no persistent profile is shipped. One structured request audit record is emitted on response completion, including denials and MCP tool errors inside HTTP 200 responses (499 denotes a disconnected client); lifecycle events remain separate. Records use fixed reason codes, known tool names, an allowlisted hostname only, socket peer IP (never forwarded headers), and first-eight-hex SHA-256 fingerprints of presented keys. They omit paths, queries, userinfo and bodies. Loopback peer addresses do not identify a remote caller. Logs go to stderr. On POSIX, each request also goes to a mode-0600 JSONL file in the mode-0700 app directory under XDG_STATE_HOME (default ~/.local/state). Startup and rotation prune archives to the current and previous 29 UTC days, with at most 30 archives plus the active file. Rotation occurs on the first write after midnight UTC or before exceeding 1 MiB. An unsafe path or write error disables the file sink until restart and emits audit_file_unavailable. Only sanitized page text is cached in process memory. Chromium uses a temporary profile managed by Playwright.
- Node resolves each allowed hostname, checks IPv4 answers and connects directly to a validated address on 443 with the original hostname for TLS. Each redirect repeats the policy. Chromium renders the fetched document offline. Doctor contacts only the local health path and starts a temporary browser.
- Power is opt-in and absent by default. With `POWER_TOOLS_ENABLED=true` the bridge adds `laptop_status`, `laptop_schedule_wake`, `laptop_sleep`, `laptop_poweroff` and `laptop_cancel_wake`. Mutating calls require header `x-power-key` equal to `POWER_TOKEN`; the header is removed before MCP dispatch. The bridge talks only to `/run/muse-power/control.sock` (`root:bridge-user 0660`) and never runs a shell or holds root. The root helper accepts five fixed operations, whole-second epochs bounded to 2 minutes..14 days, absolute binaries and argument arrays. It arms `/sys/class/rtc/rtc0/wakealarm` and schedules suspend or poweroff through a transient `muse-power-pending` unit that fires after 8 seconds, so the MCP reply leaves first.
- Muse clients read a local JSON filename (8 KiB maximum) and the credential helper described above. Only configured HTTPS routes ending in /mcp are accepted. The browser template supports the three tools listed above. The normal T3 template forwards every tool the gateway advertises unless `MUSE_T3_ALLOWED_TOOLS` restricts it, pins new threads and delegated tasks to T3's `auto` runtime mode unless `MUSE_T3_RUNTIME_MODE` raises or lowers it, and requires `--approve` for its approval list. The `custom.t3-code-full` copy defaults to `full-access` and skips approvals, for sessions that do not read untrusted pages. The Muse-hosted copy of it hardcodes the endpoint, exposes only a 14-tool orchestration allowlist, and pins the host in the credential broker; the gateway's caller ceiling is still `full-access`, so a launched thread runs tools as the laptop user. The gateway's own permissions are the outer boundary. None of the templates installs a tunnel.
- Development and CI use the npm registry, Playwright browser downloads and GitHub Actions. The optional private-word list is read from ~/.config/muse-laptop-bridge/private-words.txt.
