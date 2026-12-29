import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { otherBrief } from '../src/bot/brief-plan';
import { budget } from '../src/bot/budget';
import { changeSchedule } from '../src/bot/scheduler';
import { Scheduler } from './bot-scheduler';
import { SCHEDULE_KEY } from '../src/bot/store';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { withStore } from '../src/bot/storage/database';
import { AgentSetupBlocked, ProviderError } from '../src/engine/providers/types';
import { accessFixture, accessKey, idlePile, settle, suspend } from './fixtures/bot-access-brief';

for (const when of ['before', 'during', 'after'] as const) {
  for (const reason of ['authorization', 'focus', ...(when === 'after' ? ['model'] : ['limit'])]) {
    test('first automatic brief rechecks ' + reason + ' ' + when + ' the charge', async t => {
      const f = await accessFixture(t);
      const { host, bot, state, connection } = f;
      const initial = f.saved();
      const previous = reason === 'limit' ? 20 : 0;
      for (let i = 0; i < previous; i++) {
        assert.ok((await budget(host, host.today(), { job: 'other', active: () => true, limit: () => 40 })).granted);
      }
      let changed = false;
      const change = () => {
        changed = true;
        if (reason === 'authorization') host.saveLocal(accessKey, { ...initial, automaticBrief: undefined });
        if (reason === 'focus') state.quiet = true;
        if (reason === 'limit') changeSchedule(host, { limit: 20 });
        if (reason === 'model') connection.model = 'another';
      };
      const send = host.request!;
      const writes: boolean[] = [];
      const { get, put } = IDBObjectStore.prototype;
      host.request = async (...args) => {
        host.request = send;
        // Arm only once preparation has reached the provider, after the initial quota read.
        if (when === 'before') change();
        t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey) {
          if (!changed && Array.isArray(key) && key[0] === 'budget') {
            if (when === 'during') change();
            else this.transaction.addEventListener('complete', change, { once: true });
          }
          return get.call(this, key);
        });
        t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
          const [value, key] = args;
          if (Array.isArray(key) && key[0] === 'budget') writes.push(value.brief);
          return put.apply(this, args);
        });
        return send(...args);
      };
      bot.briefs.start();
      await bot.briefs.beforePile()?.();
      await settle();
      assert.ok(changed);
      assert.deepEqual(writes, when === 'after' ? [true, false] : []);
      assert.deepEqual(f.sent, []);
      assert.deepEqual(await f.stored(), { brief: undefined, waiting: undefined });
      assert.deepEqual(await budget(host, host.today()), { used: previous, knowledge: 0, brief: false, granted: false });

      host.saveLocal(accessKey, initial);
      state.quiet = false;
      connection.model = initial.model;
      if (reason === 'limit') changeSchedule(host, { limit: 40 });
      f.pulse();
      await t.waitFor(() => assert.ok(bot.briefs.unread), { interval: 1 });
      assert.equal(f.sent.length, 1);
      assert.equal((await bot.briefs.usage()).used, previous + 1);
    });
  }
}

test('a clock rollback longer than a minute still waits for the exact local retry time', async t => {
  const f = await accessFixture(t);
  const { host, bot } = f;
  f.connection.id = 'codex';
  await f.confirm({ connection: 'codex' });
  let now = host.automatic!.now().getTime();
  host.automatic!.now = () => new Date(now);
  const send = host.request!;
  host.request = async (_, __, dispatch) => {
    host.request = send;
    await dispatch();
    throw new AgentSetupBlocked();
  };
  bot.briefs.start();
  await t.waitFor(() => assert.ok(bot.briefs.retryPending), { interval: 1 });
  const due = now + 60_000;
  for (now of [due - 180_000, due - 60_001, due - 1]) {
    f.pulse();
    await bot.briefs.beforePile()?.();
    assert.equal((await budget(host, host.today())).pending?.due, due);
    assert.ok(bot.briefs.retryPending);
    assert.deepEqual(f.sent, []);
  }
  now = due;
  f.pulse();
  await t.waitFor(() => assert.ok(bot.briefs.unread), { interval: 1 });
  assert.equal(f.sent.length, 1);
  assert.equal((await bot.briefs.usage()).used, 2);
});

test('the clock can move past the brief time and back without duplicating a charge', async t => {
  const f = await accessFixture(t);
  const { host, bot } = f;
  const now = host.automatic!.now();
  host.automatic!.now = () => new Date(now);
  now.setHours(8, 29, 59, 999);
  bot.briefs.start();
  await bot.briefs.beforePile()?.();
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sent, []);
  now.setHours(16);
  f.pulse();
  await t.waitFor(() => assert.ok(bot.briefs.unread), { interval: 1 });
  const first = bot.briefs.unreadItem?.planId;
  assert.ok(first);
  for (const hour of [7, 9]) {
    now.setHours(hour);
    f.pulse();
    await bot.briefs.beforePile()?.();
    assert.equal(bot.briefs.unreadItem?.planId, first);
  }
  assert.equal(f.sent.length, 1);
  assert.equal((await bot.briefs.usage()).used, 1);
});

async function briefLedgers(host: BotHost) {
  let current!: IDBRequest, legacy!: IDBRequest;
  await withStore(host, 'readonly', store => {
    current = store.get(['budget', host.today()]);
    legacy = store.get('usage/' + host.today());
  });
  return [current.result, legacy.result] as const;
}

