import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { BotHost } from '../src/bot/host';
import type { Authorization } from '../src/bot/store';
import { withStore } from '../src/bot/storage/database';
import { Threads, type Thread, type Turn } from '../src/bot/threads';

// An older build does not know the split records. Run after an upgrade, it starts a blank 'main' next to them.
const header = ['main-thread', 'draft'];
const at = (n: number) => ['main-thread', n];
const turn = (n: number, text = 'Answer ' + n): Turn => ({ question: 'Question ' + n, selected: [], at: n, connection: 'fixture', outcome: {
  state: 'done', requests: 1, blocks: [{ text, evidence: [] }], listed: [], steps: [], read: [], usage: { input: 1, output: 1 }, missing: '', dropped: 0
} });
const turns = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => turn(from + i));
const thread = (list: Turn[], draft = '', selected: string[] = []): Thread => ({ draft, selected, edited: !!draft || selected.length > 0, turns: list });

async function both(upgraded: Thread, older: unknown) {
  const db = new IDBFactory();
  let granted = true;
  const grant = {} as Authorization;
  const host = { vaultId: () => 'synthetic', databases: () => db, saveLocal() {} } as unknown as BotHost;
  const open = () => new Threads(host, () => granted ? grant : null);
  const put = (key: IDBValidKey, value: unknown) => withStore(host, 'readwrite', store => { store.put(value, key); });
  const rows = async () => {
    let keys!: IDBRequest<IDBValidKey[]>;
    let all!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { keys = store.getAllKeys(); all = store.getAll(); });
    return new Map(keys.result.map((key, i) => [JSON.stringify(key), all.result[i]]));
  };
  const everything = async (q = open()) => {
    const shown = await q.load('main');
    while (q.hasEarlier(shown)) await q.earlier(shown);
    return { ...shown, failed: q.failed };
  };
  await put('main', upgraded);
  await open().load('main');
  await put('main', older);
  return { db, host, open, put, rows, everything, revoke() { granted = false; } };
}

test('a conversation continued in an older build joins the upgraded one in order, and works again', async () => {
  const f = await both(thread(turns(0, 43)), thread(turns(43, 46)));
  const q = f.open();
  const shown = await q.load('main');
  assert.equal(q.failed, false);
  assert.deepEqual(shown.turns, turns(26, 46));
  assert.deepEqual((await f.everything()).turns, turns(0, 46));
  const saved = await f.rows();
  assert.equal(saved.has('"main"'), false);
  assert.equal(saved.size, 47);
  assert.equal(await q.sameMain(shown), true, 'a question may be sent');
  shown.turns.push(turn(46));
  q.save('main');
  q.draft('main', 'next');
  await q.flush();
  assert.equal(q.failed, false);
  const later = await f.everything();
  assert.deepEqual([later.turns, later.draft], [turns(0, 47), 'next']);
});

test('joining only adds the new turns and never rewrites the saved ones', async t => {
  const f = await both(thread(turns(0, 30)), thread(turns(30, 32)));
  const written: IDBValidKey[] = [];
  for (const op of ['put', 'add'] as const) {
    const before = IDBObjectStore.prototype[op];
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, value: unknown, key: IDBValidKey) {
      written.push(key);
      return before.call(this, value, key);
    });
  }
  await f.open().load('main');
  assert.deepEqual(written, [header, at(30), at(31)]);
});

for (const [name, upgraded, older, expected] of [
  ['an empty older record', thread(turns(0, 3), 'Kept', ['A.md']), thread([]), thread(turns(0, 3), 'Kept', ['A.md'])],
  ['an empty upgraded record', thread([]), thread(turns(0, 3), 'Kept', ['A.md']), thread(turns(0, 3), 'Kept', ['A.md'])],
  ['two empty records', thread([]), thread([]), thread([])],
  ['two different drafts', thread(turns(0, 1), 'First', ['A.md', 'B.md']), thread(turns(1, 2), 'Second', ['B.md', 'C.md']),
    thread(turns(0, 2), 'First\n\nSecond', ['A.md', 'B.md', 'C.md'])],
  ['the same draft', thread([], 'Same', ['A.md']), thread([], 'Same', ['A.md']), thread([], 'Same', ['A.md'])],
  ['a draft continued in the older build', thread([], 'Call'), thread([], 'Call the bank'), thread([], 'Call the bank')],
  ['a draft shortened in the older build', thread([], 'Call the bank'), thread([], 'Call'), thread([], 'Call the bank')],
  ['sources without text', thread([], '', ['A.md']), thread([], 'Text'), thread([], 'Text', ['A.md'])],
  ['a full copy with one more turn', thread(turns(0, 25)), thread(turns(0, 26)), thread(turns(0, 26))],
  ['turns that interleave', thread([turn(1), turn(4)]), thread([turn(2), turn(3), turn(5)]), thread(turns(1, 6))],
  ['a clock that ran backwards', thread([turn(9), turn(1)]), thread([turn(10)]), thread([turn(9), turn(1), turn(10)])],
  ['two different answers to one question', thread([turn(1, 'One')]), thread([turn(1, 'Two')]), thread([turn(1, 'One'), turn(1, 'Two')])],
  ['two questions from the same moment', thread([turn(1)]), thread([{ ...turn(1), question: 'Other' }]), thread([turn(1), { ...turn(1), question: 'Other' }])]
] as [string, Thread, Thread, Thread][]) {
  test('both records are kept with ' + name, async () => {
    const f = await both(upgraded, older);
    assert.deepEqual(await f.everything(), { ...expected, failed: false });
    assert.deepEqual(await f.everything(), { ...expected, failed: false }, 'a second opening changes nothing');
    assert.equal((await f.rows()).size, expected.turns.length + 1);
  });
}

