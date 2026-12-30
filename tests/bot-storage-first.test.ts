import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import type { Brief } from '../src/bot/brief';
import { Briefs } from '../src/bot/briefs';
import type { FirstStep } from '../src/bot/first';
import { calibration, firstFocusKey, loadFocus, saveFocus } from '../src/bot/focus';
import type { BotHost } from '../src/bot/host';
import { journal } from '../src/bot/journal-log';
import { reviewSignals } from '../src/bot/setup';
import { withStore } from '../src/bot/storage/database';
import type { Authorization } from '../src/bot/store';
import { app } from './fixtures/bot-app';

// Captured on 4dafab0 with a made-up task, reply and date receipt. The v5, mismatched and damaged
// entries were seeded by hand from the v6 output. JSON omits properties whose value was undefined.
type Row = [IDBValidKey, unknown];
type StepName = 'plain' | 'replaced' | 'undone' | 'removed' | 'scheduled' | 'oldConsent';
const samples = JSON.parse(readFileSync('tests/fixtures/bot-first-records.json', 'utf8')) as
  Record<StepName, [string[], [FirstStep]]> & Record<'focus' | 'older' | 'mismatch' | 'damaged', [string, unknown]>;
const [key, [plain]] = samples.plain;
const { day, consent, row } = plain;
const replaced = samples.replaced[1][0], undone = samples.undone[1][0], removed = samples.removed[1][0];
const scheduled = samples.scheduled[1][0], old = samples.oldConsent[1][0];
const steps = (...items: FirstStep[]): Row => [key, items];
const auth: Authorization = { version: 1, connection: 'stub', recipient: 'mock', model: 'fake', folders: ['Club'],
  memory: true, log: true, memoryGrant: 'aacc2631-74b4-4b12-929f-6c74b3a420d1', briefConsent: consent };
const input = 'Reserve a room\nSketch the agenda';
const active = () => true;
const read = 'readonly default', write = 'readwrite strict';
const restore = write + ' get first-steps', update = restore + ' put first-steps';
const focusRead = read + ' get first-focus';

async function open(t: TestContext, ...rows: Row[]) {
  const db = new IDBFactory();
  const state = { approved: true, requests: 0, firstTask: 1 };
  const task = { path: row.path, line: row.line, text: 'Reserve a room 📅 ' + day, done: false };
  const host: BotHost = {
    vaultId: () => 'synthetic', databases: () => db, today: () => day,
    loadLocal: key => key === 'tangrow-bot-v1' && state.approved ? structuredClone(auth) : undefined, saveLocal() {},
    connections: () => [{ id: 'stub', recipient: 'mock', model: 'fake', label: 'test', isDefault: true }],
    index: () => ({ ready: true, projects: [], tasks: [task], laterTag: 'later', exclusions: {},
      original: item => '- [ ] ' + item.text, notes: [{ path: row.path, modified: 0 }] }),
    note: () => ({ exclusions: {} }), read: async () => ({ fields: null, body: '' }),
    request: async (_, _req, dispatch) => {
      await dispatch();
      state.requests++;
      return { json: { order: [1], planToday: [], firstTask: state.firstTask, firstStep: plain.text }, usage: { input: 1, output: 1 } };
    },
    memory: { path: (day: string) => 'Support/Bot log/' + day + '.md' } as NonNullable<BotHost['memory']>
  };
  const log = journal(host, () => 'fixture').capture()!;
  log.flush = async () => {};
  const briefs = new Briefs(host, () => consent, () => log);
  const changes: FirstStep[][] = [];
  briefs.addEventListener('change', () => changes.push(briefs.first.list));
  await withStore(host, 'readwrite', store => { for (const [key, value] of rows) store.put(value, key); });

  // Include empty transactions and requests queued by success handlers.
  const seen = new Map<IDBTransaction, string[]>();
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    const tx = transaction.apply(this, args);
    seen.set(tx, [args[1] + ' ' + args[2]?.durability]);
    return tx;
  });
  const hooks = new Map<string, (tx: IDBTransaction, request: IDBRequest) => void>();
  for (const op of ['get', 'put', 'delete'] as const) {
    const before = IDBObjectStore.prototype[op] as (...args: unknown[]) => IDBRequest;
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, ...args: unknown[]) {
      const key = args[op === 'put' ? 1 : 0];
      const operation = op + ' ' + (Array.isArray(key) ? key[1] : String(key).split('/')[0]);
      seen.get(this.transaction)!.push(operation);
      const request = before.apply(this, args);
      hooks.get(operation)?.(this.transaction, request);
      return request;
    });
  }
  async function check(...expected: string[]) {
    let keys!: IDBRequest<IDBValidKey[]>;
    let values!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => {
      seen.delete(store.transaction);
      keys = store.getAllKeys();
      values = store.getAll();
    });
    assert.deepEqual([...seen.values()].map(items => items.join(' ')), expected);
    seen.clear();
    return keys.result.map((key, i) => [key, values.result[i]] as Row);
  }
  function withdrawWhileOpening() {
    state.approved = true;
    host.databases = () => {
      host.databases = () => db;
      queueMicrotask(() => { state.approved = false; });
      return db;
    };
  }
  function receipt(state: 'applied' | 'undone') {
    const change = { target: row.path, line: row.line, original: row.original, replacement: scheduled.scheduled, edit: { kind: 'date' } };
    Object.assign(host, app({ tasks: { list: () => [{ state, edits: [{ change }] }] } } as BotHost['ui']));
  }
  return { host, state, briefs, first: briefs.first, task, changes, hooks, check, withdrawWhileOpening, receipt };
}

