import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import type { Brief } from '../src/bot/brief';
import type { Waiting } from '../src/bot/brief-waiting';
import { Briefs } from '../src/bot/briefs';
import { budget, dailyUsage, deliverAutomaticBrief, releaseUnsent, removeWaitingBrief, requestWithUsage,
  saveWaitingBrief, updateBriefRetry, WAITING_BRIEF } from '../src/bot/budget';
import { firstFocusKey } from '../src/bot/focus';
import type { BotHost } from '../src/bot/host';
import { journal } from '../src/bot/journal-log';
import { storeOf, withStore } from '../src/bot/storage/database';
import type { Authorization } from '../src/bot/store';

// Captured on 9e178ae with made-up tasks and replies. The two unmirrored rows were seeded as by the earlier scheduler.
// Keep these samples when adding new formats. JSON omits properties whose value was undefined.
type Row = [IDBValidKey, unknown];
const samples = JSON.parse(readFileSync('tests/fixtures/bot-brief-records.json', 'utf8')) as Record<string, Row[]>;
const latest = samples.latest![0]![1] as Brief;
const waiting = samples.waiting![0]![1] as Waiting;
const { day, consent } = latest;
const { retry } = samples.pending![1]![1] as { retry: { reason: 'local-files'; from: string; scope: string; due: number } };
const { claim } = (samples.claimed![1]![1] as { retry: { claim: string } }).retry;
const { reservation } = samples.retried![1]![1] as { reservation: string };
const active = () => true;
const limit = () => 20 as const;
const auth: Authorization = { version: 1, connection: 'stub', recipient: 'mock', model: 'fake', folders: ['Club'],
  memory: true, memoryGrant: crypto.randomUUID(), log: true, briefConsent: consent, automaticBrief: true };
const focus = firstFocusKey(auth);
const priorities: Row = [focus, { version: 6, access: focus, lines: [{ text: 'Reading club', sources: [] }] }];

const read = 'readonly default', write = 'readwrite strict';
const restore = [read + ' get latest get waiting', write + ' get first-steps'];
const ledger = write + ' get usage get budget';
const retryRead = write + ' get latest get budget';
const manualRead = write + ' get budget';
const manualOnly: Row = [['budget', day], { used: 0, knowledge: 0, brief: false, manual: true }];
const delivery = write + ' get budget get waiting';
const queued = ' delete waiting put latest delete first-focus get first-steps put journal';
const stage = queued + ' put first-steps';

async function open(t: TestContext, rows: Row[]) {
  const db = new IDBFactory();
  const state = { approved: true, requests: 0 };
  const path = 'Club/Plan.md';
  const tasks = ['Send invitations 📅 2026-12-26', 'Choose a book 📅 2026-12-26'].map((text, line) => ({ path, text, line, done: false }));
  const host: BotHost = {
    vaultId: () => 'synthetic', databases: () => db, today: () => day,
    loadLocal: key => key === 'tangrow-bot-v1' && state.approved ? structuredClone(auth) : undefined, saveLocal() {},
    automatic: { now: () => new Date(latest.preparedAt!), desktop: active, quiet: () => false, watch: () => () => {} },
    connections: () => [{ id: 'stub', recipient: 'mock', model: 'fake', label: 'test', isDefault: true }],
    index: () => ({ ready: true, projects: [], tasks, laterTag: 'later', exclusions: {}, original: row => '- [ ] ' + row.text,
      notes: [path, 'Club/Capture.md'].map(path => ({ path, modified: 0 })) }),
    note: () => ({ exclusions: {}, revision: 'sample-v1' }), read: async () => ({ fields: null, body: '' }),
    request: async (_, _req, dispatch) => {
      await dispatch();
      state.requests++;
      return { json: { order: [1, 2], planToday: [2], firstTask: 2, firstStep: 'List three titles' }, usage: { input: 12, output: 5 } };
    },
    memory: { path: (day: string) => 'Support/Bot log/' + day + '.md' } as NonNullable<BotHost['memory']>
  };
  const log = journal(host, () => 'fixture').capture()!;
  log.flush = async () => {};
  const briefs = new Briefs(host, () => consent, () => log);
  await withStore(host, 'readwrite', store => { for (const [key, value] of rows) store.put(value, key); });

  // Group requests by transaction, including those issued later by a success handler.
  const seen = new Map<IDBTransaction, string[]>();
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    const tx = transaction.apply(this, args);
    seen.set(tx, [args[1] + ' ' + args[2]?.durability]);
    return tx;
  });
  const hooks = new Map<string, (tx: IDBTransaction) => void>();
  for (const op of ['get', 'put', 'delete'] as const) {
    const before = IDBObjectStore.prototype[op] as (this: IDBObjectStore, ...args: unknown[]) => unknown;
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, ...args: unknown[]) {
      const key = args[op === 'put' ? 1 : 0];
      const name = Array.isArray(key) ? key[0] === 'brief' ? key[1] : key[0] : String(key).split('/')[0];
      const operation = op + ' ' + name;
      seen.get(this.transaction)!.push(operation);
      const request = before.apply(this, args);
      hooks.get(operation)?.(this.transaction);
      return request;
    });
  }
  // Reading all rows also waits for fire-and-forget writes (markRead and usage reports).
  async function check(...steps: string[]) {
    let keys!: IDBRequest<IDBValidKey[]>;
    let values!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => {
      seen.delete(store.transaction);
      keys = store.getAllKeys();
      values = store.getAll();
    });
    assert.deepEqual([...seen.values()].map(items => items.join(' ')), steps);
    seen.clear();
    return keys.result.map((key, i) => [key, values.result[i]] as Row);
  }
  function whileOpening(change: () => void, nth = 1) {
    host.databases = () => { if (--nth === 0) queueMicrotask(change); return db; };
  }
  return { host, state, tasks, briefs, log, check, hooks, whileOpening };
}

