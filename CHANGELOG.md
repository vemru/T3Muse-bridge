# Changelog

Changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Opt-in laptop power tools (`laptop_status`, `laptop_schedule_wake`, `laptop_sleep`, `laptop_poweroff`, `laptop_cancel_wake`) behind `POWER_TOOLS_ENABLED` and a separate `x-power-key`, backed by a fixed-operation root helper over a unix socket.
- `custom.t3-code-full` connector variant and a 14-tool orchestration allowlist for the Muse-hosted T3 copy.
- Dependency review workflow, release package smoke test, branch-protection setup script and `docs/CI_CD.md`.
- CI fixture checks only: on Windows a fresh private `.local` (current-user SID, `(OI)(CI)F`, inheritance disabled) is created before rotating an ephemeral test token and the actual `.local/token.json` ACL is verified owner-only (no runtime ACL change); on macOS Chromium is installed and `node dist/index.js` is started directly for a `doctor` run. `scripts/make-public-candidate.sh` gained paired `--author-name`/`--author-email` for retained candidates (neutral rehearsal defaults otherwise) and an exact-new-path `--output-dir`.

### Changed

- The normal `custom.t3-code-fedora-key` T3 connector now forwards every tool the gateway advertises unless `MUSE_T3_ALLOWED_TOOLS` restricts it; set it explicitly to keep a capabilities-only surface. It still defaults to the `auto` runtime mode and an approval list. `custom.t3-code-full` defaults to `full-access` and skips approvals.
- Release and CI workflows hardened (checksums, CodeQL, gitleaks, dependency review).

### Fixed

- `laptop_poweroff` with `POWEROFF-NOWAKE` now clears a previously armed RTC wake alarm instead of leaving a stale wake time.

## [0.1.0] - 2026-12-13

### Added

- Local key lifecycle, doctor, offline regression tests, coverage, CI and tag release checks.
- Contributor guides, threat model, security reporting and MIT license.

### Changed

- Initial 0.1.0 release. Health now requires authentication. MCP uses stateless JSON POST on / and /mcp. Requests with Origin, invalid Host, compressed bodies or payloads over 16 KiB are rejected.
- BRIDGE_AUTH_TOKEN only seeds first use and must contain 43–128 URL-safe characters. Custom header names must use the x- prefix. ALLOWED_DOMAINS uses exact hostname matching. HTTPS port 443 only.
- browser_navigate and browser_snapshot now return bounded public text. Snapshot accepts an empty object. Only echo and those two browser tools remain.
- Configure each Muse endpoint in its runtime. The T3 template permits only capabilities. Arguments files must be small local JSON files in the current directory.
- Audit events go to standard error. Use `npm run build`, `npm start`, `npm test` and Ctrl+C.

### Removed

- Static fallback key, public health checks, wildcard CORS, Playwright MCP listener, persistent Chrome profile, PLAYWRIGHT_PORT and CHROME_PROFILE_DIR.
- browser_tabs, browser_wait_for, browser_take_screenshot, browser_navigate_back and T3 thread control.

### Security

- Pre-release keys are not valid in 0.1.0. Rotate or revoke any earlier credential in each deployment and invalidate affected sessions where supported.
