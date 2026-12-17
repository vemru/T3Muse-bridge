#!/usr/bin/env bash
# Pack the npm artifact and run it the way an operator would: install the
# tarball into a clean directory, start the loopback server, prove the key is
# required, then shut it down. Run `npm run build` first (CI does).
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -f dist/index.js ]; then
  echo "package-smoke: dist/index.js missing; run npm run build first" >&2
  exit 1
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/muse-package-smoke.XXXXXX")"
server_pid=""

cleanup() {
  if [ -n "$server_pid" ] && kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

npm pack --pack-destination "$work" --silent >/dev/null
tgz="$(find "$work" -maxdepth 1 -name '*.tgz' -print -quit)"
if [ -z "$tgz" ]; then
  echo "package-smoke: npm pack produced no tarball" >&2
  exit 1
fi

mkdir -p "$work/app"
cd "$work/app"
npm init -y >/dev/null 2>&1
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
  npm install --omit=dev --ignore-scripts --no-audit --no-fund "$tgz" >/dev/null

port="${PACKAGE_SMOKE_PORT:-$((30000 + RANDOM % 20000))}"
token="$(node -e 'console.log(require("node:crypto").randomBytes(48).toString("base64url"))')"
export XDG_STATE_HOME="$work/state"
BRIDGE_AUTH_TOKEN="$token" \
  PORT="$port" \
  IDLE_TIMEOUT_MS=60000 \
  MAX_SESSION_MS=120000 \
  node node_modules/t3muse-bridge/dist/index.js >server.log 2>&1 &
server_pid=$!

ready=0
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 \
    -H "x-bridge-key: $token" "http://127.0.0.1:$port/health" || true)"
  if [ "$code" = "200" ]; then
    ready=1
    break
  fi
  sleep 0.25
done

if [ "$ready" != "1" ]; then
  echo "package-smoke: packaged server did not become healthy on :$port" >&2
  cat server.log >&2
  exit 1
fi

unauth="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$port/health")"
if [ "$unauth" != "401" ]; then
  echo "package-smoke: unauthenticated health returned $unauth, expected 401" >&2
  exit 1
fi

echo "package-smoke: passed (authenticated 200, unauthenticated 401, loopback :$port)"
