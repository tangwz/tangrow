import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ownerBanner, root } from './plugin-build.mjs';

const bin = process.env.OBSIDIAN_BIN;
assert(bin && isAbsolute(bin), 'Provide an absolute OBSIDIAN_BIN');
const dir = await mkdtemp(join(tmpdir(), 'bot-facts-'));
const vault = join(dir, 'vault');
const profile = join(dir, 'profile');
const plugin = join(vault, '.obsidian/plugins/tangrow');
for (const path of [profile, plugin, join(vault, '20-Project/Demo'), join(vault, 'Work'), join(vault, 'Inbox')]) await mkdir(path, { recursive: true });
await writeFile(join(profile, 'obsidian.json'), JSON.stringify({
  vaults: { a111111111111111: { path: vault, ts: Date.now(), open: true, trust: true } }
}));
const mode = process.argv[2];
const dirty = ['saved', 'blocked', 'revoke'].includes(mode);
const target = ['targetSaved', 'targetBlocked'].includes(mode);
const race = ['copyUndo','copyCorrect','copyRetire','copyInverse'].includes(mode);
assert(race || target || dirty || ['aged', 'quota', 'manual', 'device'].includes(mode));
const journal = '99-Tangrow/Bot 日志/2026-12-26.md';
const memo = '99-Tangrow/Bot 记忆.md';
const morning = '我习惯上午写作';
const recordedHeading = '## 记下的';
const disk = path => readFile(join(vault, path), 'utf8');
function habitSourceIds(body) {
  return Array.from(body.matchAll(/^- \d\d:\d\d:\d\d\.\d{3} 明确了一项工作习惯 · ([a-f0-9]{32})\r?$/gm), match => match[1]);
}
function assertSourceBuffer(source, initial) {
  const rows = source.split('\n');
  const [entry] = rows.splice(rows.indexOf('- USER_ROW') + 1, 1);
  assert.equal(habitSourceIds(entry).length, 1);
  assert.equal(rows.join('\n'), initial.replace('KEEP', 'KEEP_UNSAVED'));
}

function assertSavedJournal(source, actual) {
  if (source === actual) return;
  const before = source.split('\n');
  const at = before.indexOf(recordedHeading) + 1;
  assert.ok(at > 0 && before[at] === '');
  const rows = actual.split('\n');
  const [entry] = rows.splice(at, 1);
  assert.match(entry, /^- \d\d:\d\d:\d\d\.\d{3} \S+ · \S+ · \S+ · [a-f0-9]{32}$/);
  assert.ok(entry.endsWith(' · ' + habitSourceIds(source)[0]));
  assert.equal(rows.join('\n'), source, 'Saved journal lost or changed source content');
}

function assertLearned(before, after) {
  assert.ok(after.startsWith(before), 'Existing handwritten memory changed');
  const added = after.slice(before.length);
  assert.ok(added.startsWith('- ' + morning));
  assert.match(added, /^- [^\r\n]*2026-12-26[^\r\n]*\n$/);
}

function assertTargetBuffer(checks, live, initial, persisted, saved) {
  assert.equal(checks.attempts, 1);
  assert.equal(checks.before, initial);
  assert.equal(checks.dirty, true);
  const expected = saved ? persisted : initial;
  assert.equal(checks.after, expected, 'Wrong editor contents when submit settled');
  assert.equal(live, expected, 'Editor changed after submit settled');
}
await mkdir(join(vault, '99-Tangrow/Bot 日志'), { recursive: true });
const files = {
  [journal]: '---\ntangrow_bot_log: 2026-12-26\n---\n## 今天发生的事\n- USER_ROW\n\n' + recordedHeading + '\n\n## 个人\nKEEP\nPRIVATE_TOKEN\n',
  [memo]: '## 你定的\n- KEEP_RULE\n\n## 关于你\n- KEEP_HANDWRITTEN\n',
  '20-Project/Demo/Demo.md': '---\ntangrow_kind: project\ntangrow_status: open\n---\n# Project\n- [ ] 把提纲发给同事\n',
  'Work/Launch.md': '- [ ] 测试拆小 📅 2026-12-26\n- [ ] 测试接力 #later\n',
  'Work/Tasks.md': '# Tasks\n'
};
if (mode==='copyRetire') files[memo]=files[memo].replace('KEEP_HANDWRITTEN','KEEP_HANDWRITTEN'+'a'.repeat(939));
const saved = new Date('2026-12-25T09:00:00Z');
for (const [path, text] of Object.entries(files)) {
  await writeFile(join(vault, path), text);
  await utimes(join(vault, path), saved, saved);
}
const owner = await readFile(join(root, 'main.js'));
assert(owner.toString().startsWith(ownerBanner));
console.log(mode, createHash('sha256').update(owner).digest('hex'));
await writeFile(join(plugin,'main.js'),owner);
for (const file of ['manifest.json', 'styles.css']) await copyFile(join(root, file), join(plugin, file));

