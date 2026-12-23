#!/usr/bin/env bash
# Statically validates the project's systemd user units.
#
# Nothing is installed, enabled, started or stopped. The real units are checked
# as-is (missing install-path executables are expected and reported), then
# copies with `ExecStart=/bin/true` are checked to prove the unit syntax and
# directives are otherwise valid.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
units=("$root/systemd/hyprlink-engine.service" "$root/systemd/hyprlinkd.service")
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== systemd-analyze verify (real units; missing executables are expected) =="
set +e
systemd-analyze verify "${units[@]}" 2>&1 | sed "s|$root/||g"
real_rc=${PIPESTATUS[0]}
set -e
echo "real-units rc=$real_rc (nonzero only because the install-path executables do not exist here)"

echo
echo "== systemd-analyze verify (syntax check with ExecStart=/bin/true) =="
copies=()
for unit in "${units[@]}"; do
    copy="$tmp/$(basename "$unit")"
    sed 's|^ExecStart=.*|ExecStart=/bin/true|' "$unit" > "$copy"
    copies+=("$copy")
done
systemd-analyze verify "${copies[@]}"
echo "syntax-check rc=0"

echo
echo "== environment separation assertions =="
if grep -vE '^[[:space:]]*#' "$root/systemd/hyprlink-engine.service" | grep -qE 'WAYLAND_DISPLAY|HYPRLAND_INSTANCE_SIGNATURE|graphical-session'; then
    echo "FAIL: the engine unit references the graphical session" >&2
    exit 1
fi
grep -q 'After=graphical-session.target' "$root/systemd/hyprlinkd.service"
echo "PASS: engine unit is graphical-session independent; daemon orders after graphical-session.target"
