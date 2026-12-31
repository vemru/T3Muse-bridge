# CI/CD

The repository treats its default branch (`main` today) as releasable at
all times. A change reaches it only through a pull request whose required checks
pass; a release is a tag on a commit that already passed those checks.

## Design rules

- Pull requests run with `pull_request`, never `pull_request_target`. Fork code
  never receives repository secrets or a write token.
- Every action is pinned to a commit SHA. Dependabot updates the pins monthly.
- Workflows default to `contents: read`; only the release job gets `contents:
  write`, and only after the `release` environment gate.
- Checkout uses `persist-credentials: false`, so build steps cannot push with the
  workflow token.
- On pull requests, Linux runs `gate` (including `actionlint`, `bash -n` and `shellcheck`) and `compat` (Node `22.23.0` floor, Node 24, Node 26 and Python 3.11/3.13). Cross-OS `platform` checks (Windows Node 22 and macOS Node 22 with cached Playwright Chromium) run on default-branch pushes, `merge_group`, `workflow_dispatch` (unless `full_matrix=false`) and pull requests labelled `full-matrix`. Windows uses named pipes for power client tests and skips the HTTP power suite, which requires a Unix socket. On Windows the platform job creates a fresh private `.local` fixture (current-user SID, `(OI)(CI)F`, inheritance disabled) before rotating an ephemeral test token, then verifies the actual `.local/token.json` ACL; on macOS it installs Chromium, runs `node dist/index.js` directly and runs doctor. These are CI-runner fixture checks, not runtime ACL behaviour or desktop installs.
- The local gate and CI run the same script: `scripts/check.sh`.
- `push` triggers list `main` and `release-prep`; update them if the repository's
  default branch changes. CodeQL runs on default-branch code-path pushes, weekly
  schedule and manual dispatch (without redundant `npm ci && npm run build` under
  `build-mode: none`). Dependency review runs on pull requests touching
  `package.json`, `package-lock.json` or its workflow file. Gitleaks runs on
  pull requests, default-branch pushes and a monthly schedule.

## Pipeline map

```mermaid
flowchart LR
  PR[Pull request] --> CI[CI]
  CI --> G[gate: check.sh + package smoke + actionlint + shellcheck]
  CI --> C[compat: Node 22.23 / 24 / 26 + Python 3.11 / 3.13]
  CI --> P["platform (push / merge_group / full-matrix label): Windows / macOS"]
  G --> AGG[CI gate]
  C --> AGG
  P --> AGG
  PR --> DR["dependency-review (lockfile paths)"]
  PR --> GL[gitleaks full history]
  AGG --> M[Merge to default branch]
  GL --> M
  M --> CQ["CodeQL JS/TS + Python (push / weekly)"]
  M --> T[Tag vX.Y.Z]
  T --> R[Release: verify, gate, smoke, SBOM, checksums, publish]
```

## Workflows and what they block