// There is no separate preflight record. The sent marker and charge commit together.
// Once committed, even a crash just before the actual send leaves an unknown outcome.
for (const [stage, used, sends, saved] of [
  ['before charge', 0, 0], ['before record', 0, 0], ['after record', 1, 0], ['after charge', 1, 0],
  ['before send', 1, 0], ['after send', 1, 1], ['before reply', 1, 1], ['after reply', 1, 1],
  ['before result', 1, 1], ['after result', 1, 1, 'waiting'],
  ['before display', 1, 1, 'waiting'], ['display committed', 1, 1, 'latest'], ['after display', 1, 1, 'latest']
] as const) {
  test('automatic brief restart · ' + stage, async t => {
    const { host, bot, originalHost, stored, sent, pulse } = await accessFixture(t);
    let hit = false, delivered = 0, committed = false, early = false;
    const crash = () => {
      // A dead window cannot commit a cleanup or refund. Reopen on the same database with a fresh host.
      hit = true;
      host.databases = () => undefined;
      bot.stop();
    };
    const put = IDBObjectStore.prototype.put;
    let record: IDBTransaction | undefined, mirror: IDBTransaction | undefined;
    t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const request = put.call(this, value, key);
      const tx = this.transaction;
      if (key === 'usage/' + host.today()) mirror ??= tx;
      if (!Array.isArray(key)) return request;
      const part = key[0] === 'budget' && !record ? 'record' : key[0] !== 'brief' ? undefined
        : key[1] === 'waiting' ? 'result' : key[1] === 'latest' ? 'display' : undefined;
      if (part === 'record') record = tx;
      if (part) {
        if (!hit && stage === 'before ' + part) request.addEventListener('success', () => { tx.abort(); crash(); });
        tx.addEventListener('complete', () => {
          if (part === 'record') committed = true;
          if (part === 'display') delivered++;
          if (!hit && stage === (part === 'display' ? 'display committed' : 'after ' + part)) crash();
        });
      }
      return request;
    });
    if (stage === 'after charge') bot.briefs.addEventListener('usage', crash, { once: true });
    if (stage === 'after display') bot.briefs.addEventListener('change', () => { if (bot.briefs.unread) crash(); });
    const send = host.request!;
    host.request = async (connection, req, dispatch, background) => {
      if (stage === 'before charge') { crash(); throw Error('Interrupted'); }
      const result = await send(connection, req, async () => {
        await dispatch();
        early = !committed;
        if (stage === 'before send') crash();
      }, background);
      if (stage === 'after send') crash();
      await new Promise(resolve => setImmediate(resolve));
      if (stage === 'before reply') { crash(); throw Error('Interrupted'); }
      return { usage: result.usage, get json() {
        if (stage === 'after reply') crash();
        return result.json;
      } };
    };
    bot.briefs.start();
    await settle();
    assert.ok(hit);
    assert.equal(early, false);
    assert.deepEqual([committed, sent.length, delivered], [!!used, sends, Number(saved === 'latest')]);
    const [current, old] = await briefLedgers(originalHost);
    assert.deepEqual([current?.used ?? 0, !!current?.brief, !!current?.reservation, old?.count ?? 0, !!old?.brief],
      [used, !!used, !!used, used, !!used]);
    const { waiting, brief } = await stored();
    assert.deepEqual([!!waiting, !!brief], [saved === 'waiting', saved === 'latest']);
    const reopened = createBot(originalHost)!;
    t.after(() => reopened.stop());
    reopened.briefs.start();
    await settle();
    pulse();
    await settle();
    const visible = !used || !!saved;
    assert.deepEqual([sent.length, (await reopened.briefs.usage()).used, delivered], [sends + Number(!used), 1, Number(visible)]);
    assert.deepEqual([reopened.briefs.unread, reopened.briefs.unfinished, reopened.briefs.first.list.length],
      [visible, !visible, Number(visible)]);
    assert.equal((await stored()).waiting, undefined);
    if (saved) assert.equal(reopened.briefs.unreadItem?.planId, (waiting?.brief ?? brief)!.planId);
    assert.ok(record && record === mirror);
    assert.equal(record.durability, 'strict');
  });
}

for (const ledger of ['string', 'array']) {
  test('automatic brief honors an older ' + ledger + ' ledger without a reservation', async t => {
    const { host, bot, sent, pulse } = await accessFixture(t);
    await withStore(host, 'readwrite', store => {
      if (ledger === 'array') store.put({ used: 2, knowledge: 1, brief: true }, ['budget', host.today()]);
      else store.put({ count: 2, tokens: 3, reported: 1, brief: true }, 'usage/' + host.today());
    });
    bot.briefs.start();
    await settle();
    pulse();
    await settle();
    assert.deepEqual([sent.length, bot.briefs.unfinished, (await bot.briefs.usage()).used], [0, true, 2]);
    const [, old] = await briefLedgers(host);
    assert.deepEqual([old.count, old.brief], [2, true]);
  });
}

