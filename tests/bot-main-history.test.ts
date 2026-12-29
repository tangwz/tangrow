import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { BotHost } from '../src/bot/host';
import { clear, type Authorization } from '../src/bot/store';
import { withStore } from '../src/bot/storage/database';
import { Threads, type Thread, type Turn } from '../src/bot/threads';

const header = ['main-thread', 'draft'];
const at = (n: number) => ['main-thread', n];
function turn(i: number): Turn {
  return { question: 'Question ' + i, selected: ['source-' + i], at: i, connection: 'fixture', outcome: {
    state: 'done', requests: 1, blocks: [{ text: 'Answer ' + i + ' …'.repeat(512), evidence: [] }],
    listed: [], steps: [], read: [], usage: { input: 10, output: 10 }, missing: '', dropped: 0
  } };
}
function history(n: number): Thread {
  return { draft: 'Unsent', selected: ['Note.md'], edited: true, turns: Array.from({ length: n }, (_, i) => turn(i)) };
}
async function fixture(previous?: Thread) {
  const db = new IDBFactory();
  let grant: Authorization | null = {} as Authorization;
  const host = { vaultId: () => 'synthetic', databases: () => db, saveLocal() {} } as unknown as BotHost;
  const open = () => new Threads(host, expected => !expected || expected === grant ? grant : null);
  const put = (key: IDBValidKey, value: unknown) => withStore(host, 'readwrite', store => { store.put(value, key); });
  const rows = async () => {
    let keys!: IDBRequest<IDBValidKey[]>;
    let all!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { keys = store.getAllKeys(); all = store.getAll(); });
    const records = new Map(keys.result.map((key, i) => [JSON.stringify(key), all.result[i]]));
    return { size: keys.result.length, get: (key: IDBValidKey) => records.get(JSON.stringify(key)) };
  };
  if (previous) await put('main', previous);
  return { open, put, rows, revoke() { grant = null; }, host, db };
}

test('legacy migration aborts atomically, restarts once, reads and reveals the earlier turns in order', async t => {
  const previous = history(43);
  const { open, rows } = await fixture(previous);
  const remove = IDBObjectStore.prototype.delete;
  t.mock.method(IDBObjectStore.prototype, 'delete', function(this: IDBObjectStore, key: IDBValidKey) {
    const req = remove.call(this, key);
    if (key === 'main') this.transaction.abort();
    return req;
  });
  const stopped = open();
  await stopped.load('main');
  assert.equal(stopped.failedFor('main'), true);
  assert.deepEqual((await rows()).get('main'), previous);
  assert.equal((await rows()).size, 1);
  t.mock.restoreAll();
  const [first, second] = [open(), open()];
  const [one, two] = await Promise.all([first.load('main'), second.load('main')]);
  assert.deepEqual(one, { ...previous, turns: previous.turns.slice(-20) });
  assert.deepEqual(two, one);
  const migrated = await rows();
  assert.equal(migrated.size, 44);
  assert.equal(migrated.get('main'), undefined);
  assert.ok(first.hasEarlier(one));
  assert.equal(await first.earlier(one, item => item.question === 'Question 0'), true);
  assert.equal(one.turns.length, 20, 'looking up a prior preference does not expand the view');
  assert.equal(await first.earlier(one), true);
  assert.equal(one.turns.length, 40);
  assert.equal(await first.earlier(one), true);
  assert.deepEqual(one, previous);
  assert.equal(first.hasEarlier(one), false);
  assert.equal(await first.earlier(one), false);
  assert.deepEqual((await rows()).get(header), migrated.get(header));
});

