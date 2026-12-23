#!/usr/bin/env bash
# Installs the hyprlinkctl launcher into the user's PATH (user scope only).
#
# This script only writes a launcher under ~/.local/bin (or $XDG_BIN_HOME).
# It does not install system packages, services, certificates or firewall rules.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bindir="${XDG_BIN_HOME:-$HOME/.local/bin}"
launcher="$bindir/hyprlinkctl"

command -v bun >/dev/null 2>&1 || {
    echo "error: bun is not installed or not on PATH" >&2
    exit 1
}

mkdir -p "$bindir"
# printf %q shell-escapes the checkout path, so spaces, quotes, $, backticks
# and backslashes stay literal when the launcher runs.
{
    printf '%s\n' '#!/usr/bin/env bash'
    printf 'exec bun %q/apps/cli/src/main.ts "$@"\n' "$root"
} > "$launcher"
chmod 0755 "$launcher"
echo "Installed $launcher"

case ":$PATH:" in
    *":$bindir:"*) ;;
    *) echo "warning: $bindir is not on PATH" ;;
esac