// Each window has its own controllers and wake listeners. Only the vault, records and Web Locks are shared.
async function orderWindows(t: TestContext, pauseAt?: 'brief' | 'proactive' | 'pile A', beforeCharge = false) {
  const db = new IDBFactory(), vault = crypto.randomUUID(), path = 'Work/Tasks.md', day = '2026-12-25';
  const local = new Map<string, unknown>([[accessKey, {
    version: 1, connection: 'codex', model: 'test', recipient: 'local', folders: ['Work'], memory: false, log: false,
    questions: true, briefConsent: 'one', automaticBrief: true, autoTag: true, proactive: true, automaticPile: true
  }]]);
  const now = new Date(2026, 11, 25, 8, 29);
  const tasks = [{ path, line: 0, done: false, text: 'Outline #bot ⏳ ' + day }];
  const notes = ['A', 'B'].map((name, i) => ({ path: 'Work/' + name + '.md',
    modified: new Date(2026, 11, 24, 9, i).getTime(), fields: { tangrow_kind: 'literature' } }));
  const attempts: string[] = [], sent: string[] = [];
  let quiet = true, blocked = pauseAt === 'pile A', paused: AbortSignal | undefined, resume!: () => void;
  const reply = new Promise<void>(resolve => { resume = resolve; });
  const open = () => {
    const listeners = new Set<() => void>();
    const host: BotHost = {
      databases: () => db, vaultId: () => vault, today: () => day,
      loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
      automatic: { now: () => new Date(now), desktop: () => true, quiet: () => quiet,
        watch(fn) { listeners.add(fn); return () => listeners.delete(fn); } },
      connections: () => [{ id: 'codex', model: 'test', recipient: 'local', label: 'Local', isDefault: true }],
      index: () => ({ ready: true, notes: [{ path, modified: 1 }, ...notes], exclusions: {}, tasks,
        original: row => '- [ ] ' + row.text, projects: [], laterTag: 'later' }),
      note: () => ({ fields: null, exclusions: {}, revision: 'one' }), read: async () => ({ fields: null, body: '' }),
      assignment: { destination: tag => ({ tag, inbox: 'Inbox', overview: path }), overview: async () => null, apply: async () => {} },
      pile: {
        ...idlePile(() => ({}), () => false, path),
        preparing: async work => await navigator.locks.request('tangrow:prepare:' + vault, work),
        exclusive: async work => await navigator.locks.request('tangrow:pile:' + vault, work),
        async prepare(job, runtime, signal) {
          assert.equal(job.task, 'distill-cards');
          const system = 'pile ' + job.source.slice(5, 6);
          await runtime.request('distill-cards', { system, messages: [], maxTokens: 1, schema: {} }, signal, () => {});
          throw Error('No proposal');
        }
      },
      async request(_, input, dispatch) {
        const kind = input.system.startsWith('Rank') ? 'brief' : input.system.startsWith('pile ') ? input.system : 'proactive';
        attempts.push(kind);
        const hold = kind === pauseAt && !paused;
        if (hold && beforeCharge) { paused = input.signal; await reply; }
        await dispatch();
        sent.push(kind);
        if (hold && !beforeCharge) { paused = input.signal; await reply; }
        if (kind === 'brief' && blocked) { blocked = false; throw new AgentSetupBlocked(); }
        const more = pauseAt === 'proactive' && input.messages.length === 1;
        return { usage: { input: 1, output: 1 }, json: kind === 'brief' ? { order: [1], planToday: [], prepare: [1] }
          : more ? { action: 'look', calls: [] } : { action: 'finish', complete: true, blocks: [{ text: 'Draft', evidence: [] }], missing: '' } };
      }
    };
    return { host, bot: createBot(host)!, wake: () => listeners.forEach(fn => fn()) };
  };
  const a = open(), b = open();
  t.after(() => { resume(); a.bot.stop(); b.bot.stop(); });
  a.bot.briefs.start();
  b.bot.start();
  await Promise.all([a.bot.briefs.beforePile()?.(), b.bot.briefs.beforePile()?.()]);
  await t.waitFor(() => assert.equal(b.bot.piles.running, false), { interval: 1 });
  quiet = false;
  const usage = () => budget(a.host, day);
  const entered = () => t.waitFor(() => assert.ok(paused), { interval: 1 });
  const done = async (expected: string[]) => {
    await t.waitFor(() => assert.ok(a.bot.briefs.unread || b.bot.briefs.unread), { interval: 1 });
    assert.deepEqual(attempts, expected);
    assert.deepEqual(sent, expected);
    assert.equal((await usage()).used, expected.length);
  };
  return { a, b, now, entered, resume, done, usage, attempts, aborted: () => paused?.aborted };
}

for (const before of [true, false]) {
  test('another window waits for the brief before preparing a tagged task ' + (before ? 'before' : 'after') + ' payment',
    { timeout: 4000 }, async t => {
      const f = await orderWindows(t, 'brief', before);
      f.now.setMinutes(30);
      f.a.wake();
      await f.entered();
      const draft = f.b.bot.proactive.tick();
      try {
        await settle();
        assert.deepEqual(f.attempts, ['brief']);
        assert.equal((await f.usage()).used, Number(!before));
        assert.equal(f.aborted(), false);
      } finally { f.resume(); }
      await draft;
      await f.done(['brief', 'proactive']);
    });
}

for (const first of ['proactive', 'pile A'] as const) {
  test('a brief due in another window waits for one ' + first + ' and goes before the next item', { timeout: 4000 }, async t => {
    const f = await orderWindows(t, first);
    const { proactive, piles } = f.b.bot;
    // Organizing starts at brief time, so make a retry due while it works on the first note.
    if (first === 'pile A') {
      f.now.setMinutes(30);
      f.a.wake();
      await t.waitFor(() => assert.ok(f.a.bot.briefs.retryPending), { interval: 1 });
    }
    const current = first === 'proactive' ? proactive.tick() : piles.tick();
    await f.entered();
    f.now.setMinutes(f.now.getMinutes() + 1);
    f.a.wake();
    const next = first === 'proactive' ? piles.tick() : proactive.tick();
    try {
      await settle();
      assert.deepEqual(f.attempts, first === 'proactive' ? ['proactive'] : ['brief', 'pile A']);
      assert.equal(f.aborted(), false);
    } finally { f.resume(); }
    await Promise.all([current, next]);
    await f.done(first === 'proactive' ? ['proactive', 'proactive', 'brief', 'pile A', 'pile B']
      : ['brief', 'pile A', 'brief', 'proactive', 'pile B']);
  });
}

test('repeated interleaved wakes in two windows finish a brief, a draft and two notes in order', { timeout: 6000 }, async t => {
  for (const reverse of [false, true]) {
    const f = await orderWindows(t);
    f.now.setMinutes(30);
    const wakes = [f.a.wake, f.b.wake];
    if (reverse) wakes.reverse();
    for (let i = 0; i < 6; i++) wakes[i % 2]!();
    await t.waitFor(() => assert.equal(f.b.bot.piles.running, false), { interval: 1 });
    await f.done(['brief', 'proactive', 'pile A', 'pile B']);
  }
});

