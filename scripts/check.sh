#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
git rev-parse --is-inside-work-tree >/dev/null
while IFS= read -r -d '' file; do
  [[ -f "$file" ]] || continue
  if LC_ALL=C grep -Iq $'\r' -- "$file"; then
    echo "Unexpected CR in $file" >&2
    exit 1
  fi
done < <(git ls-files -co --exclude-standard -z)
[[ "$(cat VERSION)" == "$(node -p 'require("./package.json").version')" ]] || {
  echo 'VERSION and package.json must match' >&2
  exit 1
}
for script in scripts/*.sh; do
  bash -n "$script"
done
npm run typecheck
npm run lint
npm test
if command -v python3 >/dev/null; then
  python3 tests/connectors.py
else
  python tests/connectors.py
fi
npm audit --omit=dev
bash scripts/scan-secrets.sh
bash scripts/scan-private-words.sh
echo 'All checks passed'
