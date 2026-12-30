import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { budget } from '../src/bot/budget';
import { createBot } from '../src/bot/entry';
import type { BotHost, PilePort } from '../src/bot/host';
import { BriefPlan } from '../src/bot/brief-plan';
import { changeSchedule, type Permit, type Schedule } from '../src/bot/scheduler';
import { Scheduler } from './bot-scheduler';
import { withStore } from '../src/bot/storage/database';
import { readBatches, readQueue, usedVersion } from '../src/bot/storage/piles';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { AgentSetupBlocked } from '../src/engine/providers/types';
import { revisionOfParts } from '../src/engine/revision';
import { dayKey } from '../src/model';
import type { TaskSummary } from '../src/types';

const bundle = await build({
  entryPoints: ['src/engine/background-organize.ts'], bundle: true, write: false, format: 'cjs', platform: 'node',
  alias: { obsidian: './tests/obsidian-mock.ts' }, define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('../src/engine/background-organize') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

const day = '2026-12-25';
const first = 'Work/First.md', second = 'Work/Second.md';
const body = (path: string) => 'Notes on ' + path;
const version = revisionOfParts(null, '', JSON.stringify(['distill-cards', first, body(first)]));
const access = 'tangrow-bot-v1';

function lock() {
  let tail = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

function fixture(grants: Partial<Authorization> = {}) {
  const db = new IDBFactory();
  const auth: Authorization = { version: 1, connection: 'codex', model: 'test', recipient: 'local', folders: ['Work'],
    memory: false, log: false, questions: true, briefConsent: 'one', automaticPile: true, ...grants };
  const settings: Schedule = { active: true, brief: true, time: '08:30', weekends: true, limit: 20, epoch: 'one' };
  const local = new Map<string, unknown>([[access, auth], [SCHEDULE_KEY, settings]]);
  const now = new Date(2026, 11, 25, 9);
  const state = { quiet: false, connected: true, excluded: false, writes: 0 };
  const exclusions = () => state.excluded ? { aiExcludedFolders: ['Work'] } : {};
  const notes = [{ path: first, modified: new Date(2026, 11, 24, 10).getTime(), fields: { tangrow_kind: 'literature' } }];
  const started: string[] = [], sent: string[] = [];
  const port: PilePort = {
    preparing: lock(), exclusive: lock(), exclusions, language: () => 'en', destinations: () => [], avoidNames: () => [],
    settings: () => ({ cardFolder: 'Cards', inboxFolder: 'Inbox', taskOverviewPath: '' }),
    exists: path => notes.some(n => n.path === path), resolveLink: link => notes.find(n => n.path === link + '.md')?.path ?? null,
    canUndo: () => false, checkpoint: () => undefined,
    apply: async () => { state.writes++; return assert.fail(); }, undo: async () => assert.fail(),
    prepare(job, runtime, signal) {
      started.push(job.task === 'distill-cards' ? job.source : 'filing');
      return owner.exports.prepareBackgroundProposal(job, runtime, signal);
    }
  };
  const host: BotHost = {
    pile: port, today: () => dayKey(now.getTime()), databases: () => db, vaultId: () => 'synthetic',
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    automatic: { now: () => now, desktop: () => true, quiet: () => state.quiet, watch: () => () => {} },
    connections: () => state.connected ? [{ id: 'codex', model: 'test', recipient: 'local', label: 'Test', isDefault: true }] : [],
    index: () => ({ ready: true, notes, exclusions: exclusions(), tasks: [], original: () => undefined, projects: [], laterTag: 'later' }),
    note: path => {
      const note = notes.find(n => n.path === path);
      return note ? { fields: note.fields, exclusions: exclusions() } : null;
    },
    read: async path => ({ fields: host.note(path)?.fields ?? null, body: body(path) }),
    request: async (_, input, dispatch) => {
      await dispatch();
      const path = input.messages[0]!.content.includes(second) ? second : first;
      sent.push(path);
      return { usage: { input: 1, output: 1 }, json: { cards: [
        { title: 'Idea', body: 'Original.', reason: 'Useful', confidence: 'high' }
      ] } };
    }
  };
  const bot = createBot(host)!;
  const start = async (current = bot) => {
    current.piles.start();
    await port.preparing(async () => {});
  };
  const usage = () => budget(host, day);
  return { host, port, bot, start, auth, settings, now, state, notes, sent, started, usage };
}
type Fixture = ReturnType<typeof fixture>;

function request(host: BotHost) {
  const scheduler = new Scheduler(host, host.automatic!);
  return (work: (permit: Permit) => Promise<unknown>) => scheduler.tick('knowledge', work);
}

test('a pile permit cannot be spent twice, and a failed handoff cannot produce a result', async () => {
  const f = fixture();
  const run = request(f.host);
  assert.equal(await run(async permit => {
    await permit.dispatch();
    await assert.rejects(permit.dispatch());
    return 'first';
  }), 'first');
  assert.equal(await run(async permit => {
    await assert.rejects(permit.dispatch(() => { throw Error('changed'); }), /changed/);
    await assert.rejects(permit.dispatch());
    return 'refused';
  }), undefined);
  assert.equal((await f.usage()).knowledge, 2);
  await assert.rejects(run(async () => { throw Error('provider'); }), /provider/);
  assert.equal(await run(async permit => { await permit.dispatch(); return 'next'; }), 'next');
});

test('a change during the ledger read stops preparation before any note is opened', async () => {
  for (const change of ['grant', 'epoch', 'vault', 'desktop', 'clock', 'pause'] as const) {
    const f = fixture();
    const run = request(f.host);
    const databases = f.host.databases;
    f.host.databases = () => {
      f.host.databases = databases;
      if (change === 'grant') f.auth.memory = true;
      if (change === 'epoch') f.settings.epoch = 'two';
      if (change === 'vault') f.host.vaultId = () => 'other';
      if (change === 'desktop') f.host.automatic!.desktop = () => false;
      if (change === 'clock') f.now.setDate(26);
      if (change === 'pause') f.settings.active = false;
      return databases();
    };
    await run(async () => assert.fail(change));
  }
});

test('the transaction checks the live limit and the approval again before spending a slot', async () => {
  for (const change of ['limit', 'grant', 'epoch']) {
    const f = fixture();
    f.settings.limit = 40;
    for (let i = 0; i < 20; i++) await budget(f.host, day, { job: 'other', limit: () => 40, active: () => true });
    const run = request(f.host);
    let started = false;
    assert.equal(await run(async permit => {
      started = true;
      const databases = f.host.databases;
      f.host.databases = () => {
        f.host.databases = databases;
        if (change === 'limit') f.settings.limit = 20;
        if (change === 'grant') f.auth.folders = ['Elsewhere'];
        if (change === 'epoch') f.settings.epoch = 'two';
        return databases();
      };
      await permit.dispatch();
      return 'sent';
    }), undefined, change);
    assert.ok(started);
    assert.equal((await f.usage()).knowledge, 0, change);
  }
});

test('the last slot can be taken by another window during preparation', async () => {
  for (const job of ['knowledge', 'other'] as const) {
    const f = fixture();
    const spend = () => budget(f.host, day, { job, active: () => true, limit: () => 20 });
    const cap = job === 'knowledge' ? 12 : 20;
    for (let i = 1; i < cap; i++) await spend();
    const send = f.host.request!;
    f.host.request = async (...args) => { await spend(); return send(...args); };
    await f.start();
    assert.deepEqual(f.started, [first]);
    assert.deepEqual(f.sent, []);
    assert.equal((await f.usage()).used, cap);
    assert.deepEqual((await readBatches(f.host))[0]?.attempted, []);
    assert.equal((await readQueue(f.host))?.items[0]?.card, true);
    assert.equal(await usedVersion(f.host, version), false);
  }
});

test('the provider sees both commits, and a lost reply cannot be replayed after restart', async () => {
  const f = fixture();
  const snapshots: unknown[] = [];
  const snapshot = async () => [(await readBatches(f.host))[0]?.attempted, (await readQueue(f.host))?.items,
    await usedVersion(f.host, version), (await f.usage()).knowledge];
  f.host.request = async (_, __, dispatch) => {
    snapshots.push(await snapshot());
    await dispatch();
    snapshots.push(await snapshot());
    throw Error('reply lost');
  };
  await f.start();
  assert.deepEqual(snapshots, [[undefined, undefined, false, 0], [[first], [], true, 1]]);
  assert.ok(!f.bot.piles.screens.length);
  f.bot.stop();
  await f.start(createBot(f.host)!);
  assert.deepEqual(f.started, [first]);
  assert.deepEqual(await snapshot(), [[first], [], true, 1]);
  let legacy!: IDBRequest;
  await withStore(f.host, 'readonly', store => { legacy = store.get('usage/' + day); });
  assert.deepEqual(legacy.result, { count: 1, mirrored: 1, tokens: 0, reported: 0 });
});

for (const stage of ['organizing-version', 'budget', 'focus after charge']) {
  test('no send and the note stays queued on ' + stage, async t => {
    const f = fixture();
    const put = IDBObjectStore.prototype.put;
    let reached = false;
    t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const result = put.apply(this, args);
      const key = args[1];
      if (!reached && Array.isArray(key) && key[0] === (stage === 'organizing-version' ? stage : 'budget')) {
        reached = true;
        if (stage === 'focus after charge') this.transaction.addEventListener('complete', () => { f.state.quiet = true; });
        else this.transaction.abort();
      }
      return result;
    });
    await f.start();
    assert.ok(reached);
    assert.deepEqual(f.sent, []);
    assert.equal((await f.usage()).knowledge, 0);
    assert.deepEqual((await readBatches(f.host))[0]?.attempted ?? [], []);
    assert.equal((await readQueue(f.host))?.items[0]?.card, true);
    assert.equal(await usedVersion(f.host, version), false);
    f.state.quiet = false;
    await f.bot.piles.tick();
    assert.deepEqual(f.sent, [first]);
    assert.equal((await f.usage()).knowledge, 1);
  });
}

const changes: Record<string, (f: Fixture) => void> = {
  'authorization': f => { f.auth.memory = true; },
  'automatic permission': f => { delete f.auth.automaticPile; },
  'epoch': f => { changeSchedule(f.host, { active: false }); changeSchedule(f.host, { active: true }); },
  'exclusions': f => { f.state.excluded = true; },
  'connection': f => { f.state.connected = false; },
  'day': f => { f.now.setDate(26); },
  'rename': f => { f.notes[0]!.path = second; void f.bot.piles.renamed(first, second); },
  'pause': f => f.bot.briefs.setActive(false),
  'stop': f => f.bot.stop()
};

for (const stage of ['before dispatch', 'on reply']) {
  test('a change ' + stage + ' invalidates the proposal without refunding a sent request', async () => {
    for (const [name, change] of Object.entries(changes)) {
      const f = fixture();
      const send = f.host.request!;
      let signal: AbortSignal | undefined;
      f.host.request = async (...args) => {
        signal = args[1].signal;
        if (stage === 'before dispatch') change(f);
        const reply = await send(...args);
        if (stage === 'on reply') change(f);
        return reply;
      };
      await f.start();
      assert.ok(signal, name);
      if (name === 'pause' || name === 'stop') assert.equal(signal.aborted, true, name);
      const sent = stage === 'on reply';
      assert.deepEqual(f.sent, sent ? [first] : [], name);
      assert.equal((await f.usage()).knowledge, Number(sent), name);
      assert.equal(await usedVersion(f.host, version), sent, name);
      assert.equal((await readBatches(f.host)).some(b => b.prepared.length), false, name);
      assert.equal(f.state.writes, 0, name);
    }
  });
}

test('focus keeps the paid reply for review and never applies it automatically', async () => {
  const f = fixture();
  const send = f.host.request!;
  f.host.request = async (...args) => { const reply = await send(...args); f.state.quiet = true; return reply; };
  await f.start();
  assert.ok(!f.bot.piles.screens.length);
  assert.equal((await readBatches(f.host))[0]?.prepared.length, 1);
  f.state.quiet = false;
  await f.bot.piles.tick();
  assert.equal(f.bot.piles.todayReview?.total, 1);
  assert.equal(f.state.writes, 0);
  assert.deepEqual(f.sent, [first]);
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (done()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('Work did not finish');
}

function together(automaticBrief = true, autoTag = false) {
  const f = fixture({ automaticBrief: automaticBrief || undefined, autoTag: autoTag || undefined });
  const { host, notes, bot, sent } = f;
  notes.push({ ...notes[0]!, path: second, modified: notes[0]!.modified + 1 });
  const path = 'Work/Tasks.md';
  const tasks: TaskSummary[] = [{ path, line: 0, done: false, text: autoTag ? 'Outline #bot' : 'Write 📅 2026-12-24' }];
  const index = host.index, note = host.note, read = host.read;
  host.index = () => ({ ...index(), notes: [...notes, { path, modified: 1 }], tasks, original: row => '- [ ] ' + row.text });
  host.note = file => file === path ? { fields: null, exclusions: {}, revision: 'one' } : note(file);
  host.read = async file => file === path ? { fields: null, body: '- [ ] ' + tasks[0]!.text } : read(file);
  const listeners = new Set<() => void>();
  host.automatic!.watch = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const wake = () => listeners.forEach(fn => fn());
  const pile = host.request!;
  const attempts: string[] = [];
  const work = { fail: false, blocked: false };
  host.request = async (...args) => {
    const [, input, dispatch] = args;
    if (input.system.includes('distill permanent')) return pile(...args);
    const kind = input.system.startsWith('Rank') ? 'brief' : 'proactive';
    attempts.push(kind);
    if (work.fail) throw Error('Preparation failed');
    await dispatch();
    sent.push(kind);
    if (work.blocked) throw new AgentSetupBlocked();
    return { usage: { input: 1, output: 1 }, json: kind === 'brief' ? { order: [1], planToday: [] }
      : { action: 'finish', complete: true, blocks: [{ text: 'Draft', evidence: [] }], missing: '' } };
  };
  const finish = async () => {
    await until(() => bot.piles.todayReview?.total === 2);
    assert.deepEqual(f.started, [first, second]);
    assert.equal((await f.usage()).knowledge, 2);
    assert.equal(f.state.writes, 0);
  };
  return { ...f, tasks, wake, work, attempts, finish };
}

for (const stage of ['reading tasks', 'awaiting the reply']) {
  test('organizing waits outside both locks while the brief is ' + stage, { timeout: 3000 }, async () => {
    const f = together();
    const entered = gate(), release = gate();
    const pause = () => { entered.open(); return release.wait; };
    if (stage === 'reading tasks') {
      f.host.currentFields = async () => { await pause(); return { fields: null }; };
    } else {
      const send = f.host.request!;
      f.host.request = async (...args) => {
        const reply = await send(...args);
        if (args[1].system.startsWith('Rank')) await pause();
        return reply;
      };
    }
    f.bot.briefs.start();
    await entered.wait;
    let during: string[];
    try {
      assert.equal((await f.usage()).brief, stage === 'awaiting the reply');
      f.bot.piles.start();
      // A second wake cannot turn a slow local check into an abandoned brief.
      for (let i = 0; i < 2; i++) {
        await f.port.preparing(async () => {});
        await f.port.exclusive(async () => {});
        f.wake();
      }
      await f.port.preparing(async () => {});
      during = [...f.started];
    } finally { release.open(); }
    await until(() => f.bot.briefs.unread);
    f.wake();
    await f.finish();
    assert.deepEqual(during, []);
    assert.deepEqual(f.sent, ['brief', first, second]);
  });
}

test('a brief retry due during the first note runs before the second without interrupting the first', { timeout: 3000 }, async () => {
  const f = together();
  f.work.blocked = true;
  f.bot.briefs.start();
  await until(() => f.bot.briefs.retryPending);
  const due = (await f.usage()).pending!.due;
  f.work.blocked = false;
  const send = f.host.request!;
  let signal: AbortSignal | undefined;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    if (f.sent.at(-1) === first) {
      signal = args[1].signal;
      f.now.setTime(due);
    }
    return reply;
  };
  // The clock can fire after the response. Only the organizer knows exactly when the first note finished.
  await f.start();
  f.wake();
  await until(() => f.bot.briefs.unread);
  f.wake();
  await f.finish();
  assert.equal(signal?.aborted, false);
  assert.deepEqual(f.sent, ['brief', first, 'brief', second]);
  assert.equal((await f.usage()).used, 4);
});

test('organizing waits behind proactive preparation without holding the review lock', { timeout: 3000 }, async () => {
  const f = together(false, true);
  f.host.assignment = {
    destination: tag => ({ tag, inbox: 'Inbox', overview: 'Work/Tasks.md' }),
    overview: async () => assert.fail(), apply: async () => {}
  };
  const entered = gate(), release = gate();
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    if (f.sent.at(-1) === 'proactive') { entered.open(); await release.wait; }
    return reply;
  };
  f.state.quiet = true;
  await f.start();
  f.state.quiet = false;
  f.bot.proactive.start();
  await entered.wait;
  const tick = f.bot.piles.tick();
  try {
    await f.port.exclusive(async () => {});
    assert.deepEqual(f.started, []);
  } finally { release.open(); }
  await tick;
  await f.finish();
  assert.deepEqual(f.sent, ['proactive', first, second]);
});

test('a finished brief waiting for display does not keep the organizer waiting', async () => {
  const f = together();
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    if (args[1].system.startsWith('Rank')) f.tasks[0]!.labelPending = true;
    return reply;
  };
  f.bot.briefs.start();
  await until(() => f.bot.briefs.held);
  await f.start();
  f.wake();
  await f.finish();
  assert.ok(f.bot.briefs.held);
  assert.deepEqual(f.sent, ['brief', first, second]);
});