async function pair(t: TestContext) {
  const f = await accessFixture(t);
  const { host } = f;
  const name = 'tangrow:brief:' + host.vaultId();
  const producer = 'tangrow:prepare:' + host.vaultId();
  const port = host.pile = {
    ...idlePile(() => ({}), () => false, 'Work/Overview.md'),
    preparing: async <T>(work: () => Promise<T>) => await navigator.locks.request(producer, work)
  };
  const other = createBot({ ...host })!;
  t.after(() => other.stop());
  const available = (key = name) => navigator.locks.request(key, { ifAvailable: true }, lock => !!lock);
  return { ...f, name, producer, port, other, available };
}

for (const point of ['dispatch', 'reply'] as const) {
  for (const close of ['neither', 'owner', 'waiter']) {
    test('two windows before ' + point + ' · close ' + close, { timeout: 3500 }, async t => {
      const f = await pair(t);
      const held = await suspend(t, f, point, () => f.bot.briefs.start());
      const reads = f.reads.length;
      f.other.briefs.start();
      await settle();
      const paid = Number(point === 'reply');
      assert.equal(await f.available(), false);
      assert.equal(await f.available(f.producer), true);
      assert.deepEqual([f.reads.length, f.sent.length, (await f.other.briefs.usage()).used], [reads, paid, paid]);
      assert.equal(f.other.briefs.unfinished, false);
      if (close === 'owner') {
        f.bot.stop();
        await t.waitFor(() => assert.equal(f.other.briefs.beforePile(), undefined), { interval: 1 });
        assert.equal(f.other.briefs.unfinished, !!paid);
        assert.equal(f.sent.length, 1);
      }
      if (close === 'waiter') {
        const pending = f.other.briefs.beforePile()?.();
        f.other.stop();
        await settle();
        assert.equal(f.other.briefs.beforePile(), undefined);
        await pending;
        assert.equal(await f.available(), false);
      }
      await held.finish();
      await settle();
      const live = close === 'owner' ? f.other : f.bot;
      assert.equal(await f.available(), true);
      assert.equal(live.briefs.unread, !(close === 'owner' && paid));
      assert.equal(f.sent.length, 1);
      assert.equal((await live.briefs.usage()).used, 1);
      if (close === 'waiter') assert.equal(f.other.briefs.unreadItem, undefined);
      if (close === 'neither') assert.equal(f.other.briefs.unreadItem?.planId, f.bot.briefs.unreadItem?.planId);
    });
  }
}

for (const reason of ['failure', 'timeout', 'pause', 'revoke', 'remote pause', 'remote revoke']) {
  test('a ' + reason + ' releases the brief lock for another window', { timeout: 3500 }, async t => {
    const f = await pair(t);
    const fail = reason === 'failure' || reason === 'timeout';
    let resume!: () => void, entered = false;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    t.after(resume);
    f.host.request = async (_, __, dispatch) => {
      if (reason !== 'failure') await dispatch();
      entered = true;
      await wait;
      if (reason === 'timeout') throw new ProviderError('timeout', 'Brief timed out');
      throw Error('Failed');
    };
    f.bot.briefs.start();
    await t.waitFor(() => assert.ok(entered), { interval: 1 });
    f.other.briefs.start();
    await settle();
    assert.equal(await f.available(), false);
    if (fail) resume();
    if (reason === 'pause') f.bot.briefs.setActive(false);
    if (reason === 'remote pause') changeSchedule(f.host, { active: false });
    if (reason === 'revoke') await f.bot.remove();
    if (reason === 'remote revoke') f.host.saveLocal(accessKey, null);
    if (!fail) {
      f.pulse();
      await settle();
      assert.ok(await f.available());
    }
    await f.other.briefs.beforePile()?.();
    assert.equal(await f.available(), true);
    resume();
    await settle();
    assert.equal(f.sent.length, Number(reason === 'failure'));
    if (reason === 'timeout') assert.ok(f.bot.briefs.timedOut);
  });
}

for (const blocked of ['producer', 'brief']) {
  test('stopping a waiter for ' + blocked + ' cancels it before any task reads', { timeout: 3000 }, async t => {
    const f = await pair(t);
    await navigator.locks.request(blocked === 'producer' ? f.producer : f.name, async () => {
      f.bot.briefs.start();
      await settle();
      const pending = f.bot.briefs.beforePile()?.();
      assert.ok(pending);
      f.bot.stop();
      await settle();
      assert.equal(f.bot.briefs.beforePile(), undefined);
      await pending;
    });
    await settle();
    assert.deepEqual([f.sent, f.reads], [[], []]);
    assert.equal(await f.available(), true);
    assert.equal((await f.other.briefs.usage()).used, 0);
  });
}

test('the lock covers task reads and saving the reply, but never waiting for idle', async t => {
  const f = await pair(t);
  const observations: Promise<boolean>[] = [];
  const read = f.host.read;
  f.host.read = (...args) => { observations.push(f.available()); return read(...args); };
  const send = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await send(...args);
    f.state.quiet = true;
    return reply;
  };
  const put = IDBObjectStore.prototype.put;
  let saving: Promise<boolean> | undefined;
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (String(args[1]) === 'brief,waiting') saving = f.available();
    return put.apply(this, args);
  });
  f.bot.briefs.start();
  await f.bot.briefs.beforePile()?.();
  assert.ok(observations.length);
  assert.ok((await Promise.all(observations)).every(v => !v));
  assert.equal(await saving, false);
  assert.ok((await f.stored()).waiting);
  assert.equal(await f.available(), true);
  f.state.quiet = false;
  f.pulse();
  await t.waitFor(() => assert.ok(f.bot.briefs.unread), { interval: 1 });
  assert.equal(f.sent.length, 1);
});

test('manual refresh bypasses both locks and prevents a queued automatic send', { timeout: 3000 }, async t => {
  const f = await pair(t);
  await navigator.locks.request(f.producer, () => navigator.locks.request(f.name, async () => {
    f.bot.briefs.start();
    await settle();
    assert.equal(await f.bot.briefs.refresh(true), 'prepared');
    assert.equal(f.foreground.length, 1);
  }));
  await settle();
  assert.equal(f.sent.length, 0);
  assert.equal((await f.bot.briefs.usage()).used, 0);
});

