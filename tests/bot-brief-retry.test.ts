import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { prepareBrief } from '../src/bot/brief';
import { budget } from '../src/bot/budget';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { Scheduler } from '../src/bot/scheduler';
import { withStore } from '../src/bot/storage/database';
import { results } from '../src/bot/view/brief';
import { translator } from '../src/bot/view/labels';
import type { AgentHost } from '../src/engine/providers/agents';
import { localAgentKit } from '../src/engine/providers/local-agents';
import { dayKey } from '../src/model';
import { ViewElement } from './fixtures/bot-view';

const english = translator(() => 'en');

function resultView() {
  const ownerDocument = Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  });
  const root = Object.assign(new ViewElement(), { ownerDocument });
  return { root, el: root as unknown as HTMLElement };
}

async function until(condition: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 3));
  }
  assert.fail('condition not reached');
}

// The provider and its usage accounting are real. Only local I/O is synthetic.
// A dispatch counts before the tool starts, so track the two separately.
async function localBriefFixture() {
  const local = new Map<string, unknown>();
  const watchers = new Set<() => void>();
  const db = new IDBFactory();
  const state = { date: new Date(2026, 11, 25, 8, 30) };
  const path = 'Work/Tasks.md';
  const tasks = [{ path, line: 0, text: 'task 0 📅 2026-12-24', done: false }];
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: ['Private'] };
  const clock = {
    now: () => state.date, desktop: () => true, quiet: () => false,
    watch(fn: () => void) { watchers.add(fn); return () => watchers.delete(fn); }
  };
  const connection = { id: 'codex', recipient: 'synthetic', label: 'Local', model: 'test', isDefault: true };
  const host: BotHost = {
    ownerTrial: true, automatic: clock, vaultId: () => 'test', databases: () => db, today: () => dayKey(state.date.getTime()),
    connections: () => [connection], loadLocal: key => structuredClone(local.get(key)),
    saveLocal: (key, value) => local.set(key, structuredClone(value)),
    index: () => ({ ready: true, exclusions, laterTag: 'later', tasks, projects: [], notes: [{ path, modified: 1000 }],
      original: task => '- [ ] ' + task.text }),
    note: file => file === path ? { exclusions } : null,
    read: async file => file === path ? { fields: null, body: '- [ ] ' + tasks[0]?.text } : null
  };
  const bot = createBot(host)!;
  const restart = () => new Scheduler(host, clock);
  const scheduler = restart();
  const tick = (s = scheduler) => s.tick('brief', p => prepareBrief(host, p));
  const pulse = () => watchers.forEach(fn => fn());
  const grants = { connection: 'codex', folders: ['Work'], memory: false, log: false };
  const approve = async (enabled = true) => assert.ok(await bot.confirm(await bot.review(grants), grants, enabled));
  await approve();
  const attempts: boolean[] = [];
  const executions: string[] = [];
  const fault = { stage: 'write', code: 'EMFILE', busy: false };
  const fail = () => { throw Object.assign(new Error('fixture'), { code: fault.code }); };
  const agent: AgentHost = {
    async locate() { return { command: 'fixture' }; },
    async workspace() {
      if (fault.stage === 'mkdir') fail();
      return {
        path: 'scratch',
        async write() { if (fault.stage === 'write') fail(); return 'test-schema'; },
        async dispose() { if (fault.stage === 'dispose') fail(); }
      };
    },
    async run(run) {
      executions.push(run.input);
      if (fault.stage === 'run') fail();
      if (fault.stage === 'exit') return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stderr: '', stdout: [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ order: [1], planToday: [] }) } }),
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 14, output_tokens: 6 } })
      ].join('\n') };
    }
  };
  host.request = async (_, req, dispatch, background = false) => {
    if (fault.busy) throw Error('AI busy');
    await dispatch();
    attempts.push(background);
    return localAgentKit.provider({ agent: 'codex', model: 'test' }, agent).generate(req);
  };
  const advance = (ms = 60_000) => { state.date = new Date(state.date.getTime() + ms); };
  const race = () => Promise.allSettled(Array.from({ length: 6 }, () => tick(restart())));
  const read = async (key: IDBValidKey) => {
    let result!: IDBRequest;
    await withStore(host, 'readonly', store => { result = store.get(key); });
    return result.result;
  };
  return { host, bot, state, tasks, exclusions, scheduler, restart, tick, pulse, advance, race, approve, connection, attempts, executions, fault, read };
}

