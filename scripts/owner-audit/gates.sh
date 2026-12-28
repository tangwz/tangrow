#!/usr/bin/env bash
set -euo pipefail
sha=$(cat sha)
GIT_DIR=$(cat repo) node --import tsx scripts/qa-original.mjs "$sha" >F123.log
npm run build >build.log 2>&1
cp main.js release.cjs
npm run build:owner >owner.log 2>&1
sha256sum release.cjs main.js |tee hashes
npm test >suite.log 2>&1
grep -E '^ℹ (pass|fail|tests)' suite.log