test('without Web Locks a brief still runs without waiting on the producer', async t => {
  const f = await pair(t);
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    const lock = t.mock.method(f.port, 'preparing', async () => { throw Error('Unexpected producer'); });
    f.bot.briefs.start();
    await settle();
    assert.equal(lock.mock.callCount(), 0);
    assert.equal(f.sent.length, 1);
    assert.ok(f.bot.briefs.unread);
  } finally { Object.defineProperty(globalThis, 'navigator', old); }
});

for (const reason of ['clock', 'desktop', 'index']) {
  test('a transient ' + reason + ' change on a pulse preserves a paid reply', async t => {
    const f = await pair(t);
    const clock = f.host.automatic!;
    const held = await suspend(t, f, 'reply', () => f.bot.briefs.start());
    const before = { ...clock }, index = f.host.index;
    if (reason === 'clock') clock.now = () => new Date(2026, 11, 25, 8, 29);
    else if (reason === 'desktop') clock.desktop = () => false;
    else f.host.index = () => ({ ...index(), ready: false });
    f.pulse();
    Object.assign(clock, before);
    f.host.index = index;
    assert.equal(held.signal.aborted, false);
    await held.finish();
    assert.ok(f.bot.briefs.unread);
    assert.equal(f.sent.length, 1);
  });
}

test('a manual brief delivered in the other window while queued still counts for today', { timeout: 3000 }, async t => {
  const f = await pair(t);
  await f.port.preparing(async () => {
    f.bot.briefs.start();
    await settle();
    assert.equal(await f.other.briefs.refresh(true), 'prepared');
  });
  await f.bot.briefs.beforePile()?.();
  await settle();
  assert.equal(f.foreground.length, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.bot.briefs.unreadItem?.planId, f.other.briefs.unreadItem?.planId);
});

test('a queued draft in another window gets the turn between notes even after the brief', { timeout: 3000 }, async t => {
  const f = await orderWindows(t, 'pile A');
  f.now.setMinutes(30);
  f.a.wake();
  await t.waitFor(() => assert.ok(f.a.bot.briefs.retryPending), { interval: 1 });
  f.now.setMinutes(31);
  f.a.wake();
  await t.waitFor(() => assert.ok(f.a.bot.briefs.unread), { interval: 1 });
  const work = f.b.bot.piles.tick();
  await f.entered();
  f.a.bot.piles.start();
  f.a.bot.proactive.start();
  await settle();
  f.resume();
  await work;
  await t.waitFor(() => assert.equal(f.attempts.length, 5), { interval: 1 });
  await f.done(['brief', 'brief', 'pile A', 'proactive', 'pile B']);
});

test('only an exclusive brief blocks probes, and only with a producer port', { timeout: 3000 }, async t => {
  const f = await pair(t);
  const signal = new AbortController().signal;
  await navigator.locks.request(f.name, { mode: 'shared' }, async () => {
    assert.equal(await otherBrief(f.host, signal), undefined);
  });
  await navigator.locks.request(f.name, async () => {
    assert.equal(await otherBrief({ ...f.host, pile: undefined }, signal), undefined);
    const controller = new AbortController();
    const probe = f.port.preparing(() => otherBrief(f.host, controller.signal));
    await settle();
    assert.ok(await f.available(f.producer));
    const wait = await probe;
    assert.ok(wait);
    let aborted = false;
    const pending = assert.rejects(wait(), { name: 'AbortError' }).then(() => { aborted = true; });
    controller.abort();
    await settle();
    assert.ok(aborted);
    await pending;
  });
});

test('cancelled producer callbacks never try to take the brief lock', async t => {
  const f = await pair(t);
  const requested = t.mock.method(navigator.locks, 'request');
  await f.port.preparing(async () => {
    f.bot.briefs.start();
    await settle();
    f.bot.stop();
  });
  await f.port.preparing(async () => {});
  assert.equal(requested.mock.calls.some(call => call.arguments[0] === f.name), false);
});

for (const stage of ['leaving the producer', 'leaving the brief queue']) {
  test('a paused brief stops before ' + stage, { timeout: 3000 }, async t => {
    const f = await pair(t);
    const lock = f.port.preparing;
    let attempts = 0;
    f.port.preparing = async work => {
      attempts++;
      const result = await lock(work);
      if (stage === 'leaving the producer') changeSchedule(f.host, { active: false });
      return result;
    };
    await navigator.locks.request(f.name, async () => {
      f.bot.briefs.start();
      await settle();
      if (stage === 'leaving the producer') await f.bot.briefs.beforePile()?.();
      else changeSchedule(f.host, { active: false });
    });
    await settle();
    assert.equal(attempts, 1);
    assert.deepEqual(f.reads, []);
  });
}

test('a queued brief checks index readiness before opening the ledger', async t => {
  const f = await pair(t);
  const index = f.host.index;
  let opened = 0;
  await f.port.preparing(async () => {
    f.bot.briefs.start();
    await settle();
    f.host.index = () => ({ ...index(), ready: false });
    const db = f.host.databases;
    f.host.databases = () => { opened++; return db(); };
  });
  await settle();
  assert.equal(opened, 0);
  assert.deepEqual(f.reads, []);
});

test('a quiet period starting in the ledger read stops the next record read', async t => {
  const f = await pair(t);
  const get = IDBObjectStore.prototype.get;
  let additional = 0;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey) {
    if (String(key) === 'budget,' + f.host.today()) f.state.quiet = true;
    if (f.state.quiet && String(key) === 'brief,latest') additional++;
    return get.call(this, key);
  });
  f.bot.briefs.start();
  await f.bot.briefs.beforePile()?.();
  assert.ok(f.state.quiet);
  assert.equal(additional, 0);
  assert.deepEqual(f.reads, []);
});

