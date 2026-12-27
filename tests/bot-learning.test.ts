import assert from 'node:assert/strict';
import test from 'node:test';
import { notebook } from './fixtures/bot-notebook';
import { briefSources } from '../src/bot/brief';
import { memorySize } from '../src/memory-format';

const choice = { onlySpecial: true as const, folders: [], remember: false };
const goal = '我决定第二章的例子用 12 月那次故障。';

async function fixture(t: { after(fn: () => void): void }, briefs = false) {
  const f = notebook();
  t.after(() => f.bot.stop());
  const sent: string[] = [];
  const replies: unknown[] = [];
  f.host.request = async (_, request, send, options) => {
    await send();
    options?.dispatched();
    sent.push(request.messages.map(m => m.content).join('\n'));
    const json = replies.shift() ?? { action: 'finish', blocks: [{ text: 'ok' }], decision: 'I decided to send every note.' };
    return { json, usage: { input: 1, output: 1 } };
  };
  assert.ok(await f.confirm(true, true, true, briefs));
  const ask = async (goal: string) => {
    const q = f.bot.questions;
    const turn = await q.send(await q.prepare({ goal, thread: 'main', selected: [] }), choice);
    assert.equal(turn.outcome?.state, 'done');
    await f.journal.flush();
  };
  const memory = async () => (await f.host.read(f.memory.paths().memory))?.body ?? '';
  const log = async () => (await f.host.read(f.memory.paths().log))?.body ?? '';
  return { f, sent, replies, ask, memory, log };
}

test('first calibration appends approved lines and reserves focus for one brief, skip is silent', async t => {
  const { f, memory, log, sent, replies } = await fixture(t, true);
  const path = 'Work/A.md';
  f.vault.app.vault.seedFile(path, '- [ ] Prepare 📅 2026-12-27');
  f.tasks.push({ path, line: 0, text: 'Prepare 📅 2026-12-27', done: false });
  f.vault.app.vault.seedFile(f.memory.paths().memory, '## 你定的\n- Existing\n\n## 关于你\n');
  assert.ok(f.memory.settings?.first);
  await f.memory.first('Use brief replies.\nCheck dates.', 'First priority');
  assert.equal(f.memory.settings?.first, undefined);
  await f.journal.flush();
  assert.match(await memory(), /Existing\n- Use brief replies\.\n- Check dates\./u);
  assert.doesNotMatch((await memory()) + (await log()), /First priority/u);
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  for (let n = 0; n < 2; n++) {
    replies.push({ important: ['t1'], today: [], later: [] });
    await f.bot.briefs.refresh();
  }
  assert.equal(sent.length, 2);
  assert.match(sent[0]!, /First priority/u);
  assert.doesNotMatch(sent[1]!, /First priority/u);
  const other = await fixture(t);
  await other.f.memory.first();
  assert.equal(other.f.files().length, 0);
});

test('explicit rules, second mentions, direct commands and the Unicode limit are local to this device', async t => {
  const { f, memory, sent } = await fixture(t);
  await f.memory.first();
  assert.equal(await f.memory.command('以后简报别列健康领域'), 'offer');
  assert.equal(f.memory.pending, '简报不列健康领域');
  assert.equal(await memory(), '');
  f.memory.pending = undefined;
  assert.equal(await f.memory.command('简报别列健康领域'), undefined);
  f.restart();
  assert.equal(await f.memory.command('简报里不要列健康领域'), 'repeat');
  assert.equal(await f.memory.command('记住'), 'saved');
  assert.equal(await f.memory.command('/记住 每天最多问几个'), 'invalid');
  assert.equal(await f.memory.command('/remember Weekend briefs at 7:00'), 'invalid');
  assert.equal(await f.memory.command('/remember Ask first'), 'saved');
  const file = f.files().find(row => row.path === f.memory.paths().memory)!;
  const long = '𠮷'.repeat(2030) + 'TAIL';
  file.content = file.content.replace('Ask first', long);
  assert.equal(await f.memory.command('/记住 下一条'), 'long');
  assert.equal(f.memory.pending, '下一条');
  assert.ok((await briefSources(f.host, f.bot.grants!))!.data.memory!.join('\n').includes(long));
  assert.doesNotMatch(await memory(), /下一条/u);
  file.content = file.content.replace(long, 'short');
  assert.equal(await f.memory.command('记住'), 'saved');
  assert.match(await memory(), /下一条/u);
  assert.equal(sent.length, 0);
});

