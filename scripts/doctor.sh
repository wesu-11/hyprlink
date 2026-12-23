#!/usr/bin/env bash
# Runs the HyprLink capability checker from the working tree.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec bun "$root/apps/cli/src/main.ts" doctor "$@"