for (const patch of [{ day: '2026-12-24' }, { consent: 'old' }, { tasks: null }]) {
  test('a stale latest record does not close the brief slot · ' + JSON.stringify(patch), async t => {
    const f = await pair(t);
    await withStore(f.host, 'readwrite', store => {
      store.put({ day: f.host.today(), consent: f.saved().briefConsent, tasks: [], ...patch }, ['brief', 'latest']);
    });
    f.bot.briefs.start();
    await settle();
    assert.equal(f.sent.length, 1);
    assert.ok(f.bot.briefs.unread);
  });
}

test('even a failed manual refresh supersedes the same queued check before task reads', async t => {
  const f = await pair(t);
  const request = f.host.request!;
  await f.port.preparing(async () => {
    f.bot.briefs.start();
    await settle();
    f.host.request = async () => { throw Error('Offline'); };
    await assert.rejects(f.bot.briefs.refresh(true), /Offline/);
    f.host.request = request;
    f.reads.length = 0;
  });
  await settle();
  assert.deepEqual(f.reads, []);
  assert.equal(f.sent.length, 0);
});

for (const choice of ['automaticBrief', 'autoTag', 'proactive']) {
  test('a queued draft or brief gets a turn between notes with only ' + choice + ' enabled', { timeout: 3000 }, async t => {
    const f = await orderWindows(t, 'pile A');
    const { host } = f.b;
    f.b.bot.stop();
    const grants = host.loadLocal(accessKey) as Record<string, unknown>;
    for (const key of ['automaticBrief', 'autoTag', 'proactive']) if (key !== choice) delete grants[key];
    host.saveLocal(accessKey, grants);
    const worker = createBot(host)!;
    t.after(() => worker.stop());
    f.now.setMinutes(30);
    worker.piles.start();
    await f.entered();
    // This window only organizes. The other producer is already queued when the first reply arrives.
    const turn = f.a.host.pile!.preparing(async () => f.attempts.slice());
    f.resume();
    assert.deepEqual(await turn, ['pile A']);
    await t.waitFor(() => assert.equal(worker.piles.running, false), { interval: 1 });
    assert.deepEqual(f.attempts, ['pile A', 'pile B']);
  });
}

test('another window that wakes only its organizer still waits for a paid brief', { timeout: 3000 }, async t => {
  const f = await orderWindows(t, 'brief');
  f.now.setMinutes(30);
  f.a.wake();
  await f.entered();
  const work = f.b.bot.piles.tick();
  try {
    await settle();
    assert.deepEqual(f.attempts, ['brief']);
    assert.equal(f.b.bot.piles.running, true);
  } finally { f.resume(); }
  await work;
  await f.done(['brief', 'pile A', 'pile B']);
});

test('a draft waits outside the producer lock before touching drafts in the other window', { timeout: 3000 }, async t => {
  const f = await orderWindows(t, 'brief');
  const snapshot = t.mock.method(f.b.bot.delegate, 'snapshot');
  f.now.setMinutes(30);
  f.a.wake();
  await f.entered();
  const work = f.b.bot.proactive.tick();
  try {
    await f.a.host.pile!.preparing(async () => {});
    assert.equal(snapshot.mock.callCount(), 0);
  } finally { f.resume(); }
  await work;
  await f.done(['brief', 'proactive']);
});

test('a draft rechecks the other window at the handoff before spending a step', { timeout: 3000 }, async t => {
  const f = await orderWindows(t, 'proactive', true);
  const draft = f.b.bot.proactive.tick();
  await f.entered();
  await navigator.locks.request('tangrow:brief:' + f.a.host.vaultId(), async () => {
    f.resume();
    await f.a.host.pile!.preparing(async () => {});
    assert.equal((await f.usage()).used, 0);
    assert.deepEqual(f.attempts, ['proactive']);
  });
  await draft;
  assert.equal((await f.usage()).used, 2);
  assert.deepEqual(f.attempts, ['proactive', 'proactive', 'proactive']);
});

test('a draft held back at the handoff stops waiting as soon as another window pauses Bot', { timeout: 3000 }, async t => {
  const f = await orderWindows(t, 'proactive', true);
  const draft = f.b.bot.proactive.tick();
  await f.entered();
  await navigator.locks.request('tangrow:brief:' + f.a.host.vaultId(), async () => {
    f.resume();
    await f.a.host.pile!.preparing(async () => {});
    changeSchedule(f.a.host, { active: false });
    f.b.wake();
    // The brief in the other window still holds its lock here.
    await draft;
  });
  assert.deepEqual(f.attempts, ['proactive']);
  assert.equal((await f.usage()).used, 0);
});

for (const job of ['proactive', 'piles'] as const) {
  for (const change of ['index', 'quiet', 'busy', 'pause']) {
    test('the ' + job + ' worker rechecks ' + change + ' after probing the other window', async t => {
      const f = await orderWindows(t);
      const { host, bot } = f.b;
      if (job === 'piles') { bot.briefs.stop(); f.now.setMinutes(30); }
      const start = job === 'piles' ? t.mock.method(host.pile!, 'prepare') : t.mock.method(bot.delegate, 'snapshot');
      const index = host.index, request = navigator.locks.request;
      let ready = true, lateBusyCheck = false;
      host.index = () => ({ ...index(), ready });
      t.mock.method(navigator.locks, 'request', async (...args: unknown[]) => {
        const result = await Reflect.apply(request, navigator.locks, args);
        if (args[0] === 'tangrow:brief:' + host.vaultId()) {
          if (job === 'piles' && (change === 'index' || change === 'pause')) {
            host.pile!.busy = () => { lateBusyCheck = true; return false; };
          }
          if (change === 'index') ready = false;
          if (change === 'quiet') host.automatic!.quiet = () => true;
          if (change === 'busy' && job === 'piles') host.pile!.busy = () => true;
          if (change === 'busy' && job === 'proactive') Object.defineProperty(bot.delegate, 'busy', { value: true });
          if (change === 'pause') changeSchedule(host, { active: false });
        }
        return result;
      });
      await bot[job].tick();
      assert.equal(ready, change !== 'index');
      assert.equal(lateBusyCheck, false);
      assert.equal(start.mock.callCount(), 0);
      assert.equal((await f.usage()).used, 0);
    });
  }
}

