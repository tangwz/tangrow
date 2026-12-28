#!/usr/bin/env bash
set -euo pipefail
test -x "${OBSIDIAN_BIN:?}"
sha256sum -c hashes
printf '%s\n' facts history ordered scope day-history 'idle release' 'idle owner' | xargs -P "${JOBS:-2}" -L 1 bash -c '
 name=$1${2:+-$2}
 if timeout 160 node "scripts/qa-$1.mjs" "${2:-}" > "$name.log" 2>&1; then
  echo "$name PASS"
 else
  echo "$name FAIL"
  tail -18 "$name.log"
  exit 1
 fi
' _ | tee results-candidate.log
