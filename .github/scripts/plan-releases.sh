#!/usr/bin/env bash
# Plans releases against the pool and outputs how many there are.

set -euo pipefail
# shellcheck source=.github/scripts/lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

plugin_dirs=(--plugins-dir plugins)
if [ -d themes ]; then
    plugin_dirs+=(--plugins-dir themes)
fi

bun run plan-releases --pool "$POOL_CHECKOUT/pool" --out "$PLAN" "${plugin_dirs[@]}"

echo "count=$(jq 'length' "$PLAN")" >> "$GITHUB_OUTPUT"