for (const reason of ['no consent', 'brief off', 'already prepared', 'already charged', 'skipped', 'empty tasks',
  'task excluded on recheck', 'preparation failed', 'retry in one minute', 'no connection', 'shared limit', 'focus']) {
  test('organizing resumes despite a missed brief (' + reason + ')', { timeout: 3000 }, async () => {
    const f = together(reason !== 'no consent');
    const { bot, settings, state, work } = f;
    if (reason === 'brief off') settings.brief = false;
    if (reason === 'already prepared') await withStore(f.host, 'readwrite', store => {
      store.put({ day, consent: 'one', tasks: [] }, ['brief', 'latest']);
    });
    if (reason === 'already charged') await budget(f.host, day, { job: 'brief', active: () => true, limit: () => 20 });
    if (reason === 'skipped') settings.skipBriefDay = day;
    if (reason === 'empty tasks') f.tasks.length = 0;
    if (reason === 'task excluded on recheck') f.host.currentFields = async () => ({ fields: { tangrow_ai: false } });
    if (reason === 'preparation failed') work.fail = true;
    if (reason === 'retry in one minute') work.blocked = true;
    if (reason === 'no connection') state.connected = false;
    if (reason === 'shared limit') {
      for (let i = 0; i < 20; i++) await budget(f.host, day, { job: 'other', active: () => true, limit: () => 20 });
    }
    if (reason === 'focus') state.quiet = true;
    bot.briefs.start();
    if (work.blocked) await until(() => bot.briefs.retryPending);
    if (work.fail) await until(() => f.attempts.length === 1);
    await f.start();
    const sharedBlock = ['no connection', 'shared limit', 'focus'].includes(reason);
    if (sharedBlock) {
      assert.deepEqual(f.started, []);
      assert.deepEqual(f.attempts, []);
      assert.equal((await f.usage()).knowledge, 0);
      if (reason === 'no connection') state.connected = true;
      if (reason === 'focus') state.quiet = false;
      if (reason === 'shared limit') settings.limit = 40;
      f.wake();
      await until(() => bot.briefs.unread);
    }
    f.wake();
    await f.finish();
    assert.deepEqual(f.sent, work.blocked || sharedBlock ? ['brief', first, second] : [first, second]);
    if (work.blocked) assert.ok((await f.usage()).pending);
  });
}