test('restoring a shown brief writes nothing, then read and completion edits preserve every other field', async t => {
  const { briefs, check } = await open(t, samples.latest!);
  await briefs.restore();
  assert.equal(briefs.unread, true);
  assert.deepEqual(briefs.unreadItem, latest);
  assert.deepEqual(await check(...restore), samples.latest);
  briefs.markRead();
  const changed = structuredClone(latest);
  changed.unread = false;
  assert.deepEqual(await check(write + ' get latest put latest'), [[['brief', 'latest'], changed]]);
  const task = briefs.page(true)!.visible[0]!;
  await briefs.answerCompletion(task.key, task.raw, task.completed!, false);
  delete changed.tasks[0]!.completed;
  assert.deepEqual(await check('readwrite default get latest put latest'), [[['brief', 'latest'], changed]]);
});

test('neither read nor completion edits overwrite a newer preparation in another window', async t => {
  const { host, briefs, check } = await open(t, samples.latest!);
  await briefs.restore();
  const newer = { ...latest, preparedAt: latest.preparedAt! + 1 };
  await withStore(host, 'readwrite', store => { store.put(newer, ['brief', 'latest']); });
  await check(...restore, 'readwrite default put latest');
  const task = briefs.page(true)!.visible[0]!;
  briefs.markRead();
  await briefs.answerCompletion(task.key, task.raw, task.completed!, false);
  assert.deepEqual(await check(write + ' get latest', 'readwrite default get latest'), [[['brief', 'latest'], newer]]);
});

test('a failed mark restores the unread flag and restore discards a superseded waiting copy separately', async t => {
  const { briefs, hooks, check } = await open(t, [...samples.latest!, ...samples.waiting!]);
  await briefs.restore();
  assert.deepEqual(await check(...restore, write + ' get waiting delete waiting'), samples.latest);
  hooks.set('put latest', tx => tx.abort());
  briefs.markRead();
  assert.equal(briefs.unread, false);
  assert.deepEqual(await check(write + ' get latest put latest'), samples.latest);
  assert.equal(briefs.unread, true);
});

