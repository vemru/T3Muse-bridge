#!/usr/bin/env bash
# Apply main-branch protection so CI, secret scanning, CodeQL, and dependency
# review are required before merge. Run once as the repository owner:
#
#   bash scripts/setup-branch-protection.sh
#   DRY_RUN=1 bash scripts/setup-branch-protection.sh   # print payload only
#
# Override the repository or branch with REPO=owner/name BRANCH=main.
# This script performs a GitHub write. Run it yourself; it is not part of CI.
set -euo pipefail

repo="${REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
branch="${BRANCH:-$(gh api "repos/${repo}" --jq .default_branch)}"

checks=("CI gate" "gitleaks" "dependency-review" "analyze (javascript-typescript)" "analyze (python)")
checks_json="$(printf '%s\n' "${checks[@]}" | jq -R . | jq -s .)"

payload="$(jq -n --argjson checks "$checks_json" '{
  required_status_checks: {
    strict: true,
    contexts: $checks
  },
  enforce_admins: true,
  required_pull_request_reviews: {
    dismiss_stale_reviews: true,
    require_code_owner_reviews: false,
    required_approving_review_count: 0
  },
  restrictions: null,
  required_linear_history: true,
  allow_force_pushes: false,
  allow_deletions: false,
  required_conversation_resolution: true,
  lock_branch: false
}')"

if [ "${DRY_RUN:-0}" = "1" ]; then
  printf '%s\n' "$payload" | jq .
  exit 0
fi

gh api --method PUT "repos/${repo}/branches/${branch}/protection" --input - <<<"$payload" >/dev/null

echo "branch protection applied: ${repo}:${branch}"
echo "required checks:"
printf '  - %s\n' "${checks[@]}"
echo
echo "note: dependency-review only runs on pull_request events."
echo "      Do not enable a merge queue until every required check also runs on merge_group."
