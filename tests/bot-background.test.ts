import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { Scheduler } from '../src/bot/scheduler';
import { budget } from '../src/bot/budget';
import { briefPage, prepareBrief, suggestions } from '../src/bot/brief';
import { dayKey } from '../src/model';
import { AccessChanged } from '../src/bot/access';

async function fixture(allow = false) {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const state = { date: new Date(2026, 11, 25, 8, 30), desktop: true, quiet: false, ready: true };
  const clock = { now: () => state.date, desktop: () => state.desktop, quiet: () => state.quiet };
  const tasks = Array.from({ length: 9 }, (_, line) => ({
    path: 'Work/List.md', line, text: 'task ' + line + (line < 7 ? ' 📅 2026-12-24 ⏳ 2027-01-08' : ' ⏳ 2026-12-26'), done: false
  }));
  const journal = 'Journal/24.md';
  const files = new Map([
    ['Work/List.md', 'secret body'], ['Private/No.md', 'secret'],
    ['Helper/Bot 记忆.md', '## 你定的\n- preference\n## 项目 · Other\n- unrelated'],
    ['Helper/Bot 日志/2026-12-24.md', '## 今天发生的事\n' + tasks.flatMap(t => Array(8).fill('- event ' + t.line)).join('\n')],
    [journal, '## 回顾\n**明天的三件事**\n- write\n## Private\n- secret']
  ]);
  const reads: string[] = [];
  const sent: string[] = [];
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: ['Private'] };
  const host: BotHost = {
    yesterdayJournal: () => journal, databases: () => db, vaultId: () => 'synthetic', today: () => dayKey(state.date.getTime()),
    connections: () => [{ id: 'custom', recipient: 'test', model: 'fixture', label: 'test', isDefault: true }],
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    index: () => ({ ready: state.ready, laterTag: 'later', exclusions,
      notes: [...files.keys()].map(path => ({ path, modified: state.date.getTime() })),
      tasks: [...tasks, { ...tasks[0]!, path: 'Private/No.md', text: 'secret 📅 2026-12-24' }],
      projects: [{ name: 'Project', path: 'Work', notePath: null, status: 'open', tasks, notes: [{ path: 'Work/List.md' }] }],
      original: t => '- [ ] ' + t.text }),
    note: path => files.has(path) ? { exclusions } : null,
    read: async path => { reads.push(path); return { fields: null, body: files.get(path)! }; },
    request: async (_, req, dispatch) => {
      await dispatch();
      sent.push(req.messages[0]!.content);
      return { usage: { input: 1, output: 1 }, json: { order: [9, 9, -1, 500, 1], possibleDone: [], planToday: [9, 200] } };
    }
  };
  const bot = createBot(host)!;
  const confirm = async (allowed: boolean) => assert.ok(await bot.confirm(await bot.review(),
    { connection: 'custom', folders: allowed ? ['Journal'] : [], memory: allowed, log: allowed }));
  await confirm(allow);
  reads.length = 0;
  const restart = () => new Scheduler(host, clock);
  const scheduler = restart();
  const tick = (s = scheduler) => s.tick('brief', permit => prepareBrief(host, permit));
  return { host, files, state, reads, sent, tasks, restart, scheduler, tick, confirm, bot, exclusions };
}

test('two windows and a restart dispatch only once, no ordinary bodies, live overdue counts and local originals', async () => {
  const { host, tick, restart, sent, tasks, reads } = await fixture();
  const result = await Promise.all([tick(), tick(restart())]);
  const brief = result.find(Boolean)!;
  assert.equal(await tick(restart()), undefined);
  assert.equal(sent.length, 1);
  assert.deepEqual(reads, []);
  assert.doesNotMatch(sent[0]!, /secret|Helper|Work|preference|event|write/);
  assert.match(sent[0]!, /Project/);
  assert.equal(brief.tasks.length, 9);
  const page = () => briefPage(brief, host)!;
  assert.deepEqual(page().visible.map(t => t.raw), tasks.slice(0, 5).map(t => '- [ ] ' + t.text));
  assert.deepEqual([page().overdue, page().hidden, page().hiddenOverdue, page().planToday.length], [7, 4, 2, 1]);
  tasks[0]!.done = true;
  assert.deepEqual([page().overdue, page().hidden, page().hiddenOverdue], [6, 3, 1]);
  assert.equal(briefPage(brief, host, true)?.visible.length, 8);
});