for (const mode of ['success', 'retry', 'manual']) {
  test('without organizing the brief keeps its checks, requests and notifications on ' + mode, async t => {
    const f = together();
    delete f.auth.automaticPile;
    const bot = createBot(f.host)!;
    const checks = t.mock.method(BriefPlan.prototype, 'tick');
    const events: string[] = [];
    for (const type of ['change', 'usage', 'held', 'active-change']) bot.briefs.addEventListener(type, () => events.push(type));
    const check = async (wake: () => void) => {
      const n = checks.mock.callCount();
      wake();
      await until(() => checks.mock.callCount() > n);
      await checks.mock.calls[n]!.result;
    };
    f.now.setHours(8, 29, 59, 999);
    await check(() => bot.start());
    assert.deepEqual(f.attempts, []);
    f.now.setTime(f.now.getTime() + 1);
    f.work.blocked = mode !== 'success';
    await check(() => { f.wake(); f.wake(); });
    if (f.work.blocked) {
      assert.ok(bot.briefs.retryPending);
      f.work.blocked = false;
      f.now.setTime(f.now.getTime() + 59_999);
      await check(f.wake);
      assert.deepEqual(f.attempts, ['brief']);
      if (mode === 'manual') assert.equal(await bot.briefs.refresh(true), 'prepared');
      f.now.setTime(f.now.getTime() + 1);
      if (mode === 'retry') await check(f.wake);
    }
    await until(() => !!bot.briefs.page(false));
    f.wake();
    assert.equal(checks.mock.callCount(), mode === 'success' ? 2 : mode === 'retry' ? 4 : 3);
    assert.deepEqual(f.attempts, mode === 'success' ? ['brief'] : ['brief', 'brief']);
    assert.deepEqual(f.sent, f.attempts);
    assert.equal((await f.usage()).used, mode === 'retry' ? 2 : 1);
    const extra = mode === 'retry' ? ['usage', 'change'] : mode === 'manual' ? ['change', 'change'] : [];
    assert.deepEqual(events, ['change', 'change', 'usage', 'change', ...extra]);
    bot.stop();
  });
}

