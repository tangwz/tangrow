import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ownerBanner, root } from './plugin-build.mjs';

const bin = process.env.OBSIDIAN_BIN;
assert(bin && isAbsolute(bin), 'Provide an absolute OBSIDIAN_BIN');
const dir = await mkdtemp(join(tmpdir(), 'bot-soak-'));
const vault = join(dir, 'vault');
const plugin = join(vault, '.obsidian/plugins/tangrow');
for (const path of [plugin, join(vault, 'Work'), join(vault, 'Inbox')]) await mkdir(path, { recursive: true });
const mode = process.argv[2];
assert(['owner','release'].includes(mode));
const source = await readFile(join(root,mode==='owner'?'main.js':'release.cjs'),'utf8');
assert.equal(source.startsWith(ownerBanner),mode==='owner');
const modules = [];
let current = '';
for(const line of source.split('\n')) {
  if(line.startsWith('// src/')) current=line.slice(3);
  modules.push(current);
  if (current.startsWith('src/bot/')) {
    assert.doesNotMatch(line,/\b(?:EngineRuntime|applyChangeSet|undoChangeSet|prepareChangeSet|ObsidianEngineHost|replaceEditorText|processFrontMatter)\b|\.vault\.(?:create|modify|process|append|trash|adapter)\b/);
  }
}
if (mode==='release') {
  assert.deepEqual([...new Set(modules.filter(x=>x.startsWith('src/bot/')))],['src/bot/absent.ts']);
  assert.doesNotMatch(source,/tangrow-bot|Set up Bot|Open Bot/);
} else assert(modules.includes('src/bot/entry.ts'));
console.log(mode,createHash('sha256').update(source).digest('hex'),[...new Set(modules)].filter(x=>x.startsWith('src/bot/')));
await writeFile(join(plugin,'main.js'),source);
const note='# Launch\n\n这是一条用于提炼的合成笔记。先核对项目预算，再安排交付时间。\n';
const task = '- [ ] 合成任务 PRIVATE_TOKEN';
const addition = ' 添加';
await writeFile(join(vault,'Work/Launch.md'),note);
for (const file of ['manifest.json', 'styles.css']) await copyFile(join(root, file), join(plugin, file));

