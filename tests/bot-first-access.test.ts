import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import { Briefs } from '../src/bot/briefs';
import type { FirstStep } from '../src/bot/first';
import { calibration, loadFocus, saveFocus } from '../src/bot/focus';
import type { BotHost } from '../src/bot/host';
import { withStore } from '../src/bot/storage/database';
import { readFirstSteps } from '../src/bot/storage/first';
import type { Authorization } from '../src/bot/store';
import { app } from './fixtures/bot-app';

const samples = JSON.parse(readFileSync('tests/fixtures/bot-first-records.json', 'utf8')) as
  Record<'plain' | 'oldConsent' | 'scheduled' | 'replaced', [string[], [FirstStep]]> & { focus: [string, unknown] };
const [key, [plain]] = samples.plain;
const old = samples.oldConsent[1][0], scheduled = samples.scheduled[1][0], replaced = samples.replaced[1][0];
const auth: Authorization = { version: 1, connection: 'stub', recipient: 'mock', model: 'fake', folders: ['Club'],
  memory: true, log: true, memoryGrant: 'aacc2631-74b4-4b12-929f-6c74b3a420d1', briefConsent: plain.consent };
const removing = { version: 1, removing: true } as const;
const renewed = { ...auth, briefConsent: old.consent };

async function fixture(rows = [plain]) {
  const db = new IDBFactory();
  const state: { grants: Authorization | typeof removing | null } = { grants: auth };
  const host: BotHost = {
    vaultId: () => 'test', databases: () => db, today: () => plain.day,
    loadLocal: key => key === 'tangrow-bot-v1' ? structuredClone(state.grants) : null, saveLocal() {},
    index: () => ({ ready: true, projects: [], tasks: [], notes: [], original: () => undefined, laterTag: '', exclusions: {} }),
    connections: () => [], note: () => null, read: async () => null
  };
  const briefs = new Briefs(host, () => plain.consent);
  const changes: FirstStep[][] = [];
  briefs.addEventListener('change', () => changes.push(briefs.first.list));
  await withStore(host, 'readwrite', store => {
    store.put(rows, key);
    store.put(samples.focus[1], samples.focus[0]);
  });
  await briefs.first.restore();
  function reschedule() {
    const { path, line, original } = plain.row;
    const change = { target: path, line, original, replacement: scheduled.scheduled, edit: { kind: 'date' } };
    Object.assign(host, app({ tasks: { list: () => [{ state: 'applied', edits: [{ change }] }] } } as BotHost['ui']));
  }
  return { host, first: briefs.first, changes, state, reschedule };
}

function onGet(t: TestContext, run: (tx: IDBTransaction) => void, nth = 1) {
  const get = IDBObjectStore.prototype.get;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, ...args: Parameters<typeof get>) {
    const request = get.apply(this, args);
    if (--nth === 0) run(this.transaction);
    return request;
  });
}

test('change checks live consent after its read and never overwrites a withdrawn step', async t => {
  const { host, first, changes, state } = await fixture();
  onGet(t, () => { state.grants = null; });
  await assert.rejects(first.change(plain, 'replace', replaced.text), AccessChanged);
  assert.deepEqual(await readFirstSteps(host), [plain]);
  assert.deepEqual(changes, [[]]);
});

test('saveFocus checks access again after opening for both writing and deleting', async () => {
  const { host, state } = await fixture();
  const initial = calibration(host, auth);
  for (const input of ['New priority', undefined]) {
    const saving = saveFocus(host, auth, initial, input, () => state.grants === auth);
    state.grants = null;
    await assert.rejects(saving, AccessChanged);
    state.grants = auth;
    assert.equal(await loadFocus(host, auth, []), 'Sketch the agenda');
  }
});

test('a successful put followed by an abort never publishes the edit', async t => {
  const { host, first, changes } = await fixture();
  let visible: FirstStep[] | undefined;
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    const request = put.apply(this, args);
    request.addEventListener('success', () => {
      visible = first.list;
      this.transaction.abort();
    });
    return request;
  });
  await assert.rejects(first.change(plain, 'replace', replaced.text));
  assert.deepEqual(visible, [plain]);
  assert.deepEqual(first.list, [plain]);
  assert.deepEqual(changes, []);
  assert.deepEqual(await readFirstSteps(host), [plain]);
});