test('a draft snapshot cannot discard unpaid work after releasing the producer lock', async t => {
  const f = await orderWindows(t);
  const delegate = f.b.bot.delegate;
  await delegate.restore();
  const opens = t.mock.method(f.b.host, 'databases');
  await assert.rejects(delegate.snapshot(true, () => false));
  assert.equal(opens.mock.callCount(), 0);
});

async function localPermit(t: TestContext) {
  const f = await accessFixture(t);
  f.connection.id = 'codex';
  await f.confirm({ connection: 'codex' });
  const clock = f.host.automatic!;
  const now = clock.now();
  clock.now = () => new Date(now);
  const driver = new Scheduler(f.host, clock);
  const usage = () => budget(f.host, f.host.today());
  const notices: boolean[] = [];
  const notice = async (pending: boolean) => { notices.push(pending); };
  return { ...f, clock, now, driver, usage, notice, notices };
}

test('an unpaid brief cannot publish a result or admit another brief on the same driver', async t => {
  const f = await localPermit(t);
  let nested = false;
  const result = await f.driver.tick('brief', async () => {
    await f.driver.tick('brief', async () => { nested = true; });
    return 'unpaid';
  });
  assert.deepEqual([nested, result, (await f.usage()).used], [false, undefined, 0]);
});

test('restoring identical settings cannot revive an aborted brief permit', async t => {
  const f = await localPermit(t);
  const before = f.host.loadLocal(SCHEDULE_KEY);
  let aborted = false, sent = false;
  await f.driver.tick('brief', async permit => {
    f.driver.change({ brief: false });
    aborted = permit.signal.aborted;
    f.host.saveLocal(SCHEDULE_KEY, before);
    await permit.dispatch();
    sent = true;
  });
  assert.deepEqual([aborted, sent, (await f.usage()).used], [true, false, 0]);
});

test('a refused brief handoff cannot use the same permit again, even after its refund', async t => {
  const f = await localPermit(t);
  await f.driver.tick('brief', async permit => {
    await assert.rejects(permit.dispatch(() => { throw Error('Refused'); }), /Refused/);
    await assert.rejects(permit.dispatch());
  });
  assert.equal((await f.usage()).used, 0);
});

test('setup failure at the last source check cannot register a paid retry', async t => {
  const f = await localPermit(t);
  await assert.rejects(f.driver.tick('brief', permit => permit.dispatch(() => { throw new AgentSetupBlocked(); }), f.notice),
    AgentSetupBlocked);
  assert.deepEqual([f.notices, (await f.usage()).used], [[], 0]);
});

test('manual-only local consent cannot authorize a second automatic attempt', async t => {
  const f = await localPermit(t);
  f.host.saveLocal(accessKey, { ...f.saved(), automaticBrief: undefined });
  await f.driver.tick('brief', async permit => { await permit.dispatch(); throw new AgentSetupBlocked(); }, f.notice);
  assert.deepEqual([f.notices, (await f.usage()).pending], [[false], undefined]);
});

for (const failure of ['no work', 'provider', 'setup', 'route changed'] as const) {
  test('a claimed brief retry closes the notice on ' + failure, async t => {
    const f = await localPermit(t);
    await f.driver.tick('brief', async permit => { await permit.dispatch(); throw new AgentSetupBlocked(); }, f.notice);
    assert.deepEqual(f.notices, [true]);
    f.now.setMinutes(f.now.getMinutes() + 1);
    if (failure === 'route changed') {
      const put = IDBObjectStore.prototype.put;
      t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
        if (args[0]?.retry?.claim) this.transaction.addEventListener('complete', () => { f.connection.model = 'gone'; });
        return put.apply(this, args);
      });
    }
    let entered = false;
    const attempt = f.driver.tick('brief', async permit => {
      entered = true;
      if (failure === 'no work') return;
      await permit.dispatch();
      if (failure === 'setup') throw new AgentSetupBlocked();
      throw Error('Provider refused');
    }, f.notice);
    if (failure === 'provider') await assert.rejects(attempt, /Provider refused/);
    else if (failure === 'setup') await assert.rejects(attempt, AgentSetupBlocked);
    else await attempt;
    assert.equal(entered, failure !== 'route changed');
    const usage = await f.usage();
    assert.deepEqual([f.notices, usage.pending, usage.used], [[true, false], undefined, failure === 'provider' || failure === 'setup' ? 2 : 1]);
  });
}

test('a manual refresh superseding a delayed brief prevents a second source read', async t => {
  const f = await accessFixture(t);
  let resume!: (ready: boolean) => void;
  f.bot.briefs.afterPreparation = () => new Promise(resolve => { resume = resolve; });
  f.bot.briefs.start();
  await t.waitFor(() => assert.ok(resume), { interval: 1 });
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  f.reads.length = 0;
  resume(true);
  await f.bot.briefs.beforePile()?.();
  assert.deepEqual([f.reads, f.sent, f.foreground.length], [[], [], 1]);
});

test('a remote route cannot request a local retry even on a setup error', async t => {
  const f = await accessFixture(t);
  const driver = new Scheduler(f.host, f.host.automatic!);
  const notices: boolean[] = [];
  await driver.tick('brief', async permit => { await permit.dispatch(); throw new AgentSetupBlocked(); },
    async pending => { notices.push(pending); });
  const usage = await budget(f.host, f.host.today());
  assert.deepEqual([notices, usage.pending, usage.used], [[false], undefined, 1]);
});

