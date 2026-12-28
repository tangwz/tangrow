#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cat tests/bot-memory.test.ts "$here/combination.fragment" > tests/qa-mix.ts
node --import tsx --test --test-name-pattern '^matrix ' tests/qa-mix.ts |tee mix.log
