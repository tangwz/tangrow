#!/usr/bin/env bash
# Append the original race with mandatory page-level undo, even when capture returns undefined.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
python3 - "$here" <<'PY'
from pathlib import Path
import sys
fragment = (Path(sys.argv[1]) / 'ownership.fragment').read_text()
old = 'if (change) await (await f.bot.memory.page())!.undo(change.id);'
assert fragment.count(old) == 1
fragment = fragment.replace(old, """const page = (await f.bot.memory.page())!;
    assert.equal(page.receipts.length, 1);
    assert.equal(page.receipts[0], f.runtime.changeSets()[0]!.record.id);
    assert.equal(await page.undo(page.receipts[0]!), false);""")
Path('tests/qa-strict.ts').write_text(Path('tests/bot-memory.test.ts').read_text() + fragment)
PY
node --import tsx --test --test-name-pattern '^ownership (hand copy|restored predecessor)' tests/qa-strict.ts | tee strict.log
