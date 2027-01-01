# AGENTS.md — T3Muse Bridge

Agent-readable runbook. Human docs: `README.md`, `docs/ARCHITECTURE.md`,
`CONTRIBUTING.md`. Owner: vemru/T3Muse-bridge.

## What this is

Loopback-only Node MCP bridge: Meta Muse (cloud) → Python connector /
credential broker → optional owner-managed HTTPS proxy (443) → Node bridge
on `127.0.0.1` → validated HTTPS GET / isolated offline Chromium
(Playwright). The optional T3 Code connector in `muse-connectors/`
is separate, opt-in, and has its own privileges/endpoint — Node must not
originate direct T3 calls. See `docs/ARCHITECTURE.md` for the diagram and
release boundary.

## Prerequisites

- Node 22.23+ or 24 / 26 (see `.nvmrc`); `npm ci`
- Python 3.11+ (connector tests and templates)
- `npx playwright install chromium`

## Commands

```bash
npm ci
cp .env.example .env   # fake/thrown-away token only; never commit .env
npm run build          # tsc → dist/
npm test               # build + offline Node tests
scripts/check.sh       # Biome + build + tests (run before finishing)
npm start              # node dist/index.js, 127.0.0.1 only
npm run doctor         # preflight checks
```

## Coding style

- TypeScript ESM (`"type": "module"`), strict `tsc`; edit `src/`, never `dist/` (generated).
- Format and lint with Biome (`biome.json`) via `scripts/check.sh`; do not add another formatter or linter.
- Fail closed on bad config or input; keep functions small and typed; avoid new dependencies without need.
- New config goes in the `src/config.ts` Zod schema and `.env.example`; document it in `README.md` and `docs/ARCHITECTURE.md`.
- Tests are offline `node:test` files in `tests/*.test.mjs` importing from `dist/` — run `npm run build` first; fake tokens and keys only, no network or real credentials.
- `npm test` builds then runs Node tests with coverage floors (70% lines / 65% functions); `scripts/check.sh` adds typecheck, Biome, Python connector tests, audit and secret scans.

## Rules

1. Bind loopback (`127.0.0.1`) only. No wildcard hosts, no direct shell tool,
   no unauthenticated MCP endpoints.
2. **Never use real credentials in tests** — fake tokens only.
   Never commit `.env`, tokens,
   `audit.log`, `.chrome-profile/`, `.playwright-mcp/`.
3. Validate URLs/headers server-side before dispatch; treat page content as
   untrusted text.
4. No git writes/push/settings changes unless the user explicitly asks in
   that prompt. Verify repo ownership (`vemru`) before any GitHub write.
5. Keep diffs scoped; prefer Biome (via `scripts/check.sh`) over a new
   formatter/linter. Update `docs/ARCHITECTURE.md` / `README.md` when
   behaviour, ports, or env vars change.
6. Verify before claiming done: run `scripts/check.sh` / `npm test` and
   report exit codes. Do not access ignored files or git history unless asked.
7. **Testing & CI discipline (strict):** Do not add tautological, duplicate,
   mock-echo, or prose-grep tests. Only add a test for a real bug regression,
   security/policy invariant, or nontrivial branching logic not already covered.
   Keep unit tests fast and deterministic (no tight `setTimeout` races, no
   hardcoded ports, no live network). Fix or delete flaky tests immediately.
   Keep slow multi-version and cross-OS checks in `.github/workflows/outer-loop.yml`;
   comment/docs-only changes must not trigger fresh CI test runs.

## Layout

- `src/` — TypeScript bridge (`auth.ts`, `index.ts`, `config.ts`, `policy.ts`,
  `playwright-manager.ts`, `proxy-server.ts`, `logger.ts`, `power.ts`,
  `power-helper.ts`, `power-time.ts`, `power-token.ts`)
- `scripts/` — release gate, `check.sh`
- `muse-connectors/` — Python 3.11+ connectors (browser + optional T3)
- `docs/ARCHITECTURE.md` — architecture and attack surface