test('organizing can trigger one automatic brief exactly at its slot without a clock pulse', async t => {
  const f = together();
  const checks = t.mock.method(BriefPlan.prototype, 'tick');
  f.now.setHours(8, 29, 59, 999);
  f.bot.briefs.start();
  await until(() => checks.mock.callCount() > 0);
  await checks.mock.calls[0]!.result;
  await f.start();
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(f.sent, []);
  f.now.setTime(f.now.getTime() + 1);
  await f.bot.piles.tick();
  await f.finish();
  assert.deepEqual(f.sent, ['brief', first, second]);
  await until(() => f.bot.briefs.unread);
  f.wake();
  await f.bot.piles.tick();
  assert.deepEqual(f.attempts, ['brief']);
  assert.equal((await f.usage()).used, 3);
});

test('organizing never revives an automatic retry superseded by a manual refresh', async () => {
  const f = together();
  f.work.blocked = true;
  f.bot.briefs.start();
  await until(() => f.bot.briefs.retryPending);
  const { due } = (await f.usage()).pending!;
  f.work.blocked = false;
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  f.now.setTime(due);
  await f.start();
  await f.finish();
  assert.deepEqual(f.sent, ['brief', 'brief', first, second]);
  assert.equal((await f.usage()).used, 3);
  assert.equal((await f.usage()).pending, undefined);
  assert.equal(f.bot.briefs.unread, false);
});

test('a different window waits for the running brief before organizing either note', async () => {
  const f = together();
  const other = createBot(f.host)!;
  const entered = gate(), release = gate();
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const result = await send(...args);
    if (args[1].system.startsWith('Rank')) { entered.open(); await release.wait; }
    return result;
  };
  other.briefs.start();
  await entered.wait;
  try {
    assert.ok((await f.usage()).brief);
    f.bot.start();
    for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve));
    await f.port.preparing(async () => {});
    assert.ok(other.briefs.busy);
    assert.deepEqual(f.started, []);
    assert.deepEqual(f.sent, ['brief']);
    assert.equal((await f.usage()).used, 1);
  } finally { release.open(); }
  await f.finish();
  assert.deepEqual(f.sent, ['brief', first, second]);
  assert.equal((await f.usage()).used, 3);
  await until(() => other.briefs.unread);
});

test('a manual refresh in progress also delays organizing outside both locks', { timeout: 3000 }, async () => {
  const f = together(false);
  const entered = gate(), release = gate();
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const result = await send(...args);
    if (!args[3]) { entered.open(); await release.wait; }
    return result;
  };
  const manual = f.bot.briefs.refresh(true);
  await entered.wait;
  try {
    await f.start();
    await f.port.exclusive(async () => {});
    assert.deepEqual(f.started, []);
  } finally { release.open(); }
  assert.equal(await manual, 'prepared');
  await f.finish();
  assert.deepEqual(f.sent, ['brief', first, second]);
  assert.equal((await f.usage()).used, 2);
});

function pileTransactions(t: import('node:test').TestContext, onCommit: () => void, interrupt?: 'put' | 'delete') {
  const writes = new Map<IDBTransaction, string[]>();
  for (const op of ['put', 'delete'] as const) {
    const original = IDBObjectStore.prototype[op] as (...args: unknown[]) => IDBRequest;
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, ...args: unknown[]) {
      const key = args[op === 'put' ? 1 : 0];
      const name = Array.isArray(key) ? key[0] : key;
      const tx = this.transaction;
      if (!writes.has(tx)) writes.set(tx, []);
      writes.get(tx)!.push(op + ' ' + name);
      if (op === 'put' && name === 'organizing-version') tx.addEventListener('complete', onCommit);
      const request = original.apply(this, args);
      if (interrupt === op && name === 'organizing-version') tx.abort();
      return request;
    });
  }
  return writes;
}

