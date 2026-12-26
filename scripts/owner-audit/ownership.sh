#!/usr/bin/env bash
# From a disposable product export created by prepare.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cat tests/engine-host.test.ts "$here/durable.fragment" > tests/qa-durable.ts
node --import tsx --test --test-name-pattern "^durability" tests/qa-durable.ts | tee durable.log
cat tests/bot-memory.test.ts "$here/ownership.fragment" > tests/qa-ownership.ts
node --import tsx --test --test-name-pattern '^ownership' tests/qa-ownership.ts | tee ownership.log
