import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { LocalHistory } from '../src/engine/local-history';
import { emptyRuns, readEngineRuns, type StoredChangeSet, type StoredRuns } from '../src/engine/runs';

const now = Date.UTC(2026, 11, 26);
function entry(id: string, bot = true): StoredChangeSet {
  return { ...(bot ? { source: 'bot' } : {}), device: 'here', proposalId: 'p-' + id,
    record: { version: 1, id, taskId: 'distill-cards', taskVersion: 1, state: 'applied', appliedAt: new Date(now).toISOString(),
      changes: [{ id, kind: 'add-task', text: 'Test', target: 'A.md', sources: [], reason: '', confidence: 'high' }],
      items: { [id]: { status: 'done' } }, chain: { 'A.md': 'revision' }, broken: [], sources: {} } };
}

const manual = entry('ordinary', false);
const pending = entry('private');
pending.record.state = 'applying';
const mixed = { ...emptyRuns(), changeSets: [manual, pending] };
type Data = { engine: StoredRuns; language: string; isolatedHistory?: string };
function fixture(start: StoredRuns = mixed) {
  const factory = new IDBFactory();
  const state = { data: structuredClone<Data>({ engine: start, language: 'en' }), active: true, removing: false, writes: 0 };
  const open = (vault = 'a', device = 'here') => new LocalHistory(factory, vault, () => state.active, () => device);
  const read = async () => structuredClone(state.data);
  const write = async (clean: Data) => { state.data = structuredClone(clean); state.writes++; };
  const reload = async (history = open()) => {
    const loaded = await history.restore(await read(), read, write, () => state.removing);
    assert.ok(loaded);
    return loaded;
  };
  return { factory, state, open, read, write, reload };
}
const noWrite = async () => assert.fail('private saves must not write plugin data');

test('the old reader sees exactly 50 ordinary groups, all private queues stay on the same device', async () => {
  const ordinary = Array.from({ length: 50 }, (_, i) => entry('u' + i, false));
  const local = Array.from({ length: 200 }, (_, i) => entry('b' + i));
  const assignmentReceipts = [{ device: 'here', id: crypto.randomUUID(), at: now + 1, digest: 'r:' + '0'.repeat(64) }];
  const pendingLog: StoredRuns['pendingLog'] = [{ device: 'here', id: 'b1', row: {
    id: 'event', grant: 'token', event: 'added', day: '2026-12-26', path: 'Journal.md', time: '10:00'
  } }];
  const proposals = [{ proposal: { source: 'bot', id: 'local', createdAt: new Date(now).toISOString() } }];
  const { open, state, write, reload, read } = fixture({ ...emptyRuns(), proposals, changeSets: [...ordinary, ...local],
    assignmentReceipts, pendingLog, legacyBotRecoveryOnly: true });
  const history = open();
  const first = await reload(history);
  assert.deepEqual(await read(), { language: 'en', engine: { ...emptyRuns(), changeSets: ordinary } });
  assert.deepEqual(first.pendingLog, pendingLog);
  assert.deepEqual(first.proposals, proposals);
  assert.equal(first.legacyBotRecoveryOnly, true);
  const pruned = readEngineRuns(first, now + 1);
  assert.deepEqual(pruned.changeSets, [...ordinary, ...local.slice(1)]);
  assert.deepEqual(pruned.assignmentReceipts, assignmentReceipts);
  await history.save({ engine: pruned }, 'bot', noWrite);
  await history.save({ ...state.data, engine: pruned }, undefined, write);
  assert.ok(state.data.isolatedHistory);
  // A release saves only fields it recognizes and can do new ordinary work.
  const newer = [...ordinary.slice(1), entry('new', false)];
  state.data = { language: 'zh-CN', engine: { ...emptyRuns(), changeSets: newer } };
  const back = await reload();
  assert.deepEqual(back.changeSets, [...newer, ...local.slice(1)]);
  assert.deepEqual(back.assignmentReceipts, assignmentReceipts);
  assert.equal(state.data.language, 'zh-CN');
  assert.deepEqual((await reload(open('b'))).changeSets, newer);
  await assert.rejects(reload(open('a', 'elsewhere')));
  assert.equal(state.writes, 2);
});

for (const cut of [1, 2]) test('quota abort after successful put at migration step ' + cut, async t => {
  const { state, reload, open } = fixture();
  const put = IDBObjectStore.prototype.put;
  let writes = 0;
  const mock = t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
    const request = put.apply(this, args);
    if (++writes === cut) request.onsuccess = () => this.transaction.abort();
    return request;
  });
  await assert.rejects(reload());
  assert.equal(writes, cut);
  assert.deepEqual(state.data.engine.changeSets, cut === 1 ? [manual, pending] : [manual]);
  mock.mock.restore();
  const next = open();
  assert.deepEqual(await reload(next), mixed);
  assert.ok(next.held('private'));
  assert.deepEqual(await reload(), mixed);
  assert.equal(state.writes, 1);
});