test('a grant revoked during the latest read prevents entry to the brief preparer', async t => {
  const f = await pair(t);
  const get = IDBObjectStore.prototype.get;
  let reached = false, entered = false;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey) {
    if (String(key) === 'brief,latest') {
      reached = true;
      f.host.saveLocal(accessKey, null);
    }
    return get.call(this, key);
  });
  const driver = new Scheduler(f.host, f.host.automatic!);
  await driver.tick('brief', async () => { entered = true; });
  assert.ok(reached);
  assert.equal(entered, false);
});

test('a draft that becomes ready during the first note probe goes first', { timeout: 3000 }, async t => {
  const f = await orderWindows(t);
  f.now.setMinutes(30);
  changeSchedule(f.b.host, { brief: false });
  const request = navigator.locks.request;
  let draft: Promise<void> | undefined;
  t.mock.method(navigator.locks, 'request', async (...args: unknown[]) => {
    const result = await Reflect.apply(request, navigator.locks, args);
    if (!draft && args[0] === 'tangrow:brief:' + f.b.host.vaultId()) draft = f.b.bot.proactive.tick();
    return result;
  });
  await f.b.bot.piles.tick();
  await draft;
  assert.deepEqual(f.attempts, ['proactive', 'pile A', 'pile B']);
});

test('conversation and manual assignment never join the automatic queues', { timeout: 3000 }, async t => {
  const f = await pair(t);
  await navigator.locks.request(f.producer, () => navigator.locks.request(f.name, async () => {
    await f.lookup();
    await f.extendAgain();
    assert.equal(f.foreground.length, 2);
    assert.equal((await f.bot.briefs.usage()).used, 0);
  }));
});

test('without Web Locks an organizer keeps the original single producer turn', async t => {
  const f = await orderWindows(t);
  const { bot, host } = f.b;
  f.now.setMinutes(30);
  changeSchedule(host, { brief: false });
  const port = host.pile!;
  port.exclusive = action => action();
  port.preparing = action => action();
  const calls = t.mock.method(port, 'preparing');
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    await bot.piles.tick();
    assert.equal(calls.mock.callCount(), 1);
    assert.deepEqual(f.attempts, ['pile A', 'pile B']);
  } finally { Object.defineProperty(globalThis, 'navigator', old); }
});

for (const job of ['piles', 'proactive'] as const) {
  test('a stopped ' + job + ' waiter cannot resume after the other window returns', { timeout: 3000 }, async t => {
    const f = await orderWindows(t, 'brief');
    f.now.setMinutes(30);
    f.a.wake();
    await f.entered();
    const work = f.b.bot[job].tick();
    await f.a.host.pile!.preparing(async () => {});
    f.b.bot.stop();
    await work;
    f.resume();
    await f.done(['brief']);
    await settle();
    assert.deepEqual(f.attempts, ['brief']);
  });
}

test('an aborted request ignores a late error from the provider', async t => {
  const f = await localPermit(t);
  const result = await f.driver.tick('brief', async permit => {
    await permit.dispatch();
    f.driver.stop();
    throw Error('Late failure');
  });
  assert.equal(result, undefined);
  assert.equal((await f.usage()).used, 1);
});

test('a paused direct permit stays aborted even if its original settings reappear', async t => {
  const f = await localPermit(t);
  const before = f.host.loadLocal(SCHEDULE_KEY);
  await f.driver.tick('knowledge', async permit => {
    f.driver.change({ active: false });
    f.host.saveLocal(SCHEDULE_KEY, before);
    await assert.rejects(permit.dispatch());
  });
  assert.equal((await f.usage()).used, 0);
});

test('a refused direct permit cannot offer its result', async t => {
  const f = await localPermit(t);
  const result = await f.driver.tick('knowledge', async permit => {
    await assert.rejects(permit.dispatch(() => { throw Error('Refused'); }), /Refused/);
    return 'refused';
  });
  assert.equal(result, undefined);
});

test('simultaneous windows share one paid reply and one delivery', { timeout: 4000 }, async t => {
  const f = await pair(t);
  const put = IDBObjectStore.prototype.put;
  const reservations = new Set<string>();
  let delivered = 0;
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (String(args[1]) === 'budget,' + f.host.today() && args[0]?.reservation) reservations.add(args[0].reservation);
    if (String(args[1]) === 'brief,latest') delivered++;
    return put.apply(this, args);
  });
  await f.port.preparing(async () => {
    f.bot.briefs.start();
    f.other.briefs.start();
    await settle();
    assert.deepEqual(f.reads, []);
  });
  await Promise.all([f.bot.briefs.beforePile()?.(), f.other.briefs.beforePile()?.()]);
  await settle();
  assert.equal(f.sent.length, 1);
  assert.equal((await f.other.briefs.usage()).used, 1);
  assert.equal(reservations.size, 1);
  assert.equal(delivered, 1);
  assert.ok(f.bot.briefs.unread);
  assert.equal(f.bot.briefs.unreadItem?.planId, f.other.briefs.unreadItem?.planId);
});

test('a newly due brief inside a snapshot can acquire the producer before the snapshot returns', { timeout: 3500 }, async t => {
  const f = await orderWindows(t, 'brief');
  const snapshot = f.b.bot.delegate.snapshot.bind(f.b.bot.delegate);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(f.b.bot.delegate, 'snapshot', async (...args: Parameters<typeof snapshot>) => {
    if (f.now.getMinutes() === 29) {
      f.now.setMinutes(30);
      f.b.wake();
      await wait;
    }
    return snapshot(...args);
  });
  const work = f.b.bot.proactive.tick();
  try {
    await settle();
    assert.deepEqual(f.attempts, ['brief']);
    await f.a.host.pile!.preparing(async () => {});
  } finally { release(); f.resume(); }
  await work;
  await t.waitFor(() => assert.equal(f.b.bot.piles.running, false), { interval: 1 });
  await f.done(['brief', 'proactive', 'pile A', 'pile B']);
});