test('a waiting brief survives restore, then delivery commits the brief, first step, focus removal and log together', async t => {
  const rows = [priorities, ...samples.waiting!];
  const { briefs, state, check } = await open(t, rows);
  await briefs.restore();
  assert.ok(briefs.held);
  assert.deepEqual(await check(...restore), rows);
  const shown = new Promise<void>(resolve => briefs.addEventListener('change', () => { if (briefs.unread) resolve(); }));
  briefs.start();
  await shown;
  briefs.stop();
  const saved = await check(delivery + stage, ...restore);
  assert.equal(state.requests, 0);
  assert.match(String(saved[0]![0]), /^journal\//);
  assert.equal((saved[0]![1] as { event: string }).event, 'brief');
  assert.deepEqual(saved.slice(1), [[['brief', 'first-steps'], [latest.first]], ...samples.latest!]);
});

test('manual delivery rolls back a failed log stage, retries atomically and clears both briefs on an empty refresh', async t => {
  const rows = [priorities, ...samples.waiting!];
  const { briefs, log, tasks, state, check } = await open(t, rows);
  const prepare = Array(3).fill(read + ' get first-focus');
  const save = log.stage;
  log.stage = (...args) => { save(...args); throw new Error('disk'); };
  await assert.rejects(briefs.refresh(), /disk/);
  // A manual attempt cancels automatic retries even if the delivery later rolls back.
  assert.deepEqual(await check(manualRead + ' put budget', ...prepare, write + queued), [...rows, manualOnly]);
  log.stage = save;
  assert.equal(await briefs.refresh(), 'prepared');
  const saved = await check(manualRead, ...prepare, write + stage, write + ' get first-steps');
  const result = saved[2]![1] as Brief;
  const expected = structuredClone(latest);
  delete expected.unread;
  delete expected.tasks[0]!.completed;
  expected.planId = result.planId;
  expected.first!.version = result.first!.version;
  assert.deepEqual(saved.slice(1), [[['brief', 'first-steps'], [expected.first]], [['brief', 'latest'], expected], manualOnly]);
  assert.equal((saved[0]![1] as { event: string }).event, 'brief');
  tasks.length = 0;
  assert.equal(await briefs.refresh(), 'empty');
  assert.equal(state.requests, 2);
  assert.deepEqual(await check(manualRead, write + ' delete waiting delete latest', write + ' get first-steps'), [...saved.slice(0, 2), manualOnly]);
});

test('a waiting copy can only be removed by its id, and a manual result wins even over a matching retry', async t => {
  const { host, check } = await open(t, samples.manual!);
  assert.deepEqual(WAITING_BRIEF, ['brief', 'waiting']);
  await saveWaitingBrief(host, waiting, active);
  const rows = [samples.manual![0]!, ...samples.waiting!, samples.manual![1]!];
  assert.deepEqual(await check(write + ' put waiting'), rows);
  await removeWaitingBrief(host, 'another');
  assert.deepEqual(await check(write + ' get waiting'), rows);
  const deliver = (id: string, ready = active) => deliverAutomaticBrief(host, { ...waiting, id }, true, ready, () => assert.fail());
  assert.equal(await deliver(waiting.id, () => false), 'wait');
  assert.equal(await deliver('another'), 'replaced');
  assert.deepEqual(await check(delivery, delivery), rows);
  assert.equal(await deliver(waiting.id), 'replaced');
  assert.deepEqual(await check(delivery + ' delete waiting'), samples.manual);
  await saveWaitingBrief(host, waiting, active);
  await removeWaitingBrief(host, waiting.id);
  assert.deepEqual(await check(write + ' put waiting', write + ' get waiting delete waiting'), samples.manual);
});

test('automatic delivery rolls back the waiting deletion with the staged write and allows an unsaved reply', async t => {
  const { host, check } = await open(t, samples.waiting!);
  const deliver = (saved: boolean) => deliverAutomaticBrief(host, waiting, saved, active, store => { storeOf(store).put(latest, ['brief', 'latest']); });
  const commit = delivery + ' delete waiting put latest';
  await assert.rejects(deliverAutomaticBrief(host, waiting, true, active, store => {
    storeOf(store).put(latest, ['brief', 'latest']);
    storeOf(store).transaction.abort();
  }));
  assert.deepEqual(await check(commit), samples.waiting);
  assert.equal(await deliver(true), 'saved');
  assert.equal(await deliver(true), 'replaced');
  assert.equal(await deliver(false), 'saved');
  assert.deepEqual(await check(commit, delivery, delivery + ' put latest'), samples.latest);
});

const charge = ledger + ' put usage put budget';
const record = { kind: 'record', ...retry } as const;
const ticket = { kind: 'claim', from: retry.from, claim } as const;
const send = (host: BotHost) => requestWithUsage(host)!(host.connections()[0]!, {
  signal: new AbortController().signal, schema: {}, messages: [], system: '', maxTokens: 20
}, async () => {}, true);

test('reservations, partial token reports, retries and manual takeover retain the original pair of records', async t => {
  const { host, check } = await open(t, samples.legacy!);
  assert.deepEqual(await dailyUsage(host, day), { used: 2, tokens: 11, reported: 1 });
  assert.deepEqual(await check(ledger), samples.legacy);
  assert.ok((await budget(host, day, { job: 'knowledge', limit, active })).granted);
  assert.deepEqual(await check(charge), samples.knowledge);
  host.request = async (_, req, dispatch) => {
    await dispatch();
    req.onUsage?.({ input: 12, output: 0, outputReported: false });
    return { json: {}, usage: { input: 12, output: 5 } };
  };
  await send(host);
  const report = write + ' get budget put budget';
  assert.deepEqual(await check(report, report), samples.reported);
  assert.deepEqual(await dailyUsage(host, day), { used: 3, tokens: 28, reported: 2 });
  const reserve = { job: 'brief', limit, active, reservation: retry.from } as const;
  assert.ok((await budget(host, day, reserve)).granted);
  assert.deepEqual(await check(ledger, charge), samples.reserved);
  assert.ok(await updateBriefRetry(host, day, record, active));
  assert.deepEqual(await check(retryRead + ' put budget'), samples.pending);
  assert.deepEqual(await budget(host, day), { used: 4, knowledge: 1, brief: true, granted: false, pending: retry });
  assert.deepEqual(await check(ledger), samples.pending);
  assert.ok(await updateBriefRetry(host, day, ticket, active));
  assert.deepEqual(await check(retryRead + ' put budget'), samples.claimed);
  assert.ok((await budget(host, day, { ...reserve, reservation, claim })).granted);
  assert.deepEqual(await check(charge), samples.retried);
  assert.equal(await updateBriefRetry(host, day, { kind: 'manual' }, active), false);
  assert.deepEqual(await check(report), samples.manual);
  assert.equal(await updateBriefRetry(host, day, record, active), false);
  assert.deepEqual(await check(retryRead), samples.manual);
});

test('refused claims, inactive or duplicate reservations and mismatched refunds write nothing', async t => {
  const { host, check } = await open(t, samples.pending!);
  assert.equal(await updateBriefRetry(host, day, record, active), false);
  assert.equal(await updateBriefRetry(host, day, { ...ticket, from: 'other' }, active), false);
  assert.equal((await budget(host, day, { job: 'brief', limit, active })).granted, false);
  assert.equal((await budget(host, day, { job: 'other', limit, active: () => false })).granted, false);
  await releaseUnsent(host, day, 'other', host.vaultId());
  assert.deepEqual(await check(retryRead, retryRead, ledger, ledger, ledger), samples.pending);
  assert.ok(await updateBriefRetry(host, day, { ...ticket, claim: undefined }, active));
  assert.deepEqual(await check(retryRead + ' put budget'), samples.reserved);
});

test('a brief already shown today suppresses a retry, clearing the pending ticket without another charge', async t => {
  const { host, check } = await open(t, [...samples.pending!, ...samples.latest!]);
  assert.equal(await updateBriefRetry(host, day, ticket, active), false);
  const [old, [key, usage]] = samples.reserved! as [Row, [IDBValidKey, object]];
  assert.deepEqual(await check(retryRead + ' put budget'), [old, ...samples.latest!, [key, { ...usage, manual: true }]]);
});

test('a legacy brief and its reservation remain owned by the old scheduler', async t => {
  const { host, check } = await open(t, samples.legacyBrief!);
  assert.deepEqual(await budget(host, day, { job: 'brief', limit, active }), { used: 2, knowledge: 0, brief: true, granted: false });
  await releaseUnsent(host, day, 'earlier', host.vaultId());
  assert.deepEqual(await check(ledger, ledger), samples.legacyBrief);
  await budget(host, day, { job: 'other', limit, active });
  assert.deepEqual(await check(ledger + ' put budget'), [...samples.legacyBrief!, [['budget', day], { used: 1, knowledge: 0, brief: false }]]);
});

test('an array-only day repairs the mirror before admission and reflects a single refund from an older window', async t => {
  const { host, check } = await open(t, samples.reserved!.slice(1));
  assert.ok((await budget(host, day, { job: 'other', limit, active })).granted);
  const mirror = { tokens: 0, reported: 0, count: 3, mirrored: 3, brief: true, ownerBrief: true };
  const usage = samples.reserved![1]![1] as object;
  assert.deepEqual(await check(ledger + ' put usage put usage put budget'),
    [['usage/' + day, mirror], [['budget', day], { ...usage, used: 3 }]]);
  const refunded = { used: 2, knowledge: 1, brief: false, tokens: 17, reported: 1 };
  await withStore(host, 'readwrite', store => { store.put(refunded, ['budget', day]); });
  assert.deepEqual(await dailyUsage(host, day), { used: 2, tokens: 17, reported: 1 });
  assert.deepEqual(await check('readwrite default put budget', ledger + ' put usage'),
    [['usage/' + day, { tokens: 0, reported: 0, count: 2, mirrored: 2 }], [['budget', day], refunded]]);
});

test('bad legacy data aborts a ledger read and a matching refund, but is not checked on a mismatched refund', async t => {
  const rows: Row[] = [['usage/' + day, { count: 2, tokens: 1, reported: 1, mirrored: 2 }], samples.reserved![1]!];
  const { host, check } = await open(t, rows);
  await assert.rejects(budget(host, day));
  await releaseUnsent(host, day, 'other', host.vaultId());
  await assert.rejects(releaseUnsent(host, day, retry.from, host.vaultId()));
  assert.deepEqual(await check(ledger, ledger, ledger), rows);
});

test('an aborted refund rolls back both ledgers and is retried separately before the next read', async t => {
  const { host, check, hooks } = await open(t, samples.pending!);
  hooks.set('put budget', tx => tx.abort());
  await assert.rejects(releaseUnsent(host, day, retry.from, host.vaultId()));
  assert.deepEqual(await check(charge), samples.pending);
  hooks.clear();
  assert.deepEqual(await dailyUsage(host, day), { used: 3, tokens: 28, reported: 2 });
  assert.deepEqual(await check(charge, ledger), samples.reported);
});

test('refusing the second handoff refunds only its extra slot and keeps the first one charged', async t => {
  const { host, check } = await open(t, samples.retried!);
  await releaseUnsent(host, day, reservation, host.vaultId());
  assert.deepEqual(await check(charge), [samples.reserved![0]!, [['budget', day],
    { used: 2, knowledge: 1, brief: true, tokens: 17, reported: 1, retried: true }]]);
});

test('withdrawal while opening stops guarded transactions before their first request', async t => {
  const rows = [samples.reserved![0]!, ...samples.waiting!, samples.reserved![1]!];
  const { host, state, check, whileOpening } = await open(t, rows);
  const current = () => state.approved;
  for (const run of [
    () => saveWaitingBrief(host, waiting, current),
    () => removeWaitingBrief(host, waiting.id),
    () => updateBriefRetry(host, day, record, current),
    () => releaseUnsent(host, day, retry.from, host.vaultId())
  ]) {
    state.approved = true;
    whileOpening(() => { state.approved = false; });
    await assert.rejects(run(), AccessChanged);
    assert.deepEqual(await check(write), rows);
  }
  state.approved = true;
  whileOpening(() => { state.approved = false; });
  await send(host);
  assert.deepEqual(await check(write), rows);
});

test('restore, markRead, answerCompletion and refresh keep their distinct consent checks', async t => {
  const { briefs, state, check, whileOpening } = await open(t, samples.latest!);
  const withdraw = () => { state.approved = false; };
  whileOpening(withdraw);
  await briefs.restore();
  assert.equal(briefs.unreadItem, undefined);
  assert.deepEqual(await check(restore[0]!), samples.latest);
  state.approved = true;
  await briefs.restore();
  const task = briefs.page(true)!.visible[0]!;
  whileOpening(withdraw);
  briefs.markRead();
  assert.deepEqual(await check(...restore, write), samples.latest);
  state.approved = true;
  whileOpening(withdraw);
  await briefs.answerCompletion(task.key, task.raw, task.completed!, false);
  assert.deepEqual(await check('readwrite default get latest'), samples.latest);
  state.approved = true;
  whileOpening(withdraw, 5); // Manual cancellation precedes the three source reads.
  assert.equal(await briefs.refresh(), undefined);
  assert.deepEqual(await check(manualRead + ' put budget', ...Array(3).fill(read + ' get first-focus'), write), [...samples.latest!, manualOnly]);
});

test('admission, retry and delivery still check eligibility after the reads are queued', async t => {
  const rows = [samples.reserved![0]!, ...samples.waiting!, samples.reserved![1]!];
  const { host, check, hooks } = await open(t, rows);
  let valid = true;
  hooks.set('get budget', () => { valid = false; });
  assert.equal((await budget(host, day, { job: 'other', limit, active: () => valid })).granted, false);
  valid = true;
  assert.equal(await updateBriefRetry(host, day, record, () => valid), false);
  valid = true;
  assert.equal(await deliverAutomaticBrief(host, waiting, true, () => valid, () => assert.fail()), 'wait');
  assert.deepEqual(await check(ledger, retryRead, delivery), rows);
});

test('a refund and a read mark are dropped if access ends after their read is queued', async t => {
  const f = await open(t, [samples.reserved![0]!, ...samples.latest!, samples.reserved![1]!]);
  const rows = await f.check();
  await f.briefs.restore();
  await f.check(...restore);
  f.hooks.set('get budget', () => { f.state.approved = false; });
  await releaseUnsent(f.host, day, retry.from, f.host.vaultId());
  assert.deepEqual(await f.check(ledger), rows);
  f.state.approved = true;
  f.hooks.set('get latest', () => { f.state.approved = false; });
  f.briefs.markRead();
  assert.deepEqual(await f.check(write + ' get latest'), rows);
});
