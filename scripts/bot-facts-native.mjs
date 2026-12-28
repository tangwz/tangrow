// Linux, Node 24 and OBSIDIAN_BIN. Runs headless. Never accept a vault as input.
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { ownerBuildOptions, root } from './plugin-build.mjs';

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
const files = {
  '20-Project/Demo/Demo.md': '---\ntangrow_kind: project\ntangrow_status: open\n---\n# Project\n- [ ] 把提纲发给同事\n',
  'Work/Launch.md': '- [ ] 测试拆小 📅 2026-12-26\n- [ ] 测试接力 #later\n',
  'Work/Tasks.md': '# Tasks\n'
};
const saved = new Date('2026-12-25T09:00:00Z');
for (const [path, text] of Object.entries(files)) {
  await writeFile(join(vault, path), text);
  await utimes(join(vault, path), saved, saved);
}
await build({ ...ownerBuildOptions, outfile: join(plugin, 'main.js') });
for (const file of ['manifest.json', 'styles.css']) await copyFile(join(root, file), join(plugin, file));

console.log('Synthetic profile', dir);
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
    const tab = [...panel.querySelectorAll('.tangrow-bot-tabs button')].find(e => e.getAttribute('aria-label')?.startsWith(label));
    const control = tab ?? [...panel.querySelectorAll('button,input[type=checkbox]')].find(e =>
      (e.tagName === 'BUTTON' ? e.innerText.trim() : e.parentElement.innerText.trim()).startsWith(label));
    if (!control || control.disabled) return panel.innerText;
    if (!control.checked) control.click();
    return true;`);
  assert.equal(result, true, label + ' ' + result);
  await wait(400);
}
try {
  const port = await until(async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]));
  const target = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
    .find(tab => tab.url === 'app://obsidian.md/index.html' && !tab.title.startsWith('Settings')));
  const url = new URL(target.webSocketDebuggerUrl);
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
      sent.push(req.messages[0].content);
      const json = {order:[1],planToday:[], firstTask:0,firstStep:'',action:'finish',complete:true,missing:'',blocks:[{text:'合成提纲草稿',evidence:[]}],nextOwner:'user',nextStep:'选择参数'};
      if (window.askOnce) {
        window.askOnce = false;
        Object.assign(json, {complete:false, missing:'用哪次示例？',options:['例子用 12 月那次','例子用 11 月那次'],blocks:[]});
      }
      return {json,usage:{input:1,output:1}};
    }});
    await p.bot.tab.open();`);
  await boot();
  await until(() => evaluate("return h.index().ready && !!document.querySelector('.tangrow-bot-view')"));
  for (const label of ['建立糖果', '帮我准备今天的工作', 'Work ·','20-Project ·']) await click(label);
  const panel = "document.querySelector('.tangrow-bot-view')";
  const consent = await evaluate(`return [...${panel}.querySelectorAll('input[type=checkbox]')].map(e=>[e.parentElement.innerText,e.checked,e.disabled])`);
  assert.deepEqual(consent.find(i => i[0].includes('自动记下')).slice(1),[false,true]);
  for (const label of ['在本机为已确认','自动记下','同意并建立']) await click(label);
  await wait(1300);
  const tabs = await evaluate(`return [...${panel}.querySelectorAll('.tangrow-bot-tabs button')].map(tab => ({
    name: tab.title,
    labeled: !!tab.title && tab.getAttribute('aria-label')?.startsWith(tab.title),
    iconOnly: !!tab.querySelector('svg') && /^[0-9]*$/u.test(tab.innerText.trim()),
    active: tab.getAttribute('aria-pressed') === 'true'
  }))`);
  assert.equal(new Set(tabs.map(tab => tab.name)).size, 3);
  assert.ok(tabs.every(tab => tab.labeled && tab.iconOnly));
  assert.deepEqual(tabs.map(tab => tab.active), [true, false, false]);
  const send = async (text, requests = 1) => {
    const n = await evaluate('return sent.length');
    await evaluate(`
      const box = ${panel}.querySelector('textarea[aria-label="给糖果留言…"]');
      box.value=${JSON.stringify(text)};
      box.dispatchEvent(new Event('input',{bubbles:true}));
      ${panel}.querySelector('button[aria-label="发送问题"]').click();
    `);
    await wait(1700);
    assert.equal(await evaluate('return sent.length'),n + requests);
  };
  const memory = () => evaluate("return h.memory.read(h.memory.path(),p.bot.access(false))");
  if (process.argv.includes('--stage-five')) {
    const view = () => evaluate(`return ${panel}.innerText`);
    assert.equal(await evaluate('return p.bot.tab.label'), '糖果');
    assert.equal(await evaluate('return p.bot.tab.command'), '打开糖果');
    const focus = panel + ".querySelector('.tangrow-bot-focus')";
    await until(() => evaluate('return !!' + focus));
    await evaluate(`
      ${focus}.open = true;
      const [about, priority] = ${focus}.querySelectorAll('textarea');
      about.value = '我用提纲写作';
      priority.value = '先校对说明';
      for (const input of [about, priority]) input.dispatchEvent(new Event('input', { bubbles:true }));
    `);
    for (const [theme, width] of [['light', 180], ['dark', 260]]) {
      const clip = await evaluate(`
        document.body.classList.remove('theme-light','theme-dark');
        document.body.classList.add('theme-${theme}');
        ${panel}.style.width = '${width}px';
        const {x,y,width,height} = ${panel}.getBoundingClientRect();
        return { x,y,width,height,scale:1 };
      `);
      await wait(250);
      const { data } = await rpc('Page.captureScreenshot', {clip});
      await writeFile(join(dir, 'focus-' + theme + '.png'), Buffer.from(data,'base64'));
      assert.equal(await evaluate(`return [...${focus}.querySelectorAll('textarea,button')].every(e=>e.clientWidth > 0 && e.scrollWidth <= e.clientWidth + 1)`), true);
    }
    await evaluate(`${panel}.style.removeProperty('width')`);
    assert.equal(await memory(),null);
    assert.equal(await evaluate('return sent.length'),0);
    await click('确认并继续');
    await until(async () => (await memory())?.includes('我用提纲写作'));
    assert.doesNotMatch(await memory(),/先校对说明/);
    await send('我决定会议排在下午');
    await until(async () => (await memory())?.includes('会议排在下午'));
    await send('我决定会议排在晚上');
    await until(async () => (await memory())?.includes('会议排在晚上'));
    assert.doesNotMatch(await memory(), /会议排在下午/);
    await click('撤销');
    await until(async () => (await memory())?.includes('会议排在下午'));
    const before = await memory();
    await send('以后简报别列健康领域',0);
    assert.equal(await memory(),before);
    await click('记住');
    await until(async () => (await memory())?.includes('简报别列健康领域'));
    await until(() => evaluate(`return !!${panel}.querySelector('input[aria-label="新偏好"]')`));
    await evaluate(`
      const input = ${panel}.querySelector('input[aria-label="新偏好"]');
      input.value='保留这份草稿';
      input.dispatchEvent(new Event('input', {bubbles:true}));
      ${panel}.querySelector('.tangrow-bot-header button[aria-label="关闭"]').click();
    `);
    assert.equal(await evaluate(`return ${panel}.querySelector('input[aria-label="新偏好"]')?.value`),'保留这份草稿');
    await click('放弃草稿');
    await click('撤销最近一次记忆改动');
    await until(async () => await memory() === before);
    await evaluate("await app.plugins.disablePlugin('tangrow')");
    await boot();
    await until(() => evaluate("return h.index().ready && !!document.querySelector('.tangrow-bot-view')"));
    assert.equal(await memory(),before);
    assert.equal(await evaluate('return sent.length'),2);
    const log = await readFile(join(vault,'99-Tangrow/Bot 日志/2026-12-26.md'),'utf8');
    assert.equal(log.split('主线查找').length,3);
    assert.doesNotMatch(log,/我决定会议排在|保留这份草稿/);
    assert.match(await view(), /糖果|会议排在/u);
    console.log('PASS Chinese name, light/dark focus, explicit calibration, correction, undo, local preference, draft, log, reload');
  } else {
  await send('我习惯上午写作');
  assert.match(await memory(),/我习惯上午写作/);
  await click('撤销');
  await wait(800);
  assert.doesNotMatch(await memory(),/我习惯上午写作/);
  await send('我通常下午阅读');
  assert.doesNotMatch(await memory(),/我通常下午阅读/);
  await evaluate("day9=new Date('2026-12-27T11:00:00Z')");
  await click('成果');
  await wait(800);
  await click('准备今日简报');
  await wait(2500);
  assert.equal(await evaluate('return sent.length'),3);
  assert.match(await memory(),/我通常下午阅读（你说的 · 2026-12-26）/);
  assert.match(await evaluate('return sent[2]'), /明确了一项工作习惯/);
  console.log('PASS main thread memory, undo and next-day brief');
  const beforeChoice = await memory();
  await evaluate('window.askOnce = true');
  await click('任务');
  await click('交给糖果');
  await click('20-Project/Demo/Demo.md');
  const text = () => evaluate(`return ${panel}.innerText`);
  assert.match(await text(), /无法连接外部服务/);
  await click('加标签并开始');
  await wait(1800);
  assert.equal((await text()).split('用哪次示例？').length, 2);
  const layout = await evaluate(`
    const node = ${panel}.querySelector('.tangrow-bot-assignments');
    const buttons = [...node.querySelectorAll('button')].filter(b => /^(选 ·|你来选)/.test(b.innerText.trim()));
    const widths = [180,260,280].map(width => {
      node.style.width = width + 'px';
      return buttons.length === 3 && buttons.every(b => b.tabIndex === 0 && b.clientWidth > 0 && b.clientWidth <= width && b.scrollWidth <= b.clientWidth + 1);
    });
    node.style.removeProperty('width');
    return widths;
  `);
  assert.deepEqual(layout,[true,true,true]);
  for (const theme of ['light','dark']) {
    const clip = await evaluate(`
      document.body.classList.remove('theme-light', 'theme-dark');
      document.body.classList.add('theme-${theme}');
      const node = ${panel}.querySelector('.tangrow-bot-assignments');
      node.style.width = '260px';
      const {x,y,width,height} = ${panel}.getBoundingClientRect();
      return { x,y,width,height,scale:1 };
    `);
    await wait(350);
    const { data } = await rpc('Page.captureScreenshot', {clip});
    await writeFile(join(dir, theme + '.png'), Buffer.from(data,'base64'));
  }
  await evaluate(`${panel}.querySelector('.tangrow-bot-assignments').style.removeProperty('width')`);
  await click('你来选');
  assert.match(await text(), /代选并说明原因/);
  await click('取消');
  assert.equal(await evaluate('return sent.length'), 4);
  await evaluate("await app.plugins.disablePlugin('tangrow')");
  await boot();
  await until(() => evaluate("return h.index().ready && !!document.querySelector('.tangrow-bot-view')"));
  await wait(1200);
  await click('任务');
  await evaluate(`${panel}.querySelector('button[data-assignment-id]').click()`);
  await wait(500);
  await click('选 · 例子用 12 月那次');
  assert.match(await text(), /你选择了/);
  assert.equal(await evaluate('return sent.length'), 4);
  await evaluate(`
    const start = [...${panel}.querySelectorAll('button')].find(el => el.innerText.trim() === '开始');
    start.click(); start.click();
  `);
  await wait(1800);
  assert.equal(await evaluate('return sent.length'), 5);
  assert.match(await evaluate('return sent[4]'), /option/);
  assert.doesNotMatch(await evaluate('return sent[4]'), /11 月/);
  assert.equal(await memory(), beforeChoice);
  await evaluate('window.askOnce = true');
  await click('重新确认范围');
  await click('开始');
  await wait(1800);
  assert.equal(await evaluate('return sent.length'), 6);
  assert.doesNotMatch(await evaluate('return sent[5]'), /12 月|11 月/);
  assert.match(await text(), /使用上一版草稿/);
  await click('你来选');
  await click('开始');
  await wait(1800);
  assert.equal(await evaluate('return sent.length'), 7);
  assert.match(await evaluate('return sent[6]'), /delegate/);
  assert.doesNotMatch(await evaluate('return sent[6]'), /Previous draft for revision|合成提纲草稿/);
  assert.match(await text(), /代选并说明原因/);
  assert.equal(await memory(), beforeChoice);
  console.log('PASS 09/58 single question, cancel, reload, explicit selection, double click, delegated choice, no inferred memory');
  const answer = async text => {
    await evaluate(`const field = ${panel}.querySelector('textarea[aria-label="需要我准备什么？"]');field.value=${JSON.stringify(text)};field.dispatchEvent(new Event('input',{bubbles:true}));`);
    await click('重新确认范围');
    await click('开始');
    await wait(1800);
  };
  await answer('例子用 12 月那次');
  assert.match(await memory(),/项目 · Demo[\s\S]*例子用 12/);
  await answer('例子换成 11 月那次');
  assert.match(await evaluate(`return ${panel}.innerText`), /记下了 · 例子换成 11/);
  assert.match(await memory(),/例子换成 11/);
  assert.doesNotMatch(await memory(),/例子用 12/);
  await click('会话');
  const log = await readFile(join(vault, '99-Tangrow/Bot 日志/2026-12-27.md'), 'utf8');
  assert.match(log, /顶掉 · 示例 · 11 月 · 原来是：示例 · 12 月/);
  console.log('PASS assignment correction');
  await send('我习惯上午写作');
  const original = await memory();
  const row = original.split('\n').find(r => r.includes('我习惯上午写作'));
  assert.ok(row);
  for (const content of [original.replace(row, row + '\n' + row), original]) {
    await evaluate(`await app.vault.modify(app.vault.getAbstractFileByPath(h.memory.path()), ${JSON.stringify(content)})`);
    await wait(650);
  }
  await click('撤销');
  await wait(800);
  assert.equal(await memory(), original);
  console.log('PASS same-position handwritten copy survived undo');
  const copied = original.replace('## 关于你\n', '## 关于你\n' + row + '\n');
  const index = copied.lastIndexOf(row);
  assert.ok(index > copied.indexOf(row));
  const manual = copied.slice(0, index) + copied.slice(index + row.length + 1);
  for (const content of [copied, manual]) {
    await evaluate(`await app.vault.modify(app.vault.getAbstractFileByPath(h.memory.path()), ${JSON.stringify(content)})`);
    await wait(650);
  }
  await send('我习惯下午写作');
  assert.equal(await memory(), manual);
  console.log('PASS handwritten copy survived correction');
  await send('我习惯上午开会');
  const buffered = await memory();
  assert.match(buffered, /我习惯上午开会/);
  const observed = await evaluate(`
    const file = app.vault.getAbstractFileByPath(h.memory.path());
    const leaf = app.workspace.getLeaf('split');
    await leaf.openFile(file);
    const editor = leaf.view.editor;
    const page = await p.bot.memory.page();
    const row = editor.getValue().split('\\n').findIndex(r => r.includes('我习惯上午开会'));
    if (row < 0) throw Error('missing editor row');
    const stamp = JSON.stringify(file.stat);
    const before = h.memory.fileVersion(file.path);
    editor.replaceRange(editor.getLine(row) + '\\n', {line:row+1, ch:0});
    editor.replaceRange('', {line:row, ch:0}, {line:row+1, ch:0});
    await new Promise(done => setTimeout(done, 80));
    const same = stamp === JSON.stringify(file.stat);
    const changed = before !== h.memory.fileVersion(file.path);
    const undone = await page.undo(page.receipts[0]);
    leaf.detach();
    return {same, changed, undone};
  `);
  assert.deepEqual(observed, {same:true, changed:true, undone:false});
  assert.equal(await memory(), buffered);
  console.log('PASS editor copy blocked undo before disk save');
  const initial = await memory();
  await send('简报只列今天的任务');
  assert.doesNotMatch(await evaluate(`return ${panel}.innerText`), /你提了两次/);
  await send('简报只列今天的任务');
  assert.match(await evaluate(`return ${panel}.innerText`), /你提了两次/);
  await evaluate(`
    const offer = [...${panel}.querySelectorAll('.tangrow-bot-card')].find(c => c.innerText.includes('你提了两次'));
    offer.querySelector('button').click();
  `);
  await wait(650);
  assert.equal(await memory(),initial);
  await click('记住');
  await until(async () => (await memory()).includes('简报只列今天的任务'));
  assert.equal(await evaluate('return sent.length'),14);
  await evaluate(`${panel}.querySelector('.tangrow-bot-header button[aria-label="关闭"]').click()`);
  await wait(800);
  await send('我通常上午吃药');
  assert.doesNotMatch(await memory(), /吃药/);
  await send('/记住 我通常上午吃药', 0);
  assert.doesNotMatch(await memory(), /吃药/);
  await click('记住');
  await until(async () => (await memory()).includes('我通常上午吃药'));
  assert.equal(await evaluate('return sent.length'),15);
  console.log('PASS sensitive fact only after explicit manual approval');
  console.log('PASS repeated mention and explicit confirmation');
  }
} finally {
  ws?.close();
  child.kill();
}