for (const name of ['plain', 'replaced', 'undone', 'removed', 'scheduled', 'oldConsent'] as const) {
  test('restore and current leave the ' + name + ' first step untouched', async t => {
    const sample = samples[name];
    const { first, changes, check } = await open(t, sample);
    await first.restore();
    assert.deepEqual(first.list, name === 'oldConsent' ? [] : sample[1]);
    assert.equal(await first.current(sample[1][0].version), name !== 'removed');
    assert.deepEqual(changes, []);
    assert.deepEqual(await check(restore, read + ' get first-steps'), [sample]);
  });
}

test('missing steps stay absent and an aborted version check still rejects', async t => {
  const { first, check, hooks } = await open(t);
  await first.restore();
  assert.deepEqual(first.list, []);
  assert.equal(await first.current(plain.version), false);
  hooks.set('get first-steps', tx => tx.abort());
  await assert.rejects(first.current(plain.version));
  assert.deepEqual(await check(restore, read + ' get first-steps', read + ' get first-steps'), []);
});

test('date receipts update the same objects that restore publishes, only for the captured consent', async t => {
  const { first, check, hooks, receipt, changes } = await open(t, steps(plain, old));
  let loaded: FirstStep | undefined;
  hooks.set('get first-steps', (_, request) => {
    request.addEventListener('success', () => { loaded = request.result[0]; });
  });
  receipt('applied');
  await first.restore();
  assert.equal(first.list[0], loaded);
  assert.deepEqual(first.list, [scheduled]);
  assert.deepEqual(await check(update), [steps(scheduled, old)]);
  await first.restore();
  assert.deepEqual(await check(restore), [steps(scheduled, old)]);
  receipt('undone');
  await first.restore();
  const reverted = { ...plain, scheduled: undefined };
  assert.deepEqual(first.list, [reverted]);
  assert.deepEqual(await check(update), [steps(reverted, old)]);
  assert.deepEqual(changes, []);
});

test('replace, undo and remove change one version, then restore before notifying', async t => {
  const { first, check, changes } = await open(t, steps(plain, old));
  await first.restore();
  await check(restore);
  for (const [action, sample] of [['replace', replaced], ['undo', undone], ['remove', removed]] as const) {
    const before = first.list[0]!;
    await first.change(before, action, '  ' + replaced.text + '  ');
    const { version } = first.list[0]!;
    assert.notEqual(version, before.version);
    assert.match(version, /^[a-f0-9-]{36}$/);
    const expected = { ...sample, version, scheduled: undefined, ...(action === 'undo' && { previous: undefined }) };
    assert.deepEqual(first.list, [expected]);
    assert.deepEqual(changes.splice(0), [[expected]]);
    assert.deepEqual(await check(update, restore), [steps(expected, old)]);
  }
});

test('change preserves a date another window recorded for the same version', async t => {
  const { host, first, check } = await open(t, samples.plain);
  await first.restore();
  await withStore(host, 'readwrite', store => { store.put(samples.scheduled[1], key); });
  await first.change(plain, 'remove');
  const expected = { ...removed, scheduled: scheduled.scheduled, version: first.list[0]!.version };
  assert.deepEqual(first.list, [expected]);
  assert.deepEqual(await check(restore, 'readwrite default put first-steps', update, restore), [steps(expected)]);
});