console.log('Synthetic profile', dir);
let original, firstId, beforeVersion, savedJournal;
async function run(restart) {
  const child = spawn(bin, ['--ozone-platform=headless','--disable-dev-shm-usage','--user-data-dir=' + profile, '--disable-gpu', '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
  { env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, TZ: 'UTC' }, stdio: 'inherit' });
  let ws, id = 0;
  async function until(check) {
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null || child.signalCode) throw Error('Obsidian stopped');
      const value = await check();
      if (value) return value;
      await wait(250);
    }
    throw Error('Timed out waiting for ' + check);
  }
  async function evaluate(code) {
    const expression = `(async () => {
      if (window.app?.vault?.adapter?.getBasePath?.() !== ${JSON.stringify(vault)}) return null;
      ${code}
    })()`;
    const reply = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }
  async function rpc(method, params) {
    const request = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No response to ' + method)), 30000);
      ws.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.id !== request) return;
        clearTimeout(timer);
        if (message.error) reject(Error(message.error.message));
        else resolve(message.result);
      };
      ws.send(JSON.stringify({ id: request, method, params }));
    });
  }
  async function click(label) {
    const result = await evaluate(`
      const panel = document.querySelector('.tangrow-bot-view');
      const label = ${JSON.stringify(label)};
      const control = [...panel.querySelectorAll('button,input[type=checkbox]')].find(e =>
        (e.tagName === 'BUTTON' ? e.innerText.trim() : e.parentElement.innerText.trim()).startsWith(label));
      if (!control || control.disabled) return panel.innerText;
      if (!control.checked) control.click();
      return true;`);
    assert.equal(result, true, label + ' ' + result);
    await wait(400);
  }
  try {
    const port = await until(async () => {
      const n=Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
      return n && await fetch('http://127.0.0.1:' + n + '/json/version').then(res => res.ok && n).catch(() => false);
    });
    const tab = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
      .find(tab => tab.url === 'app://obsidian.md/index.html' && !tab.title.startsWith('Settings')));
    const url = new URL(tab.webSocketDebuggerUrl);
    assert.equal(url.host, '127.0.0.1:' + port);
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    await until(() => evaluate('return !!app.plugins && !!app.workspace.layoutReady'));
    await rpc('Emulation.setDeviceMetricsOverride', {width:1280,height:960,deviceScaleFactor:1,mobile:false});
    const boot = () => evaluate(`
      await app.plugins.setEnable(true);
      await app.plugins.loadManifests();
      await app.plugins.enablePlugin('tangrow');
      window.p = app.plugins.plugins.tangrow;
      p.onboardingModal?.close();
      window.h = p.bot.piles.host;
      Object.assign(p.settings, { aiEnabled: true, taskOverviewPath: 'Work/Tasks.md', laterTag: 'later', cardFolder: 'Cards', inboxFolder: 'Inbox', language: 'zh-CN' });
      p.connectionList = () => [{id:'custom',state:'ready',isDefault:true}];
      p.aiProviderConfig = () => ({id:'custom',baseUrl:'https://synthetic.invalid',model:'test',apiKey:'fake'});
      p.serviceLabel = () => 'Synthetic';
      window.sent ??= [];
      window.day9 ??= new Date('2026-12-26T11:00:00Z');
      h.automatic.now = () => day9;
      h.today = () => day9.toISOString().slice(0,10);
      h.automatic.quiet = () => true;
      h.automatic.watch = () => () => {};
      p.providerFactory = () => ({id:'openai-compatible', async generate(req) {
        sent.push(JSON.stringify(req).includes('PRIVATE_TOKEN'));
        const json = {order:[1],planToday:[], firstTask:0,firstStep:'',action:'finish',complete:true,missing:'',blocks:[{text:'合成提纲草稿',evidence:[]}],nextOwner:'user',nextStep:'选择参数'};
        return {json,usage:{input:1,output:1}};
      }});
      await p.bot.tab.open();`);
    await boot();
    await until(() => evaluate("return h.index().ready && !!document.querySelector('.tangrow-bot-view')"));
    const panel = "document.querySelector('.tangrow-bot-view')";
    if (!restart) {
      for (const label of ['建立 Bot', '帮我准备今天的工作', 'Work ·','20-Project ·']) await click(label);
      const consent = await evaluate(`return [...${panel}.querySelectorAll('input[type=checkbox]')].map(e=>[e.parentElement.innerText,e.checked,e.disabled])`);
      assert.deepEqual(consent.find(i => i[0].includes('自动记下')).slice(1),[false,true]);
      for (const label of ['在本机为已确认','自动记下','同意并建立']) await click(label);
    }
    await wait(1300);
    assert.deepEqual(await evaluate('return sent'), []);
    assert.deepEqual(await evaluate(`const g = p.bot.grants;
      return [g.folders.slice().sort(), g.memory, g.log, !!g.journal, !!g.autoMemory];`),
      [['20-Project', 'Work'], true, true, true, !(restart && mode === 'revoke')]);
    let expectedRequests = 0;
    async function checkRequests() {
      assert.deepEqual(await evaluate('return sent'), Array(expectedRequests).fill(false), 'Unexpected requests or private log data');
    }
    const send = async text => {
      await evaluate(`
        const box = ${panel}.querySelector('textarea[aria-label="给 Bot 留言…"]');
        box.value=${JSON.stringify(text)};
        box.dispatchEvent(new Event('input',{bubbles:true}));
        ${panel}.querySelector('button[aria-label="发送问题"]').click();
      `);
      await wait(1700);
      expectedRequests++;
      await checkRequests();
    };
    const receipts = () => evaluate('return (await p.bot.memory.page()).receipts');
    const memoryNotice = text => evaluate(`return [...${panel}.querySelectorAll('.tangrow-bot-feed .tangrow-bot-card')]
      .some(card => card.innerText.includes(${JSON.stringify(text)}))`);
    async function sendAfterRestart(text) {
      const previous = habitSourceIds(await disk(journal));
      assert.equal(previous.length, mode === 'copyInverse' ? 2 : 1);
      await send(text);
      const current = habitSourceIds(await disk(journal));
      assert.equal(current.length, previous.length + 1, 'Expected one new habit source after restart');
      assert.deepEqual(current.slice(0, -1), previous);
      assert.equal(new Set(current).size, current.length, 'Reused a habit source ID');
      if (race || mode === 'manual' || mode === 'device') assert.equal(await memoryNotice(text), false);
    }
    assert(await evaluate('return p.bot.established'));
    async function injectCopy(inverse) {
      await evaluate(`
        const host=p.engineHost;
        const path=h.memory.path();
        const copy=async()=>{
          const file=app.vault.getAbstractFileByPath(path);
          const leaf=app.workspace.getLeaf('split');
          await leaf.openFile(file);
          const view=leaf.view;
          const text=view.getViewData();
          if (!text.includes('我习惯上午写作')) throw Error('missing restored source');
          const version=()=>JSON.parse(h.memory.fileVersion(path));
          const before=version();
          view.requestSave=()=>{};
          view.editor.setValue(text.replace('我习惯上午写作','人工替换'));
          await new Promise(r=>setTimeout(r,90));
          const middle=version();
          view.editor.setValue(text);
          await new Promise(r=>setTimeout(r,90));
          const after=version();
          window.copied={
            sameText:view.getViewData()===text && await app.vault.adapter.read(path)===text,
            sameStat:JSON.stringify(before.slice(0,3))===JSON.stringify(after.slice(0,3)),
            generations:new Set([before[3],middle[3],after[3]]).size===3
          };
          leaf.detach();
        };
        if (${inverse}) {
          const replace=host.replace.bind(host);
          host.replace=async(...args)=>{
            const ok=await replace(...args);
            if(ok && args[0]===path && !window.copied)await copy();
            return ok;
          };
        } else {
          const save=host.saveRecord.bind(host);
          host.saveRecord=async record=>{
            await save(record);
            if (window.copied || !record.changes.some(c => c.kind === 'update-bot-memory' && c.target === path
              && c.fact?.action === 'learned' && c.replacement?.startsWith(${JSON.stringify('- ' + morning)})
              && record.items[c.id]?.status === 'done')) return;
            window.copiedRecordId = record.id;
            await copy();
          };
        }
      `);
    }
    async function verifyCopy(){
      const copy=await evaluate('return window.copied');
      console.log('copy',copy);
      assert.deepEqual(copy,{sameText:true,sameStat:true,generations:true});
    }
    async function verifyRestart() {
      assert.equal(await disk(memo), original);
      if (race) {
        if (mode!=='copyUndo') {
          assert.deepEqual(await receipts(), []);
          await sendAfterRestart(mode==='copyRetire'?'我习惯下午开会':'我习惯晚上写作');
        }
        assert.equal(await disk(memo),original,'handwritten copy changed after restart');
        assert.deepEqual(await receipts(), []);
        return;
      }
      if (target) {
        assert.equal((await receipts()).length, mode === 'targetSaved' ? 1 : 0);
        if (mode === 'targetSaved') {
          await sendAfterRestart('我习惯下午写作');
          original = original.replace(morning,'我习惯下午写作');
          assert.equal(await disk(memo), original);
        }
        return;
      }
      if (dirty) {
        assert.equal((await receipts()).length, mode === 'saved' ? 1 : 0);
        if (mode === 'saved') {
          const current = await disk(journal);
          assertSavedJournal(savedJournal, current);
          savedJournal = current;
        } else assert.equal(await disk(journal),files[journal]);
        if (mode === 'revoke') assert.equal(await evaluate('return !!p.bot.grants.autoMemory'), false);
        console.log('restart verified source, memory and receipt');
        return;
      }
      assert.deepEqual(await receipts(), []);
      const oldUndo = () => evaluate(`return (await p.bot.memory.page()).undo(${JSON.stringify(firstId)})`);
      assert.equal(await oldUndo(), false);
      assert.equal(await evaluate('return p.engine.changeSets().length'), 0);
      if (mode === 'manual') assert.notEqual(await evaluate('return h.memory.fileVersion(h.memory.path())'), beforeVersion);
      if (mode === 'device') {
        assert.notEqual(await evaluate('return h.memory.device()'), firstDevice);
        assert.equal(await evaluate('return h.memory.fileVersion(h.memory.path())'), beforeVersion);
      }
      await sendAfterRestart('我习惯下午写作');
      if (mode === 'manual' || mode === 'device') {
        assert.equal(await disk(memo), original);
        assert.deepEqual(await receipts(), []);
        console.log('replacement refused; original unchanged');
      } else {
        assert.equal(await disk(memo), original.replace('我习惯上午写作','我习惯下午写作'));
        const current = await receipts();
        assert.equal(current.length, 1);
        assert.notEqual(current[0], firstId);
        await click('撤销');
        await until(async () => (await disk(memo)) === original);
        assert.deepEqual(await receipts(), []);
        assert.equal(await oldUndo(), false);
        console.log('exact correction and single inverse; no old undo');
      }
    }
    if (restart) {
      await verifyRestart();
      await checkRequests();
      return;
    }
    if (target) {
      await evaluate(`
        const file=app.vault.getAbstractFileByPath(h.memory.path());
        const leaf=app.workspace.getLeaf('split');
        await leaf.openFile(file);
        const v=leaf.view;
        window.targetView=v;
        const save=v.save.bind(v);
        const adapter=app.vault.adapter, write=adapter.write.bind(adapter);
        window.targetCheck={saves:0,attempts:0};
        v.requestSave=()=>{};
        v.save=async()=>{
          targetCheck.saves++;
          if ('${mode}'==='targetSaved') await save();
        };
        if ('${mode}'==='targetBlocked') adapter.write=async(path,...args)=>path===file.path ? undefined : write(path,...args);
        v.editor.setValue(v.editor.getValue().replace('KEEP_RULE','KEEP_RULE_UNSAVED'));
        const submit=h.memory.submit.bind(h.memory);
        h.memory.submit=async(...args)=>{
          targetCheck.attempts++;
          targetCheck.before=v.getViewData();
          targetCheck.dirty=targetCheck.before!==await adapter.read(file.path);
          try {
            const result=await submit(...args);
            targetCheck.returned=!!result;
            return result;
          } finally {
            const raw=await adapter.read(file.path);
            targetCheck.onDisk=raw.includes(${JSON.stringify(morning)});
            targetCheck.after=v.getViewData();
            targetCheck.equal=raw===targetCheck.after;
          }
        };
      `);
      await send(morning);
      const checks=await evaluate('return targetCheck');
      const list=await receipts();
      console.log('target saves',checks.saves,'returned',checks.returned,'receipts',list.length);
      original=await disk(memo);
      const initial = files[memo].replace('KEEP_RULE','KEEP_RULE_UNSAVED');
      assertTargetBuffer(checks, await evaluate('return targetView.getViewData()'), initial, original, mode === 'targetSaved');
      if(mode==='targetSaved'){
        assert.equal(checks.returned,true);
        assert.equal(checks.onDisk,true,'receipt before durable target');
        assert.equal(checks.equal,true);
        assertLearned(initial, original);
        assert.equal(list.length,1);
      }else{
        assert.equal(original,files[memo]);
        assert.equal(list.length,0,'undoable receipt published for unsaved memory');
        assert.ok(!checks.returned);
        assert.equal(await memoryNotice(morning), false, 'Rejected memory shown as remembered');
      }
    } else if (dirty) {
      await evaluate(`
        const file=app.vault.getAbstractFileByPath(h.memory.path('2026-12-26'));
        const leaf=app.workspace.getLeaf('split');
        await leaf.openFile(file);
        window.v=leaf.view;
        const save=v.save.bind(v);
        window.checks={saves:0,submissions:0};
        if ('${mode}' !== 'saved') {
          const adapter=app.vault.adapter, write=adapter.write.bind(adapter);
          adapter.write=async(path,...args)=>path===file.path ? undefined : write(path,...args);
        }
        v.requestSave=()=>{};
        v.save=async()=>{
          if (!checks.flushing) return;
          checks.saves++;
          if ('${mode}'!=='blocked') await save();
        };
        v.editor.setValue(v.editor.getValue().replace('KEEP','KEEP_UNSAVED'));
        const persist=h.memory.persistSource.bind(h.memory);
        h.memory.persistSource=async(row,body,valid)=>{
          checks.sourceBuffer=v.getViewData();
          checks.dirty=v.getViewData()!==await app.vault.read(file);
          checks.before=v.getViewData().includes('明确了一项工作习惯') && v.getViewData().includes(row.id);
          if('${mode}'==='revoke') checks.revoked=await p.bot.confirm(await p.bot.review(),{...p.bot.grants,autoMemory:false});
          checks.flushing=true;
          try { return checks.saved=await persist(row,body,valid); }
          finally { checks.flushing=false; }
        };
        const submit=h.memory.submit.bind(h.memory);
        h.memory.submit=async(...args)=>{
          checks.submissions++;
          checks.sourceOnDisk=await app.vault.adapter.read(file.path);
          checks.sourceInEditor=v.getViewData();
          return submit(...args);
        };
      `);
      await wait(350);
      await send(morning);
      const checks = await evaluate('return checks');
      console.log('source saves',checks.saves,'persisted',checks.saved);
      assert.equal(checks.saves, mode==='revoke' ? 0 : 1);
      assert.equal(checks.submissions, mode==='saved' ? 1 : 0);
      assert.equal(checks.dirty, true);
      assert.equal(checks.before, true);
      assert.equal(checks.saved, mode==='saved');
      if(mode==='revoke') assert.equal(checks.revoked,true);
      original=await disk(memo);
      const buffer=await evaluate('return v.getViewData()');
      assertSourceBuffer(checks.sourceBuffer, files[journal]);
      if(mode==='saved'){
        assert.equal(checks.sourceOnDisk, checks.sourceBuffer);
        assert.equal(checks.sourceInEditor, checks.sourceBuffer);
        assertLearned(files[memo], original);
        assertSavedJournal(checks.sourceBuffer, buffer);
        savedJournal = await disk(journal);
        assertSavedJournal(checks.sourceBuffer, savedJournal);
      }else{
        assert.equal(checks.sourceOnDisk,undefined);
        assert.equal(buffer, checks.sourceBuffer);
        assert.deepEqual(await receipts(), []);
        assert.equal(await memoryNotice(morning), false);
        assert.equal(original,files[memo]);
        assert.equal(await disk(journal),files[journal]);
      }
    } else {
      if (race && mode!=='copyInverse') await injectCopy(false);
      await send(morning);
      original=await disk(memo);
      assertLearned(files[memo], original);
      firstId = race && mode !== 'copyInverse' ? await evaluate('return window.copiedRecordId') : (await receipts())[0];
      assert.ok(typeof firstId === 'string' && firstId.length > 0, 'Missing saved memory change set ID');
      if (race) {
        if(mode==='copyInverse'){
          await send('我习惯下午写作');
          assert.equal(await disk(memo), original.replace(morning,'我习惯下午写作'));
          await injectCopy(true);
          await click('撤销');
          await wait(900);
        }
        await verifyCopy();
        if (mode === 'copyUndo') {
          const undone = await evaluate(`return (await p.bot.memory.page()).undo(${JSON.stringify(firstId)})`);
          assert.equal(undone, false, 'Undo reported success on a handwritten copy');
        }
        assert.equal(await disk(memo),original,'handwritten copy changed before restart');
      }
      firstDevice=await evaluate('return h.memory.device()');
      beforeVersion=await evaluate('return h.memory.fileVersion(h.memory.path())');
      if (mode==='manual') {
        for (const content of [original.replace('我习惯上午写作','我手工重写此行'),original]){
          await evaluate(`await app.vault.modify(app.vault.getAbstractFileByPath(h.memory.path()),${JSON.stringify(content)})`);
          await wait(500);
        }
      }
      const counts=await evaluate(`
        const runs=p.engine.runs;
        const item=runs.changeSets.find(e=>e.record.id===${JSON.stringify(firstId)});
        const now=Date.now();
        if('${mode}'==='quota') {
          runs.assignmentReceipts=Array.from({length:200},()=>({id:crypto.randomUUID(),device:h.memory.device(),at:now,digest:'r:'+'a'.repeat(64)}));
        } else if (${race}) {
          for(const e of runs.changeSets) e.record.appliedAt=new Date(now-8*86400000).toISOString();
        } else item.record.appliedAt=new Date(now-8*86400000).toISOString();
        await p.saveSettings();
        const saved=await p.loadData();
        return [saved.engine.changeSets.length,saved.engine.assignmentReceipts?.length??0];
      `);
      console.log('after engine pruning',counts);
      assert.deepEqual(counts,[0,mode==='quota'?200:0]);
    }
    await evaluate("await app.plugins.disablePlugin('tangrow')");
    if (mode==='device') await evaluate("localStorage.setItem('tangrow:engine-device:v1',crypto.randomUUID())");
    await wait(500);
    await checkRequests();
  } finally {
    ws?.close();
    if (child.exitCode===null && !child.signalCode) {
      const closed=new Promise(resolve=>child.once('exit',resolve));
      child.kill();
      await closed;
    }
  }
}
let firstDevice;
await run(false);
await run(true);
assert.equal(await disk(memo), original, 'Memory changed when the second process closed');
if (mode === 'saved') assertSavedJournal(savedJournal, await disk(journal));
if (mode === 'blocked' || mode === 'revoke') assert.equal(await disk(journal), files[journal]);
for(const [path,text] of Object.entries(files)) if(path!==journal && path!==memo)assert.equal(await disk(path),text);
console.log('PASS',mode);
