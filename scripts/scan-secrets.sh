#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/scan.mjs
if command -v gitleaks >/dev/null; then
  gitleaks git --pre-commit --redact --no-banner .
fi