test('invalid edits stop up front, stale in-memory or stored versions reload and notify before rejection', async t => {
  const { host, first, hooks, check, changes } = await open(t, samples.plain);
  await first.restore();
  await check(restore);
  await assert.rejects(first.change(plain, 'replace', '#invalid'), AccessChanged);
  await assert.rejects(first.change(plain, 'undo'), AccessChanged);
  assert.deepEqual(changes, []);
  assert.deepEqual(await check(), [samples.plain]);
  hooks.set('get first-steps', () => first.clear());
  await assert.rejects(first.change(plain, 'remove'), AccessChanged);
  assert.deepEqual(changes.splice(0), [[plain]]);
  assert.deepEqual(await check(restore, restore), [samples.plain]);
  hooks.clear();
  await withStore(host, 'readwrite', store => { store.put(samples.replaced[1], key); });
  await assert.rejects(first.change(plain, 'remove'), AccessChanged);
  assert.deepEqual(changes, [[replaced]]);
  assert.deepEqual(await check('readwrite default put first-steps', restore, restore), [samples.replaced]);
});

test('aborting change rolls back the edit, aborting its separate restore keeps and shows the committed edit', async t => {
  const { first, check, hooks, changes } = await open(t, samples.plain);
  await first.restore();
  hooks.set('put first-steps', tx => tx.abort());
  await assert.rejects(first.change(plain, 'remove'));
  assert.deepEqual(await check(restore, update), [samples.plain]);
  hooks.set('put first-steps', () => hooks.set('get first-steps', tx => tx.abort()));
  await first.change(plain, 'remove');
  const saved = await check(update, restore);
  const [result] = saved[0]![1] as [FirstStep];
  assert.deepEqual(saved, [steps({ ...removed, version: result.version, scheduled: undefined })]);
  assert.deepEqual(first.list, [result]);
  assert.deepEqual(changes, [[result]]);
});

test('withdrawal while opening keeps restore from saving, and change checks the live list', async t => {
  const { first, state, check, changes, receipt, withdrawWhileOpening } = await open(t, samples.plain);
  receipt('applied');
  withdrawWhileOpening();
  await first.restore();
  assert.deepEqual(first.list, []);
  assert.deepEqual(await check(restore), [samples.plain]);
  state.approved = true;
  await first.restore();
  assert.deepEqual(await check(update), [samples.scheduled]);
  assert.deepEqual(first.list, [scheduled]);
  withdrawWhileOpening();
  assert.equal(await first.current(plain.version), true);
  assert.deepEqual(await check(read + ' get first-steps'), [samples.scheduled]);
  withdrawWhileOpening();
  await assert.rejects(first.change(plain, 'remove'), AccessChanged);
  assert.deepEqual(changes, [[]]);
  assert.deepEqual(await check(restore, restore), [samples.scheduled]);
});

const prepare = [focusRead, focusRead, focusRead];
const deliver = write + ' delete waiting put latest delete first-focus';
const stage = deliver + ' get first-steps put journal';