for (const length of [0, 400]) {
  test('draft edits never read or write a turn with ' + length + ' previous turns, appending updates only the last position', async t => {
    const { open, rows } = await fixture(history(length));
    const migrated = await open().load('main');
    const get = IDBObjectStore.prototype.get;
    const reads: IDBValidKey[] = [], writes: IDBValidKey[] = [];
    const bytes: number[] = [];
    t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, key: IDBValidKey) {
      reads.push(key);
      return get.call(this, key);
    });
    for (const op of ['put', 'add'] as const) {
      const before = IDBObjectStore.prototype[op];
      t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, value: unknown, key: IDBValidKey) {
        writes.push(key);
        bytes.push(Buffer.byteLength(JSON.stringify(value)));
        return before.call(this, value, key);
      });
    }
    const q = open();
    const thread = await q.load('main');
    assert.deepEqual(thread, migrated);
    assert.equal(reads.length, 2 + Math.min(length, 20));
    reads.length = 0;
    for (let i = 0; i < 3; i++) {
      q.draft('main', 'edit ' + i);
      await q.flush();
    }
    assert.deepEqual(reads, ['main', header, 'main', header, 'main', header]);
    assert.deepEqual(writes, [header, header, header]);
    assert.ok(bytes.every(size => size <= 128));
    writes.length = 0;
    thread.turns.push(turn(length));
    q.save('main');
    await q.flush();
    thread.turns.at(-1)!.question = 'completed';
    q.save('main');
    await q.flush();
    assert.deepEqual(writes, [header, at(length), header, at(length)]);
    assert.equal(thread.turns.length, Math.min(20, length + 1));
    assert.equal((await rows()).size, length + 2);
    if (length) assert.deepEqual((await rows()).get(at(0)), turn(0));
    assert.deepEqual((await rows()).get(at(length)), { ...turn(length), question: 'completed' });
    assert.equal((await open().load('main')).draft, 'edit 2');
  });
}

test('failed initial read with a newer draft and appended turn keeps both and does not wipe previous pages', async () => {
  const previous = history(55);
  const { open, host, rows } = await fixture(previous);
  const q = open();
  const normal = host.databases;
  host.databases = () => undefined;
  const thread = await q.load('main');
  thread.turns.push(turn(55));
  q.save('main');
  q.draft('main', 'new text');
  await q.flush();
  assert.equal(q.failed, true);
  host.databases = normal;
  await q.flush();
  assert.equal(q.failed, false);
  assert.equal((await rows()).size, 57);
  while (q.hasEarlier(thread)) await q.earlier(thread);
  assert.deepEqual(thread.turns, previous.turns.concat(turn(55)));
  assert.equal(thread.draft, 'new text');
});

test('a missing latest row or conflicting legacy write cannot be overwritten by a blank or new draft', async () => {
  for (const both of [false, true]) {
    const { open, put, rows } = await fixture(history(21));
    const q = open();
    // An older record next to the split one is joined on opening. One that
    // appears after that is not, and must not be overwritten either.
    await (both ? q : open()).load('main');
    if (both) await put('main', history(5));
    else await put(at(12), null);
    const prior = (await rows()).get(header);
    await q.load('main');
    q.draft('main', 'local');
    await q.flush();
    assert.equal(q.failed, true);
    assert.deepEqual((await rows()).get(header), prior);
    if (both) assert.deepEqual((await rows()).get('main'), history(5));
  }
});

test('a peer edit prevents stale paging, deletion and re-saving without silently discarding the local text', async () => {
  const { open } = await fixture(history(41));
  const [first, second] = [open(), open()];
  const old = await first.load('main');
  await second.load('main');
  const review = first.reviewClear(() => true);
  assert.equal(await review(false), true);
  second.draft('main', 'other window');
  await second.flush();
  assert.equal(await review(true), false);
  await assert.rejects(first.earlier(old));
  first.draft('main', 'local text');
  await first.flush();
  assert.equal(first.failed, true);
  assert.equal(old.draft, 'local text');
  assert.equal((await open().load('main')).draft, 'other window');
});

test('confirmed clear handles both generations and leaves companion keys and lookup retries untouched', async () => {
  for (const shape of ['old', 'new', 'both']) {
    const { open, rows, put } = await fixture(history(22));
    const q = open();
    let thread: Thread | undefined;
    if (shape !== 'old') thread = await q.load('main');
    if (shape === 'both') await put('main', history(3));
    await put('chat/independent', history(1));
    await put('retry/chat/independent', 1);
    await put(['not-main', 0], 'assignment');
    const review = q.reviewClear(() => true);
    assert.equal(await review(false), true);
    assert.equal(await review(true), true);
    assert.equal((await rows()).size, 3);
    assert.equal((await rows()).get(['not-main', 0]), 'assignment');
    assert.deepEqual((await rows()).get('chat/independent'), history(1));
    if (thread) {
      assert.deepEqual(thread, { draft: '', selected: [], edited: false, turns: [] });
      assert.equal(thread, await q.load('main'));
    }
    assert.equal((await open().load('main')).turns.length, 0);
  }
});

