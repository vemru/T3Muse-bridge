#!/usr/bin/env bash
# Install dependencies, build the bridge, and install Chromium.
# Safe to re-run: npm ci, the build, and the Playwright install are idempotent.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v node >/dev/null 2>&1; then
  echo "setup: node not found; install Node >= 22.23 and re-run" >&2
  exit 1
fi

version="$(node --version)"
version="${version#v}"
IFS='.' read -r major minor _ <<< "$version"
major="${major:-0}"
minor="${minor:-0}"
if (( major < 22 || (major == 22 && minor < 23) )); then
  echo "setup: Node >= 22.23 required (found $version)" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "setup: npm not found; install npm with Node >= 22.23 and re-run" >&2
  exit 1
fi

npm ci
npm run build
npx playwright install chromium

cat <<'EOF'

Setup complete.

Next steps:
  1. Terminal 1: npm start
  2. Terminal 2: npm run doctor
EOF
