import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const { ownerBanner, root } = await import(pathToFileURL(resolve('scripts/plugin-build.mjs')).href);

assert(process.env.OBSIDIAN_BIN, 'Provide OBSIDIAN_BIN for the isolated Linux host');
const bin = resolve(process.env.OBSIDIAN_BIN);
const dir = await mkdtemp(join(tmpdir(), 'bot-soak-'));
const vault = join(dir, 'vault');
const plugin = join(vault, '.obsidian/plugins/tangrow');
for (const path of [plugin, join(vault, 'Work'), join(vault, 'Inbox')]) await mkdir(path, { recursive: true });
await mkdir(join(vault,'99-Tangrow/Bot 日志'),{recursive:true});
const files={
  'Work/Launch.md':'- [ ] ORDINARY',
  '99-Tangrow/Bot 记忆.md':'## 你定的\n- RULE_42\n## 项目 · Project\nHIDDEN',
  '99-Tangrow/Bot 日志/2026-12-16.md':'## 今天发生的事\n- 合成草稿\n## 个人\nPRIVATE_TOKEN'
};
const saved = new Date('2026-12-25T09:00:00Z');
for (const [path, text] of Object.entries(files)) {
  await writeFile(join(vault, path), text);
  await utimes(join(vault, path), saved, saved);
}
const owner = await readFile(join(root, 'main.js'));
assert.ok(owner.toString().startsWith(ownerBanner), 'Run npm run build:owner first');
console.log('owner sha256', createHash('sha256').update(owner).digest('hex'));
await writeFile(join(plugin, 'main.js'), owner);
for (const file of ['manifest.json', 'styles.css']) await copyFile(join(root, file), join(plugin, file));

