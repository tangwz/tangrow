#!/usr/bin/env bash
# Run inside the disposable directory exported by prepare.sh after gates.sh.
set -euo pipefail
sha256sum -c hashes
test "$(cat sha)" = 2618832d53fb6f465cb58f359ec36bc826af4a52
for mode in history idle; do
 GIT_DIR=$(cat repo) git show "c444906c85f9d8d8f51a94f25b552f5759773a9f:scripts/bot-$mode-native.mjs" |
 sed "s/spawn(bin, \[/spawn(bin, ['--ozone-platform=headless','--disable-dev-shm-usage',/" > "scripts/qa-$mode.mjs"
done
sed "s/await build({ ...ownerBuildOptions, outfile: join(plugin, 'main.js') });/await copyFile(join(root,'main.js'),join(plugin,'main.js'));/" scripts/bot-facts-native.mjs > scripts/qa-facts.mjs
grep -Fq "await copyFile(join(root,'main.js')" scripts/qa-facts.mjs
node --import tsx --test tests/bot-assignment.test.ts tests/bot-questions.test.ts tests/bot-memory.test.ts tests/bot-view.test.ts >focus.log
grep -E '^ℹ (pass|fail|tests)' focus.log
here=$(cd "$(dirname "$0")" && pwd)
python3 - "$here" <<'PY'
from pathlib import Path
import sys
s=Path('scripts/qa-facts.mjs').read_text()
start=s.index("  await send('我习惯上午写作');")
end=s.index('} finally {\n  ws?.close();')
s=s[:start]+(Path(sys.argv[1])/'ordered.fragment').read_text()+s[end:]
Path('scripts/qa-ordered.mjs').write_text(s.replace('测试拆小 📅 2026-12-26','帮我准备一下'))
PY
python3 - "$here" <<'PY'
from pathlib import Path
import sys
s=Path('scripts/qa-history.mjs').read_text()
s=s[:s.index("    await ask('这周")]+(Path(sys.argv[1])/'scope.fragment').read_text()+s[s.index('  } finally {\n    ws?.close();'):]
s=s[:s.index('const json=sent.length')]+"""const json={action:'finish',complete:true,missing:'',blocks:[{text:'示例答复',evidence:[]}]};
        """+s[s.index('return {json,usage:'):]
s=s.replace('async function ask(text)','async function ask(text,index)').replace("assert.deepEqual(await evaluate('return sent'),[]);","assert.equal(await evaluate('return sent.length'),index);")
Path('scripts/qa-scope.mjs').write_text(s)
PY
python3 - "$here" <<'PY'
from pathlib import Path
import sys
s=Path('scripts/qa-facts.mjs').read_text()
s=s[:s.index("  await send('我习惯上午写作');")]+(Path(sys.argv[1])/'day-history.fragment').read_text()+s[s.index('} finally {\n  ws?.close();'):]
s=s.replace(", 'Work ·','20-Project ·'",", '允许在本机每天自动准备'")
s=s.replace("const files = {",r"""await mkdir(join(vault,'99-Tangrow/Bot 日志'),{recursive:true});
const files = {
  '99-Tangrow/Bot 日志/2026-12-23.md':'## 今天发生的事\n- 周三交办\n## 个人\nPRIVATE_TOKEN',
  'Work/Secret.md':'BODY_SECRET',""")
s=s.replace("sent.push(req.messages[0].content);", """sent.push(req.messages[0].content);
      if (sent.length>=3) {
        const json=sent.length===3?{action:'look',calls:[{tool:'search',query:'2026-12-23'}]}:
          sent.length===4?{action:'look',calls:[{tool:'read',note:'N2'}]}:
          {action:'finish',complete:true,missing:'',blocks:[{text:'周三交办',evidence:[{note:'N2',quote:'周三交办'}]}]};
        return {json,usage:{input:1,output:1}};
      }""")
Path('scripts/qa-day-history.mjs').write_text(s)
PY
node "$here/requests.mjs" scripts/qa-{facts,history,ordered,scope,day-history}.mjs
