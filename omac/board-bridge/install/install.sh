#!/bin/sh
# Compiles board-bridge (sidecar and in-sandbox board) into bin/board-bridge
# with Bun. Run it once in the skill's folder, then `omac register board-bridge`.
# Running it again rebuilds the same binary.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
if ! command -v bun >/dev/null 2>&1; then
  echo "board-bridge: Bun is needed to build the skill: https://bun.sh" >&2
  exit 1
fi
mkdir -p "$here/bin"
cd "$here"
bun build --compile src/main.ts --outfile bin/board-bridge
rm -f ./*.bun-build ./.*.bun-build
echo "board-bridge: built $here/bin/board-bridge"