test('clock, desktop, quiet, index, missed days and time survive both pause states', async () => {
  const { scheduler: s, restart, tick, state, sent, host } = await fixture();
  s.change({ time: '09:00', brief: false });
  s.change({ active: false });
  assert.ok(s.settings().briefDisabled);
  s.change({ time: '10:00', brief: true });
  assert.equal(s.settings().brief, false);
  s.change({ active: true });
  assert.ok(restart().settings().timeDisabled);
  state.date.setHours(11);
  assert.equal(await tick(restart()), undefined);
  assert.ok(await s.tick('other', async p => { await p.dispatch(); return true; }));
  s.change({ brief: true, weekends: false });
  s.change({ active: false });
  assert.equal(await tick(), undefined);
  await assert.rejects(prepareBrief(host, { day: host.today(), signal: new AbortController().signal }), AccessChanged);
  s.change({ active: true });
  assert.equal(s.settings().time, '09:00');
  state.date.setDate(26);
  assert.equal(await tick(), undefined);
  state.date.setDate(28);
  state.date.setHours(8);
  assert.equal(await tick(), undefined);
  state.date.setHours(15);
  for (const flag of ['desktop', 'quiet', 'ready'] as const) {
    state[flag] = !state[flag];
    assert.equal(await tick(), undefined);
    state[flag] = !state[flag];
  }
  assert.equal((await tick())?.day, '2026-12-28');
  assert.equal(sent.length, 1);
  assert.equal((await budget(host, host.today())).used, 1);
});

test('granted special sources and Journal section only, revoke before dispatch or while waiting', async () => {
  const { host, tick, confirm, sent } = await fixture(true);
  const request = host.request!;
  host.request = async (...args) => { await confirm(false); return request(...args); };
  await assert.rejects(tick(), AccessChanged);
  assert.equal(sent.length, 0);
  await confirm(true);
  host.request = async (...args) => { const result = await request(...args); await confirm(false); return result; };
  await assert.rejects(tick(), AccessChanged);
  assert.equal(JSON.parse(sent[0]!).facts.length, 60);
  assert.match(sent[0]!, /preference.*write/);
  assert.doesNotMatch(sent[0]!, /secret|Other|unrelated/);
});

test('empty signals, failure after dispatch, pause in flight and midnight never publish stale results', async () => {
  const { host, tick, tasks, scheduler, state } = await fixture();
  tasks.forEach(t => t.done = true);
  assert.equal(await tick(), undefined);
  assert.equal((await budget(host, host.today())).used, 0);
  tasks.forEach(t => t.done = false);
  const request = host.request!;
  host.request = async (_, _req, dispatch) => { await dispatch(); throw new Error('offline'); };
  await assert.rejects(tick(), /offline/);
  assert.equal(await tick(), undefined);
  state.date.setDate(26);
  host.request = async (...args) => { const result = await request(...args); scheduler.change({ active: false }); return result; };
  assert.equal(await tick(), undefined);
  scheduler.change({ active: true });
  state.date.setDate(27);
  host.request = async (...args) => { const result = await request(...args); state.date.setDate(28); return result; };
  await assert.rejects(tick(), AccessChanged);
  host.request = request;
  assert.ok(await tick());
});

test('atomic daily and knowledge caps, removal clears usage and schedule', async () => {
  const { host, bot, scheduler, restart } = await fixture();
  scheduler.change({ limit: 20 });
  const spend = (job: 'knowledge' | 'other') => budget(host, host.today(), { job, limit: () => 20, active: () => true });
  await Promise.all(Array.from({ length: 14 }, () => spend('knowledge')));
  await Promise.all(Array.from({ length: 12 }, () => spend('other')));
  const today = await budget(host, host.today());
  assert.deepEqual([today.knowledge, today.used], [12, 20]);
  await bot.remove();
  assert.equal(restart().settings().limit, 40);
  assert.equal((await budget(host, host.today())).used, 0);
});

test('excluded links, no completion inference without ordinary evidence and recipient change before dispatch', async () => {
  const { host, tasks, sent, tick } = await fixture();
  tasks[0]!.text += ' [[Private/No]]';
  const request = host.request!;
  host.request = async (...args) => {
    const result = await request(...args);
    return { ...result, json: { order: [], possibleDone: [1], planToday: [] } };
  };
  const brief = await tick();
  assert.equal(brief?.tasks.length, 8);
  assert.equal(brief?.tasks.some(t => 'possibleDone' in t), false);
  assert.doesNotMatch(sent[0]!, /Private/);
  host.request = async (...args) => {
    const connection = host.connections()[0]!;
    host.connections = () => [{ ...connection, recipient: 'changed' }];
    return request(...args);
  };
  await assert.rejects(prepareBrief(host, { day: host.today(), signal: new AbortController().signal }), AccessChanged);
  assert.equal(sent.length, 1);
});

test('review suggestions use the generated section and ignore fences and adjacent private sections', () => {
  const body = ['~~~', '## Review', '**Three things for tomorrow**', '- secret', '~~~',
    '## Review', '**Three things for tomorrow**', '- write', 'Private', '===', '- secret'];
  assert.deepEqual(suggestions(body.join('\n')), ['- write']);
});