test('both reserving and returning a note commit its marker and both budget keys in one transaction', async t => {
  const f = fixture();
  const writes = pileTransactions(t, () => { f.state.quiet = true; });
  await f.start();
  for (const op of ['put', 'delete']) {
    const marker = op + ' organizing-version';
    const matches = [...writes].filter(([, keys]) => keys.includes(marker));
    assert.equal(matches.length, 1);
    const [tx, keys] = matches[0]!;
    assert.equal(tx.durability, 'strict');
    assert.deepEqual(keys.sort(), [marker, 'put organizing', 'put organizing-queue', 'put budget', 'put usage/' + day].sort());
  }
  assert.deepEqual(f.sent, []);
  assert.equal((await f.usage()).used, 0);
});

for (const interruption of ['reservation', 'refund']) {
  test('restart after an interrupted ' + interruption + ' never sees a partial charge', async t => {
    const f = fixture();
    const charged = interruption === 'refund';
    const op = charged ? 'delete' : 'put';
    const writes = pileTransactions(t, () => { f.state.quiet = true; }, op);
    await f.start();
    f.bot.stop();
    t.mock.restoreAll();
    assert.ok([...writes.values()].some(keys => keys.includes(op + ' organizing-version')));
    assert.deepEqual(f.sent, []);
    assert.equal((await f.usage()).knowledge, Number(charged));
    assert.equal(await usedVersion(f.host, version), charged);
    assert.deepEqual((await readBatches(f.host))[0]?.attempted ?? [], charged ? [first] : []);
    f.state.quiet = false;
    await f.start(createBot(f.host)!);
    assert.deepEqual(f.sent, charged ? [] : [first]);
    assert.equal((await f.usage()).knowledge, 1);
  });
}

test('a crash after commit but before sending leaves an unfinished batch that is never resent', async () => {
  const f = fixture();
  const committed = gate(), release = gate();
  f.host.request = async (_, __, dispatch) => {
    await dispatch();
    committed.open();
    await release.wait;
    throw Error('Interrupted before send');
  };
  const running = f.start();
  await Promise.race([committed.wait, running]);
  try {
    const next = fixture();
    // A new process inherits the durable records but none of the old controller's locks or callbacks.
    next.host.databases = f.host.databases;
    assert.equal((await readBatches(next.host))[0]?.complete, false);
    await next.start();
    assert.deepEqual(next.started, []);
    assert.deepEqual(next.sent, []);
    assert.equal((await next.usage()).knowledge, 1);
    assert.equal(await usedVersion(next.host, version), true);
  } finally { release.open(); await running; }
});

for (const reason of ['timeout', 'network'] as const) {
  test('a ' + reason + ' error after dispatch keeps both records and cannot replay after restart', async () => {
    const { ProviderError } = await import('../src/engine/providers/types');
    const f = fixture();
    f.host.request = async (_, __, dispatch) => {
      await dispatch();
      f.sent.push(first);
      throw new ProviderError(reason, reason, true);
    };
    await f.start();
    f.bot.stop();
    await f.start(createBot(f.host)!);
    assert.deepEqual(f.sent, [first]);
    assert.deepEqual((await readBatches(f.host))[0]?.attempted, [first]);
    assert.equal((await f.usage()).knowledge, 1);
    assert.equal(await usedVersion(f.host, version), true);
  });
}

for (const change of ['another window', 'midnight', 'new consent', 'new epoch']) {
  test('a refused handoff protects unrelated charges after ' + change, async t => {
    const f = fixture();
    let other: ReturnType<typeof budget> | undefined;
    pileTransactions(t, () => {
      if (change === 'another window') f.state.quiet = true;
      if (change === 'midnight') f.now.setDate(26);
      if (change === 'new consent') f.auth.briefConsent = 'two';
      if (change === 'new epoch') f.settings.epoch = 'two';
      other = budget({ ...f.host }, f.host.today(), { job: 'brief', reservation: 'other', active: () => true, limit: () => 20 });
    });
    await f.start();
    assert.ok((await other)?.granted);
    assert.deepEqual(f.sent, []);
    const retained = change === 'new consent';
    assert.deepEqual((await readBatches(f.host))[0]?.attempted, retained ? [first] : []);
    assert.equal(await usedVersion(f.host, version), retained);
    const old = await f.usage();
    assert.equal(old.knowledge, Number(retained));
    assert.equal(old.used, Number(retained) + Number(change !== 'midnight'));
    const current = await budget(f.host, f.host.today());
    assert.equal(current.used, 1 + Number(retained));
    assert.ok(current.brief);
  });
}

test('only a successful single handoff can produce a pile result', async () => {
  for (const mode of ['twice', 'never', 'refused']) {
    const f = fixture();
    const send = f.host.request!;
    let refused = false;
    f.host.request = async (...args) => {
      const dispatch = args[2];
      args[2] = async () => {
        if (mode === 'never') return;
        if (mode === 'twice') await dispatch();
        else f.state.quiet = true;
        try { await dispatch(); } catch { refused = true; }
        f.state.quiet = false;
      };
      return send(...args);
    };
    await f.start();
    assert.equal(refused, mode !== 'never', mode);
    assert.equal((await f.usage()).knowledge, Number(mode === 'twice'), mode);
    assert.equal((await readBatches(f.host))[0]?.prepared.length ?? 0, Number(mode === 'twice'), mode);
  }
});

test('focus just before the final handoff defers the note until later today', async () => {
  const f = together(false);
  const send = f.host.request!;
  f.host.request = async (...args) => {
    if (f.sent.length === 1) f.state.quiet = true;
    return send(...args);
  };
  await f.start();
  assert.deepEqual(f.sent, [first]);
  assert.equal((await readBatches(f.host))[0]?.complete, false);
  f.host.request = send;
  f.state.quiet = false;
  await f.bot.piles.tick();
  assert.deepEqual(f.sent, [first, second]);
  assert.equal((await f.usage()).knowledge, 2);
});

