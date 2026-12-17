#!/usr/bin/env bash
# Build the linux/amd64 Ncode engine from the versioned source in this repo.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PI_ROOT="$ROOT/Ncode/pi"
PKG="$PI_ROOT/packages/coding-agent"
OUT="$ROOT/agent/pi"

command -v npm >/dev/null || { echo "npm is required" >&2; exit 1; }
command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }

if [[ ! -d "$PI_ROOT/node_modules" ]]; then
  (cd "$PI_ROOT" && npm ci --ignore-scripts)
fi

# The source checkout intentionally excludes dist/. Rebuild all workspaces so
# changes outside coding-agent are also reflected in the binary.
(cd "$PI_ROOT" && npm run build)

(cd "$PKG" && bun build --compile --target=bun-linux-x64 \
  --external cpu-features --external cardinal --external pg-native --external '*.node' \
  --outfile "$OUT" ./dist/bun/cli.js)
chmod +x "$OUT"

{
  echo "source_commit=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo uncommitted)"
  echo "built_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "target=linux-x64"
  echo "sha256=$(shasum -a 256 "$OUT" | cut -d' ' -f1)"
} > "$ROOT/agent/PI_BUILD_INFO"

echo "built $OUT"
cat "$ROOT/agent/PI_BUILD_INFO"
