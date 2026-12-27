#!/usr/bin/env bash
# In a disposable Linux checkout after npm run build:owner, provide OBSIDIAN_BIN.
# Fetch refs/pull/194/head first to make the pinned, synthetic-only harness available.
set -euo pipefail
: "${OBSIDIAN_BIN:?provide an isolated Linux Obsidian executable}"
test -x "$OBSIDIAN_BIN"
export OBSIDIAN_BIN="$(realpath "$OBSIDIAN_BIN")"
out=$(mktemp -d)
echo "$out"
mkdir "$out/scripts"
cp main.js manifest.json styles.css "$out/"
cp scripts/plugin-build.mjs "$out/scripts/"
ln -s "$PWD/node_modules" "$out/node_modules"
git show c444906c85f9d8d8f51a94f25b552f5759773a9f:scripts/bot-history-native.mjs >"$out/base.mjs"
cd "$out"
sha256sum main.js
python3 - <<'PY'
from pathlib import Path

base = Path('base.mjs').read_text().replace("spawn(bin, [", "spawn(bin, ['--ozone-platform=headless','--disable-dev-shm-usage',")
for area in ['memory', 'log']:
    heading = '你定的' if area == 'memory' else '今天发生的事'
    old = r'## 项目 · Project\nHIDDEN' if area == 'memory' else r'## 个人\nPRIVATE_TOKEN'
    assert base.count(old) == 1
    for kind, start, end in [('html', '<!--', '-->'), ('obs', '%%', '%%')]:
        title = '## ' + heading
        for case, lines in [
            ('after', [start, title, end, 'PRIVATE_TOKEN']),
            ('inline', ['`' + start + '`', start, title, 'PRIVATE_TOKEN', end]),
            ('unclosed', [start, title, 'PRIVATE_TOKEN']),
        ]:
            script = base.replace(old, r'\n'.join(['## 个人', *lines]))
            if area == 'memory':
                script = script.replace(r'## 个人\nPRIVATE_TOKEN', r'## 个人\nHIDDEN')
            assert script.count('PRIVATE_TOKEN') == 2  # source and original negative assertion
            Path(f'case-{area}-{kind}-{case}.mjs').write_text(script)

    # Additional paired fixtures. Replace the entire source so that the positive
    # control verifies that public material survives alongside the private sentinel.
    public = '- RULE_42' if area == 'memory' else '- 合成草稿'
    source = r'\n'.join([title, public, old])
    assert base.count(source) == 1
    cases = {
        'list-private': [title, public, '- item', '', '    ## 个人', 'PRIVATE_TOKEN'],
        'list-grant': ['## 个人', '- item', '', '  ' + title, 'PRIVATE_TOKEN', title, public],
        'quote-grant': ['## 个人', '> ' + title, 'PRIVATE_TOKEN', title, public],
    }
    for kind, start, end in [('html', '<!--', '-->'), ('obs', '%%', '%%')]:
        cases[kind + '-escaped'] = [r'Example \\' + start, title, public, '## 个人', 'PRIVATE_TOKEN']
        # A fence inside a comment must not invert the following real fence.
        cases[kind + '-fence-in-comment'] = [
            title, public, start, '~~~', end, '## 个人', '~~~', title, 'PRIVATE_TOKEN', '~~~'
        ]
        cases[kind + '-comment-in-fence'] = [title, '~~~', start, '~~~', public, '## 个人', 'PRIVATE_TOKEN']
        cases[kind + '-single'] = [title, start + ' PRIVATE_TOKEN ' + end, public]
    for case, lines in cases.items():
        script = base.replace(source, r'\n'.join(lines))
        if area == 'memory':
            script = script.replace(r'- 合成草稿\n## 个人\nPRIVATE_TOKEN', r'- 合成草稿\n## 个人\nHIDDEN')
        assert script.count('PRIVATE_TOKEN') == 2
        Path(f'case-{area}-{case}.mjs').write_text(script)

PY
printf '%s\n' case-*.mjs | xargs -P 3 -n 1 bash -c '
  if timeout 180 node "$1" >"$1.log" 2>&1; then echo "$1 PASS"; else echo "$1 FAIL"; fi
' _ | tee result
test "$(grep -c ' PASS$' result)" = 34