for (const reason of ['pause', 'stop', 'revoke', 'timeout', 'tomorrow', 'queue', 'budget']) {
  test('an unfinished brief holds neither lock and organizing rechecks on ' + reason, { timeout: 3000 }, async () => {
    const f = together();
    const entered = gate(), release = gate();
    const send = f.host.request!;
    let busy = false;
    f.port.busy = () => busy;
    f.host.request = async (...args) => {
      const result = await send(...args);
      if (args[1].system.startsWith('Rank')) {
        busy = true;
        entered.open();
        await release.wait;
        busy = false;
        if (reason === 'timeout') {
          const { ProviderError } = await import('../src/engine/providers/types');
          throw new ProviderError('timeout', 'Brief timed out');
        }
      }
      return result;
    };
    f.state.quiet = true;
    await f.start();
    f.state.quiet = false;
    f.bot.briefs.start();
    await entered.wait;
    let finished = false;
    const tick = f.bot.piles.tick().then(() => { finished = true; });
    try {
      await f.port.preparing(async () => {});
      await f.port.exclusive(async () => {});
      assert.deepEqual(f.started, []);
      assert.equal(finished, false);
      if (reason === 'pause') f.bot.briefs.setActive(false);
      if (reason === 'stop') f.bot.stop();
      if (reason === 'revoke') { delete f.auth.automaticPile; f.wake(); }
      if (['pause', 'stop', 'revoke'].includes(reason)) {
        await until(() => finished);
        assert.deepEqual(f.started, []);
      }
      if (reason === 'tomorrow') {
        f.now.setDate(26);
        f.settings.skipBriefDay = f.host.today();
      }
      if (reason === 'queue') await withStore(f.host, 'readwrite', store => {
        const get = store.get(['organizing-queue']);
        get.onsuccess = () => store.put({ ...get.result, items: get.result.items.slice(1) }, ['organizing-queue']);
      });
      if (reason === 'budget') {
        for (let i = 1; i < 20; i++) await budget(f.host, day, { job: 'other', active: () => true, limit: () => 20 });
      }
    } finally { release.open(); }
    await tick;
    const expected = reason === 'queue' ? [second] : reason === 'timeout' || reason === 'tomorrow' ? [first, second] : [];
    assert.deepEqual(f.started, expected);
    assert.deepEqual(f.sent, ['brief', ...expected]);
    if (reason === 'tomorrow') {
      assert.equal((await f.usage()).knowledge, 0);
      assert.equal((await budget(f.host, f.host.today())).knowledge, 2);
    }
    if (reason === 'timeout') assert.ok(f.bot.briefs.timedOut);
    f.bot.stop();
  });
}

test('a brief retry more than a minute ahead after clock rollback never holds up organizing', async t => {
  const f = together();
  f.work.blocked = true;
  f.bot.briefs.start();
  await until(() => f.bot.briefs.retryPending);
  f.now.setTime((await f.usage()).pending!.due - 60_001);
  const checks = t.mock.method(BriefPlan.prototype, 'tick');
  try {
    await f.start();
    await f.finish();
    assert.equal(checks.mock.callCount(), 0);
    assert.deepEqual(f.sent, ['brief', first, second]);
  } finally { f.bot.stop(); }
});

for (const stage of ['reading quota', 'charging', 'returning']) {
  test('organizing independently checks the live grant, clock, vault and desktop while ' + stage, async t => {
    const { Piles } = await import('../src/bot/piles');
    const { load } = await import('../src/bot/store');
    for (const key of ['clock', 'desktop', 'vault', 'grant', 'epoch', ...stage === 'returning' ? [] : ['focus']]) {
      const f = fixture();
      const host = f.host;
      // Isolate the producer from the entry controller's additional grant and vault checks.
      const piles = new Piles(host, () => load(host) as Authorization);
      const change = () => {
        if (key === 'clock') { host.today = () => day; f.now.setDate(26); }
        if (key === 'desktop') host.automatic!.desktop = () => false;
        if (key === 'vault') host.vaultId = () => 'other';
        if (key === 'grant') f.auth.memory = true;
        if (key === 'epoch') f.settings.epoch = 'new';
        if (key === 'focus') f.state.quiet = true;
      };
      const get = IDBObjectStore.prototype.get;
      let reads = 0, commits = 0;
      pileTransactions(t, () => { commits++; });
      t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, k: IDBValidKey | IDBKeyRange) {
        if (Array.isArray(k) && k[0] === 'budget' && ++reads === (stage === 'reading quota' ? 1 : 2)
          && stage !== 'returning') change();
        return get.call(this, k);
      });
      const send = host.request!;
      host.request = async (...args) => {
        const response = await send(...args);
        if (stage === 'returning') change();
        return response;
      };
      piles.start();
      await f.port.preparing(async () => {});
      t.mock.restoreAll();
      host.vaultId = () => 'synthetic';
      assert.deepEqual(f.started, stage === 'reading quota' ? [] : [first], key);
      assert.equal(commits, Number(stage === 'returning'), key);
      assert.deepEqual(f.sent, stage === 'returning' ? [first] : [], key);
      assert.equal((await f.usage()).knowledge, commits, key);
      assert.equal((await readBatches(host))[0]?.prepared.length ?? 0, 0, key);
    }
  });
}

test('a stopped wait for the producer lock cannot resume after consent returns', async () => {
  for (const reason of ['stop', 'revoke', 'pause']) {
    const f = together(false);
    f.state.quiet = true;
    await f.start();
    f.state.quiet = false;
    const release = gate();
    const earlier = f.port.preparing(() => release.wait);
    let finished = false;
    const tick = f.bot.piles.tick().then(() => { finished = true; });
    try {
      if (reason === 'stop') f.bot.stop();
      if (reason === 'pause') f.settings.active = false;
      if (reason === 'revoke') delete f.auth.automaticPile;
      f.wake();
      await until(() => finished);
      f.settings.active = true;
      f.auth.automaticPile = true;
    } finally { release.open(); }
    await Promise.all([earlier, tick, f.port.preparing(async () => {})]);
    assert.deepEqual(f.started, [], reason);
  }
});

test('a failed automatic check is not repeated for each note', async t => {
  const f = together();
  f.work.fail = true;
  const checks = t.mock.method(BriefPlan.prototype, 'tick');
  f.bot.briefs.start();
  await until(() => !!f.attempts.length);
  await f.start();
  await f.finish();
  assert.deepEqual(f.attempts, ['brief']);
  assert.equal(checks.mock.callCount(), 1);
});

test('delivery may stay pending while organizing finishes', async () => {
  const f = together();
  const entered = gate(), release = gate();
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    if (args[1].system.startsWith('Rank')) {
      f.host.currentFields = async () => { entered.open(); await release.wait; return { fields: null }; };
    }
    return reply;
  };
  f.bot.briefs.start();
  await entered.wait;
  try {
    await f.start();
    await f.finish();
    assert.ok(f.bot.briefs.held);
  } finally { release.open(); }
  await until(() => f.bot.briefs.unread);
});

test('when the next note is no longer due, it stays available for later today', async () => {
  const f = together(false);
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    f.settings.time = '10:00';
    return reply;
  };
  await f.start();
  assert.deepEqual(f.sent, [first]);
  assert.equal((await readBatches(f.host))[0]?.complete, false);
  f.now.setHours(10);
  await f.bot.piles.tick();
  await f.finish();
});