test('a local brief blocked before launch can retry once after a minute across six windows and restart', async () => {
  for (const stage of ['mkdir', 'write']) {
    const f = await localBriefFixture();
    const { host, bot, fault, attempts, executions, read } = f;
    fault.stage = stage;
    await f.race();
    assert.deepEqual([attempts.length, executions.length], [1, 0]);
    assert.equal((await bot.briefs.usage()).used, 1);
    assert.doesNotMatch(JSON.stringify(await read(['budget', host.today()])), /Work|fixture|task 0|test-schema/);
    fault.stage = '';
    f.advance(59_999);
    await f.race();
    assert.deepEqual(attempts, [true]);
    f.advance(1);
    await f.race();
    await f.race();
    assert.deepEqual(attempts, [true, true]);
    assert.equal(executions.length, 1);
    assert.deepEqual(await bot.briefs.usage(), { used: 2, tokens: 20, reported: 1 });
    const old = await read('usage/' + host.today());
    assert.deepEqual([old.count, old.brief], [2, true]);
  }
});

test('a second local brief setup failure stays manual across restarts and later pulses', async () => {
  const f = await localBriefFixture();
  await f.race();
  f.advance();
  await f.race();
  f.advance();
  f.fault.stage = '';
  await f.race();
  assert.deepEqual(f.attempts, [true, true]);
  assert.equal(f.executions.length, 0);
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  assert.deepEqual(f.attempts, [true, true, false]);
  assert.equal((await f.bot.briefs.usage()).used, 2);
});

test('local brief retries never infer non-delivery from an error code outside transient pre-launch file setup', async () => {
  for (const [stage, code] of [['run', 'EMFILE'], ['exit', ''], ['dispose', 'EAGAIN'], ['write', 'EACCES'],
    ['write', 'ENOSPC'], ['mkdir', 'ETIMEDOUT']] as const) {
    const f = await localBriefFixture();
    Object.assign(f.fault, { stage, code });
    await f.race();
    f.fault.stage = '';
    f.advance();
    await f.race();
    assert.deepEqual(f.attempts, [true], stage + code);
    assert.equal((await f.bot.briefs.usage()).used, 1);
  }
});

test('pending local brief is announced on Results, restored on restart and replaced by a single delivery', async () => {
  const f = await localBriefFixture();
  const view = (bot: typeof f.bot) => {
    const { root, el } = resultView();
    return { root, screen: results(el, bot, english, assert.fail, false) };
  };
  const initial = view(f.bot);
  f.bot.start();
  await until(() => /One automatic retry/.test(initial.root.text));
  assert.doesNotMatch(initial.root.text, /won’t run again/);
  assert.match(initial.root.text, /Prepare today/);
  initial.screen.destroy();
  f.bot.stop();
  const reopened = createBot(f.host)!;
  const again = view(reopened);
  try {
    reopened.start();
    await until(() => /One automatic retry/.test(again.root.text));
    f.fault.stage = '';
    f.advance();
    f.pulse();
    f.pulse();
    await until(() => !!reopened.briefs.page(true));
    assert.doesNotMatch(again.root.text, /One automatic retry|won’t run again/);
    assert.equal(f.executions.length, 1);
    assert.equal((await reopened.briefs.usage()).used, 2);
  } finally { again.screen.destroy(); reopened.stop(); }
});

test('pending local brief closes on manual preparation in another window, even when the manual attempt fails', async () => {
  for (const failed of [true, false]) {
    const f = await localBriefFixture();
    await f.race();
    const other = createBot(f.host)!;
    f.fault.stage = failed ? 'run' : '';
    if (failed) await assert.rejects(other.briefs.refresh(true));
    else assert.equal(await other.briefs.refresh(true), 'prepared');
    other.stop();
    f.fault.stage = '';
    f.advance();
    await f.race();
    assert.deepEqual(f.attempts, [true, false]);
    assert.equal((await f.bot.briefs.usage()).used, 1);
  }
});