| Workflow                | Job / check                                                      | Blocks                                                                                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ci.yml`                | `gate (ubuntu-24.04 / node 22)`                                  | Typecheck, Biome, Node tests with coverage floors, Python connectors, `npm audit` (runtime + dev), registry signatures/attestations, secret scan, VERSION parity, LF check, packaged-artifact smoke, `actionlint`, `bash -n`, `shellcheck` |
| `ci.yml`                | `compat (ubuntu-24.04 / node 22.23, 24, 26 + python 3.11, 3.13)` | Typecheck, build and tests on Node `22.23.0` floor, Node 24 and Node 26; Python 3.11/3.13 connector byte-compile and contract tests                                                                                                        |
| `ci.yml`                | `platform (...)`                                                 | Windows Node 22 (tests + `.local` ACL fixture + rotate + `token.json` ACL) and macOS Node 22 (tests + cached Chromium + start + doctor) on push, `merge_group`, dispatch, or `full-matrix` PR label                                        |
| `ci.yml`                | `CI gate`                                                        | Requires `gate` and `compat` to succeed, and `platform` to succeed or be skipped; this is a required check                                                                                                                                 |
| `dependency-review.yml` | `dependency-review`                                              | New high/critical vulnerable dependencies in a PR touching `package.json`, `package-lock.json` or its workflow file                                                                                                                        |
| `gitleaks.yml`          | `gitleaks`                                                       | Secrets in the full git history (PRs, default-branch pushes and monthly schedule)                                                                                                                                                          |
| `codeql.yml`            | `analyze (javascript-typescript)`, `analyze (python)`            | Analysis failure or missing private SARIF report (default-branch code-path pushes, weekly schedule and manual dispatch)                                                                                                                    |
| `release.yml`           | `release (vX.Y.Z)`                                               | Tag/version/changelog mismatch, tag not on the default branch, failed gate, failed package smoke                                                                                                                                           |

`CI gate` uses `if: always()` and fails if `gate` or `compat` did not succeed,
or if `platform` neither succeeded nor was skipped.
That makes a cancelled or unexpectedly skipped required job visible as a red
required check instead of a silently missing one.

On private repositories, `codeql.yml` still runs both analyses but sets
`upload: never` and `upload-database: false` so it does not require Code
Scanning. Each language's SARIF report is saved as a workflow artifact
(`codeql-sarif-<language>`) for 14 days. The upload fails if the
report is missing. Public repositories keep uploading SARIF to Code Scanning.
Private runs can still emit GitHub API warnings when Code Scanning is
unavailable or disabled. Those warnings do not stop the
analysis or SARIF artifact upload.

## Required checks

`scripts/setup-branch-protection.sh` applies these to the repository's default
branch (`main` today):

- `CI gate`
- `gitleaks`

It also enables strict up-to-date branches, linear history, conversation
resolution, admin enforcement, and disables force pushes and branch deletion.
The script is a GitHub write; run it yourself as the repository owner:

```bash
DRY_RUN=1 bash scripts/setup-branch-protection.sh   # inspect payload
bash scripts/setup-branch-protection.sh             # apply
```

Use `REPO=owner/name BRANCH=<branch>` to target another repository or branch. If
CodeQL is unavailable on the plan, remove its two contexts from the `checks`
array before applying; otherwise PRs will wait forever for a check that never
runs.

## Release runbook

1. Bump `VERSION` and `package.json` to the same version.
2. Add `## [X.Y.Z]` to `CHANGELOG.md` (Keep a Changelog format).
3. Open a PR; wait for `CI gate` and every required check.
4. Merge, then tag the merge commit from the default branch:

   ```bash
   git switch main
   git pull --ff-only
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Approve the `release` environment deployment if protection requires it.
6. The workflow verifies that the tag commit is an ancestor of the default
   branch, reruns the full gate and package smoke, generates a CycloneDX SBOM,
   writes `SHA256SUMS`, uploads the artifacts, and creates the GitHub release.
7. Verify:

   ```bash
   gh release view vX.Y.Z
   sha256sum -c SHA256SUMS
   gh attestation verify ./*.tgz --repo OWNER/REPO   # public repositories
   ```

Attestation is skipped for private repositories because build provenance needs
GitHub Enterprise Cloud. The SBOM and checksums are still published.

## Local reproduction

```bash
npm ci
npm run build
bash scripts/check.sh          # same gate as CI
bash scripts/package-smoke.sh  # installs the packed tarball and probes auth
```

Workflow lint locally (same version as CI):

```bash
go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.12
actionlint
shellcheck --severity=warning scripts/*.sh
```

## Failure playbook

- **Secret scan flags a hostname or token** — replace it with a placeholder such
  as `example.invalid`. Do not add an allowlist entry without a review; the
  scanner intentionally catches `*.ts.net`, `*.trycloudflare.com`, and
  `*.ngrok-free.app` names.
- **Dependency review fails** — update or remove the vulnerable dependency.
  Security fixes should not be waived to make a PR green.
- **CodeQL finding** — review the private run's SARIF artifacts or the public
  Security tab. Fix the finding or record a reason and owner for dismissal.
  A successful private run can still contain findings.
- **Release refused** — check tag/`package.json`/`VERSION` parity, the
  `## [X.Y.Z]` changelog entry, and that the tag commit is on the default branch.
- **`CI gate` failed** — the gate is an aggregator; open the failed job it names.
  Re-running only the gate does not fix the underlying job.

## Merge queue

Not enabled. If you enable it, every required check must also run on
`merge_group`. `ci.yml` handles `merge_group`, but `dependency-review.yml`,
`gitleaks.yml`, and `codeql.yml` do not: either add those triggers or drop or
replace their required contexts before turning the queue on. Dependency review
has no `merge_group` event, so it must be replaced or dropped first.

## Emergency changes

Branch protection applies to admins. For a genuine hotfix, get explicit owner
approval, temporarily disable the narrowest required check, land the fix, then
restore protection immediately and open a follow-up. Never force-push the
default branch.

## Local publication rehearsal

Keep the mode-0600 list at `~/.config/muse-laptop-bridge/private-words.txt` outside Git and CI.
Use one case-sensitive literal per line. A standalone `# review-next` immediately before
a project term makes just that line advisory. Other matches block the check.
Review advisory counts before publication. Missing lists skip the ordinary local scan.

On Linux run `bash scripts/make-public-candidate.sh "$(git rev-parse HEAD)"` for a trusted commit.
A no-arguments rehearsal requires only the external list and uses neutral
placeholder identity. The script archives the commit into a temporary
repository under /tmp, omitting the owner checklist, audit report and internal planning files. It rewrites candidate-only public links/metadata to
`T3Muse-bridge` and the README clone to the default (`main`) branch, scans
the tree (including Gitleaks when installed), installs dependencies and runs
the build, tests and full gate. It verifies one commit on `main` and no
remotes, then removes the temporary copy without publishing. For a retained
candidate, pass a paired `--author-name` / `--author-email` (GitHub noreply,
validated and never printed) and `--output-dir DIR`, where DIR is the exact
new destination itself: canonical absolute (`realpath -m DIR` equals DIR), no
symlink components, outside the source repository, non-existent with an
existing owner parent. The verified candidate is preserved at DIR (mode 0700,
temporary hooks path unset before the move) instead of being removed.
