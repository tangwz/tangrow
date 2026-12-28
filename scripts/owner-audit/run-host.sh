#!/usr/bin/env bash
set -euo pipefail
test -x "${OBSIDIAN_BIN:?}"
sha256sum -c hashes
run_mode() {
 local which=$1 mode=${2:-} sub=${3:-} name
 name=${which}${mode:+-$mode}${sub:+-$sub}
 if timeout 230 node "scripts/qa-$which.mjs" ${mode:+"$mode"} ${sub:+"$sub"} > "$name.log" 2>&1; then
  echo "$name PASS"
 else
  echo "$name FAIL"
  tail -18 "$name.log"
  return 1
 fi
}
export -f run_mode
case "${1:-core}" in
 supplement) printf 'd %s\n' day project "project conflict" none prepare tag brief pile follow ;;
 core) printf '%s\n' 'c' 'quota' 'privacy' 'protect' 'choice' 'd journal' 'd badges' 'd logs' 'd breakdown strict' 'd week' 'd switch' 'd reopen' 'd peer' ;;
 all|remaining)
 if [[ "$1" == all ]]; then printf '%s\n' 'c' 'quota' 'privacy' 'protect' 'choice' 'd breakdown strict' 'd week'; fi
 printf '%s\n' 'd edit deleteConflict'
 printf 'd %s\n' none brief tag follow pile prepare reopen day reject apply failure peer badges journal edit append plan due complete snooze clearPlan clearDue later project relay finish split breakdown batch cardConflict fileNote fileTask first link logs single switch tagWrite taskDone taskDue taskPlan today
 printf 'd %s reject\n' fileNote fileTask link
 printf 'd %s conflict\n' plan due complete clearPlan clearDue later project relay finish split breakdown batch append edit fileNote fileTask link tagWrite taskDone taskDue taskPlan today ;;
 *) exit 2 ;;
esac | { if [[ "${1:-core}" == remaining ]]; then grep -vEx "d (journal|badges|logs|switch|reopen|peer)"; else cat; fi; } | xargs -P "${JOBS:-2}" -L 1 bash -c 'run_mode "$@"' _ |tee "results-${1:-core}.log"