for (const landed of [false, true]) test('interruption cleaning plugin data, landed=' + landed, async () => {
  const { state, reload, open, read, write } = fixture();
  const first = open();
  await assert.rejects(first.restore(await read(), read, async clean => {
    if (landed) await write(clean);
    throw Error('disk');
  }, () => false), /disk/);
  await assert.rejects(first.save(state.data, 'bot', noWrite));
  if (landed) {
    state.data.language = 'zh-CN';
    state.data.engine.changeSets.push(entry('later', false));
  }
  const next = open();
  const expected = landed ? [manual, entry('later', false), pending] : [manual, pending];
  assert.deepEqual((await reload(next)).changeSets, expected);
  assert.ok(next.held('private'));
  assert.equal(state.data.language, landed ? 'zh-CN' : 'en');
  assert.equal(state.writes, 1);
});

test('a replacement or an ambiguous device or ID stops migration without choosing a winner', async () => {
  const { state, open, read, reload } = fixture();
  let saved = await read();
  state.data.language = 'changed';
  await assert.rejects(open().restore(saved, read, noWrite, () => false));
  await assert.rejects(reload());
  assert.equal(state.data.language, 'changed');
  assert.equal(state.writes, 0);
  saved = await read();
  await assert.rejects(open('b', 'there').restore(saved, read, noWrite, () => false));
  await assert.rejects(open('b', 'local').restore(saved, read, noWrite, () => false));
  const duplicate = fixture({ ...mixed, changeSets: [entry('private', false), pending] });
  await assert.rejects(duplicate.reload());
  assert.equal(duplicate.state.writes, 0);
  assert.equal((await duplicate.factory.databases()).length, 0);
  await assert.rejects(new LocalHistory(undefined, 'a', () => true, () => 'here').restore(saved, read, noWrite, () => false));
});

test('stale instances cannot overwrite a newer generation, including the empty removal checkpoint', async () => {
  const { state, read, open, reload } = fixture();
  const original = await read();
  const owner = open();
  await reload(owner);
  const stale = open();
  const copy = await reload(stale);
  await owner.save({ engine: { ...mixed, changeSets: [manual, entry('done')] } }, 'bot', noWrite);
  await assert.rejects(stale.save({ engine: copy }, 'bot', noWrite));
  state.removing = true;
  assert.deepEqual((await reload()).changeSets, [manual]);
  state.removing = false;
  assert.deepEqual((await reload()).changeSets, [manual, entry('done')]);
  const late = open();
  const active = await reload(late);
  await owner.save(state.data, 'bot', noWrite);
  await assert.rejects(late.save({ engine: active }, 'bot', noWrite));
  assert.deepEqual((await reload()).changeSets, [manual]);
  const clean = await read();
  state.data = original; // Restoring pre-removal mixed plugin data must not resurrect deleted content.
  await assert.rejects(reload());
  state.data = clean;
  assert.deepEqual((await reload()).changeSets, [manual]);
});

test('a release resave, an early crash or a held second reload never permits automatic replay', async () => {
  const { state, write, open, reload, factory } = fixture(emptyRuns());
  const history = open();
  await reload(history);
  assert.deepEqual(await factory.databases(), []);
  await history.save({ engine: mixed }, 'bot', noWrite);
  const interrupted = open();
  await reload(interrupted);
  assert.ok(interrupted.held('private'));
  await history.save({ ...state.data, engine: mixed }, undefined, write);
  const normal = open();
  await reload(normal);
  assert.equal(normal.held('private'), false);
  delete state.data.isolatedHistory;
  const back = open();
  await reload(back);
  assert.ok(back.held('private'));
  await back.save({ ...state.data, engine: mixed }, undefined, write);
  assert.equal(state.data.isolatedHistory, undefined);
  const again = open();
  await reload(again);
  assert.ok(again.held('private'));
});

test('ordinary commits do not require a second private write and a failed private update stays isolated', async () => {
  const { state, write, open, reload } = fixture();
  const a = open();
  await reload(a);
  state.active = false;
  const snapshot = { ...state.data, engine: { ...mixed, changeSets: [manual, entry('failed')] } };
  await assert.rejects(a.save(snapshot, 'bot', noWrite));
  await a.save(snapshot, undefined, write);
  assert.deepEqual(state.data.engine.changeSets, [manual]);
  state.active = true;
  assert.deepEqual((await reload()).changeSets, [manual, pending]);
});

test('a successful private update followed by a failed ordinary metadata save keeps the new private paths', async () => {
  const { open, state, reload } = fixture();
  const history = open();
  const loaded = await reload(history);
  const moved = structuredClone(pending);
  moved.record.changes[0]!.target = 'Renamed.md';
  const engine = { ...loaded, changeSets: [manual, moved] };
  await assert.rejects(history.save({ ...state.data, engine }, 'both', async () => { throw Error('disk'); }), /disk/);
  assert.deepEqual((await reload()).changeSets, [manual, moved]);
  assert.deepEqual(state.data.engine.changeSets, [manual]);
});

test('lost ownership before cleanup leaves the original snapshot intact for a new instance', async () => {
  const { open, state, read, reload } = fixture();
  const original = await read();
  await assert.rejects(open().restore(original, async () => { state.active = false; return read(); }, noWrite, () => false));
  assert.deepEqual(await read(), original);
  state.active = true;
  assert.deepEqual(await reload(), mixed);
  assert.equal(state.writes, 1);
});
