#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cat tests/bot-assignment.test.ts "$here/date-chain.fragment" > tests/qa-date-chain.ts
node --import tsx --test --test-name-pattern '^audit date chain' tests/qa-date-chain.ts | tee date-chain.log