test('when the index becomes unavailable while reading quota, no input is opened', async t => {
  const f = fixture();
  const get = IDBObjectStore.prototype.get;
  const index = f.host.index;
  let checked = false;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, k: IDBValidKey | IDBKeyRange) {
    if (Array.isArray(k) && k[0] === 'budget') f.host.index = () => {
      checked = true;
      f.host.index = index;
      return { ...index(), ready: false };
    };
    return get.call(this, k);
  });
  let probed = false;
  f.port.busy = () => { if (checked) probed = true; return false; };
  const opened = t.mock.method(f.host, 'read');
  await f.start();
  assert.ok(checked);
  assert.equal(opened.mock.callCount(), 0);
  assert.equal(probed, false);
  assert.deepEqual(f.started, []);
});

for (const mismatch of ['vault', 'pileConsent', 'id', 'scope', 'day', 'attempted', 'counters', 'during refund', 'other pile']) {
  test('a late refusal releases only the matching reservation (' + mismatch + ')', async t => {
    const f = fixture();
    const databases = f.host.databases;
    const foreign = new IDBFactory();
    let committed = false;
    const writes = pileTransactions(t, () => { committed = true; });
    const read = f.host.read;
    f.host.read = async path => {
      if (!committed) return read(path);
      f.state.quiet = true;
      if (mismatch === 'other pile') {
        await budget({ ...f.host }, day, { job: 'knowledge', active: () => true, limit: () => 20 });
      } else if (mismatch === 'pileConsent') f.auth.pileConsent = 'two';
      else if (mismatch === 'during refund') {
        const get = IDBObjectStore.prototype.get;
        t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, k: IDBValidKey | IDBKeyRange) {
          if (Array.isArray(k) && k[0] === 'budget') f.auth.briefConsent = 'changed';
          return get.call(this, k);
        });
      } else if (mismatch === 'vault') {
        f.host.vaultId = () => 'elsewhere';
        f.host.databases = () => foreign;
      } else {
        const [batch] = await readBatches(f.host);
        assert.ok(batch);
        await withStore(f.host, 'readwrite', store => {
          if (mismatch === 'counters') store.put({ used: 1, knowledge: 0, brief: false }, ['budget', day]);
          else store.put([{ ...batch, [mismatch]: mismatch === 'attempted' ? [second] : 'other' }], ['organizing']);
        });
      }
      return read(path);
    };
    await f.start();
    t.mock.restoreAll();
    f.host.vaultId = () => 'synthetic';
    f.host.databases = databases;
    const released = mismatch === 'other pile';
    assert.ok(committed);
    assert.deepEqual(f.sent, []);
    assert.equal([...writes.values()].some(keys => keys.includes('delete organizing-version')), released);
    assert.equal(await usedVersion(f.host, version), !released);
    assert.equal((await f.usage()).used, 1);
    assert.equal((await f.usage()).knowledge, Number(mismatch !== 'counters'));
    assert.equal((await readQueue(f.host))?.items.length, Number(released));
    if (!released) assert.equal([...writes.values()].filter(keys => keys.includes('put organizing-queue')).length, 1);
    assert.deepEqual(await foreign.databases(), []);
  });
}

test('a transient focus change before committing prevents this and later handoffs', async t => {
  const f = together(false);
  const send = f.host.request!;
  let refused = false;
  const writes = pileTransactions(t, () => {});
  const gets = t.mock.method(IDBObjectStore.prototype, 'get');
  f.host.request = async (...args) => {
    const quiet = f.host.automatic!.quiet;
    f.host.automatic!.quiet = () => { f.host.automatic!.quiet = quiet; refused = true; return true; };
    return send(...args);
  };
  await f.start();
  assert.ok(refused);
  assert.equal(gets.mock.calls.filter(c => String(c.arguments[0]) === 'budget,' + day).length, 1);
  assert.deepEqual(f.started, [first]);
  assert.deepEqual(f.sent, []);
  assert.equal([...writes.values()].some(keys => keys.includes('put organizing-version')), false);
});

for (const reason of ['engine', 'epoch']) test('one last ' + reason + ' check can refuse the committed handoff', async () => {
  const f = fixture();
  const prepare = f.port.prepare;
  let checks = 0;
  f.port.prepare = (job, runtime, signal) => prepare(job, {
    ...runtime, request: (connection, prompt, requestSignal, check) =>
      runtime.request(connection, prompt, requestSignal, () => {
        check();
        if (++checks === 2) {
          if (reason === 'engine') throw Error('New exclusion');
          f.settings.epoch = 'two';
        }
      })
  }, signal);
  await f.start();
  assert.equal(checks, 2);
  assert.deepEqual(f.sent, []);
  assert.equal((await f.usage()).used, 0);
  assert.equal(await usedVersion(f.host, version), false);
});

test('a failed restore before the brief scheduler can start gets just one turn', async t => {
  const f = together();
  f.now.setHours(8);
  const restore = t.mock.method(f.bot.briefs, 'restore', async () => { throw Error('No brief storage'); });
  f.bot.briefs.start();
  await new Promise(resolve => setImmediate(resolve));
  f.now.setHours(9);
  try {
    await f.start();
    await f.finish();
    assert.equal(restore.mock.callCount(), 2);
    assert.deepEqual(f.attempts, []);
  } finally { f.bot.stop(); }
});

test('loss of access cuts off the next storage or index read at each lock boundary', async t => {
  for (const stage of ['lock', 'batch', 'queue', 'restart']) {
    const f = fixture();
    const get = IDBObjectStore.prototype.get;
    let changed = false, scans = 0;
    const index = f.host.index;
    f.host.index = () => { if (changed) scans++; return index(); };
    const opened = t.mock.method(f.host, 'databases');
    t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      if (!changed && String(key) === (stage === 'batch' ? 'organizing' : 'organizing-queue')) {
        changed = true;
        if (stage === 'batch') f.host.loadLocal = () => undefined;
        if (stage === 'queue') f.settings.epoch = 'new';
        if (stage === 'restart') f.bot.piles.invalidate();
      }
      return get.call(this, key);
    });
    f.bot.piles.start();
    if (stage === 'lock') f.host.loadLocal = () => undefined;
    await f.port.preparing(async () => {});
    assert.equal(opened.mock.callCount(), stage === 'lock' ? 0 : stage === 'batch' ? 1 : 2, stage);
    assert.equal(scans, 0, stage);
    t.mock.restoreAll();
    f.bot.stop();
  }
});

