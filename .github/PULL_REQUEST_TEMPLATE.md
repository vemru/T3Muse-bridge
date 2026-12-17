## What

<!-- One-paragraph summary. Link issues: Closes # -->

## Checks

- [ ] `scripts/check.sh` passes (Biome + build + tests)
- [ ] `bash scripts/package-smoke.sh` passes (packed artifact + auth probe)
- [ ] Required CI checks are green (`CI gate`, `gitleaks`, `dependency-review`, CodeQL)
- [ ] No real credentials/tokens in code, tests, logs, or screenshots (fake test tokens only)
- [ ] No `.env`, `audit.log`, `.chrome-profile/`, or `.playwright-mcp/` files added
- [ ] Docs updated (`README.md` / `docs/ARCHITECTURE.md`) if behaviour, ports, or env vars changed
- [ ] Still loopback-only (`127.0.0.1`); no new unauthenticated endpoints

## Notes

<!-- Anything reviewers should know: risks, screenshots (redacted/fake creds), follow-ups -->