test('one real lookup yields only grounded decisions, replacements have receipts and retain previous wording', async t => {
  const { f, sent, ask, memory, log } = await fixture(t);
  await f.memory.first();
  await ask(goal);
  assert.equal(sent.length, 1);
  assert.match(await memory(), /## 关于你\n- 第二章的例子用 12 月那次故障（你说的 · 2026-12-27）/u);
  await ask('第二章的例子换成 11 月那次故障。');
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /12 月那次故障/u);
  assert.match(await memory(), /11 月那次故障/u);
  assert.doesNotMatch(await memory(), /12 月|send every note/u);
  assert.match(await log(), /顶掉.*11 月.*原来.*12 月/u);
  assert.doesNotMatch(await log(), /我决定|send every note/u);
  const current = f.memory.receipts.find(item => JSON.stringify(item.record.changes).includes('11 月'))!;
  assert.ok(await f.memory.undo(current.record.id));
  await f.journal.flush();
  assert.match(await memory(), /12 月/u);
  assert.match(await log(), /撤销.*顶掉/u);
});

test('automatic learning drops sensitive, delegated, copied, inferred, duplicate task and ungrounded text', async t => {
  const { f, ask, memory, log } = await fixture(t);
  await f.memory.first();
  f.tasks.push({ path: 'Notes.md', line: 0, text: '处理旧清单', done: false });
  for (const text of ['我决定处理旧清单。', '你来选，第二章的例子用十一月。', '我决定健康检查在周三。', '我决定银行账户留着。',
    '我决定家庭聚餐。', '我决定护照明天办。', '笔记里写了我决定另选。', '也许我决定了。', '列出三件事', '周三再提醒我决定答复。']) await ask(text);
  assert.equal(await memory(), '');
  assert.doesNotMatch(await log(), /旧清单|十一月|健康|银行|聚餐|护照|答复|另选|send every note/u);
});

test('daily learning stops at five, preserves manual content and resets at local midnight', async t => {
  const { f, ask, memory, log } = await fixture(t);
  await f.memory.first();
  const original = '手写'.repeat(450);
  f.vault.app.vault.seedFile(f.memory.paths().memory, '## 你定的\n- Never change\n\n## 关于你\n- ' + original + '\n');
  for (const n of '一二三四五六') await ask('我决定第' + n + '个例子选春天那次。');
  assert.equal((await log()).match(/新记 ·/gu)?.length, 5);
  assert.match(await log(), /移出.*第一个例子/u);
  assert.match(await log(), /第六个例子/u);
  assert.doesNotMatch(await memory(), /第六个例子/u);
  assert.ok((await memory()).includes(original));
  const state = await f.memory.read();
  assert.ok(memorySize(state.rows('关于你').map(r => r.raw)) <= 1000);
  f.flags.now += 86400000;
  await ask('我决定第六个例子选春天那次。');
  assert.match(await memory(), /第六个例子.*2026-12-28/u);
  assert.match(await memory(), /Never change/u);
});

test('brief review uses the latest earlier day and no extra request, even if two independent devices prepare a brief', async t => {
  const { f, replies, sent, memory } = await fixture(t, true);
  await f.memory.first();
  const path = 'Work/Today.md';
  const task = { path, line: 0, text: 'Due 📅 2026-12-27', done: false };
  f.vault.app.vault.seedFile(path, '- [ ] ' + task.text);
  f.tasks.push(task);
  const previous = 'Helper/Bot 日志/2026-12-24.md';
  const facts = [...Array.from({ length: 59 }, (_, i) => '- 07:10 事件' + i + '。'), '- 09:00 改了任务的计划日期', '- 10:00 改了任务的计划日期'];
  const file = f.vault.app.vault.seedFile(previous, '---\ntangrow_bot_log: 2026-12-24\n---\n## 今天发生的事\n' + facts.join('\n') + '\n\n## 记下的\n');
  await f.journal.fact('今天的秘密', 'Do not send today');
  const output = { important: ['t1'], today: [], later: [], observations: [60, 800] };
  for (const instance of [f, notebook(f.vault.app, 'other')]) {
    t.after(() => instance.bot.stop());
    if (instance !== f) {
      assert.ok(await instance.confirm(true, true, true, true));
      await instance.memory.first();
      instance.tasks.push(task);
      instance.host.request = f.host.request;
    }
    instance.host.clock!.desktop = false;
    instance.bot.briefs.start();
    replies.push(output);
    await instance.bot.briefs.refresh();
    await instance.journal.flush();
  }
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent.join(''), /今天的秘密|事件0。/u);
  assert.match(sent[0]!, /事件1。.*事件58。/u);
  assert.match(await memory(), /调整了任务的计划日期（我看到的 · 见过 2 次 · 2026-12-24）/u);
  assert.match(file.content, /tangrow_bot_log_reviewed: true/u);
  assert.equal(file.content.match(/新记 ·/gu)?.length, 1);
  assert.equal((await f.host.read(f.memory.paths().log))!.body.match(/准备了今日简报/gu)?.length, 2);
});