test('pending local brief rechecks approval, schedule, connection, scope, busy state and the current day', async () => {
  for (const action of ['pause', 'reschedule', 'reconfirm', 'revoke', 'recipient', 'model', 'exclude', 'busy', 'tasks', 'midnight']) {
    const f = await localBriefFixture();
    await f.race();
    f.fault.stage = '';
    f.advance();
    if (action === 'pause') { f.scheduler.change({ active: false }); f.scheduler.change({ active: true }); }
    if (action === 'reschedule') { f.scheduler.change({ time: '08:32' }); f.advance(); }
    if (action === 'reconfirm') await f.approve();
    if (action === 'revoke') await f.approve(false);
    if (action === 'recipient') f.connection.recipient = 'changed';
    if (action === 'model') f.connection.model = 'changed';
    if (action === 'exclude') f.exclusions.aiExcludedFolders.push('Work');
    if (action === 'busy') f.fault.busy = true;
    if (action === 'tasks') f.tasks.length = 0;
    if (action === 'midnight') f.state.date = new Date(2026, 11, 26, 0, 1);
    await f.race();
    assert.deepEqual(f.attempts, [true], action);
    f.connection.recipient = 'synthetic';
    f.connection.model = 'test';
    f.fault.busy = false;
    f.exclusions.aiExcludedFolders = ['Private'];
    f.advance();
    await f.race();
    assert.deepEqual(f.attempts, [true], action);
    if (action === 'midnight') {
      f.state.date.setHours(8, 30);
      await f.race();
      assert.deepEqual(f.attempts, [true, true]);
      assert.equal((await f.bot.briefs.usage()).used, 1);
    }
  }
});

test('pending local brief shares the last quota slot and cannot revive when a reduced limit is raised', async () => {
  for (const mode of ['full', 'reduced', 'race']) {
    const f = await localBriefFixture();
    const spend = () => budget(f.host, f.host.today(), { job: 'other', limit: () => 40, active: () => true });
    for (let i = 0; i < 38; i++) assert.ok((await spend()).granted);
    await f.race();
    f.fault.stage = '';
    if (mode === 'reduced') f.scheduler.change({ limit: 20 });
    if (mode === 'full') assert.equal((await spend()).granted, true);
    f.advance();
    const [, other] = await Promise.all([f.race(), mode === 'race' ? spend() : undefined]);
    f.scheduler.change({ limit: 60 });
    await f.race();
    assert.equal(f.executions.length, other && !other.granted ? 1 : 0);
    assert.equal((await f.bot.briefs.usage()).used, mode === 'reduced' ? 39 : 40);
  }
});

test('a refused second local brief dispatch refunds just that attempt and never opens a third slot', async () => {
  const f = await localBriefFixture();
  await f.race();
  f.advance();
  let checked = false;
  await assert.rejects(f.restart().tick('brief', permit => permit.dispatch(() => {
    checked = true;
    throw new Error('sources changed');
  })), /sources changed/);
  assert.equal(checked, true);
  f.fault.stage = '';
  await f.race();
  assert.deepEqual(f.attempts, [true]);
  const day = f.host.today();
  const old = await f.read('usage/' + day);
  assert.deepEqual([old.count, old.brief], [1, true]);
  assert.deepEqual(await budget(f.host, day), { brief: true, used: 1, granted: false, knowledge: 0 });
});

test('local brief authorization changes during the second preparation prevent handoff and preserve the original charge', async () => {
  const f = await localBriefFixture();
  await f.race();
  f.advance();
  const send = f.host.request!;
  let reached = false;
  f.host.request = async (...args) => {
    reached = true;
    await f.approve(false);
    return send(...args);
  };
  await f.race();
  assert.equal(reached, true);
  assert.deepEqual(f.attempts, [true]);
  assert.equal((await f.bot.briefs.usage()).used, 1);
});

test('a manual result stored before the first automatic dispatch cannot be overwritten by local brief retry', async () => {
  const f = await localBriefFixture();
  const other = createBot(f.host)!;
  const send = f.host.request!;
  f.host.request = async (...args) => {
    f.host.request = send;
    f.fault.stage = '';
    assert.equal(await other.briefs.refresh(true), 'prepared');
    f.fault.stage = 'mkdir';
    return send(...args);
  };
  await f.tick();
  const saved = await f.read(['brief', 'latest']);
  assert.ok(saved);
  f.advance();
  f.fault.stage = '';
  await f.race();
  assert.deepEqual(f.attempts, [false, true]);
  assert.deepEqual(await f.read(['brief', 'latest']), saved);
  other.stop();
});

test('a changed exclusion after claiming a local brief retry is checked again at actual handoff', async () => {
  const f = await localBriefFixture();
  await f.race();
  f.advance();
  f.fault.stage = '';
  let entered = false;
  await f.restart().tick('brief', permit => {
    entered = true;
    f.exclusions.aiExcludedFolders = [...f.exclusions.aiExcludedFolders, 'Another'];
    return prepareBrief(f.host, permit);
  });
  assert.ok(entered);
  f.exclusions.aiExcludedFolders = ['Private'];
  await f.race();
  assert.deepEqual(f.attempts, [true]);
  assert.equal((await f.bot.briefs.usage()).used, 1);
});