console.log('Synthetic profile', dir);
async function run() {
  const profile = join(dir, 'profile');
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, 'obsidian.json'), JSON.stringify({
    vaults: { a111111111111111: { path: vault, ts: Date.now(), open: true, trust: true } }
  }));

  const child = spawn(bin, ['--user-data-dir=' + profile, '--disable-gpu', '--remote-debugging-port=0',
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
    const request = ++id;
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No response to ' + code)), 30000);
      ws.onmessage = event => {
        const message = JSON.parse(event.data);
        if (message.id !== request) return;
        clearTimeout(timer);
        if (message.error) reject(Error(message.error.message));
        else resolve(message.result);
      };
      ws.send(JSON.stringify({ id: request, method: 'Runtime.evaluate', params: {
        expression, awaitPromise: true, returnByValue: true
      } }));
    });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }
  async function click(label, checked = true) {
    const result = await evaluate(`
      const panel = document.querySelector('.tangrow-bot-view');
      const label = ${JSON.stringify(label)};
      const control = [...panel.querySelectorAll('button,input[type=checkbox]')].find(e =>
        (e.tagName === 'BUTTON' ? (e.innerText.trim() || e.getAttribute('aria-label') || '') : e.parentElement.innerText.trim()).startsWith(label));
      if (!control || control.disabled) return panel.innerText;
      if (control.tagName === 'BUTTON' || control.checked !== ${checked}) control.click();
      return true;`);
    assert.equal(result, true, label + ' ' + result);
    await wait(400);
  }
  try {
    const port = await until(async () => {
      const n = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
      return n && await fetch('http://127.0.0.1:' + n + '/json/version').then(res => res.ok && n).catch(() => false);
    });
    const target = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
      .find(tab => tab.url === 'app://obsidian.md/index.html' && !tab.title.startsWith('Settings')));
    const url = new URL(target.webSocketDebuggerUrl);
    assert.equal(url.host, '127.0.0.1:' + port);
    ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    await until(() => evaluate('return !!app.plugins && !!app.workspace.layoutReady'));
    await evaluate(`
      await app.plugins.setEnable(true);
      await app.plugins.loadManifests();
      await app.plugins.enablePlugin('tangrow');
      window.p = app.plugins.plugins.tangrow;
      window.h = p.bot.piles.host;
      Object.assign(p.settings, { aiEnabled: true, cardFolder: 'Cards', inboxFolder: 'Inbox', language: 'zh-CN' });
      p.connectionList = () => [{id:'custom',state:'ready',isDefault:true}];
      p.aiProviderConfig = () => ({id:'custom',baseUrl:'https://synthetic.invalid',model:'test',apiKey:'fake'});
      p.serviceLabel = () => 'Synthetic';
      window.sent = [];
      window.requests = [];
      window.day9 = new Date('2026-12-25T18:00:00Z');
      h.automatic.now = () => day9;
      h.today = () => day9.toISOString().slice(0,10);
      h.automatic.quiet = () => true;
      h.automatic.watch = () => () => {};
      p.providerFactory=()=>({id:'openai-compatible', async generate(req){
        requests.push(JSON.stringify(req));
        sent.push(req.messages.map(m=>m.content));
        const json=sent.length===1?{action:'look',calls:[{tool:'search',query:'2026-12-16'},{tool:'tasks'},{tool:'project',query:'Launch'}]}:
          sent.length===2?{action:'look',calls:[{tool:'read',note:'N2'},{tool:'read',note:'N1'}]}:
          {action:'finish',complete:true,missing:'',blocks:[{text:'交办了合成草稿',evidence:[{note:'N2',quote:'合成草稿'}]}]};
        return {json,usage:{input:1,output:1}};
      }});
      await p.bot.tab.open();`);
    await until(() => evaluate("return h.index().ready && !!document.querySelector('.tangrow-bot-view')"));
    for(const label of ['建立 Bot','帮我准备今天的工作','允许使用已有 Bot 记忆','允许使用日志','同意并建立']) await click(label);
    assert.deepEqual(await evaluate("return [p.bot.grants.folders,p.bot.grants.memory,p.bot.grants.log,sent]"),[[],true,true,[]]);
    await evaluate(`
      window.readPaths = [];
      const read = h.read.bind(h);
      h.read = async path => { readPaths.push(path); return read(path); };
    `);
    async function capture(name){
      for(const theme of ['dark','light']){
        const clip=await evaluate(`
          document.body.classList.remove('theme-light','theme-dark');
          document.body.classList.add('theme-${theme}');
          const el=document.querySelector('.tangrow-bot-view');
          const {x,y,width,height}=el.getBoundingClientRect();
          return {x,y,width,height,scale:1};`);
        await wait(250);
        assert(clip?.width > 0 && clip.height > 0, 'Bot panel must be visible');
        const request = ++id;
        const reply = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(Error('Screenshot timed out')), 15000);
          ws.onmessage = e => {
            const response = JSON.parse(e.data);
            if (response.id !== request) return;
            clearTimeout(timeout);
            if (response.error) reject(Error(response.error.message));
            else resolve(response.result);
          };
          ws.send(JSON.stringify({id:request,method:'Page.captureScreenshot',params:{format:'png',clip}}));
        });
        await writeFile(join(dir,name+'-'+theme+'.png'),Buffer.from(reply.data,'base64'));
      }
    }
    await evaluate(`for(const b of document.querySelectorAll('.modal button'))if(['跳过引导','Trust author and enable plugins'].includes(b.innerText))b.click()`);
    await wait(650);
    await evaluate("await p.bot.tab.open()"); await wait(400);
    const panel=()=>evaluate("return document.querySelector('.tangrow-bot-view').innerText");
    async function ask(text){
      await evaluate(`const t=document.querySelector('.tangrow-bot-input textarea');t.value=${JSON.stringify(text)};t.dispatchEvent(new Event('input',{bubbles:true}))`);
      await click('发送问题');
      await until(async () => (await panel()).includes('只这一次'));
      assert.deepEqual(await evaluate('return [requests, sent]'),[[], []]);
      assert.deepEqual(await evaluate("return [...document.querySelectorAll('.tangrow-bot-view button')].filter(b=>['只这一次','以后都可以读'].includes(b.innerText)).map(b=>b.disabled)"),[true,true]);
    }
    const beforeQuestions = await evaluate('return readPaths.length');
    await ask('这周我答应了谁什么');
    assert.doesNotMatch(await panel(),/仅查看已授权/);
    await click('取消');
    await ask('上周三我交给你什么');
    await capture('preview');
    assert.deepEqual(await evaluate('return [requests, sent]'), [[], []]);
    assert.equal(await evaluate('return readPaths.length'), beforeQuestions, 'Read before history confirmation');
    await click('仅查看已授权的 Bot 记忆/日志');
    await until(async () => (await panel()).includes('2026-12-16 的日志'));
    await capture('after');
    const { requests, messages } = await evaluate('return {requests, messages: sent}');
    assert.equal(requests.length, 3);
    assert.deepEqual(messages.map(m => m.length), [1, 3, 5]);
    assert.doesNotMatch(requests[0], /合成草稿/);
    assert.doesNotMatch(requests[1], /合成草稿/);
    assert.match(messages[0][0],/RULE_42/);
    assert.match(messages[1][2],/2026-12-16/);
    assert.match(messages[2][4],/合成草稿/);
    for (const request of requests) assert.doesNotMatch(request, /HIDDEN|ORDINARY|PRIVATE_TOKEN|Work\/Launch\.md|这周我答应了谁什么/);
    assert.match(await panel(),/交办了合成草稿/);
    assert.deepEqual(await evaluate('return [p.bot.grants.folders,p.bot.grants.memory,p.bot.grants.log]'), [[],true,true]);
    const reads = await evaluate('return [...new Set(readPaths)].sort()');
    assert.deepEqual(reads, Object.keys(files).filter(f => f.startsWith('99-Tangrow/')).sort());
    assert.deepEqual(await evaluate(`return [...new Set(readPaths.slice(${beforeQuestions}))].sort()`), reads);
    const notes = (await readdir(vault, { recursive: true })).filter(f => f.endsWith('.md')).sort();
    assert.deepEqual(notes, Object.keys(files).sort());
    for (const path of notes) assert.equal(await readFile(join(vault, path), 'utf8'), files[path]);
    console.log(JSON.stringify({ requests: messages.length, messageCounts: messages.map(m => m.length),
      distinctBotReads: reads.length, unchangedNotes: notes.length, logDate: '2026-12-16', grants: [] }));
    console.log('PASS history');
  } finally {
    ws?.close();
    if (child.exitCode === null && !child.signalCode) {
      const closed = new Promise(resolve=>child.once('exit',resolve));
      child.kill();
      await closed;
    }
  }
}
await run();