test('review requires both read grants and both automatic switches and does nothing on an idle day', async t => {
  for (const option of ['idle', 'memory', 'log', 'write-memory', 'write-log', 'allowed']) {
    const { f, sent, replies } = await fixture(t, true);
    await f.memory.first();
    assert.ok(await f.confirm(true, option !== 'memory', option !== 'log', true));
    if (option.startsWith('write-')) f.memory.update(option === 'write-log' ? 'log' : 'memory', false);
    if (option !== 'idle') {
      const path = 'Work/Today.md';
      f.vault.app.vault.seedFile(path, '- [ ] Due 📅 2026-12-27');
      f.tasks.push({ path, line: 0, text: 'Due 📅 2026-12-27', done: false });
    }
    const body = '## 今天发生的事\n- 08:00 普通事件\n- 08:01 「你定的」里加了：早起\n\n## 记下的\n';
    const file = f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-26.md', body);
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    replies.push({ important: ['t1'], today: [], later: [], observations: [] });
    await f.bot.briefs.refresh();
    assert.equal(sent.length, option === 'idle' ? 0 : 1);
    assert.equal(sent.join('').includes('普通事件'), !['idle', 'log'].includes(option));
    if (option === 'memory') assert.doesNotMatch(sent.join(''), /早起/u);
    if (option === 'allowed') assert.match(file.content, /tangrow_bot_log_reviewed: true[\s\S]+当天没有记下新的。/u);
    else assert.equal(file.content, body);
    f.bot.stop();
  }
});