test('a successful reload includes the new date before notifying once', async () => {
  const { host, first, changes, reschedule } = await fixture();
  reschedule();
  await first.change(plain, 'replace', replaced.text);
  const [saved] = (await readFirstSteps(host))!;
  assert.deepEqual(saved, { ...replaced, version: saved!.version, scheduled: scheduled.scheduled });
  assert.deepEqual(changes, [[saved]]);
});

test('a stale window reloads the winning edit and rejects the attempted change', async () => {
  const { host, first, changes } = await fixture();
  const other = new Briefs(host, () => plain.consent).first;
  await other.restore();
  await other.change(plain, 'replace', replaced.text);
  await assert.rejects(first.change(plain, 'remove'), AccessChanged);
  assert.deepEqual(first.list, other.list);
  assert.deepEqual(changes, [other.list]);
  assert.deepEqual(await readFirstSteps(host), other.list);
});

const accessChanges = [['withdrawn', null], ['removing', removing], ['renewed', renewed]] as const;
for (const [reason, grants] of accessChanges) {
  test('restore skips both consents when access is ' + reason + ' while opening', async t => {
    const { host, first, state, reschedule } = await fixture([plain, old]);
    reschedule();
    const put = t.mock.method(IDBObjectStore.prototype, 'put');
    const restoring = first.restore();
    state.grants = grants;
    await restoring;
    assert.equal(put.mock.callCount(), 0);
    assert.deepEqual(await readFirstSteps(host), [plain, old]);
  });
}

test('restore also rechecks consent after the transaction has started', async t => {
  const { host, first, state, reschedule } = await fixture();
  reschedule();
  onGet(t, () => { state.grants = removing; });
  await first.restore();
  assert.deepEqual(await readFirstSteps(host), [plain]);
});

for (const [reason, grants] of [
  ...accessChanges, ['memory disabled', { ...auth, memory: false }],
  ['new memory grant', { ...auth, memoryGrant: crypto.randomUUID() }], ['new connection', { ...auth, connection: 'other' }],
  ['new recipient', { ...auth, recipient: 'other' }], ['new model', { ...auth, model: 'other' }]
] as const) {
  test('loadFocus withholds priorities when access changes before read completion: ' + reason, async t => {
    const { host, state } = await fixture();
    onGet(t, tx => tx.addEventListener('complete', () => { state.grants = grants; }));
    assert.equal(await loadFocus(host, auth, []), undefined);
    state.grants = auth;
    assert.equal(await loadFocus(host, auth, []), 'Sketch the agenda');
  });
}

test('a failed reload still publishes the committed edit and the date saved by another window', async t => {
  const { host, first, changes } = await fixture();
  await withStore(host, 'readwrite', store => { store.put([scheduled], key); });
  onGet(t, tx => tx.abort(), 2);
  const result = await Promise.allSettled([first.change(plain, 'replace', '  ' + replaced.text + '  ')]);
  const [saved] = (await readFirstSteps(host))!;
  assert.notEqual(saved!.version, plain.version);
  assert.deepEqual(saved, { ...replaced, version: saved!.version, scheduled: scheduled.scheduled });
  assert.deepEqual(first.list, [saved]);
  assert.deepEqual(changes, [[saved]]);
  assert.equal(result[0].status, 'fulfilled');
});

test('a failed reload after a conflict keeps AccessChanged and shows the stored version', async t => {
  const { host, first, changes } = await fixture();
  await withStore(host, 'readwrite', store => { store.put([replaced], key); });
  onGet(t, tx => tx.abort(), 2);
  await assert.rejects(first.change(plain, 'remove'), AccessChanged);
  assert.deepEqual(first.list, [replaced]);
  assert.deepEqual(changes, [[replaced]]);
  assert.deepEqual(await readFirstSteps(host), [replaced]);
});
