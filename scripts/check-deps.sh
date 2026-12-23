#!/usr/bin/env bash
# Verifies that the checked-out LocalSend submodule matches the pinned
# revision recorded in deps.json. Prints the revision for CI logs.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
checkout="$root/third_party/localsend"

if [ ! -e "$checkout/packages/core/Cargo.toml" ]; then
    echo "error: LocalSend submodule is not checked out; run: git submodule update --init --recursive" >&2
    exit 1
fi

expected="$(bun -e 'const fs = require("node:fs"); const deps = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(deps.localsend.revision)' "$root/deps.json")"
actual="$(git -C "$checkout" rev-parse HEAD)"

echo "LocalSend pinned revision: $expected"
echo "LocalSend checkout:        $actual"

if [ "$expected" != "$actual" ]; then
    echo "error: third_party/localsend is at $actual but deps.json pins $expected" >&2
    exit 1
fi
echo "LocalSend pin OK"