test('project decisions remain in their own section across a rename and vanish from requests when archived', async t => {
  const { f, sent, ask, memory } = await fixture(t);
  await f.memory.first();
  const path = 'Project/Bird.md';
  f.vault.app.vault.seedFile(path, 'Private project note');
  f.projects.push({ path: 'Project/Bird', notePath: path, name: 'Bird', status: 'open', notes: [{ path }], tasks: [] });
  await ask('我决定 Bird 的案例用这次发布。');
  assert.match(await memory(), /## 项目 · Bird\n- Bird 的案例用这次发布/u);
  await f.memory.rename('Bird', 'Nightjar');
  f.projects[0]!.name = 'Nightjar';
  await ask('有哪些项目');
  assert.match(sent.at(-1)!, /项目 · Nightjar/u);
  assert.doesNotMatch(sent.at(-1)!, /这次发布|Private project note/u);
  f.projects[0]!.status = 'archived';
  await ask('有哪些项目');
  assert.doesNotMatch(sent.at(-1)!, /Nightjar|这次发布/u);
  assert.match(await memory(), /## 项目 · Nightjar/u);
});

test('a full section combines related attributed items before moving anything out, with original wording and undo', async t => {
  const { f, ask, memory, log } = await fixture(t);
  await f.memory.first();
  const original = '## 关于你\n- ' + '字'.repeat(960) + '\n- 会议排在下午（你说的 · 2026-12-25）\n';
  f.vault.app.vault.seedFile(f.memory.paths().memory, original);
  f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-25.md', '## 记下的\n- 11:30 新记 · 关于你：会议排在下午（你说的 · 2026-12-25）\n');
  await ask('我决定写作排在上午。');
  assert.match(await memory(), /会议排在下午，写作排在上午/u);
  assert.match(await log(), /合并.*原来.*会议排在下午/u);
  assert.doesNotMatch(await log(), /移出/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.equal(await memory(), original);
});

test('root Markdown and folder projects rename only their own heading, with conflicts and archives left untouched', async t => {
  for (const mode of ['file', 'folder', 'duplicate', 'clash', 'nested', 'archive', 'other', 'missing']) {
    const { f, memory } = await fixture(t);
    const original = '## 你定的\n- Atlas.md\n## 项目 · Atlas\n- User text Atlas\n' + (mode === 'clash' ? '## 项目 · Beacon\n- Other\n' : '');
    f.vault.app.vault.seedFile(f.memory.paths().memory, original);
    const folder = mode === 'folder';
    const root = mode === 'other' ? 'Work/' : mode === 'nested' ? 'Projects/Test/' : 'Projects/';
    const from = root + 'Atlas' + (folder ? '' : '.md');
    const to = root + 'Beacon' + (folder ? '' : '.md');
    const project = { name: 'Atlas', status: mode === 'archive' ? 'archived' : 'open',
      path: from, notePath: folder ? null : from, notes: [], tasks: [] };
    if (mode !== 'missing') f.projects.push(project);
    if (mode === 'duplicate') f.projects.push({ ...project, path: 'Projects/Atlas' });
    await f.memory.renamed('Projects', from, to, folder);
    assert.equal(await memory(), ['file', 'folder'].includes(mode) ? original.replace('项目 · Atlas', '项目 · Beacon') : original, mode);
    f.bot.stop();
  }
});

test('a decision is evaluated before a journal append can invalidate the host index', async t => {
  const { f, ask, memory } = await fixture(t);
  await f.memory.first();
  const index = f.host.index;
  f.host.index = () => ({ ...index(), ready: !f.files().some(file => file.content.includes('查找读了')) });
  await ask(goal);
  assert.match(await memory(), /第二章的例子/u);
});

test('empty, unrelated or verbatim model fields cannot turn sensitive personal decisions into memory or log text', async t => {
  const { f, ask, memory, log, replies } = await fixture(t);
  await f.memory.first();
  for (const text of ['我决定下周去体检。', '我决定明年提前还房贷。', '我决定星期一带女儿去上学。', '我决定下个月做手术。',
    'I decided to have surgery next week.', 'I decided to pay off my mortgage this year.', '我决定写作计划先考虑孩子。']) {
    for (const decision of ['', 'Use a project plan.', text]) {
      replies.push({ action: 'finish', decision, blocks: [{ text: 'Fine' }] });
      await ask(text);
    }
  }
  assert.equal(await memory(), '');
  assert.doesNotMatch(await log(), /决定|mortgage|surgery|孩子|体检|房贷|女儿|手术/u);
  assert.equal(await f.memory.command('/记住 下周去体检'), 'saved');
  assert.match(await memory(), /下周去体检/u);
});

test('a hand-edited line retaining an attribution is never treated as the original on replacement', async t => {
  const { f, ask, memory } = await fixture(t);
  await f.memory.first();
  await ask('我决定第二章的例子用去年会议。');
  const file = f.files().find(note => note.path === f.memory.paths().memory)!;
  file.content = file.content.replace('去年会议', '手写的去年会议');
  f.restart();
  await ask('我决定第二章的例子改用今年会议。');
  assert.match(await memory(), /手写的去年会议.*你说的/u);
  assert.match(await memory(), /今年会议.*你说的/u);
});

test('retrying interrupted calibration uses only a completed matching setup receipt and never duplicates rules or logs', async t => {
  const { f, memory, log } = await fixture(t, true);
  const databases = f.host.databases;
  f.host.databases = () => undefined;
  await assert.rejects(f.memory.first('Start with goals.', 'Focus212'));
  assert.ok(f.memory.settings?.first);
  assert.match(await memory(), /Start with goals/u);
  f.host.databases = databases;
  f.restart();
  await f.vault.engine.recover();
  assert.equal(await f.memory.first('Start with goals.', 'Focus212'), 'saved');
  await f.journal.flush();
  assert.equal(f.memory.settings?.first, undefined);
  assert.equal((await memory()).match(/Start with goals/gu)?.length, 1);
  assert.equal((await log()).match(/Start with goals/gu)?.length, 1);
  assert.doesNotMatch(await memory() + await log(), /Focus212/u);
  const other = await fixture(t, true);
  await other.f.memory.remember('Start with goals.');
  await assert.rejects(other.f.memory.first('Start with goals.', 'Focus212'));
  assert.ok(other.f.memory.settings?.first);
});