console.log('Synthetic profile', dir, mode);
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
      window.events=[];
      Error.stackTraceLimit=45;
      for(const [obj,keys] of [[window,['setTimeout','setInterval','fetch']],[Storage.prototype,['setItem','removeItem']],
        [IDBFactory.prototype,['open','deleteDatabase']],[IDBObjectStore.prototype,['put','add','delete','clear']],
        [app.vault,['getMarkdownFiles','getFiles','read','cachedRead']],[app,['saveLocalStorage']]]) {
        for(const key of keys) {
          const original=obj[key];
          if(!original)continue;
          obj[key]=function(...args){
            const stack=new Error().stack;
            if(stack.includes('plugin:tangrow')) events.push([key,stack.split(String.fromCharCode(10)).slice(2)]);
            return original.apply(this,args);
          }
        }
      }
      await app.plugins.enablePlugin('tangrow');
      window.p=app.plugins.plugins.tangrow;
      window.sent=[];
      Object.assign(p.settings,{aiEnabled:true,cardFolder:'Cards',inboxFolder:'Inbox',language:'zh-CN'});
      p.connectionList=()=>[{id:'custom',state:'ready',isDefault:true}];
      p.aiKey=()=> 'fake';p.aiProviderBaseUrl=()=> 'https://synthetic.invalid';p.resolveChatChoice=()=>({connection:'custom',model:'test'});
      p.aiProviderConfig=()=>({id:'custom',baseUrl:'https://synthetic.invalid',model:'test',apiKey:'fake'});
      p.serviceLabel=()=> 'Synthetic';
      p.providerFactory=()=>({id:'openai-compatible',async generate(req){
        sent.push(JSON.stringify(req).includes('PRIVATE_TOKEN'));
        return {text:'收到合成消息',json:sent.length===1?{title:'合成',blocks:[{text:'收到合成消息',evidence:[]}]}:{cards:[{confidence:'high',reason:'test',title:'知识',body:'合成知识'}]},usage:{input:1,output:1}};
      }});
      window.NativeDate=Date;
      window.now=Date.UTC(2026,11,25,7);
      window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[now]))}static now(){return now}};
      await p.openNote('Work/Launch.md');
    `);
    await evaluate(`for(const b of document.querySelectorAll('.modal button'))if(['跳过引导','Trust author and enable plugins'].includes(b.innerText))b.click()`);
    await wait(500);
    await evaluate(`
      window.calls=[];
      if(p.bot){
        const h=p.bot.piles.host;
        for (const [obj,names] of [[h,['index','request','saveLocal','databases','read']],[h.automatic,['watch']]])for(const name of names){
          const fn=obj[name]; obj[name]=function(...args){calls.push(name);return fn.apply(this,args)};
        }
      }
      window.item=await app.vault.create('Inbox/Item.md',${JSON.stringify(task)});
    `);
    for(let i=0;i<=25;i++){
      await evaluate(`
        window.now=Date.UTC(2026,11,25,7+${i});
        if(${i}===2)await app.vault.process(item,x=>x+${JSON.stringify(addition)});
        if(${i}===5)await app.vault.rename(item,'Inbox/Changed.md');
        if(${i}===9)app.commands.executeCommandById('tangrow:open-tasks');
        window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));
      `);
      await wait(650);
    }
    const body=()=>evaluate('return document.body.innerText');
    const click=async label=>{
      assert.equal(await evaluate(`const b=[...document.querySelectorAll('button')].find(b=>b.innerText===${JSON.stringify(label)}&&!b.disabled);if(!b)return false;b.click();return true`),true,label);
    };
    assert.deepEqual(await evaluate('return [!!p.bot,!!p.bot?.established,sent.length,calls]'),[mode==='owner',false,0,[]]);
    await evaluate("app.commands.executeCommandById('tangrow:open-assistant')");
    if(mode==='owner'){
      await until(async()=> (await body()).includes('建立 Bot') && await evaluate('return !!document.querySelector(".tangrow-ai-input")'));
      await evaluate(`const t=document.querySelector('.tangrow-ai-input');t.value='合成消息';t.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.tangrow-ai-send').click()`);
      await until(async()=> (await body()).includes('收到合成消息'));
      for(const choice of ['取消','发送']){
        await evaluate("window.task=p.runOrganizeTask('distill-cards','Work/Launch.md')");
        await until(async()=> (await body()).includes('发送给模型？'));
        assert.match(await body(),/服务：Synthetic[\s\S]*Launch/);
        assert.equal(await evaluate('return sent.length'),1);
        await click(choice);
        assert.equal(await evaluate('return await task'),choice==='发送');
      }
      await until(async()=> (await body()).includes('应用已勾选项'));
      assert.match(await body(),/待确认提案[\s\S]*Cards\/知识.md[\s\S]*合成知识[\s\S]*丢弃提案/);
      console.log('chat, cancel, preview, review OK');
    } else {
      await until(async()=> (await body()).includes('请先激活 Tangrow'));
      console.log('release gated');
    }
    await wait(1400);
    assert.deepEqual(await evaluate('return [!!p.bot?.established,sent,calls]'),[false,mode==='owner'?[false,false]:[],[]]);
    const stores=await evaluate('return [...(await indexedDB.databases()).map(d=>d.name), ...Object.keys(localStorage)].filter(k=>/bot|tangrow-pause-override/i.test(k))');
    assert.deepEqual(stores,[]);
    assert.equal(await readFile(join(vault,'Work/Launch.md'),'utf8'),note);
    assert.equal(await readFile(join(vault,'Inbox/Changed.md'),'utf8'),task + addition);
    assert.deepEqual((await readdir(vault,{recursive:true})).filter(f=>f.endsWith('.md')).sort(),['Inbox/Changed.md','Work/Launch.md']);
    await evaluate("await app.plugins.disablePlugin('tangrow')");
    assert.deepEqual(await evaluate('return sent'), mode === 'owner' ? [false, false] : []);
    const ev=await evaluate('return events');
    assert(ev.length>0);
    const counts={};
    for(const [key,frames] of ev){
      const files=frames.filter(f=>f.includes('plugin:tangrow')).map(f=>modules[+f.match(/plugin:tangrow:(\d+)/)?.[1]-1]);
      assert(files[0]);
      counts[key]=(counts[key]||0)+1;
      if(!files.some(f=>f?.startsWith('src/bot/')))continue;
      console.log('inspect caller',key,frames.slice(0,8));
      assert.equal(key,'setTimeout');
      assert.equal(files[0],'src/bot/view/tab.ts');
      assert.match(frames[0],/requestActiveLeafEvents.*app\.js/);
      assert(frames.some(f=>f.includes('ensureSideLeaf')));
    }
    console.log('host events',counts,'PASS',mode);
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