test('another window pausing then resuming or entering quiet mode before dispatch cancels work', async () => {
  const { host, state, tick, restart, sent } = await fixture();
  const request = host.request!;
  host.request = async (...args) => {
    const other = restart();
    other.change({ active: false });
    other.change({ active: true });
    return request(...args);
  };
  await assert.rejects(tick(), AccessChanged);
  host.request = async (...args) => { state.quiet = true; return request(...args); };
  assert.equal(await tick(), undefined);
  assert.deepEqual(sent, []);
  assert.equal((await budget(host, host.today())).used, 0);
});

test('a cached brief drops newly excluded links and disappears on consent renewal', async () => {
  const { host, tick, exclusions, tasks, confirm } = await fixture();
  tasks[0]!.text += ' [[Journal/24]]';
  const brief = (await tick())!;
  assert.equal(briefPage(brief, host)?.overdue, 7);
  exclusions.aiExcludedFolders.push('Journal');
  assert.equal(briefPage(brief, host)?.overdue, 6);
  await confirm(false);
  assert.equal(briefPage(brief, host), undefined);
});

test('Results persists only a manual brief, reopens locally, and invalidates on re-grant, removal and stop', async () => {
  const { host, bot, confirm, sent, tasks } = await fixture();
  const briefs = bot.briefs;
  await briefs.restore();
  assert.equal(sent.length, 0);
  assert.equal(briefs.page(false), undefined);
  await Promise.all([briefs.refresh(), briefs.refresh()]);
  assert.equal(sent.length, 1);
  assert.equal((await budget(host, host.today())).used, 0);
  const second = createBot(host)!;
  await second.briefs.restore();
  assert.equal(second.briefs.page(false)?.visible.length, 5);
  tasks[0]!.done = true;
  assert.equal(second.briefs.page(true)?.visible.length, 8);
  second.briefs.setActive(false);
  await briefs.refresh();
  assert.equal(sent.length, 1);
  second.briefs.setActive(true);
  await confirm(true);
  assert.equal(second.briefs.page(false), undefined);
  second.stop();
  await second.briefs.refresh();
  assert.equal(sent.length, 1);
  await bot.remove();
  await briefs.refresh();
  assert.equal(sent.length, 1);
  assert.equal(briefs.page(false), undefined);
});

test('legacy question-only grants cannot start a brief', async () => {
  const { host, sent } = await fixture();
  const key = 'tangrow-bot-v1';
  const auth = host.loadLocal(key) as { briefConsent?: string };
  delete auth.briefConsent;
  host.saveLocal(key, auth);
  const bot = createBot(host)!;
  assert.equal(bot.briefs.approved, false);
  await bot.briefs.refresh();
  assert.deepEqual(sent, []);
});

test('stopping or pausing a manual brief ignores a provider that resolves late', async () => {
  for (const action of ['pause', 'stop', 'remove']) {
    const { host, bot } = await fixture();
    const request = host.request!;
    host.request = async (...args) => {
      const result = await request(...args);
      if (action === 'pause') bot.briefs.setActive(false);
      if (action === 'stop') bot.stop();
      if (action === 'remove') await bot.remove();
      return result;
    };
    await bot.briefs.refresh();
    const next = createBot(host)!;
    await next.briefs.restore();
    assert.equal(next.briefs.page(false), undefined);
  }
});

test('log-only grant and missing memory still send the last 60 facts without memory-derived content', async () => {
  for (const memory of [false, true]) {
    const { bot, tick, files, sent } = await fixture();
    if (memory) files.delete('Helper/Bot 记忆.md');
    const path = 'Helper/Bot 日志/2026-12-24.md';
    files.set(path, files.get(path) + '\n- 记忆 hidden\n## 记下的\n- hidden');
    assert.ok(await bot.confirm(await bot.review(), { connection: 'custom', folders: [], memory, log: true }));
    await tick();
    assert.equal(JSON.parse(sent[0]!).facts.length, 60);
    assert.doesNotMatch(sent[0]!, /hidden|preference/);
  }
});

test('memory ignores fenced, indented unrelated and Setext sections', async () => {
  const { files, tick, sent } = await fixture(true);
  files.set('Helper/Bot 记忆.md', '## 你定的\n- rule\n~~~\n## 关于你\n- hidden\n~~~\n  ## 项目 · Other\n- hidden\n## 关于你\nPrivate\n===\n- hidden');
  await tick();
  assert.match(sent[0]!, /rule/);
  assert.doesNotMatch(sent[0]!, /hidden|Private|Other/);
});

test('invalid schedule fails closed without blocking removal', async () => {
  const { host, bot, sent, tick } = await fixture();
  host.saveLocal('tangrow-bot-schedule-v1', { time: 'not a time' });
  assert.equal(bot.briefs.active, false);
  await bot.briefs.refresh();
  await tick();
  assert.deepEqual(sent, []);
  await bot.remove();
  assert.equal(bot.established, false);
});
