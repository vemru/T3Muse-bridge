#!/usr/bin/env bash
# Install the root-owned Muse power helper. Fixed commands only: copies one
# compiled file and one systemd unit, then verifies the RTC arm/cancel path.
#
#   sudo scripts/install-power-helper.sh            install + check
#   sudo scripts/install-power-helper.sh --check    arm/cancel a 180s alarm
#   sudo scripts/install-power-helper.sh --uninstall
#        scripts/install-power-helper.sh --print-unit   (no root)
set -euo pipefail
cd "$(dirname "$0")/.."

BRIDGE_USER="${SUDO_USER:-$(id -un)}"
HELPER_SRC=dist/power-helper.js
HELPER_DST=/usr/local/libexec/muse-power-helper.js
UNIT_SRC=deploy/muse-power-helper.service
UNIT_DST=/etc/systemd/system/muse-power-helper.service
WAKE=/sys/class/rtc/rtc0/wakealarm

render_unit() {
  sed "s/@BRIDGE_USER@/${BRIDGE_USER}/g" "$UNIT_SRC"
}

require_root() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "Run with sudo: sudo $0 ${1:-}" >&2
    exit 1
  fi
}

check_rtc() {
  local target current zone offset sign hh mm
  target=$(($(date +%s) + 180))
  rtcwake -m no -t "$target" >/dev/null
  current=$(tr -d '[:space:]' <"$WAKE")
  # An RTC in local time is reported as local-wall-clock-as-epoch.
  zone=$(date -d "@$target" +%z)
  sign=${zone:0:1}
  hh=${zone:1:2}
  mm=${zone:3:2}
  offset=$(((10#$hh * 3600 + 10#$mm * 60)))
  [ "$sign" = "-" ] && offset=$((-offset))
  if [ "$current" != "$target" ] && [ "$current" != "$((target + offset))" ]; then
    echo "arm failed: wrote $target, read back ${current:-empty}" >&2
    printf '0' >"$WAKE" 2>/dev/null || true
    exit 1
  fi
  printf '0' >"$WAKE"
  echo "arm/cancel OK"
}

case "${1:-install}" in
  --print-unit)
    render_unit
    ;;
  --check)
    require_root --check
    check_rtc
    ;;
  --uninstall)
    require_root --uninstall
    systemctl disable --now muse-power-helper.service >/dev/null 2>&1 || true
    rm -f "$UNIT_DST" "$HELPER_DST"
    systemctl daemon-reload
    printf '0' >"$WAKE" 2>/dev/null || true
    echo "uninstalled; wake alarm cleared"
    ;;
  install | --install)
    require_root
    if [ ! -f "$HELPER_SRC" ]; then
      echo "Missing $HELPER_SRC. Run: npm run build" >&2
      exit 1
    fi
    install -d -o root -g root -m 0755 /usr/local/libexec
    install -o root -g root -m 0755 "$HELPER_SRC" "$HELPER_DST"
    render_unit >"$UNIT_DST"
    chmod 0644 "$UNIT_DST"
    systemctl daemon-reload
    systemctl enable muse-power-helper.service
    # restart, not enable --now: an already-running helper keeps the old file
    systemctl restart muse-power-helper.service
    check_rtc
    echo "installed for group ${BRIDGE_USER}: $HELPER_DST"
    ;;
  *)
    echo "Expected --print-unit, --check, --uninstall or nothing" >&2
    exit 1
    ;;
esac