test('old window cannot recreate a cleared thread and a new draft starts a clean thread', async () => {
  const { open, rows } = await fixture(history(31));
  const owner = open(), stale = open();
  await stale.load('main');
  const mounted = await owner.load('main');
  assert.equal(await owner.reviewClear(() => true)(true), true);
  stale.draft('main', 'old tab');
  await stale.flush();
  assert.equal(stale.failed, true);
  assert.equal((await rows()).size, 0);
  owner.draft('main', 'new draft');
  await owner.flush();
  assert.equal(owner.failed, false);
  assert.deepEqual(await open().load('main'), mounted);
});

for (const change of ['edit', 'revocation', 'busy']) {
  test('confirmed deletion stops on ' + change + ' after reviewing', async () => {
    const { open, rows, revoke } = await fixture(history(31));
    const q = open();
    await q.load('main');
    let idle = true;
    const review = q.reviewClear(() => idle);
    assert.equal(await review(false), true);
    if (change === 'edit') q.draft('main', 'new');
    if (change === 'revocation') revoke();
    if (change === 'busy') idle = false;
    assert.equal(await review(true), false);
    await q.flush();
    assert.equal((await rows()).size, 32);
  });
}

test('removing Bot drops the entire per-vault threads store, including legacy and split records', async () => {
  const { open, host, db, put, revoke } = await fixture(history(21));
  const q = open();
  await q.load('main');
  await put('main', history(2));
  revoke();
  await clear(host, () => assert.fail('blocked'));
  assert.deepEqual(await db.databases(), []);
  q.draft('main', 'stale');
  await q.flush();
  assert.deepEqual(await db.databases(), []);
});

test('two valid generations are joined on a cold start, and a fresh explicit clear can remove both either way', async () => {
  for (const unread of [false, true]) {
    const { open, rows, put, host } = await fixture(history(33));
    await open().load('main');
    await put('main', history(2));
    const normal = host.databases;
    if (unread) host.databases = () => undefined;
    const q = open();
    await q.load('main');
    assert.equal(q.failed, unread);
    host.databases = normal;
    assert.equal((await rows()).size, unread ? 35 : 34);
    const clear = q.reviewClear(() => true);
    assert.equal(await clear(false), true);
    assert.equal(await clear(true), true);
    assert.equal((await rows()).size, 0);
    assert.equal(q.failed, false);
  }
});

test('text typed into a thread that could not be opened is not silently discarded by a clear', async () => {
  const { open, rows, put } = await fixture(history(33));
  await open().load('main');
  await put(at(20), null);
  const q = open();
  await q.load('main');
  q.draft('main', 'must not silently discard this');
  await q.flush();
  const clear = q.reviewClear(() => true);
  assert.equal(await clear(false), false);
  assert.equal(await clear(true), false);
  assert.equal((await rows()).size, 34);
  assert.equal(q.failed, true);
});

test('a failed clear commit preserves the disk record, mounted draft and retry option', async t => {
  const { open, rows } = await fixture(history(12));
  const q = open();
  const mounted = await q.load('main');
  const review = q.reviewClear(() => true);
  assert.equal(await review(false), true);
  const remove = IDBObjectStore.prototype.delete;
  t.mock.method(IDBObjectStore.prototype, 'delete', function(this: IDBObjectStore, key: IDBValidKey) {
    const req = remove.call(this, key);
    if (key === 'main') this.transaction.abort();
    return req;
  });
  assert.equal(await review(true), false);
  assert.deepEqual(mounted, history(12));
  assert.equal((await rows()).size, 13);
  t.mock.restoreAll();
  assert.equal(await q.reviewClear(() => true)(true), true);
  assert.equal((await rows()).size, 0);
});

test('an edit after the clear transaction starts committing survives in its own fresh draft', async t => {
  const { open, rows } = await fixture(history(6));
  const q = open();
  await q.load('main');
  const review = q.reviewClear(() => true);
  assert.equal(await review(false), true);
  const remove = IDBObjectStore.prototype.delete;
  t.mock.method(IDBObjectStore.prototype, 'delete', function(this: IDBObjectStore, key: IDBValidKey) {
    const req = remove.call(this, key);
    if (key === 'main') req.onsuccess = () => q.draft('main', 'new during commit', []);
    return req;
  });
  assert.equal(await review(true), true);
  await q.flush();
  assert.equal((await rows()).size, 1);
  assert.deepEqual(await open().load('main'), { turns: [], draft: 'new during commit', selected: [], edited: true });
});
