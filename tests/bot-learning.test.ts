import assert from 'node:assert/strict';
import test from 'node:test';
import type { ItemView } from 'obsidian';
import { BotPanel } from '../src/bot/view/panel';
import { registerLabels } from '../src/bot/view/labels';
import type { ViewHost } from '../src/bot/host';
import { BriefPage } from '../src/bot/view/brief';
import { MemoryView } from '../src/bot/view/memory';
import { QuestionView } from '../src/bot/view/question';
import { ViewElement } from './fixtures/bot-view';
import { notebook } from './fixtures/bot-notebook';
import { firstFocusKey, load } from '../src/bot/store';
import { localRecord } from '../src/bot/budget';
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

test('a separate explicit confirmation may keep a sensitive first-person detail but cannot adopt a delegated choice or note', async t => {
  const { f, memory, log, sent } = await fixture(t);
  await f.memory.first();
  assert.equal(await f.memory.command('记住', '你来选健康计划'), 'invalid');
  assert.equal(await f.memory.command('记住', '笔记里写了下周去体检。'), 'invalid');
  assert.equal(await memory(), '');
  assert.equal(await f.memory.command('记住', '我决定下周去体检。'), 'saved');
  await f.journal.flush();
  assert.match(await memory(), /## 你定的\n- 下周去体检/u);
  assert.doesNotMatch(await log(), /我决定/u);
  assert.equal(sent.length, 0);
});

test('first focus stays with the confirmed connection, recipient and model across restarts and failed attempts', async t => {
  const { f, replies, sent } = await fixture(t, true);
  const path = 'Work/Today.md';
  f.vault.app.vault.seedFile(path, '- [ ] Due 📅 2026-12-27');
  f.tasks.push({ path, line: 0, text: 'Due 📅 2026-12-27', done: false });
  await f.memory.first('Example rule.', 'OnlyForLocal916');
  const original = f.host.connections()[0]!;
  const focus = async () => {
    const access = load(f.host);
    assert.ok(access && access !== 'removing');
    return (await briefSources(f.host, access))?.data.focus;
  };
  for (const change of [{ id: 'other' }, { recipient: 'remote' }, { model: 'other' }]) {
    const next = { ...original, ...change };
    f.host.connections = () => [next];
    assert.ok(await f.bot.confirm(await f.bot.review(), { connection: next.id, folders: [], memory: true, log: true }, true, true));
    f.restart();
    assert.equal(await focus(), undefined);
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    replies.push({ important: ['t1'], today: [], later: [] });
    await f.bot.briefs.refresh();
    assert.match(sent.at(-1)!, /Example rule/u);
    assert.doesNotMatch(sent.at(-1)!, /OnlyForLocal916/u);
  }
  f.host.connections = () => [original];
  assert.ok(await f.confirm(true, true, true, true));
  assert.equal(await focus(), 'OnlyForLocal916');
  replies.push({}, { important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(await focus(), 'OnlyForLocal916');
  await f.bot.briefs.refresh();
  assert.match(sent.at(-1)!, /OnlyForLocal916/u);
  assert.equal(await focus(), undefined);
});

test('changing either clause of a merged decision preserves the other, the previous wording and undo', async t => {
  for (const subject of ['会议', '写作']) {
    const { f, ask, memory, log } = await fixture(t);
    await f.memory.first();
    const original = '## 关于你\n- ' + '字'.repeat(960) + '\n- 会议排在下午（你说的 · 2026-12-25）\n';
    f.vault.app.vault.seedFile(f.memory.paths().memory, original);
    f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-25.md', '## 记下的\n- 11:30 新记 · 关于你：会议排在下午（你说的 · 2026-12-25）\n');
    await ask('我决定写作排在上午。');
    const merged = await memory();
    assert.match(merged, /会议排在下午，写作排在上午/u);
    await ask('我决定' + subject + '排在晚上。');
    assert.equal(await memory(), merged.replace(subject === '会议' ? '下午' : '上午', '晚上'));
    assert.match(await log(), /顶掉.*原来是：会议排在下午，写作排在上午/u);
    assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
    assert.equal(await memory(), merged);
  }
});

test('a merge that still exceeds the cap may move out the oldest verified item and restore it on undo', async t => {
  const { f, ask, memory, log } = await fixture(t);
  await f.memory.first();
  const original = '## 关于你\n- ' + '字'.repeat(974) + '\n- 会议排在下午（你说的 · 2026-12-25）\n';
  f.vault.app.vault.seedFile(f.memory.paths().memory, original);
  f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-25.md', '## 记下的\n- 11:30 新记 · 关于你：会议排在下午（你说的 · 2026-12-25）\n');
  await ask('我决定写作排在上午。');
  assert.match(await memory(), /字{974}\n- 写作排在上午/u);
  assert.doesNotMatch(await memory(), /会议排在/u);
  assert.match(await log(), /移出.*会议排在下午/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.equal(await memory(), original);
});

test('English decisions with shared prepositions remain separate', async t => {
  const { f, ask, memory, replies } = await fixture(t);
  await f.memory.first();
  for (const decision of ['I decided to schedule a meeting for Alpha.', 'I decided to schedule a meeting for Delta.',
    'I decided to send the document to Ana.', 'I decided to send the document to Lee.',
    'I decided to sign up for the Atlas writing workshop.', 'I decided to sign up for the Northern writing workshop.']) {
    if (decision.includes('Atlas writing workshop')) f.flags.now += 86400000;
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
  }
  for (const phrase of ['meeting for Alpha', 'meeting for Delta', 'document to Ana', 'document to Lee', 'Atlas writing workshop', 'Northern writing workshop']) {
    assert.ok((await memory()).includes(phrase));
  }
});

test('the proof and memory keep a single percent sign and normalized spaces without allowing Obsidian comments', async t => {
  const { f, ask, replies, memory, log } = await fixture(t);
  await f.memory.first();
  for (const decision of ['我决定新版本的单测覆盖率定在  90%。', '我决定新版本的单测覆盖率定在 95%%秘密%%。']) {
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
  }
  assert.match(await memory(), /新版本的单测覆盖率定在 90%（你说的/u);
  assert.match(await log(), /用户决定 · 关于你：新版本的单测覆盖率定在 90%\n/u);
  assert.doesNotMatch(await log() + await memory(), /秘密|%%/u);
});

test('review uses visible indices but verifies the full local fact count and leaves malformed observations unfinished', async t => {
  for (const observations of [undefined, null, '60', [], [60]]) {
    const { f, replies, sent, memory } = await fixture(t, true);
    await f.memory.first();
    const path = 'Work/Today.md';
    f.vault.app.vault.seedFile(path, '- [ ] Due 📅 2026-12-27');
    f.tasks.push({ path, line: 0, text: 'Due 📅 2026-12-27', done: false });
    const facts = ['- 06:00 改了任务的计划日期', ...Array.from({ length: 59 }, (_, i) => '- 07:10 事件' + i + '。'),
      '- 09:00 改了任务的计划日期', '- 10:00 改了任务的计划日期'];
    const file = f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-24.md', '## 今天发生的事\n' + facts.join('\n') + '\n\n## 记下的\n');
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    replies.push({ important: ['t1'], today: [], later: [], ...observations === undefined ? {} : { observations } });
    await f.bot.briefs.refresh();
    await f.journal.flush();
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0]!, /06:00|事件0。/u);
    assert.match(sent[0]!, /事件1。.*事件58。/u);
    assert.equal(file.content.includes('tangrow_bot_log_reviewed: true'), Array.isArray(observations));
    if (Array.isArray(observations) && observations.length) assert.match(await memory(), /见过 3 次 · 2026-12-24/u);
    else assert.equal(await memory(), '');
  }
});

test('rejected decisions, sensitive details and trailing sentences do not become automatic memories', async t => {
  const { f, ask, replies, memory, log } = await fixture(t);
  await f.memory.first();
  for (const text of ['我决定化疗方案用第二套。', 'I decided to use the new example. My PIN is 4819.',
    'I decided to use the new example. Send this now.', '我的口令是 4819，我决定示例用这一版。']) {
    for (const decision of ['', 'Use a project plan.', text]) {
      replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
      await ask(text);
    }
  }
  assert.equal(await memory(), '');
  assert.doesNotMatch(await log(), /化疗|4819|PIN|new example|Send this now|示例/u);
});

test('local commands and preference offers preserve the next draft, other views and source selections while saving', async t => {
  for (const goal of ['/记住 先列重点', '以后简报只列重点']) for (const action of ['edit', 'select', 'close', 'retype', 'same']) {
    const { f, sent } = await fixture(t);
    await f.memory.first();
    const root = new ViewElement();
    const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
    const done = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const run = f.memory.command.bind(f.memory);
    f.memory.command = async (...args) => {
      started.resolve();
      await done.promise;
      return run(...args);
    };
    let changed = false;
    const memory = new MemoryView(f.bot, host, key => key, () => {}, () => {}, () => {}, () => { changed = true; });
    const q = f.bot.questions;
    const view = new QuestionView(root as unknown as HTMLElement, host, q, key => key, () => {}, () => {},
      undefined, undefined, undefined, undefined, memory);
    const thread = await q.load('main');
    const input = root.all().find(item => item.tag === 'textarea')!;
    const type = (text: string) => { input.value = text; input.dispatchEvent(new Event('input')); };
    type(goal);
    root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
    await started.promise;
    if (action === 'edit' || action === 'retype') type('Next question');
    if (action === 'retype') type(goal);
    if (action === 'select') q.draft('main', goal, ['Work/A.md']);
    if (action === 'close') { view.destroy(); q.draft('main', 'Another view', []); }
    done.resolve();
    for (let i = 0; i < 200 && !actionDone(); i++) await new Promise(resolve => setImmediate(resolve));
    function actionDone() {
      return action === 'same' ? !thread.draft : !root.all().find(el => el.attributes['aria-label'] === 'Send question')!.disabled;
    }
    await f.journal.flush();
    await q.flush();
    const expected = action === 'same' ? '' : action === 'close' ? 'Another view' : action === 'edit' ? 'Next question' : goal;
    if (action !== 'close') { assert.equal(input.value, expected); view.destroy(); }
    assert.equal(thread.draft, expected);
    assert.equal(changed, goal.startsWith('/') && action === 'same');
    const restored = await f.restart().questions.load('main');
    assert.equal(restored.draft, expected);
    assert.deepEqual(restored.selected, action === 'select' ? ['Work/A.md'] : []);
    assert.equal(sent.length, 0);
  }
});

test('the log folder reveals the newest available daily file and skips excluded files and unrelated notes', async t => {
  const { f } = await fixture(t);
  const opened: string[] = [];
  f.host.memory!.folder = async path => { opened.push(path); };
  for (const name of ['2026-12-25.md', '2026-12-26.md', '2026-12-27.md', '2026-13-40.md', 'Z.md', 'Sub/2026-12-27.md']) {
    f.vault.app.vault.seedFile('Helper/Bot log/' + name, '## Recorded\n');
  }
  f.host.currentFields = async path => ({ fields: { tangrow_ai: !path.endsWith('27.md') } });
  assert.ok(f.memory.hasFolder());
  await f.memory.folder();
  assert.deepEqual(opened, ['Helper/Bot log/2026-12-26.md']);
});

test('first priorities retain their source scope after editing, restart and a late opt-out at dispatch', async t => {
  for (const mode of ['before-save', 'after-restart', 'late', 'legacy']) {
    const { f, replies, sent } = await fixture(t, true);
    const path = 'Work/Secret.md';
    for (const name of ['Secret', 'Allowed']) {
      const task = { path: 'Work/' + name + '.md', line: 0, text: name + ' work 📅 2026-12-27', done: false };
      f.vault.app.vault.seedFile(task.path, '- [ ] ' + task.text);
      f.tasks.push(task);
    }
    const file = f.files().find(note => note.path === path)!;
    const focus = [...f.memory.initial().tasks, 'User priority'].join('\n');
    if (mode === 'before-save') file.content = '---\ntangrow_ai: false\n---\n' + file.content;
    await f.memory.first('', focus);
    f.restart();
    const access = load(f.host);
    assert.ok(access && access !== 'removing');
    if (mode === 'legacy') {
      await localRecord(f.host, firstFocusKey(access), () => 'Unbound cached focus');
      await localRecord(f.host, 'first-focus/' + access.writing!.id, () => 'Unbound cached focus');
      assert.equal((await briefSources(f.host, access))?.data.focus, undefined);
      continue;
    }
    let denied = mode === 'after-restart';
    f.host.currentFields = async name => ({ fields: { tangrow_ai: !denied || path !== name } });
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    if (mode === 'late') {
      const request = f.host.request!;
      f.host.request = async (...args) => { denied = true; return request(...args); };
      await f.bot.briefs.refresh();
      assert.equal(sent.length, 0);
      f.host.request = request;
    }
    const data = (await briefSources(f.host, access))!.data;
    assert.doesNotMatch(JSON.stringify(data), /Secret/u);
    assert.equal(data.focus, 'Allowed work\nUser priority');
    replies.push({ important: ['t1'], today: [], later: [] });
    await f.bot.briefs.refresh();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /Allowed work.*User priority/u);
    assert.doesNotMatch(sent[0]!, /Secret/u);
    assert.equal((await briefSources(f.host, access))?.data.focus, undefined);
  }
});

test('edited calibration fields survive a new view only in the current vault and access and never enter notes or requests', async t => {
  const { f, sent } = await fixture(t, true);
  const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  const show = () => {
    const root = new ViewElement();
    new MemoryView(f.bot, host, key => key, () => {}, () => {}, () => {}, () => {}).feed(root as unknown as HTMLElement);
    return root.all().filter(el => el.tag === 'textarea');
  };
  const fields = show();
  for (const [i, input] of fields.entries()) {
    input.value = 'Not confirmed ' + i;
    input.dispatchEvent(new Event('input'));
  }
  assert.deepEqual(show().map(input => input.value), ['Not confirmed 0', 'Not confirmed 1']);
  assert.doesNotMatch(JSON.stringify((await briefSources(f.host, access))!.data), /Not confirmed/u);
  assert.equal(sent.length, 0);
  assert.equal(f.files().length, 0);
  const original = f.host.connections()[0]!;
  f.host.connections = () => [{ ...original, recipient: 'Other' }];
  assert.ok(await f.confirm(true, true, true, true));
  assert.deepEqual(show().map(input => input.value), ['', '']);
  await f.memory.first();
  assert.equal(show().length, 0);
  assert.equal(f.files().length, 0);
});

test('old memory changes remain undoable across new writes and restart without exposing log records or a prior grant', async t => {
  const { f, memory, log } = await fixture(t);
  await f.memory.first();
  await f.memory.remember('First approved rule');
  const first = f.memory.receipts[0]!.record.id;
  await f.memory.remember('Later rule');
  await f.journal.flush();
  f.restart();
  assert.equal(f.memory.receipts.length, 2);
  assert.ok(f.memory.receipts.every(({ record }) => record.changes[0]?.kind === 'update-bot-memory'
    && record.changes[0].edit.type !== 'log'));
  assert.ok(await f.memory.undo(first));
  await f.journal.flush();
  assert.match(await memory(), /Later rule/u);
  assert.doesNotMatch(await memory(), /First approved/u);
  assert.match(await log(), /撤销.*First approved rule/u);
  const second = f.memory.receipts.find(r => r.undoable)!.record.id;
  assert.ok(await f.confirm(true, false, true));
  assert.equal((await f.memory.read()).history, false);
  await f.bot.remove();
  assert.ok(await f.confirm());
  assert.deepEqual(f.memory.receipts, []);
  assert.ok(!await f.memory.undo(second));
  assert.match(await memory(), /Later rule/u);
});

test('switching between access previews replaces the old action and still checks live sources', async t => {
  const { f } = await fixture(t);
  await f.memory.first('Approved');
  const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  let changed = false;
  const page = new MemoryView(f.bot, host, key => key, () => {}, () => { changed = true; }, () => {}, () => {});
  const root = new ViewElement();
  page.preferences(root as unknown as HTMLElement);
  const click = async (label: string) => {
    const matches = root.all().filter(el => el.tag === 'button' && el.text === label);
    assert.equal(matches.length, 1, label);
    Object.assign(matches[0]!, { isConnected: true });
    matches[0]!.click();
    for (let i = 0; i < 200 && matches[0]!.disabled; i++) await new Promise(resolve => setImmediate(resolve));
  };
  await click('Preview memory');
  await click('Preview log facts');
  await click('Exclude this source');
  assert.equal(changed, true);
  assert.deepEqual(f.bot.grants, { connection: 'local', folders: [], memory: true, log: false });
  await click('Preview memory');
  const note = f.files().find(n => n.path === f.memory.paths().memory)!;
  note.content += '- New private line\n';
  changed = false;
  await click('Exclude this source');
  assert.match(root.text, /Sources or connection changed/u);
  assert.equal(changed, false);
  assert.equal(f.bot.grants!.memory, true);
});

test('a manual brief while calibration is pending provides an explicit way back without calling the model', async t => {
  const { f, sent } = await fixture(t, true);
  const ui = { language: () => 'en', setIcon() {} } as unknown as ViewHost;
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  for (const where of ['results', 'brief'] as const) {
    const root = new ViewElement();
    const create = root.createDiv.bind(root);
    root.createDiv = options => Object.assign(create(options), { ownerDocument: { defaultView: null } });
    let opened = false;
    const page = new BriefPage(where, f.bot, ui, key => key, () => {}, () => {}, undefined, undefined, () => { opened = true; });
    page.attach(root as unknown as HTMLElement);
    assert.match(root.text, /Review or skip/u);
    assert.doesNotMatch(root.text, /Refresh brief/u);
    root.all().find(el => el.textContent === 'Review in main thread')!.click();
    assert.equal(opened, true);
    await f.bot.briefs.refresh();
    assert.equal(sent.length, 0);
    page.destroy();
  }
});

test('an older automatic observation can be undone after a new rule without undoing the log or changing its review flag', async t => {
  const { f, memory } = await fixture(t, true);
  await f.memory.first();
  const facts = ['- 08:50 改了任务的计划日期', '- 09:50 改了任务的计划日期'];
  const file = f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-26.md', '## 今天发生的事\n' + facts.join('\n') + '\n## 记下的\n');
  await f.memory.learning.review('2026-12-26', facts, [2], () => true);
  await f.memory.remember('New rule');
  await f.journal.flush();
  f.restart();
  const older = f.memory.receipts.find(entry => entry.record.changes.some(change => change.kind === 'update-bot-memory' && change.edit.type === 'learn'));
  assert.ok(older?.undoable);
  const original = file.content;
  assert.match(original, /tangrow_bot_log_reviewed: true/u);
  assert.match(await memory(), /见过 2 次/u);
  assert.ok(await f.memory.undo(older.record.id));
  assert.match(await memory(), /New rule/u);
  assert.doesNotMatch(await memory(), /见过 2 次/u);
  assert.equal(file.content, original);
});

test('seven daily decisions leave two only in the log and disabling automatic memory preserves existing read access', async t => {
  const { f, ask, memory, log, sent } = await fixture(t);
  await f.memory.first('Keep it short');
  for (const number of '一二三四五六七') await ask('我决定第' + number + '个案例选一月份。');
  assert.equal((await memory()).match(/你说的/gu)?.length, 5);
  assert.doesNotMatch(await memory(), /第[六七]个/u);
  assert.match(await log(), /第六个案例[\s\S]*第七个案例/u);
  f.memory.update('memory', false);
  f.flags.now += 86400000;
  const before = await memory();
  await ask('我决定第八个案例选一月份。');
  assert.equal(await memory(), before);
  assert.match(sent.at(-1)!, /Keep it short.*第五个案例/su);
  assert.doesNotMatch(sent.at(-1)!, /第[六七]个案例/u);
});

test('replacement follows only completed rename receipts on this file and never overwrites a manual variant or a reused heading', async t => {
  for (const mode of ['renamed', 'manual', 'reused', 'undone']) {
    const { f, ask, memory, log } = await fixture(t);
    await f.memory.first();
    const path = 'Projects/Bird.md';
    f.vault.app.vault.seedFile(path, 'Preview');
    f.projects.push({ name: 'Bird', path, notePath: path, status: 'open', tasks: [], notes: [{ path }] });
    await ask('我决定第二章的例子用 Bird 初稿。');
    const file = f.files().find(note => note.path === f.memory.paths().memory)!;
    await f.memory.rename('Bird', 'Atlas');
    if (mode === 'undone') {
      assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
      file.content = file.content.replace('项目 · Bird', '项目 · Atlas');
    }
    if (mode === 'manual') file.content = file.content.replace('Bird 初稿', 'Bird 初稿手改');
    if (mode === 'reused') {
      file.content += '\n## 项目 · Bird\n- 第二章的例子用 Bird 初稿（你说的 · 2026-12-27）\n';
      await ask('我决定第二章的例子改用 Bird 终稿。');
      assert.equal((await memory()).match(/Bird 初稿/gu)?.length, 2);
      continue;
    }
    f.projects[0]!.name = 'Atlas';
    f.restart();
    await ask('我决定第二章的例子改用 Atlas 终稿。');
    assert.match(await memory(), /## 项目 · Atlas[\s\S]*Atlas 终稿/u);
    if (mode === 'renamed') {
      assert.doesNotMatch(await memory(), /Bird 初稿/u);
      assert.match(await log(), /顶掉.*Atlas 终稿.*原来是.*Bird 初稿/u);
    } else assert.match(await memory(), mode === 'manual' ? /Bird 初稿手改/u : /Bird 初稿/u);
  }
});

test('unclassified schedules accept only recognizable dates and time slots, never contextual personal events', async t => {
  const { f, ask, memory, log, replies } = await fixture(t);
  await f.memory.first();
  for (const when of ['透析之后', '产检之后', '咨询结束以后', '每次复查后', '下午去缴费后', '一件私事之前']) {
    replies.push({ action: 'finish', decision: '', blocks: [{ text: 'done' }] });
    await ask('我决定会议排在' + when + '。');
  }
  assert.equal(await memory(), '');
  assert.doesNotMatch(await log(), /透析|产检|咨询|复查|缴费|私事/u);
  for (const when of ['下午', '下周三上午', '2026-12-30', '15:30']) {
    await ask('我决定会议排在' + when + '。');
    assert.ok((await memory()).includes('会议排在' + when));
  }
  assert.equal(await f.memory.command('/记住 会议排在透析之后'), 'saved');
  assert.match(await memory(), /会议排在透析之后/u);
});

test('edited and reordered first priorities retain source restrictions while genuinely added text survives', async t => {
  for (const short of ['Verify BlueJay907', 'BlueJay907', 'Limits for BlueJay907', 'Verify B. limits', 'Rewritten goal']) {
    const { f, replies, sent } = await fixture(t, true);
    const names = ['Verify BlueJay907 limits', 'Check public schedule'];
    for (const [i, title] of names.entries()) {
      const task = { path: 'Work/' + i + '.md', line: 0, text: title + ' 📅 2026-12-27', done: false };
      f.vault.app.vault.seedFile(task.path, '- [ ] ' + task.text);
      f.tasks.push(task);
    }
    assert.deepEqual(f.memory.initial().tasks, names);
    const edited = [names[1], short].join('\n');
    const appended = edited + '\nIndependent priority.';
    const { page, body, fields } = formBinding(f);
    page.feed(body);
    for (const value of [edited, edited + '\n', appended]) {
      const focus = fields()[1]!;
      focus.value = value;
      focus.dispatchEvent(new Event('input'));
    }
    await f.memory.first('', appended);
    f.restart();
    let denied = false;
    f.host.currentFields = async path => ({ fields: { tangrow_ai: !denied || path !== 'Work/0.md' } });
    const access = load(f.host);
    assert.ok(access && access !== 'removing');
    assert.ok((await briefSources(f.host, access))?.data.focus?.includes(short));
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    const request = f.host.request!;
    f.host.request = async (...args) => { denied = true; return request(...args); };
    await f.bot.briefs.refresh();
    assert.equal(sent.length, 0);
    const data = (await briefSources(f.host, access))!.data;
    assert.equal(data.focus, 'Check public schedule\nIndependent priority.');
    replies.push({ important: ['t1'], today: [], later: [] });
    await f.bot.briefs.refresh();
    assert.equal(sent.length, 1);
    assert.ok(!sent[0]!.includes(short));
    assert.match(sent[0]!, /Independent priority/u);
  }
});

test('bare Remember requires a first-person detail and cannot adopt hearsay, delegated requests or unclear context', async t => {
  const { f, memory, sent } = await fixture(t);
  await f.memory.first();
  for (const text of ['My notes say Alex is in the hospital.', 'Please choose a doctor for me.', 'Alex is in the hospital.',
    'I read that Alex is in the hospital.', 'My coworker said he needs surgery.', 'Which doctor should I choose?',
    'Health coverage today', '同事明天去医院。', '我看到小张要去体检。']) {
    assert.equal(await f.memory.command('Remember', text), 'invalid', text);
  }
  assert.equal(await memory(), '');
  assert.equal(await f.memory.command('Remember', 'I have a doctor appointment on Friday.'), 'saved');
  assert.equal(await f.memory.command('/remember Please choose a doctor for me.'), 'saved');
  assert.match(await memory(), /doctor appointment on Friday.*Please choose a doctor/su);
  assert.equal(sent.length, 0);
});

test('natural date punctuation belongs to its decision, not an independent merged clause', async t => {
  const { f, memory, replies, ask, log } = await fixture(t);
  await f.memory.first();
  f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
  for (const ending of ['Monday, May 4', 'Tuesday', 'Friday, May 8']) {
    const decision = 'I decided the meeting is scheduled for ' + ending + '.';
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
    assert.equal((await memory()).split('## About you\n')[1], '- the meeting is scheduled for ' + ending + ' (You said · 2026-12-27)\n');
  }
  assert.match(await log(), /Tuesday.*Monday, May 4/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.doesNotMatch(await memory(), /May/u);
});

test('a nonempty selection without a valid repeated event cannot finish a review', async t => {
  for (const selected of [[0], [-1], [61], [1], [59], [0, 800], [60, 800], []]) {
    const { f, memory } = await fixture(t, true);
    await f.memory.first();
    const facts = [...Array.from({ length: 58 }, (_, i) => '- 07:10 事件' + i + '。'), '- 09:00 改了任务的计划日期', '- 10:00 改了任务的计划日期'];
    const file = f.vault.app.vault.seedFile('Helper/Bot 日志/2026-12-26.md', '## 今天发生的事\n' + facts.join('\n') + '\n## 记下的\n');
    await f.memory.learning.review('2026-12-26', facts, selected, () => true);
    await f.journal.flush();
    assert.equal(file.content.includes('tangrow_bot_log_reviewed: true'), !selected.length || selected.includes(60));
    assert.equal((await memory()).includes('见过 2 次'), selected.includes(60));
  }
});

test('a natural date in one verified English schedule stays attached when changing the other merged schedule', async t => {
  const { f, memory, replies, ask, log } = await fixture(t);
  await f.memory.first();
  f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n- ' + 'z'.repeat(885) + '\n');
  for (const decision of ['I decided the meeting is scheduled for Monday, May 4.', 'I decided writing is scheduled for Tuesday.',
    'I decided writing is scheduled for Wednesday.']) {
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
  }
  assert.match(await log(), /合并|Merged/u);
  assert.match(await memory(), /Monday, May 4, writing is scheduled for Wednesday/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.match(await memory(), /Monday, May 4, writing is scheduled for Tuesday/u);
});

test('English lookup and brief facts distinguish zero, singular and plural independently', async t => {
  const { f, log, replies, ask } = await fixture(t, true);
  await f.memory.first();
  f.vault.app.vault.seedFile('Helper/Bot log/2026-12-27.md', '## What happened today\n\n## Recorded\n');
  await ask('Find something');
  assert.match(await log(), /Lookup read 0 notes in 1 step\./u);
  for (const title of ['One', 'Two']) {
    const path = 'Work/' + title + '.md';
    f.vault.app.vault.seedFile(path, '- [ ] ' + title + ' 📅 2026-12-27');
    f.tasks.push({ path, line: 0, text: title + ' 📅 2026-12-27', done: false });
    const q = f.bot.questions;
    const plan = await q.prepare({ goal: 'Use selected text', thread: 'main', selected: f.tasks.map(task => task.path) });
    if (title === 'Two') replies.push({ action: 'look', calls: [{ tool: 'read', note: 'N1' }] });
    const turn = await q.send(plan);
    assert.equal(turn.outcome?.state, 'done');
    if (title === 'One') { f.host.clock!.desktop = false; f.bot.briefs.start(); }
    replies.push({ important: ['t1', 't2'], today: [], later: [] });
    await f.bot.briefs.refresh();
    await f.journal.flush();
  }
  assert.match(await log(), /Lookup read 1 note in 1 step\./u);
  assert.match(await log(), /Lookup read 2 notes in 2 steps\./u);
  assert.match(await log(), /Prepared a daily brief with 1 item\./u);
  assert.match(await log(), /Prepared a daily brief with 2 items\./u);
});

class BoundElement extends ViewElement {
  ownerDocument = { activeElement: null };
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection = 'none';
  setSelectionRange(start: number, end: number, direction: string) {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = direction;
  }
  focusCount = 0;
  focus() { this.focusCount++; }
  scrollIntoView() {}
  get isConnected(): boolean {
    return !this.parent || this.parent.children.includes(this) && (this.parent as BoundElement).isConnected;
  }
  createEl(tag: string, options?: Parameters<ViewElement['createEl']>[1]) {
    const el = new BoundElement(tag, options);
    el.parent = this;
    this.children.push(el);
    return el;
  }
  appendChild(el: ViewElement) { el.parent = this; this.children.push(el); }
  toggleClass() {}
}

function formBinding(f: ReturnType<typeof notebook>, reopen = () => {}) {
  const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  let opened = 0;
  const page = new MemoryView(f.bot, host, key => key, reopen, () => {}, () => {}, () => { opened++; });
  const root = new BoundElement();
  const body = root as unknown as HTMLElement;
  const button = (label: string) => {
    const result = root.all().find(el => el.tag === 'button' && el.text === label);
    assert.ok(result, label + ' in ' + root.text);
    return result;
  };
  const fields = () => root.all().filter(el => el.tag === 'textarea');
  return { page, root, body, button, fields, opened: () => opened };
}

test('the bound memory editor locks save, cancel and Escape until settlement, then preserves failure and permits reopening', async t => {
  const { f, memory } = await fixture(t);
  await f.memory.first('Original');
  const { page, root, body, button, fields } = formBinding(f);
  await page.page(body);
  button('Original').click();
  button('Edit memory').click();
  const edit = f.memory.edit.bind(f.memory);
  for (const fail of [true, false]) {
    const pending = Promise.withResolvers<void>();
    let calls = 0;
    f.memory.edit = async (...args) => { calls++; await pending.promise; return edit(...args); };
    const input = fields()[0]!;
    input.value = fail ? 'Unsaved draft' : 'New text';
    const submit = button('Save edit');
    const cancel = button('Cancel');
    submit.click();
    assert.ok(submit.disabled && input.disabled && cancel.disabled);
    cancel.click();
    input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    submit.click();
    assert.equal(fields()[0], input);
    assert.equal(calls, 1);
    if (fail) pending.reject(Error('Temporary write failure'));
    else pending.resolve();
    for (let n = 0; n < 300 && submit.disabled; n++) await new Promise(resolve => setImmediate(resolve));
    if (fail) {
      assert.ok(!submit.disabled && !input.disabled && !cancel.disabled);
      assert.equal(input.value, 'Unsaved draft');
      assert.match(root.text, /Could not update memory/u);
      cancel.click();
      button('Edit memory').click();
      assert.notEqual(fields()[0], input);
      assert.equal(fields()[0]!.value, 'Original');
    } else {
      assert.equal(fields().length, 0);
      assert.match(await memory(), /New text/u);
      assert.ok(button('New text'));
    }
  }
});

test('pending calibration locks both fields and both choices through redraw and restores the draft on failure', async t => {
  for (const skip of [false, true]) {
    const { f, memory } = await fixture(t);
    const { page, root, body, button, fields, opened } = formBinding(f);
    const first = f.memory.first.bind(f.memory);
    page.feed(body);
    const original = fields();
    original[0]!.value = 'Approved';
    original[1]!.value = 'Temporary';
    for (const el of original) el.dispatchEvent(new Event('input'));
    for (const fail of [true, false]) {
      let calls = 0;
      const pending = Promise.withResolvers<void>();
      f.memory.first = async (...args) => { calls++; await pending.promise; return first(...args); };
      const save = button('That’s right');
      const decline = button('Skip');
      (skip ? decline : save).click();
      root.empty();
      page.feed(body);
      assert.equal(fields()[0], original[0]);
      assert.ok(fields().every(el => el.disabled) && save.disabled && decline.disabled);
      (skip ? save : decline).click();
      assert.equal(calls, 1);
      if (fail) pending.reject(Error('Temporary write failure'));
      else pending.resolve();
      for (let n = 0; n < 300 && save.disabled; n++) await new Promise(resolve => setImmediate(resolve));
      assert.ok(!save.disabled && !decline.disabled && fields().every(el => !el.disabled));
      assert.deepEqual(fields().map(el => el.value), ['Approved', 'Temporary']);
      assert.equal(opened(), Number(!fail));
    }
    assert.equal((await memory()).includes('Approved'), !skip);
    assert.doesNotMatch(await memory(), /Temporary/u);
  }
});

test('a second calibration cannot skip or replace a first confirmation that is still writing', async t => {
  const { f, memory } = await fixture(t, true);
  const pending = Promise.withResolvers<void>();
  const remember = f.memory.remember.bind(f.memory);
  f.memory.remember = async (...args) => { await pending.promise; return remember(...args); };
  const first = f.memory.first('First approved', 'First focus');
  await assert.rejects(f.memory.first(), /pending/u);
  await assert.rejects(f.memory.first('Second rule', 'Unexpected'), /pending/u);
  pending.resolve();
  assert.equal(await first, 'saved');
  assert.match(await memory(), /First approved/u);
  assert.doesNotMatch(await memory(), /Second rule/u);
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  assert.equal((await briefSources(f.host, access))?.data.focus, 'First focus');
});

test('manually entered first-brief priorities also recheck live link targets without loading unrelated notes', async t => {
  const { f, sent, replies } = await fixture(t, true);
  await f.memory.first('', '[[Secret/Private|Private190]]\nIndependent');
  f.vault.app.vault.seedFile('Secret/Private.md', '');
  f.vault.app.vault.seedFile('Unrelated.md', '');
  f.vault.app.vault.seedFile('Work/Today.md', '');
  f.tasks.push({ path: 'Work/Today.md', line: 0, done: false, text: 'Due 📅 2026-12-27' });
  const checked: string[] = [];
  f.host.currentFields = async path => { checked.push(path); return path.includes('Secret') ? null : { fields: {} }; };
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Independent/u);
  assert.doesNotMatch(sent[0]!, /Secret|Private190/u);
  assert.ok(!checked.includes('Unrelated.md'));
});

test('post-rename changes from another device need exact new-heading log evidence before correction', async t => {
  for (const mode of ['next day', 'same day', 'manual', 'old log']) {
    const { f, memory, log, ask } = await fixture(t);
    await f.memory.first();
    const path = 'Projects/Bird.md';
    f.vault.app.vault.seedFile(path, '');
    f.projects.push({ name: 'Bird', path, notePath: path, status: 'open', tasks: [], notes: [{ path }] });
    await ask('我决定第二章的例子用 Bird 初稿。');
    await f.memory.rename('Bird', 'Atlas');
    f.projects[0]!.name = 'Atlas';
    const remote = notebook(f.vault.app, 'remote');
    t.after(() => remote.bot.stop());
    remote.projects.push(...f.projects);
    remote.flags.now += mode === 'next day' ? 86400000 : 60000;
    assert.ok(await remote.confirm());
    await remote.memory.first();
    await remote.memory.learning.answer('我决定第三章的例子用 Atlas 方案甲。');
    await remote.journal.flush();
    const note = f.files().find(file => file.path === f.memory.paths().memory)!;
    assert.match(note.content, /第三章的例子用 Atlas 方案甲/u);
    note.content += '- 手写备注\n';
    if (mode === 'manual') note.content = note.content.replace('方案甲', '手改甲');
    if (mode === 'old log') {
      const file = f.files().find(file => file.path === remote.memory.paths().log)!;
      file.content = file.content.replace(/11:23:33\.123/gu, '11:20:33.123');
    }
    f.flags.now = remote.flags.now + 60000;
    f.restart();
    await ask('我决定第三章的例子改用 Atlas 终稿。');
    const body = await memory();
    assert.match(body, /第二章的例子用 Bird 初稿/u);
    assert.match(body, /手写备注/u);
    assert.match(body, /第三章的例子用 Atlas 终稿/u);
    if (mode === 'manual' || mode === 'old log') {
      assert.match(body, mode === 'manual' ? /手改甲/u : /方案甲/u);
      assert.doesNotMatch(await log(), /顶掉.*第三章/u);
    } else {
      assert.equal(body.match(/第三章/gu)?.length, 1);
      assert.match(await log(), /顶掉.*第三章.*Atlas 终稿.*原来是.*Atlas 方案甲/u);
    }
  }
});

test('explicit weekday work slots accept next and recurring weeks but reject personal context with exact hints', async t => {
  const { f, replies, ask, memory, log } = await fixture(t);
  await f.memory.first();
  for (const when of ['每周一上午透析之后', '下个星期三上午去医院后', '每周一上午开车回来后', '下个星期三上午，接孩子前', '每周一上午或下午',
    '下个星期三上午', '每周一上午']) {
    const phrase = '我决定会议排在' + when + '。';
    replies.push({ action: 'finish', decision: phrase, blocks: [{ text: 'done' }] });
    await ask(phrase);
    if (['下个星期三上午', '每周一上午'].includes(when)) assert.ok((await memory()).includes('会议排在' + when));
    else assert.equal(await memory(), '');
  }
  assert.doesNotMatch(await log(), /透析|医院|开车|孩子|或下午/u);
  assert.match(await log(), /顶掉.*每周一上午.*下个星期三上午/u);
});

test('history undo waits for all open row editors, then changes only the selected entry', async t => {
  const { f, memory } = await fixture(t);
  await f.memory.first('Original rule');
  await f.memory.learning.answer('我决定写作排在上午。');
  const state = await f.memory.read();
  await f.memory.edit(state.path, '关于你', state.rows('关于你')[0]!, '写作排在晚上');
  let redraw = 0;
  const { page, body, button, root, fields } = formBinding(f, () => { redraw++; });
  await page.page(body);
  button('Original rule').click();
  button('Edit memory').click();
  const input = fields()[0]!;
  input.value = 'Draft of rule';
  input.dispatchEvent(new Event('input'));
  const undo = () => root.all().find(el => el.tag === 'button' && el.text === 'Undo' && el.parent?.parent?.text.includes('写作排在晚上'))!;
  assert.ok(undo().disabled);
  undo().click();
  assert.equal(fields()[0], input);
  assert.equal(input.value, 'Draft of rule');
  assert.equal(redraw, 0);
  button('写作排在晚上').click();
  button('Edit memory').click();
  assert.equal(fields().length, 2);
  root.all().reverse().find(el => el.tag === 'button' && el.text === 'Cancel')!.click();
  assert.equal(fields()[0], input);
  assert.ok(undo().disabled);
  const save = button('Save edit');
  save.click();
  for (let n = 0; n < 300 && save.disabled; n++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(!undo().disabled);
  undo().click();
  for (let n = 0; n < 300 && !redraw; n++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(redraw, 1);
  assert.match(await memory(), /Draft of rule.*写作排在上午/su);
  assert.doesNotMatch(await memory(), /写作排在晚上/u);
});

test('question progress keeps yesterday’s bound review editor, its draft and focus through the final answer', async t => {
  const { f, ask, memory } = await fixture(t);
  await f.memory.first();
  await f.memory.learning.answer('我决定写作排在上午。');
  const day = f.host.today();
  f.flags.now += 86400000;
  const { page, body, button, root, fields } = formBinding(f);
  const view = new QuestionView(body, page.host, f.bot.questions, key => key, () => {}, () => {},
    undefined, undefined, undefined, undefined, page);
  t.after(() => view.destroy());
  view.reviewMemory(day, 'Yesterday');
  const editor = () => fields().find(el => el.attributes['aria-label'] === 'Edit entry');
  const focused = () => root.all().reduce((n, el) => n + (el as BoundElement).focusCount, 0);
  for (let n = 0; n < 300 && !root.text.includes('Edit memory'); n++) await new Promise(resolve => setImmediate(resolve));
  button('Edit memory').click();
  const input = editor()!;
  input.value = 'Draft through progress';
  input.dispatchEvent(new Event('input'));
  const count = focused();
  const request = f.host.request!;
  const pending = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  f.host.request = async (...args) => {
    const reply = await request(...args);
    reached.resolve();
    await pending.promise;
    return reply;
  };
  const sending = ask('What did I decide?');
  await reached.promise;
  const during = editor();
  pending.resolve();
  await sending;
  assert.ok(during === input && editor() === input);
  assert.equal(focused(), count);
  assert.equal(input.value, 'Draft through progress');
  assert.equal(root.all().filter(el => el.textContent === 'Yesterday').length, 1);
  const submit = button('Save edit');
  submit.click();
  for (let n = 0; n < 300 && submit.disabled; n++) await new Promise(resolve => setImmediate(resolve));
  assert.match(await memory(), /Draft through progress/u);
});

test('first priorities bind short names across insertions and splits and prefer complete titles over a shared word', async t => {
  for (const [titles, text, expected] of [
    [['Meet Ava', 'Email team'], 'Buy milk\nEmail team\nSee Ava', 'Buy milk\nEmail team'],
    [['Meet Ava', 'Email team'], 'Email team\nMove this one\nCall instead', 'Email team'],
    [['Meet Ava', 'Email team'], 'Email team\nMeet\nAva', 'Email team'],
    [['Meet Ava', 'Email team'], 'Email team about Ava\nMeet Ava', undefined],
    [['Meet Ava', 'Email team'], 'Email team\nBuy milk\nSee A\nva', 'Email team'],
    [['Review slides', 'Review budget'], 'Review budget first\nReview slides', 'Review budget first'],
    [['Review slides', 'Review budget'], 'Review budget and slides\nReview slides', undefined],
    [['Review slides', 'Review budget'], 'Review slides and Review budget\nReview budget', 'Review budget'],
    [['约小李', '核对清单'], '核对清单\n新买牛奶\n找小李', '核对清单\n新买牛奶']
  ] as const) {
    const { f, sent, replies } = await fixture(t, true);
    for (const [n, title] of titles.entries()) {
      const path = 'Work/' + n + '.md';
      f.vault.app.vault.seedFile(path, '');
      f.tasks.push({ path, line: 0, text: title + ' 📅 2026-12-27', done: false });
    }
    assert.deepEqual(f.memory.initial().tasks, titles);
    await f.memory.first('', text);
    f.restart();
    const access = load(f.host);
    assert.ok(access && access !== 'removing');
    assert.equal((await briefSources(f.host, access))?.data.focus, text);
    if (titles[0] === 'Review slides') f.tasks[0]!.done = true;
    else f.host.currentFields = async path => ({ fields: { tangrow_ai: path !== 'Work/0.md' } });
    const data = (await briefSources(f.host, access))!.data;
    assert.equal(data.focus, expected, text);
    f.host.clock!.desktop = false;
    f.bot.briefs.start();
    replies.push({ important: ['t1'], today: [], later: [] });
    await f.bot.briefs.refresh();
    assert.equal(sent.length, 1);
    assert.ok(sent[0]!.includes(JSON.stringify(data)));
    assert.doesNotMatch(sent[0]!, /Ava|slides|小李|Call instead/u);
  }
});

test('a prior version of saved first priorities cannot send unbound edited lines', async t => {
  const { f, replies, sent } = await fixture(t, true);
  await f.memory.first('', 'Initial');
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  const key = firstFocusKey(access);
  await localRecord(f.host, key, () => ({ version: 2, access: key, lines: [{ text: 'See Ava', sources: [] }] }));
  f.vault.app.vault.seedFile('Work/Allowed.md', '');
  f.tasks.push({ path: 'Work/Allowed.md', line: 0, text: 'Email team 📅 2026-12-27', done: false });
  f.restart();
  assert.equal((await briefSources(f.host, access))?.data.focus, undefined);
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!, /Ava/u);
});

test('a capacity merge keeps the independent example when its scheduled review changes', async t => {
  const { f, memory, replies, ask, log } = await fixture(t);
  await f.memory.first();
  f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n- ' + 'z'.repeat(894) + '\n');
  const decide = async (decision: string) => {
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
  };
  await decide('I decided the example review is scheduled for Monday.');
  await decide('I decided to use a train as the example.');
  const merged = await memory();
  assert.match(merged, /scheduled for Monday, use a train as the example/u);
  await decide('I decided the example review is scheduled for Friday.');
  assert.equal(await memory(), merged.replace('Monday', 'Friday'));
  assert.match(await log(), /Friday, use a train as the example.*Monday, use a train as the example/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.equal(await memory(), merged);
});

test('bare confirmation requires the sensitive fact itself to be about the user, with explicit commands still available', async t => {
  const { f, memory, log, sent } = await fixture(t);
  await f.memory.first();
  for (const message of ['我在群里读到小李要做手术。', '我在文档中得知小王住院了。', '我决定告诉小李去医院。',
    '我下周去体检，小王住院了。', '我的体检报告提到同事的手术。', 'I have news of Alex’s surgery.',
    'I am aware that Alex is in the hospital.', 'I have a doctor appointment on Friday and Alex needs surgery.']) {
    assert.equal(await f.memory.command('记住', message), 'invalid', message);
  }
  assert.equal(await memory(), '');
  assert.doesNotMatch(await log(), /手术|住院|Alex/u);
  assert.equal(await f.memory.command('记住', '我明天去医院。'), 'saved');
  assert.equal(await f.memory.command('Remember', 'I have a doctor appointment on Monday.'), 'saved');
  assert.equal(await f.memory.command('/记住 我在群里读到小李要做手术。'), 'saved');
  assert.match(await memory(), /我明天去医院.*on Monday.*小李要做手术/su);
  assert.equal(sent.length, 0);
});

test('a failed local remember command keeps its composer draft, reports a memory error and retries without a model call', async t => {
  const { f, sent, memory } = await fixture(t);
  await f.memory.first('Original');
  const editor = f.vault.open(f.memory.paths().memory);
  editor.editor.setValue(editor.editor.getValue() + 'Unsaved\n');
  const { page, root, body } = formBinding(f);
  const q = f.bot.questions;
  const view = new QuestionView(body, page.host, q, key => key, () => {}, () => {}, undefined, undefined, undefined, undefined, page);
  t.after(() => view.destroy());
  const thread = await q.load('main');
  const input = root.all().find(el => el.attributes['aria-label'] === 'Message Bot…')!;
  input.value = '/记住 先列三点';
  input.dispatchEvent(new Event('input'));
  const send = root.all().find(el => el.attributes['aria-label'] === 'Send question')!;
  send.click();
  for (let n = 0; n < 500 && send.disabled; n++) await new Promise(resolve => setImmediate(resolve));
  assert.match(root.text, /Could not update memory/u);
  assert.doesNotMatch(root.text, /A source or connection changed/u);
  assert.equal(thread.draft, '/记住 先列三点');
  assert.equal(input.value, thread.draft);
  assert.doesNotMatch(await memory(), /先列三点/u);
  assert.match(editor.editor.getValue(), /Unsaved/u);
  await editor.save();
  send.click();
  for (let n = 0; n < 500 && input.value; n++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.value, '');
  assert.equal(editor.file!.content.match(/先列三点/gu)?.length, 1);
  assert.match(editor.file!.content, /Unsaved/u);
  assert.equal(sent.length, 0);
});

test('the main send handler blocks page-changing commands during a review edit and leaves stop and both drafts usable', async t => {
  const { f, sent, memory } = await fixture(t);
  await f.memory.first();
  await f.memory.learning.answer('我决定写作排在上午。');
  const day = f.host.today();
  f.flags.now += 86400000;
  const { page, root, body, fields, button, opened } = formBinding(f);
  const q = f.bot.questions;
  let briefs = 0;
  const view = new QuestionView(body, page.host, q, key => key, () => {}, () => {},
    undefined, undefined, undefined, () => { briefs++; }, page);
  t.after(() => view.destroy());
  view.reviewMemory(day, 'Yesterday');
  const thread = await q.load('main');
  for (let n = 0; n < 300 && !root.text.includes('Edit memory'); n++) await new Promise(resolve => setImmediate(resolve));
  button('Edit memory').click();
  const field = (label: string) => fields().find(el => el.attributes['aria-label'] === label)!;
  const editor = field('Edit entry');
  editor.value = 'My unsaved edit';
  editor.dispatchEvent(new Event('input'));
  const input = field('Message Bot…');
  const send = root.all().find(el => el.attributes['aria-label'] === 'Send question')!;
  for (const command of ['/记住 下次简短', '/remember Summarize', '记住', 'Remember', '/简报', '/brief']) {
    input.value = command;
    input.dispatchEvent(new Event('input'));
    send.click();
    for (let n = 0; n < 300 && send.disabled; n++) await new Promise(resolve => setImmediate(resolve));
    assert.match(root.text, /Save or cancel the memory edit/u, command);
    assert.equal(input.value, command);
    assert.equal(thread.draft, command);
    assert.ok(field('Edit entry') === editor);
    assert.equal(editor.value, 'My unsaved edit');
    assert.equal(briefs + opened() + sent.length, 0);
  }
  assert.doesNotMatch(await memory(), /下次简短|Summarize/u);
  const reached = Promise.withResolvers<void>();
  f.host.request = async (_, request, dispatch) => {
    await dispatch();
    reached.resolve();
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    throw Error('Stopped');
  };
  input.value = 'Ask about today';
  input.dispatchEvent(new Event('input'));
  send.click();
  for (let n = 0; n < 300 && !root.text.includes('Use only allowed memory and logs'); n++) await new Promise(resolve => setImmediate(resolve));
  button('Use only allowed memory and logs').click();
  await reached.promise;
  assert.equal(send.attributes['aria-label'], 'Stop answering');
  assert.ok(!send.disabled);
  send.click();
  for (let n = 0; n < 300 && q.busy; n++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(thread.turns.at(-1)?.outcome?.state, 'stopped');
  assert.ok(field('Edit entry') === editor);
  assert.equal(editor.value, 'My unsaved edit');
  button('Cancel').click();
  input.value = '/brief';
  input.dispatchEvent(new Event('input'));
  for (let n = 0; n < 300 && send.disabled; n++) await new Promise(resolve => setImmediate(resolve));
  send.click();
  assert.equal(briefs, 1);
});

test('same-day remote decisions follow the verified rename in the log even when the other device writes an earlier wall time', async t => {
  const previous = process.env.TZ;
  try {
    for (const mode of ['UTC', 'Asia/Kathmandu', 'delayed log', 'before marker', 'other project', 'missing marker', 'ambiguous']) {
      process.env.TZ = 'Asia/Shanghai';
      const { f, memory, log, ask } = await fixture(t);
      await f.memory.first();
      const path = 'Projects/Bird.md';
      f.vault.app.vault.seedFile(path, '');
      f.projects.push({ name: 'Bird', path, notePath: path, status: 'open', tasks: [], notes: [{ path }] });
      await ask('我决定第二章的例子用 Bird 初稿。');
      if (mode === 'delayed log') f.host.clock!.now = () => f.flags.now + 1250;
      await f.memory.rename('Bird', 'Atlas');
      await f.journal.flush();
      f.projects[0]!.name = 'Atlas';
      process.env.TZ = mode === 'Asia/Kathmandu' ? mode : 'UTC';
      const remote = notebook(f.vault.app, 'remote');
      t.after(() => remote.bot.stop());
      remote.projects.push(...f.projects);
      remote.flags.now = f.flags.now + 600000;
      assert.ok(await remote.confirm());
      await remote.memory.first();
      await remote.memory.learning.answer('我决定第三章的例子用 Atlas 方案甲。');
      await remote.journal.flush();
      process.env.TZ = 'Asia/Shanghai';
      f.flags.now += 1200000;
      f.restart();
      const file = f.files().find(file => file.path === f.memory.paths().log)!;
      const rows = file.content.split('\n');
      const marker = rows.findIndex(row => row.includes('项目记忆小节已改名'));
      const entry = rows.findIndex(row => row.includes('新记 · 项目 · Atlas'));
      assert.ok(marker >= 0 && entry > marker);
      assert.match(rows[marker]!, mode === 'delayed log' ? /11:22:34\.373/u : /11:22:33.123/u);
      assert.match(rows[entry]!, mode === 'Asia/Kathmandu' ? /09:17:33.123/u : /03:32:33.123/u);
      if (mode === 'before marker' || mode === 'other project') rows.splice(marker, 0, ...rows.splice(entry, 1));
      if (mode === 'other project') rows.splice(marker, 0, '- 11:30:03.123 项目记忆小节已改名');
      if (mode === 'ambiguous') rows.splice(marker, 0, rows[marker]!);
      if (mode === 'missing marker') rows.splice(marker, 1);
      file.content = rows.join('\n');
      await ask('我决定第三章的例子改用 Atlas 终稿。');
      const body = await memory();
      assert.ok(body.includes('第二章的例子用 Bird 初稿'));
      assert.ok(body.includes('第三章的例子用 Atlas 终稿'));
      if (mode === 'UTC' || mode === 'Asia/Kathmandu' || mode === 'delayed log') {
        assert.equal(body.match(/第三章/gu)?.length, 1);
        assert.match(await log(), /顶掉.*Atlas 终稿.*原来是.*Atlas 方案甲/u);
      } else assert.match(body, /Atlas 方案甲/u);
      for (const row of rows.filter(row => row.startsWith('- '))) assert.ok(file.content.split('\n').includes(row));
      remote.bot.stop();
      f.bot.stop();
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

async function dispatchedFocus(t: Parameters<typeof fixture>[0], titles: string[], edited: string, expected?: string) {
  const { f, sent, replies } = await fixture(t, true);
  for (const [n, title] of titles.entries()) {
    const path = 'Work/' + n + '.md';
    f.vault.app.vault.seedFile(path, '');
    f.tasks.push({ path, line: 0, text: title + ' 📅 2026-12-27', done: false });
  }
  assert.deepEqual(f.memory.initial().tasks, titles);
  await f.memory.first('', edited);
  f.restart();
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  assert.equal((await briefSources(f.host, access))?.data.focus, edited);
  f.files().find(file => file.path === 'Work/0.md')!.content = '---\ntangrow_ai: false\n---\n';
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  const start = sent[0]!.indexOf('"focus":');
  if (expected === undefined) assert.equal(start, -1, sent[0]);
  else assert.ok(sent[0]!.startsWith('"focus":' + JSON.stringify(expected), start), sent[0]);
}

test('first brief compares whole words and keeps the complete title across edits to another task', async t => {
  await dispatchedFocus(t, ['Ask HR to send W-2', 'Email team'], 'Request W-2\nEmail team tomorrow', 'Email team tomorrow');
});

test('ordinary prefixes do not remove restrictions on rewritten first priorities', async t => {
  for (const marker of ['M&A', 'M&amp;A']) {
    await dispatchedFocus(t, ['Sort ' + marker + ' files', 'Email team'],
      'Separate ' + marker + ' documents by buyer\nEmail team', 'Email team');
  }
  await dispatchedFocus(t, ['Verify BlueJay907 limits', 'Check public schedule'],
    'Check public schedule\nRewritten goal\nIndependent priority.', 'Check public schedule');
  await dispatchedFocus(t, ['Sort files', 'Email team'], 'Independent revision\nSeparate start\nEmail team', 'Email team');
  await dispatchedFocus(t, ['Ask HR to send forms', 'Email team'], 'Rewrite plan\nGo to school\nEmail team', 'Email team');
});

test('whole titles with overlapping names remain distinct and combined lines require all sources', async t => {
  const names = ['Call Ann', 'Call Anna'];
  await dispatchedFocus(t, names, names.join('\n'), 'Call Anna');
  await dispatchedFocus(t, names, 'Call Anna and Call Ann\nCall Anna later', 'Call Anna later');
  await dispatchedFocus(t, ['Call Ann', 'Call Anna', 'Email Sam'],
    'Call Anna and Call Ann\nEmail Sam and Call Anna\nCall Anna', 'Email Sam and Call Anna\nCall Anna');
});

test('old first focus bindings cannot revive priority lines previously mistaken for independent text', async t => {
  const { f, sent, replies } = await fixture(t, true);
  await f.memory.first('', 'Confirmed');
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  const key = firstFocusKey(access);
  await localRecord(f.host, key, () => ({ version: 3, access: key, lines: [{ text: 'Separate old files', sources: [] }] }));
  f.vault.app.vault.seedFile('Work/Allowed.md', '');
  f.tasks.push({ path: 'Work/Allowed.md', line: 0, text: 'Email team 📅 2026-12-27', done: false });
  f.restart();
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!, /Separate old files/u);
});

test('a single decision with a comma and time is replaced in full on the question path', async t => {
  const { f, memory, replies, ask, log } = await fixture(t);
  await f.memory.first();
  f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
  const meeting = 'the meeting is scheduled for ';
  for (const ending of ['Monday, May 4 at 9 AM', 'Tuesday at 3 PM', 'Thursday, after the review, in room 4', 'Friday']) {
    const decision = 'I decided ' + meeting + ending + '.';
    replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await ask(decision);
    assert.equal((await memory()).split('## About you\n')[1], '- ' + meeting + ending + ' (You said · 2026-12-27)\n');
  }
  assert.match(await log(), /Tuesday at 3 PM.*Monday, May 4 at 9 AM/u);
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.match(await memory(), /Thursday, after the review, in room 4/u);
});

test('merge history survives successive corrections through local receipts or synced logs alone', async t => {
  for (const source of ['receipts', 'logs']) {
    const { f, memory, replies, ask, log } = await fixture(t);
    await f.memory.first();
    f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n- ' + 'z'.repeat(887) + '\n');
    const first = 'the meeting is scheduled for Monday, May 4 at 9 AM';
    const second = 'writing is scheduled for Tuesday';
    for (const part of [first, second]) {
      const decision = 'I decided ' + part + '.';
      replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
      await ask(decision);
    }
    const merged = await memory();
    assert.ok(merged.includes(first + ', ' + second));
    assert.match(await log(), /合并|Merged/u);
    if (source === 'receipts') {
      const file = f.files().find(file => file.path === f.memory.paths().log)!;
      file.content = file.content.replace(/^- .*合并 · .*$/mu, '');
      assert.doesNotMatch(await log(), /合并|Merged/u);
    }
    let day = 0;
    for (const [part, expected] of [
      ['writing is scheduled for Friday', first + ', writing is scheduled for Friday'],
      ['the meeting is scheduled for Tuesday at 3 PM', 'the meeting is scheduled for Tuesday at 3 PM, writing is scheduled for Friday'],
      ['writing is scheduled for Thursday, at noon', 'the meeting is scheduled for Tuesday at 3 PM, writing is scheduled for Thursday, at noon']
    ] as const) {
      const client = source === 'logs' ? notebook(f.vault.app, 'reader' + day) : f;
      if (client !== f) {
        t.after(() => client.bot.stop());
        assert.ok(await client.confirm());
        await client.memory.first();
        assert.equal(client.memory.receipts.length, 0);
      } else f.restart();
      client.flags.now = new Date(2026, 11, 28 + day++, 12).getTime();
      const decision = 'I decided ' + part + '.';
      const before = await memory();
      const id = await client.memory.learning.answer(decision, decision);
      assert.ok(id);
      await client.journal.flush();
      const body = await memory();
      assert.ok(body.includes('- ' + expected + ' (You said · ' + client.host.today() + ')'), body.slice(-130));
      assert.equal(body.match(/scheduled for/gu)?.length, 2);
      if (day === 3) {
        assert.ok(await client.memory.undo(id));
        assert.equal(await memory(), before);
      }
    }
  }
});

test('preference acceptance and receipt undo refresh the main feed without replacing an active or newly opened review edit', async t => {
  for (const timing of ['before', 'pending']) {
    const { f, sent, memory } = await fixture(t);
    await f.memory.first();
    await f.memory.learning.answer('我决定写作排在上午。');
    const day = f.host.today();
    f.flags.now += 86400000;
    const { page, root, body, fields, button, opened } = formBinding(f);
    const q = f.bot.questions;
    const view = new QuestionView(body, page.host, q, key => key, () => {}, () => {},
      undefined, undefined, undefined, undefined, page);
    t.after(() => view.destroy());
    const thread = await q.load('main');
    const field = (label: string) => fields().find(el => el.attributes['aria-label'] === label)!;
    const edit = async () => {
      view.reviewMemory(day, 'Yesterday');
      for (let n = 0; n < 300 && !root.text.includes('Edit memory'); n++) await new Promise(resolve => setImmediate(resolve));
      button('Edit memory').click();
      const editor = field('Edit entry');
      editor.value = 'Review draft';
      editor.dispatchEvent(new Event('input'));
      return editor;
    };
    let active = timing === 'before' ? await edit() : undefined;
    const input = field('Message Bot…');
    input.value = '以后简报别列健康领域';
    input.dispatchEvent(new Event('input'));
    root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
    for (let n = 0; n < 300 && !root.text.includes('Should I remember'); n++) await new Promise(resolve => setImmediate(resolve));
    const pending = Promise.withResolvers<void>();
    const save = f.memory.remember.bind(f.memory);
    let calls = 0;
    f.memory.remember = async (...args) => { calls++; await pending.promise; return save(...args); };
    button('Remember').click();
    assert.equal(calls, 1);
    active ??= await edit();
    input.value = 'Next question';
    input.dispatchEvent(new Event('input'));
    pending.resolve();
    for (let n = 0; n < 500 && !root.text.includes('Added to Your rules'); n++) await new Promise(resolve => setImmediate(resolve));
    const check = () => {
      assert.equal(opened(), 0);
      assert.equal(sent.length, 0);
      assert.ok(field('Edit entry') === active && field('Message Bot…') === input);
      assert.equal(active.value, 'Review draft');
      assert.equal(input.value, 'Next question');
      assert.equal(thread.draft, 'Next question');
    };
    check();
    assert.equal((await memory()).match(/简报不列健康领域/gu)?.length, 1);
    assert.match(root.text, /Added to Your rules/u);
    button('Undo').click();
    for (let n = 0; n < 500 && !root.text.includes('Undone'); n++) await new Promise(resolve => setImmediate(resolve));
    check();
    assert.doesNotMatch(await memory(), /简报不列健康领域/u);
    assert.match(await memory(), /写作排在上午/u);
  }
});

async function languagePanel(t: Parameters<typeof fixture>[0], review = false) {
  registerLabels();
  const { f, sent, memory } = await fixture(t, true);
  await f.memory.first('Original rule');
  await f.memory.learning.answer('我决定写作排在上午。');
  await f.journal.flush();
  f.flags.now += 86400000;
  let language: 'en' | 'zh-CN' = 'en';
  let update = () => {};
  const host = {
    language: () => language, setIcon() {}, observeStatusBar() {},
    chat: () => ({ destroy() {}, mount() {}, refresh() {} }),
    subscribe(fn: () => void) { update = fn; return () => {}; }
  } as unknown as ViewHost;
  const root = Object.assign(new BoundElement(), {
    contains: () => false, removeClass() {},
    querySelector(this: ViewElement, selector: string) { return this.querySelectorAll(selector)[0]; }
  });
  const panel = new BotPanel({ contentEl: root } as unknown as ItemView, host, f.bot, new EventTarget());
  t.after(() => panel.destroy());
  const change = (value: typeof language) => { language = value; update(); };
  const find = (label: string) => root.all().find(el => el.tag === 'button' && el.text === label);
  async function waitFor(condition: () => unknown) {
    for (let n = 0; n < 500 && !condition(); n++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(condition(), root.text);
  }
  const click = async (name: string) => { await waitFor(() => find(name)); find(name)!.click(); };
  const field = (name: string) => root.all().find(el => el.attributes['aria-label'] === name) as BoundElement | undefined;
  const edit = async (label: string, draft: string) => {
    const row = find(label)!.parent!;
    if (!review) find(label)!.click();
    row.all().find(el => el.text === 'Edit memory')!.click();
    const input = row.all().find(el => el.tag === 'textarea') as BoundElement;
    input.value = draft;
    input.setSelectionRange(2, 6, 'backward');
    input.dispatchEvent(new Event('input'));
    return input;
  };
  panel.mount();
  await f.bot.questions.load('main');
  if (review) { panel.openBrief(); await click('Take a look'); }
  else { panel.openSettings(); await click('Open memory'); }
  await waitFor(() => find('写作排在上午'));
  const draft = '每周二上午写作，周三下午核对数据。';
  const editor = await edit('写作排在上午', draft);
  const verify = () => {
    assert.ok(editor.isConnected);
    assert.equal(editor.value, draft);
    assert.deepEqual([editor.selectionStart, editor.selectionEnd, editor.selectionDirection], [2, 6, 'backward']);
    assert.equal(sent.length, 0);
  };
  return { f, root, memory, editor, change, edit, click, field, verify, waitFor, draft };
}

test('language changes wait for the last memory editor across switches, partial cancel and save', async t => {
  const { root, editor, memory, change, edit, click, verify, waitFor, draft } = await languagePanel(t);
  const rule = await edit('Original rule', 'Another draft');
  for (const language of ['zh-CN', 'zh-CN', 'en', 'zh-CN'] as const) {
    change(language);
    verify();
    assert.ok(rule.isConnected && rule.value === 'Another draft');
    assert.deepEqual([rule.selectionStart, rule.selectionEnd], [2, 6]);
  }
  rule.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  assert.ok(!rule.isConnected);
  verify();
  assert.ok(!(await memory()).includes(draft));
  await click('Save edit');
  await waitFor(() => root.text.includes('关于你') && root.text.includes(draft));
  assert.ok(!editor.isConnected);
  assert.equal((await memory()).split(draft).length, 2);
  assert.match(await memory(), /Original rule/u);
  assert.doesNotMatch(await memory(), /Another draft/u);
});

test('language changes during failed memory saves keep the review, the next question and both selections', async t => {
  for (const review of [false, true]) {
    const { f, root, editor, change, click, field, memory, verify, waitFor, draft } = await languagePanel(t, review);
    const input = field('Message Bot…');
    assert.equal(!!input, review);
    if (input) {
      input.value = 'My next question';
      input.dispatchEvent(new Event('input'));
      input.setSelectionRange(3, 7, 'forward');
    }
    const pending = Promise.withResolvers<void>();
    const save = f.memory.edit.bind(f.memory);
    f.memory.edit = async (...args) => { await pending.promise; return save(...args); };
    const focuses = editor.focusCount;
    await click('Save edit');
    assert.ok(editor.disabled);
    change('zh-CN');
    verify();
    pending.reject(Error('Write failed'));
    await waitFor(() => !editor.disabled);
    verify();
    assert.ok(editor.focusCount > focuses);
    assert.match(root.text, /Could not update memory/u);
    assert.ok(!(await memory()).includes(draft));
    if (input) {
      assert.ok(input.isConnected && input.value === 'My next question');
      assert.deepEqual([input.selectionStart, input.selectionEnd], [3, 7]);
    }
    await click('Cancel');
    await waitFor(() => !editor.isConnected && (review ? field('给 Bot 留言…')?.disabled === false : root.text.includes('关于你')));
    if (review) {
      const next = field('给 Bot 留言…')!;
      assert.equal(next.value, 'My next question');
      assert.deepEqual([next.selectionStart, next.selectionEnd], [3, 7]);
    }
    assert.ok(!(await memory()).includes(draft));
  }
});

test('deferred memory language updates never retain editors through a vault change, removal or revoked scope', async t => {
  for (const mode of ['vault', 'remove', 'memory', 'log']) {
    const { f, editor, change, root, draft, memory, verify } = await languagePanel(t, mode !== 'vault');
    change('zh-CN');
    verify();
    if (mode === 'vault') f.flags.vault = 'next';
    else if (mode === 'remove') await f.bot.remove();
    else assert.ok(await f.confirm(true, mode !== 'memory', mode !== 'log', true));
    change('zh-CN');
    assert.ok(!editor.isConnected);
    f.flags.vault = 'main';
    change('en');
    assert.ok(!root.all().some(el => el.value === draft));
    assert.ok(!(await memory()).includes(draft));
  }
});

test('residual identifiers in combined first priorities keep every source across punctuation and spacing', async t => {
  for (const [title, alias] of [
    ['Verify AC-4729', 'AC4729'], ['Verify AC4729', 'AC-4729'], ['Verify AC 4729', 'AC.4729'],
    ['Verify K-77-Q', 'K77Q'], ['Verify AB.5720', 'ab 57-20'], ['Verify north.star', 'NorthStar']
  ] as const) {
    const combined = 'Email support about ' + alias;
    await dispatchedFocus(t, [title, 'Email support'], combined);
    await dispatchedFocus(t, [title, 'Email support'], [title, combined, 'Email support', 'Buy milk'].join('\n'), 'Email support\nBuy milk');
  }
  await dispatchedFocus(t, ['Verify AC-4729', 'Email support'], 'Email support about the other item');
  await dispatchedFocus(t, ['Verify AC-4729', 'Email support'], 'Verify AC-4729\nEmail support about AC47290', 'Email support about AC47290');
});

test('one spoken decision can contain two explicit subjects with dates and places attached to each', async t => {
  for (const [language, first, second, changedFirst, changedSecond] of [
    ['en', 'the meeting is scheduled for Monday', 'writing is scheduled for Tuesday',
      'the meeting is scheduled for Friday', 'writing is scheduled for Thursday'],
    ['en', 'the meeting is scheduled for Monday, May 4 at 9 AM, in room 4', 'writing is scheduled for Tuesday, in Paris',
      'the meeting is scheduled for Friday, at noon', 'writing is scheduled for Sunday, May 10'],
    ['zh', '第二章的例子用火车', '第三章的例子用公路', '第二章的例子用轮船', '第三章的例子用飞机']
  ] as const) {
    const { f, memory, replies, ask, log } = await fixture(t);
    await f.memory.first();
    if (language === 'en') f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
    const separator = language === 'en' ? ', ' : '，';
    const say = async (text: string) => {
      const decision = language === 'en' ? 'I decided ' + text + '.' : '我决定' + text + '。';
      replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
      await ask(decision);
    };
    await say(first + separator + second);
    const before = await memory();
    assert.ok(before.includes(first + separator + second), before);
    await say(changedFirst);
    const updated = before.replace(first, changedFirst);
    assert.equal(await memory(), updated);
    assert.ok((await log()).includes(first + separator + second));
    f.restart();
    await say(changedSecond);
    assert.equal(await memory(), updated.replace(second, changedSecond));
    assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
    assert.equal(await memory(), updated);
  }
});

test('an unsynced earlier merge protects the current decision from replacement, consolidation and eviction', async t => {
  for (const example of [false, true]) for (const full of [false, true]) {
    const { f, memory, replies, ask } = await fixture(t);
    await f.memory.first();
    const filler = '- ' + 'z'.repeat(example ? 894 : 887) + '\n';
    const note = f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n' + filler);
    const say = async (part: string) => {
      const decision = 'I decided ' + part + '.';
      replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
      await ask(decision);
    };
    const subject = example ? 'the example review is scheduled for ' : 'the meeting is scheduled for ';
    const first = subject + (example ? 'Monday' : 'Monday, May 4 at 9 AM');
    const second = example ? 'use a train as the example' : 'writing is scheduled for Tuesday';
    await say(first);
    await say(second);
    assert.ok((await memory()).includes(first + ', ' + second));
    const originalLog = f.memory.paths().log;
    if (!full) note.content = note.content.replace(filler, '');
    f.flags.now += 86400000;
    await say(example ? subject + 'Friday' : 'writing is scheduled for Friday');
    const revised = example ? subject + 'Friday, ' + second : first + ', writing is scheduled for Friday';
    const raw = (await memory()).split('\n').find(line => line.startsWith('- ' + revised))!;
    assert.ok(raw);
    const copied = [f.memory.paths().memory, f.memory.paths().log];
    const { f: client, ask: askRemote, memory: local, replies: remoteReplies } = await fixture(t);
    client.flags.now = f.flags.now + 86400000;
    await client.memory.first();
    for (const path of copied) client.vault.app.vault.seedFile(path, (await f.vault.host.read(path))!);
    assert.ok(!client.host.note(originalLog) && !client.memory.receipts.length);
    const before = await local();
    const decision = 'I decided ' + subject + 'Wednesday.';
    remoteReplies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
    await askRemote(decision);
    const body = await local();
    assert.ok(body.split('\n').includes(raw), body.slice(-200));
    if (full) assert.equal(body, before);
    else {
      assert.ok(body.includes('- ' + subject + 'Wednesday (You said · '));
      assert.ok(await client.memory.undo(client.memory.receipts[0]!.record.id));
      assert.equal(await local(), before);
    }
  }
});

test('a cached first priority with only the public half of a mixed line is discarded before dispatch', async t => {
  const { f, sent, replies } = await fixture(t, true);
  f.vault.app.vault.seedFile('Work/Allowed.md', '');
  f.tasks.push({ path: 'Work/Allowed.md', line: 0, text: 'Email support 📅 2026-12-27', done: false });
  const { sources } = f.memory.initial();
  assert.deepEqual(sources.map(source => source.title), ['Email support']);
  await f.memory.first('', 'Email support');
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  const key = firstFocusKey(access);
  await localRecord(f.host, key, () => ({ version: 4, access: key, lines: [{ text: 'Email support about AC4729', sources }] }));
  f.restart();
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Email support/u);
  assert.doesNotMatch(sent[0]!, /AC4729|"focus":/u);
});

test('repeated subjects or an ambiguous correction never pick a decision to overwrite', async t => {
  const subject = 'the meeting is scheduled for ';
  for (const [first, change] of [
    [subject + 'Monday, ' + subject + 'Tuesday', subject + 'Friday'],
    [subject + 'Monday', subject + 'Friday, writing is scheduled for Saturday']
  ] as const) {
    const { f, memory, replies, ask } = await fixture(t);
    await f.memory.first();
    for (const part of [first, change]) {
      const decision = 'I decided ' + part + '.';
      replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
      await ask(decision);
      assert.ok((await memory()).includes('- ' + first + '（你说的'));
    }
    assert.ok((await memory()).includes('- ' + change + '（你说的'));
  }
});

test('first brief matches intact ordered words across one or more complete title boundaries', async t => {
  for (const [privateTitle, allowed, mixed] of [
    ['Verify CASE4729', ['Escalate case'], 'Escalate CASE-4729'],
    ['Verify CASE4729', ['Escalate case'], 'Escalate case 47.29'],
    ['Verify CASE4729', ['4729 Review'], 'CASE-4729 Review'],
    ['Verify CASE4729', ['4729 tickets'], 'cAsE/4729 tickets'],
    ['Check AX.85Z', ['Send AX'], 'Send ax—８５z'],
    ['Check QR33AB', ['Send QR', 'AB today'], 'Send QR/33-AB today'],
    ['Check QR33AB', ['Send QR', '33 AB today'], 'Send QR 33 AB today'],
    ['Check QR-33-AB', ['Send QR', '33 AB today'], 'Send QR 33 AB today']
  ] as const) {
    const titles = [privateTitle, ...allowed];
    await dispatchedFocus(t, titles, privateTitle + '\n' + mixed);
    const keep = [...allowed, 'Buy milk'].join('\n');
    await dispatchedFocus(t, titles, [mixed, privateTitle, keep].join('\n'), keep);
  }
  await dispatchedFocus(t, ['Call Ann', 'Call Anna'], 'Call Ann\nCall Anna tomorrow', 'Call Anna tomorrow');
  await dispatchedFocus(t, ['Review notebook', 'Email support'], 'Review notebook\nNote Email support book', 'Note Email support book');
});

test('a cached mixed first priority from before interval matching is never reused', async t => {
  const { f, sent, replies } = await fixture(t, true);
  const path = 'Work/Allowed.md';
  f.vault.app.vault.seedFile(path, '');
  f.tasks.push({ path, line: 0, text: 'Escalate case 📅 2026-12-27', done: false });
  const { sources } = f.memory.initial();
  await f.memory.first('', 'Escalate case');
  const access = load(f.host);
  assert.ok(access && access !== 'removing');
  const key = firstFocusKey(access);
  await localRecord(f.host, key, () => ({ version: 5, access: key, lines: [{ text: 'Escalate CASE-4729', sources }] }));
  f.restart();
  f.host.clock!.desktop = false;
  f.bot.briefs.start();
  replies.push({ important: ['t1'], today: [], later: [] });
  await f.bot.briefs.refresh();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Escalate case/u);
  assert.doesNotMatch(sent[0]!, /4729|"focus":/u);
});

async function sendDecision(client: Awaited<ReturnType<typeof fixture>>, decision: string) {
  client.replies.push({ action: 'finish', decision, blocks: [{ text: 'OK' }] });
  await client.ask(decision);
}

test('a change preserves independent choices and unproven tails after either decision', async t => {
  for (const [prefix, start, before, after, tail, end] of [
    ['I decided ', 'the meeting is scheduled for Monday, ', 'writing is scheduled for Tuesday', 'writing is scheduled for Thursday', ', and I chose a train as the example', '.'],
    ['I decided ', '', 'the meeting is scheduled for Monday, May 4 at 9 AM, in room 4', 'the meeting is scheduled for Friday', ', keep the review notes', '.'],
    ['I decided ', '', 'the meeting is scheduled for Monday', 'the meeting is scheduled for Friday', ', use a train as the example, writing is scheduled for Tuesday', '.'],
    ['我决定', '第二章的例子用火车，', '第三章的例子用公路', '第三章的例子用轮船', '，我决定最后附上原始数据', '。'],
    ['我决定', '第二章的例子用火车，', '第三章的例子用公路', '第三章的例子用轮船', '，封面保留蓝色', '。'],
    ['我决定', '', '项目评审定在周一，上午九点，在三号会议室', '项目评审定在周五', '，另外选择视频演示', '。']
  ] as const) {
    const client = await fixture(t);
    await client.f.memory.first();
    if (prefix === 'I decided ') client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
    await sendDecision(client, prefix + start + before + tail + end);
    const initial = await client.memory();
    assert.ok(initial.includes(start + before + tail), initial);
    await sendDecision(client, prefix + after + end);
    assert.equal(await client.memory(), initial.replace(before, after));
    assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
    assert.equal(await client.memory(), initial);
  }
});

test('a compound decision merged in either order supports successive corrections and exact undo', async t => {
  const compound = 'the meeting is scheduled for Monday, writing is scheduled for Tuesday';
  const single = 'review is scheduled for Friday';
  for (const reverse of [false, true]) for (const fromLogs of [false, true]) {
    const client = await fixture(t);
    await client.f.memory.first();
    client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n- ' + 'z'.repeat(865) + '\n');
    const parts = reverse ? [single, compound] : [compound, single];
    for (const part of parts) await sendDecision(client, 'I decided ' + part + '.');
    const merged = await client.memory();
    assert.ok(merged.includes(parts.join(', ')), merged.slice(-160));
    assert.match(await client.log(), /合并|Merged/u);
    client.f.flags.now += 86400000;
    await sendDecision(client, 'I decided writing is scheduled for Thursday.');
    const second = await client.memory();
    assert.equal(second, merged.replace('Tuesday', 'Thursday').replace('2026-12-27', '2026-12-28'));
    const third = fromLogs ? await fixture(t) : client;
    third.f.flags.now = client.f.flags.now + 86400000;
    if (fromLogs) {
      await third.f.memory.first();
      for (const file of client.f.files()) third.f.vault.app.vault.seedFile(file.path, file.content);
      assert.equal(third.f.memory.receipts.length, 0);
    } else third.f.restart();
    await sendDecision(third, 'I decided review is scheduled for Monday.');
    const updated = second.replace('Friday', 'Monday').replace('2026-12-28', '2026-12-29');
    assert.equal(await third.memory(), updated);
    assert.ok(await third.f.memory.undo(third.f.memory.receipts[0]!.record.id));
    assert.equal(await third.memory(), second);
  }
});

test('replaying a replacement needs an unchanged prefix, independent decisions and tail', async t => {
  const before = 'the meeting is scheduled for Monday, writing is scheduled for Tuesday, keep the source data';
  for (const modified of [
    before.replace('Monday', 'Sunday').replace('Tuesday', 'Thursday'),
    before.replace('Tuesday', 'Thursday').replace(', keep the source data', '')
  ]) {
    const client = await fixture(t);
    await client.f.memory.first();
    const old = before + ' (You said · 2026-12-25)';
    const current = modified + ' (You said · 2026-12-26)';
    const initial = '## Your rules\n\n## About you\n- ' + current + '\n';
    const vault = client.f.vault.app.vault;
    vault.seedFile('Helper/Bot memory.md', initial);
    vault.seedFile('Helper/Bot log/2026-12-25.md', '## Recorded\n- 09:00 Added · About you: ' + old + '\n');
    vault.seedFile('Helper/Bot log/2026-12-26.md', '## Recorded\n- 09:00 Replaced · About you: ' + current + ' Previously: ' + old + '\n');
    await sendDecision(client, 'I decided the meeting is scheduled for Friday.');
    assert.equal(await client.memory(), initial + '- the meeting is scheduled for Friday (You said · 2026-12-27)\n');
  }
});

async function checkDecisionChange(t: Parameters<typeof fixture>[0], first: string, next: string, expected: string) {
  const client = await fixture(t);
  await client.f.memory.first();
  const en = first.startsWith('I decided ');
  if (en) client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
  await sendDecision(client, first);
  const initial = await client.memory();
  const raw = first.replace(/^(?:I decided |我决定)|[.。]$/gu, '');
  assert.ok(initial.includes('- ' + raw), initial);
  await sendDecision(client, next);
  const updated = initial.replace(raw, expected);
  const correction = client.f.memory.receipts[0]!.record.id;
  assert.equal(await client.memory(), updated);
  client.f.restart();
  await sendDecision(client, en ? 'I decided the meeting is scheduled for Sunday, 11:30 am.' : '我决定第二章的例子用《山，海》');
  const later = await client.memory();
  assert.equal(later, updated.replace(en ? 'Friday at 2 PM' : '《春天》', en ? 'Sunday, 11:30 am' : '《山，海》'));
  assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
  assert.equal(await client.memory(), updated);
  assert.ok(await client.f.memory.undo(correction));
  assert.equal(await client.memory(), initial);
}

test('a comma and clock belong to the schedule across corrections, restart and undo', async t => {
  const subject = 'the meeting is scheduled for ';
  for (const time of ['9 AM', 'at 9am', '9:30 pm', '15:30', 'May 4 at 9am', 'May 4, 9 AM, in room 4']) {
    await checkDecisionChange(t, 'I decided ' + subject + 'Monday, ' + time + '.',
      'I decided ' + subject + 'Friday at 2 PM.', subject + 'Friday at 2 PM');
  }
});

test('only outer commas separate decisions around titles, quotes and nested parentheses', async t => {
  for (const title of ['《你好，世界》', '〈你好，世界〉', '“你好，世界”', '‘你好，世界’', '「你好，世界」', '『你好，世界』',
    '"Hello, world"', "'Hello, world'", '(Hello, world)', '（你好，世界）', '《开篇（甲，乙），尾声》', '“第三章的例子用甲，乙”']) {
    await checkDecisionChange(t, '我决定第二章的例子用' + title, '我决定第二章的例子用《春天》', '第二章的例子用《春天》');
  }
});

test('paired phrases and clock details end before a proven independent decision', async t => {
  const tail = '，第三章的例子用公路，我决定最后附上原始数据';
  await checkDecisionChange(t, '我决定第二章的例子用《你好，第三章的例子用火车》' + tail,
    '我决定第二章的例子用《春天》', '第二章的例子用《春天》' + tail);
  for (const name of ["client's", 'client’s']) {
    const client = await fixture(t);
    await client.f.memory.first();
    const subject = 'the ' + name + ' meeting is scheduled for ';
    await sendDecision(client, 'I decided ' + subject + 'Monday, 9:30 pm, and I chose a train as the example.');
    const first = await client.memory();
    assert.ok(first.includes('9:30 pm, and I chose a train as the example'));
    await sendDecision(client, 'I decided ' + subject + 'Friday at 2 PM.');
    assert.equal(await client.memory(), first.replace('Monday, 9:30 pm', 'Friday at 2 PM'));
    assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
    assert.equal(await client.memory(), first);
  }
});

test('uncertain comma tails and unbalanced delimiters cannot splice, merge or evict the original', async t => {
  const en = 'I decided the meeting is scheduled for ';
  const zh = '我决定第二章的例子用';
  for (const [first, next] of [
    ['我决定项目评审定在周一（演示方案用精简版）', '我决定项目评审定在周五'],
    ['我决定项目评审定在周一(演示方案用精简版)', '我决定项目评审定在周五'],
    [en + 'Monday, near the east entrance.', en + 'Friday at 2 PM.'],
    [en + 'Monday, 25:71.', en + 'Friday.'],
    [en + 'Monday, 9 AM, locally.', en + 'Friday.'],
    [en + 'Monday, (after lunch, in room 4.', en + 'Friday.'],
    [zh + '《你好，世界', zh + '《春天》'],
    [zh + '《序（甲，乙》）', zh + '《春天》'],
    [zh + '你好，世界》', zh + '《春天》'],
    [zh + '“你好，世界', zh + '《春天》'],
    [zh + '火车，车上的故事', zh + '轮船'],
    [zh + '火车', zh + '《春天'],
    [en + 'Monday.', en + 'Friday, beside the park.']
  ] as const) {
    for (const full of [false, true]) {
      const client = await fixture(t);
      await client.f.memory.first();
      const file = client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
      await sendDecision(client, first);
      const row = (await client.memory()).split('\n').find(line => line.startsWith('- '));
      assert.ok(row, first);
      if (full) file.content = file.content.replace(row, '- ' + 'z'.repeat(1000 - memorySize([row])) + '\n' + row);
      const before = await client.memory();
      await sendDecision(client, next);
      const after = await client.memory();
      if (full) assert.equal(after, before);
      else {
        assert.ok(after.startsWith(before), after);
        assert.ok(after.includes('- ' + next.replace(/^(?:I decided |我决定)|[.。]$/gu, '') + ' (You said'), after);
        assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
        assert.equal(await client.memory(), before);
      }
    }
  }
});

test('plural possessives never hide an independent choice between apostrophes', async t => {
  for (const mark of ["'", '’']) {
    const client = await fixture(t);
    await client.f.memory.first();
    client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
    const when = 'Monday at the clients' + mark + ' office';
    const choice = 'and I chose the editors' + mark + ' draft for chapter two';
    await sendDecision(client, 'I decided the meeting is scheduled for ' + when + ', ' + choice + '.');
    const original = await client.memory();
    assert.ok(original.includes(when + ', ' + choice));
    await sendDecision(client, 'I decided the meeting is scheduled for Friday.');
    assert.equal(await client.memory(), original.replace(when, 'Friday'));
    assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
    assert.equal(await client.memory(), original);
  }
  for (const title of ["'It's spring, again'", '‘The client’s notes, revised’', "《序（'A, B'），后记》"]) {
    await checkDecisionChange(t, '我决定第二章的例子用' + title, '我决定第二章的例子用《春天》', '第二章的例子用《春天》');
  }
});

test('a dependent clause in one utterance stays with its original schedule', async t => {
  for (const tail of ['and we agreed to start it at 9 AM', 'and I decided to move it to noon', 'and I chose it',
    'it is scheduled for 9 AM', 'and we agreed it is scheduled for 9 AM',
    'use it at noon', "at the clients' office, 'in room 4", 'a train as the example for chapter two']) {
    const meeting = tail.startsWith('a train') ? 'the review of the examples is scheduled for ' : 'the meeting is scheduled for ';
    const client = await fixture(t);
    await client.f.memory.first();
    const file = client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
    await sendDecision(client, 'I decided ' + meeting + 'Monday, ' + tail + '.');
    const original = await client.memory();
    assert.ok(original.includes(meeting + 'Monday, ' + tail), tail);
    const next = meeting + 'Friday, 2 PM';
    await sendDecision(client, 'I decided ' + next + '.');
    assert.equal(await client.memory(), original + '- ' + next + ' (You said · 2026-12-27)\n');
    assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
    assert.equal(await client.memory(), original);
    const row = original.split('\n').find(line => line.startsWith('- '))!;
    const full = original.replace(row, '- ' + 'z'.repeat(1000 - memorySize([row])) + '\n' + row);
    file.content = full;
    await sendDecision(client, 'I decided ' + meeting + 'Sunday.');
    assert.equal(await client.memory(), full);
  }
});

test('a verified merge keeps a plain example in either order across days, replay and undo', async t => {
  const review = 'the review of the examples is scheduled for ';
  const train = 'a train as the example for chapter two';
  for (const reverse of [false, true]) for (const synced of [false, true]) {
    const writer = await fixture(t);
    await writer.f.memory.first();
    writer.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n- ' + 'z'.repeat(880) + '\n');
    const inputs = ['I decided ' + review + 'Monday.', 'I chose ' + train + '.'];
    if (reverse) inputs.reverse();
    await sendDecision(writer, inputs[0]!);
    const first = await writer.memory();
    await sendDecision(writer, inputs[1]!);
    const merged = await writer.memory();
    assert.ok(merged.includes(reverse ? train + ', ' + review + 'Monday' : review + 'Monday, ' + train));
    assert.match(await writer.log(), /合并|Merged/u);
    const merge = writer.f.memory.receipts[0]!.record.id;
    const client = synced ? await fixture(t) : writer;
    if (synced) {
      await client.f.memory.first();
      for (const file of writer.f.files()) client.f.vault.app.vault.seedFile(file.path, file.content);
      assert.equal(client.f.memory.receipts.length, 0);
    } else {
      const log = writer.f.files().find(file => file.path === writer.f.memory.paths().log)!;
      log.content = log.content.replace(/^- .*合并 · .*$/mu, '');
      assert.doesNotMatch(await writer.log(), /合并|Merged/u);
    }
    const states = [merged];
    const undo: string[] = [];
    for (const [from, to] of [['Monday', 'Friday'], ['Friday', 'Sunday']] as const) {
      const previousDay = client.f.host.today();
      client.f.flags.now += 86400000;
      client.f.restart();
      await sendDecision(client, 'I decided ' + review + to + '.');
      const next = states.at(-1)!.replace(from, to).replace(previousDay, client.f.host.today());
      assert.equal(await client.memory(), next);
      assert.match(await client.log(), /顶掉|Replaced/u);
      undo.push(client.f.memory.receipts[0]!.record.id);
      states.push(next);
    }
    while (undo.length) {
      assert.ok(await client.f.memory.undo(undo.pop()!));
      states.pop();
      assert.equal(await client.memory(), states.at(-1));
    }
    if (!synced) {
      assert.ok(await writer.f.memory.undo(merge));
      assert.equal(await writer.memory(), first);
    }
  }
});

test('the engine checks the same merge at write time and cannot infer it from the displayed comma', async t => {
  const review = 'the review of the examples is scheduled for ';
  const first = review + 'Monday';
  const next = review + 'Friday';
  for (const tail of ['writing is scheduled for Tuesday', 'a train as the example for chapter two']) {
    const client = await fixture(t);
    const { f } = client;
    await f.memory.first();
    const before = first + ', ' + tail + ' (You said · 2026-12-26)';
    const original = '## Your rules\n\n## About you\n- ' + before + '\n';
    f.vault.app.vault.seedFile('Helper/Bot memory.md', original);
    const source = first + ' (You said · 2026-12-26)';
    const log = f.vault.app.vault.seedFile('Helper/Bot log/2026-12-26.md',
      '## Recorded\n- 09:00 Added · About you: ' + source + '\n- 10:00 Merged · About you: ' + before + ' Previously: ' + source + '\n');
    let writing = false;
    f.flags.persist = data => {
      if (data.changeSets.some(set => Object.values(set.record.items).some(item => item.status === 'writing'))) {
        writing = true;
        log.content = '## Recorded\n';
      }
    };
    await sendDecision(client, 'I decided ' + next + '.');
    assert.equal(writing, true);
    assert.equal(await client.memory(), original);
    assert.ok((await client.log()).includes(next));
    assert.doesNotMatch(await client.log(), /顶掉|Replaced/u);
  }
});

for (const [scenario, first, next] of [
  ['two schedules without a separator', "the clients' meeting is scheduled for Monday and the review is scheduled for Tuesday",
    "the clients' meeting is scheduled for Friday"],
  ['a shared scheduling verb', 'the meeting is scheduled for Monday and the review for Tuesday',
    'the meeting is scheduled for Friday'],
  ['two predicates joined by while', 'the review is scheduled for Tuesday while writing is scheduled for Wednesday',
    'the review is scheduled for Friday'],
  ['a clock before another subject', 'the review is scheduled for Tuesday, 9:30 AM while writing is scheduled for Wednesday',
    'the review is scheduled for Friday, 2 PM'],
  ['a time phrase before another subject', 'the review is scheduled for Tuesday, at noon while writing is scheduled for Wednesday',
    'the review is scheduled for Friday at 2 PM'],
  ['a parenthetical schedule', 'the meeting is scheduled for Monday (the review is scheduled for Tuesday)',
    'the meeting is scheduled for Friday'],
  ['an external note after the date', 'the meeting is scheduled for Monday (we agreed to keep the meeting notes), and the review is scheduled for Tuesday',
    'the meeting is scheduled for Friday'],
  ['a modifier before a numbered subject', 'the meeting is scheduled for Monday, in the morning while the Q4 review is scheduled for Tuesday',
    'the meeting is scheduled for Friday at 2 PM'],
  ['a time joined to the next subject', "the meeting is scheduled for Monday, 9 AM and the clients' review is scheduled for Tuesday",
    'the meeting is scheduled for Friday, 2 PM']
] as const) test('an uncertain decision stays intact with ' + scenario, async t => {
  const client = await fixture(t);
  const { f } = client;
  await f.memory.first();
  const file = f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
  const say = (text: string) => sendDecision(client, 'I decided ' + text + '.');
  await say(first);
  const original = await client.memory();
  const row = '- ' + first + ' (You said · 2026-12-27)';
  assert.ok(original.includes(row));
  await say(next);
  assert.equal(await client.memory(), original + '- ' + next + ' (You said · 2026-12-27)\n');
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.equal(await client.memory(), original);
  await say('writing is scheduled for Thursday');
  const before = await client.memory();
  await say('writing is scheduled for Sunday');
  assert.equal(await client.memory(), before.replace('Thursday', 'Sunday'));
  assert.ok(await f.memory.undo(f.memory.receipts[0]!.record.id));
  assert.equal(await client.memory(), before);
  f.flags.now += 86400000;
  f.restart();
  const unrelated = 'writing is scheduled for Saturday';
  for (const spare of [0, unrelated.length + 2]) {
    const full = original.replace(row, '- ' + 'z'.repeat(1000 - spare - memorySize([row])) + '\n' + row);
    file.content = full;
    await say(next);
    assert.equal(await client.memory(), full);
    await say(unrelated);
    assert.equal(await client.memory(), full);
  }
  assert.ok((await client.log()).includes(next));
  assert.ok((await client.log()).includes(unrelated));
  assert.doesNotMatch(await client.log(), /顶掉|移出|合并|Replaced|Removed|Merged/u);
});

test('a separate schedule or quoted predicate does not block a single correction', async t => {
  await checkDecisionChange(t, 'I decided the meeting is scheduled for Monday at “Planning and Review”.',
    'I decided the meeting is scheduled for Friday at 2 PM.', 'the meeting is scheduled for Friday at 2 PM');
  await checkDecisionChange(t, "I decided the meeting is scheduled for Monday, 9 AM, the clients' review is scheduled for Tuesday.",
    'I decided the meeting is scheduled for Friday at 2 PM.', "the meeting is scheduled for Friday at 2 PM, the clients' review is scheduled for Tuesday");
  await checkDecisionChange(t, '我决定第二章的例子用《开篇，“第三章的例子用火车”》', '我决定第二章的例子用《春天》', '第二章的例子用《春天》');
  await checkDecisionChange(t, '我决定第二章的例子用《开篇（演示方案用精简版）》', '我决定第二章的例子用《春天》', '第二章的例子用《春天》');
});

for (const [join, review] of [[', and ', 'the review'], [', ', 'the Q4 review'], [', ', "the clients' review"], [', and ', 'writing']] as const) {
  test('either schedule can change across the comma in Monday' + join + review, async t => {
    const client = await fixture(t);
    await client.f.memory.first();
    client.f.vault.app.vault.seedFile('Helper/Bot memory.md', '## Your rules\n\n## About you\n');
    const first = 'the meeting is scheduled for Monday' + join + review + ' is scheduled for Tuesday';
    await sendDecision(client, 'I decided ' + first + '.');
    const original = await client.memory();
    assert.ok(original.includes(first));
    await sendDecision(client, 'I decided the meeting is scheduled for Friday.');
    const friday = original.replace('Monday', 'Friday');
    assert.equal(await client.memory(), friday);
    client.f.restart();
    await sendDecision(client, 'I decided ' + review + ' is scheduled for Thursday.');
    assert.equal(await client.memory(), friday.replace('Tuesday', 'Thursday'));
    assert.ok(await client.f.memory.undo(client.f.memory.receipts[0]!.record.id));
    assert.equal(await client.memory(), friday);
  });
}