test('pending local brief notice disappears on pause, disabling, or the final failed attempt without another tick', async () => {
  for (const action of ['exit', 'pause', 'disable']) {
    const f = await localBriefFixture();
    const { root, el } = resultView();
    const screen = results(el, f.bot, english, assert.fail, false);
    try {
      f.bot.start();
      await until(() => /One automatic retry/.test(root.text));
      if (action === 'exit') {
        f.fault.stage = 'exit';
        f.advance();
        f.pulse();
        await until(() => f.executions.length > 0 && !f.bot.briefs.busy);
        assert.match(root.text, /won’t run again/);
      } else {
        f.bot.briefs.configure(action === 'pause' ? { active: false } : { brief: false });
      }
      assert.doesNotMatch(root.text, /One automatic retry|Nothing was sent/);
      assert.match(root.text, /Prepare today/);
    } finally { screen.destroy(); f.bot.stop(); }
  }
});

test('a pre-launch failure in the last minute of the day never queues a retry for tomorrow', async () => {
  const f = await localBriefFixture();
  f.state.date.setHours(23, 59, 30);
  await f.tick();
  assert.equal((await budget(f.host, f.host.today())).pending, undefined);
  assert.deepEqual(f.attempts, [true]);
  f.advance();
  await f.tick();
  assert.deepEqual(f.attempts, [true]);
  assert.equal((await f.bot.briefs.usage()).used, 0);
});

test('an interrupted claimed retry stays closed after reload even before the next dispatch', async () => {
  const f = await localBriefFixture();
  await f.tick();
  f.advance();
  await assert.rejects(f.restart().tick('brief', async () => { throw Error('interrupted'); }), /interrupted/);
  f.fault.stage = '';
  f.advance();
  await f.race();
  assert.deepEqual(f.attempts, [true]);
  assert.equal((await f.bot.briefs.usage()).used, 1);
});

test('manual failure in another window before the first reservation still disallows a second automatic attempt', async () => {
  const f = await localBriefFixture();
  const other = createBot(f.host)!;
  const send = f.host.request!;
  f.host.request = async (...args) => {
    f.host.request = send;
    f.fault.stage = 'exit';
    await assert.rejects(other.briefs.refresh(true));
    f.fault.stage = 'mkdir';
    return send(...args);
  };
  await f.tick();
  f.advance();
  f.fault.stage = '';
  await f.race();
  assert.deepEqual(f.attempts, [false, true]);
  assert.equal((await f.bot.briefs.usage()).used, 1);
  other.stop();
});

test('a manual delivery wins against an already dispatched automatic retry and its usage stays charged', async () => {
  const f = await localBriefFixture();
  const other = createBot(f.host)!;
  await f.tick();
  f.advance();
  f.fault.stage = '';
  const send = f.host.request!;
  let saved: unknown;
  f.host.request = async (...args) => {
    f.host.request = send;
    const response = await send(...args);
    assert.equal(await other.briefs.refresh(true), 'prepared');
    saved = await f.read(['brief', 'latest']);
    return response;
  };
  try {
    f.bot.start();
    await until(() => !!saved && !f.bot.briefs.busy);
    assert.deepEqual(await f.read(['brief', 'latest']), saved);
    await until(() => !!f.bot.briefs.page(true));
    assert.equal(f.bot.briefs.unread, false);
    assert.deepEqual(f.attempts, [true, true, false]);
    assert.equal((await f.bot.briefs.usage()).used, 2);
  } finally { f.bot.stop(); other.stop(); }
});

test('a failed second attempt during quiet time updates the visible notice on the next active tick', async () => {
  const f = await localBriefFixture();
  const { root, el } = resultView();
  const screen = results(el, f.bot, english, assert.fail, false);
  try {
    f.bot.start();
    await until(() => /One automatic retry/.test(root.text));
    const send = f.host.request!;
    f.host.request = async (...args) => {
      try { return await send(...args); }
      finally { f.host.automatic!.quiet = () => true; }
    };
    f.fault.stage = 'exit';
    f.advance();
    f.pulse();
    await until(() => f.executions.length > 0 && !f.bot.briefs.busy);
    f.host.automatic!.quiet = () => false;
    f.pulse();
    await until(() => /won’t run again/.test(root.text));
    assert.doesNotMatch(root.text, /One automatic retry|Nothing was sent/);
    assert.deepEqual(f.attempts, [true, true]);
  } finally { screen.destroy(); f.bot.stop(); }
});