test('a failed first step rolls back the brief, journal and focus deletion, then retry commits them together', async t => {
  const rows = [samples.focus, samples.oldConsent];
  const { host, first, briefs, check, hooks, state } = await open(t, ...rows);
  Object.assign(host, app({ tasks: { list() { throw new Error('receipt'); } } } as unknown as BotHost['ui']));
  await assert.rejects(briefs.refresh(), { name: 'AbortError' });
  assert.deepEqual(await check(...prepare, stage), rows);
  Object.assign(host, app(undefined));
  hooks.set('put first-steps', tx => tx.abort());
  await assert.rejects(briefs.refresh());
  assert.deepEqual(first.list, []);
  assert.deepEqual(await check(...prepare, stage + ' put first-steps'), rows);
  hooks.clear();
  assert.equal(await briefs.refresh(), 'prepared');
  const saved = await check(...prepare, stage + ' put first-steps', restore);
  assert.equal(state.requests, 3);
  assert.equal(saved.length, 3);
  assert.match(String(saved[0]![0]), /^journal\//);
  const firstStep = (saved[2]![1] as Brief).first!;
  assert.deepEqual(firstStep, { ...plain, version: firstStep.version });
  assert.deepEqual(saved[1], steps(firstStep));
  assert.deepEqual(first.list, [firstStep]);
});

test('delivery preserves a declined choice, skips absent suggestions and replaces a different task at the same line', async t => {
  const { briefs, first, task, check, state } = await open(t, samples.removed);
  await briefs.refresh();
  assert.deepEqual(first.list, [removed]);
  assert.deepEqual((await check(...prepare, stage, restore)).at(-2), samples.removed);
  state.firstTask = 0;
  await briefs.refresh();
  assert.deepEqual((await check(...prepare, deliver + ' put journal', restore)).at(-2), samples.removed);
  state.firstTask = 1;
  task.text = 'Book a table 📅 ' + day;
  await briefs.refresh();
  const saved = await check(...prepare, stage + ' put first-steps', restore);
  const next = (saved.at(-1)![1] as Brief).first!;
  assert.equal(next.row.original, '- [ ] ' + task.text);
  assert.deepEqual(saved.at(-2), steps(next));
  assert.equal(state.requests, 3);
});

for (const name of ['older', 'mismatch', 'damaged'] as const) {
  test('loadFocus ignores the ' + name + ' record without rewriting it', async t => {
    const { host, check } = await open(t, samples[name]);
    assert.equal(await loadFocus(host, auth, reviewSignals(host).tasks), undefined);
    assert.deepEqual(await check(focusRead), [samples[name]]);
  });
}

test('v6 focus keeps source bindings and filters missing or renamed tasks without changing the record', async t => {
  const { host, check, task } = await open(t, samples.focus);
  assert.equal(firstFocusKey(auth), samples.focus[0]);
  assert.equal(await loadFocus(host, auth, reviewSignals(host).tasks), input);
  task.text = 'Book a table 📅 ' + day;
  assert.equal(await loadFocus(host, auth, reviewSignals(host).tasks), 'Sketch the agenda');
  assert.equal(await loadFocus(host, auth, []), 'Sketch the agenda');
  assert.deepEqual(await check(focusRead, focusRead, focusRead), [samples.focus]);
});

test('saveFocus binds lines before checking access, writes v6 and deletes on blank or missing input', async t => {
  const { host, check } = await open(t);
  for (const empty of ['   ', undefined]) {
    const initial = calibration(host, auth);
    let checks = 0;
    await saveFocus(host, auth, initial, input, () => { checks++; initial.sources.length = 0; return true; });
    assert.equal(checks, 3);
    assert.deepEqual(await check(write + ' put first-focus'), [samples.focus]);
    await saveFocus(host, auth, initial, empty, active);
    assert.deepEqual(await check(write + ' delete first-focus'), []);
    assert.equal(await loadFocus(host, auth, []), undefined);
    assert.deepEqual(await check(focusRead), []);
  }
});

test('invalid calibration rejects synchronously and missing focus permissions skip the database', async t => {
  const { host, check } = await open(t, samples.focus);
  const initial = calibration(host, auth);
  for (const override of [{ vault: 'other' }, { access: 'other' }]) {
    assert.throws(() => saveFocus(host, auth, { ...initial, ...override }, input, active), /^Error: Access changed$/);
  }
  assert.throws(() => saveFocus(host, auth, initial, undefined, () => false), /^Error: Access changed$/);
  for (const patch of [{ memory: false }, { briefConsent: undefined }, { memoryGrant: undefined }]) {
    assert.equal(await loadFocus(host, { ...auth, ...patch }, []), undefined);
  }
  assert.deepEqual(await check(), [samples.focus]);
});

test('withdrawal while opening aborts focus writes and deletions before any request and withholds the read', async t => {
  const { host, check, state, withdrawWhileOpening } = await open(t, samples.focus);
  const initial = calibration(host, auth);
  for (const value of ['New focus', undefined]) {
    withdrawWhileOpening();
    await assert.rejects(saveFocus(host, auth, initial, value, () => state.approved), AccessChanged);
    assert.deepEqual(await check(write), [samples.focus]);
  }
  withdrawWhileOpening();
  assert.equal(await loadFocus(host, auth, reviewSignals(host).tasks), undefined);
  assert.deepEqual(await check(focusRead), [samples.focus]);
});

test('aborted focus requests reject and leave the existing priorities intact', async t => {
  const { host, check, hooks } = await open(t, samples.focus);
  const initial = calibration(host, auth);
  for (const op of ['get', 'put', 'delete']) hooks.set(op + ' first-focus', tx => tx.abort());
  await assert.rejects(loadFocus(host, auth, []));
  await assert.rejects(saveFocus(host, auth, initial, 'New focus', active));
  await assert.rejects(saveFocus(host, auth, initial, '', active));
  assert.deepEqual(await check(focusRead, write + ' put first-focus', write + ' delete first-focus'), [samples.focus]);
});