test('the finished copy of a question wins over the one that was still running, in either record', async () => {
  const running = { ...turn(1), outcome: undefined, progress: { step: 1, sent: [] } } as unknown as Turn;
  const further = { ...running, progress: { step: 3, sent: [] } } as unknown as Turn;
  for (const [a, b] of [[running, turn(1)], [turn(1), running]] as const) {
    const f = await both(thread([turn(0), a, turn(2)]), thread([b]));
    assert.deepEqual((await f.everything()).turns, turns(0, 3));
  }
  for (const pair of [[running, further], [further, running]] as const) {
    const f = await both(thread([pair[0]]), thread([pair[1]]));
    const { turns: [only, ...rest] } = await f.everything();
    assert.deepEqual([only?.outcome?.state, only?.outcome?.requests, rest.length], ['stopped', 3, 0]);
  }
});

test('a question the older build left unanswered returns to the composer unless the draft was edited', async () => {
  const stopped = { ...turn(5), outcome: undefined, selected: ['A.md'] } as unknown as Turn;
  const f = await both({ ...thread(turns(0, 2)), edited: true }, { ...thread([stopped]), edited: false });
  const shown = await f.everything();
  assert.deepEqual([shown.draft, shown.selected, shown.turns.length], ['Question 5', ['A.md'], 3]);
  const edited = await both({ ...thread(turns(0, 2)), edited: false }, { ...thread([stopped]), edited: true });
  assert.equal((await edited.everything()).draft, '');
  const typed = await both(thread(turns(0, 2), 'Typed'), { ...thread([stopped]), edited: false });
  const kept = await typed.everything();
  assert.deepEqual([kept.draft, kept.edited], ['Typed', true]);
});

for (const step of ['put', 'add', 'delete'] as const) {
  test('an interruption at ' + step + ' keeps both records whole, and the next opening joins them once', async t => {
    const f = await both(thread(turns(0, 22), 'First'), thread(turns(22, 25), 'Second'));
    const before = await f.rows();
    const original = IDBObjectStore.prototype[step] as (...args: unknown[]) => IDBRequest;
    t.mock.method(IDBObjectStore.prototype, step, function(this: IDBObjectStore, ...args: unknown[]) {
      const request = original.apply(this, args);
      this.transaction.abort();
      return request;
    });
    const stopped = f.open();
    await stopped.load('main');
    assert.equal(stopped.failedFor('main'), true);
    t.mock.restoreAll();
    assert.deepEqual(await f.rows(), before);
    const again = await stopped.load('main');
    assert.deepEqual([again.turns, again.draft, stopped.failed], [turns(5, 25), 'First\n\nSecond', false]);
    assert.deepEqual((await f.everything()).turns, turns(0, 25));
  });
}

test('access that ends while the records are read changes neither of them', async t => {
  const f = await both(thread(turns(0, 5)), thread(turns(5, 7)));
  const before = await f.rows();
  const get = IDBObjectStore.prototype.get;
  t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey) {
    if (Array.isArray(key) && key[1] === 4) f.revoke();
    return get.call(this, key);
  });
  await f.open().load('main');
  t.mock.restoreAll();
  assert.deepEqual(await f.rows(), before);
});

test('two windows opening together join the records once and then follow the usual conflict rule', async () => {
  const f = await both(thread(turns(0, 5), 'First'), thread(turns(5, 8), 'Second'));
  const [one, two] = [f.open(), f.open()];
  const [a, b] = await Promise.all([one.load('main'), two.load('main')]);
  assert.deepEqual(a, b);
  assert.deepEqual([a.turns, a.draft], [turns(0, 8), 'First\n\nSecond']);
  one.draft('main', 'From one');
  await one.flush();
  two.draft('main', 'From two');
  await two.flush();
  assert.deepEqual([one.failed, two.mainConflict, b.draft], [false, true, 'From two']);
  assert.equal((await f.everything()).draft, 'From one');
});

test('text typed after a failed first read is newer than both drafts, and all turns stay', async () => {
  const f = await both(thread(turns(0, 25), 'First'), thread(turns(25, 27), 'Second'));
  f.host.databases = () => undefined;
  const q = f.open();
  const shown = await q.load('main');
  q.draft('main', 'Newest');
  await q.flush();
  assert.equal(q.failed, true);
  f.host.databases = () => f.db;
  await q.flush();
  assert.deepEqual([q.failed, shown.draft], [false, 'Newest']);
  const later = await f.everything();
  assert.deepEqual([later.turns, later.draft], [turns(0, 27), 'Newest']);
});

test('clearing everything after the records were joined removes all of it', async () => {
  const f = await both(thread(turns(0, 25), 'First'), thread(turns(25, 27), 'Second'));
  await f.put('chat/other', thread(turns(0, 1)));
  const q = f.open();
  await q.load('main');
  const clear = q.reviewClear(() => true);
  assert.equal(await clear(false), true);
  assert.equal(await clear(true), true);
  assert.deepEqual([...(await f.rows()).keys()], ['"chat/other"']);
});

test('a damaged record is never joined, dropped or overwritten', async () => {
  for (const damage of ['older', 'row', 'header']) {
    const f = await both(thread(turns(0, 25)), damage === 'older' ? { draft: 'x', selected: [] } : thread(turns(25, 27)));
    if (damage === 'row') await f.put(at(2), null);
    if (damage === 'header') await f.put(header, { draft: '', selected: [], count: -1, revision: 'r' });
    const before = await f.rows();
    const q = f.open();
    await q.load('main');
    q.draft('main', 'Local');
    await q.flush();
    assert.equal(q.failed, true);
    assert.deepEqual(await f.rows(), before);
  }
});