test('focus after one note prevents even reading the next quota, including on a quiet restart', async t => {
  const f = together(false);
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    f.state.quiet = true;
    return reply;
  };
  const reads = t.mock.method(IDBObjectStore.prototype, 'get');
  await f.start();
  // One admission read and one charge. Token reports use a separate transaction.
  const legacyReads = () => reads.mock.calls.filter(c => c.arguments[0] === 'usage/' + day).length;
  assert.equal(legacyReads(), 2);
  const [batch] = await readBatches(f.host);
  assert.equal(batch?.complete, false);
  f.notes.pop();
  await f.bot.piles.tick();
  assert.equal(legacyReads(), 2);
  assert.equal((await readBatches(f.host))[0]?.complete, false);
});

test('a reply invalidated by the engine before returning is not handed to the batch', async () => {
  const { prepare } = await import('../src/bot/pile-preparation');
  const f = fixture();
  let valid = true;
  const run = f.port.prepare;
  f.port.prepare = async (...args) => {
    const result = await run(...args);
    valid = false;
    return result;
  };
  const outcome = await prepare(f.host, f.port, f.auth, { task: 'distill-cards', source: first, cardFolder: 'Cards' },
    new AbortController().signal, new Set(), () => valid, { scope: '', from: day, through: day,
      items: [{ path: first, modified: f.notes[0]!.modified, card: true, filing: false }] }, (_, __, dispatch) => dispatch());
  assert.deepEqual(f.sent, [first]);
  assert.equal(outcome, undefined);
});

test('no new transaction starts if the controller stops at either return boundary', async t => {
  for (const stage of ['engine', 'batch']) {
    const f = fixture();
    const prepare = f.port.prepare;
    const opened = t.mock.method(f.host, 'databases');
    let atStop = -1;
    f.port.prepare = async (...args) => {
      const result = await prepare(...args);
      const stop = () => { f.bot.stop(); atStop = opened.mock.callCount(); };
      if (stage === 'engine') stop();
      else {
        // Stop between the last check in preparation and the batch receiving that result.
        f.host.automatic!.desktop = () => { queueMicrotask(stop); return true; };
      }
      return result;
    };
    await f.start();
    assert.deepEqual(f.sent, [first]);
    assert.equal(opened.mock.callCount(), atStop, stage);
    assert.equal((await readBatches(f.host))[0]?.prepared.length, 0);
    t.mock.restoreAll();
  }
});

test('a revoked waiter never joins the producer queue again', async t => {
  const f = together();
  const entered = gate(), release = gate();
  f.host.currentFields = async () => { entered.open(); await release.wait; return { fields: null }; };
  f.bot.briefs.start();
  await entered.wait;
  const preparing = t.mock.method(f.port, 'preparing');
  try {
    await f.start();
    const count = preparing.mock.callCount();
    delete f.auth.automaticPile;
    f.wake();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preparing.mock.callCount(), count);
    assert.deepEqual(f.started, []);
  } finally { release.open(); f.bot.stop(); }
});

for (const stage of ['delivered', 'charged elsewhere', 'clock won', 'reading tasks']) {
  test('one chance to start the brief outside both locks when ' + stage, { timeout: 3000 }, async t => {
    const f = together();
    const checks = t.mock.method(BriefPlan.prototype, 'tick');
    f.now.setHours(8);
    if (stage === 'delivered') await withStore(f.host, 'readwrite', store => {
      store.put({ day, consent: 'one', tasks: [] }, ['brief', 'latest']);
    });
    f.bot.briefs.start();
    await f.start();
    if (stage === 'charged elsewhere') await budget(f.host, day, { job: 'brief', active: () => true, limit: () => 20 });
    const release = gate(), entered = gate();
    const lock = f.port.preparing;
    let calls = 0;
    f.port.preparing = async work => {
      const n = ++calls;
      const result = await lock(work);
      if (n === 1 && stage === 'clock won') {
        f.work.fail = true;
        f.wake();
        await until(() => !!f.attempts.length);
        await new Promise(resolve => setImmediate(resolve));
      }
      return result;
    };
    if (stage === 'reading tasks') f.host.currentFields = async () => {
      entered.open();
      await release.wait;
      return { fields: null };
    };
    const previous = checks.mock.callCount();
    f.now.setHours(9);
    const tick = f.bot.piles.tick();
    if (stage === 'reading tasks') {
      try {
        await entered.wait;
        await lock(async () => {});
        await f.port.exclusive(async () => {});
        assert.equal(calls, 1);
        assert.deepEqual(f.started, []);
      } finally { release.open(); }
    }
    await tick;
    await f.finish();
    const due = stage === 'reading tasks' || stage === 'clock won';
    assert.equal(calls, due ? 2 : 1);
    assert.equal(checks.mock.callCount() - previous, Number(due));
    assert.equal(f.attempts.length, Number(due));
    f.bot.stop();
  });
}

test('busy work keeps an unfinished batch open even if no source is left in the index', async () => {
  const f = together(false);
  const send = f.host.request!;
  let busy = false;
  f.port.busy = () => busy;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    busy = true;
    return reply;
  };
  await f.start();
  f.notes.pop();
  await f.bot.piles.tick();
  assert.equal((await readBatches(f.host))[0]?.complete, false);
  busy = false;
  await f.bot.piles.tick();
  assert.equal(f.bot.piles.todayReview?.total, 1);
});

test('focus at the next plan is a deferral even when the first note is paid for', async t => {
  const f = together(false);
  const get = IDBObjectStore.prototype.get;
  const index = f.host.index;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
    if (f.sent.length === 1 && key === 'usage/' + day) {
      f.host.index = () => { f.state.quiet = true; f.host.index = index; return index(); };
    }
    return get.call(this, key);
  });
  await f.start();
  assert.deepEqual(f.sent, [first]);
  assert.equal((await readBatches(f.host))[0]?.complete, false);
  t.mock.restoreAll();
  f.state.quiet = false;
  await f.bot.piles.tick();
  await f.finish();
});

test('the reply is still checked at both the merge read and the write transaction', async () => {
  for (const nth of [1, 2]) for (const change of ['epoch', 'clock', 'stop']) {
    const f = fixture();
    const run = f.port.prepare;
    let opened = 0;
    f.port.prepare = async (...args) => {
      const result = await run(...args);
      const databases = f.host.databases;
      f.host.databases = () => {
        // The first transaction reads concurrent decisions, the second saves the reply.
        if (++opened === nth) {
          if (change === 'epoch') f.settings.epoch = 'two';
          if (change === 'clock') f.now.setDate(26);
          if (change === 'stop') f.bot.stop();
        }
        return databases();
      };
      return result;
    };
    await f.start();
    assert.equal(opened, nth);
    assert.deepEqual(f.sent, [first]);
    assert.equal((await readBatches(f.host))[0]?.prepared.length, 0, change);
    assert.equal((await f.usage()).knowledge, 1);
    assert.equal(await usedVersion(f.host, version), true);
  }
});
