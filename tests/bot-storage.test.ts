import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBDatabase, IDBFactory } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import type { BotHost } from '../src/bot/host';
import { withStore } from '../src/bot/storage/database';

// The one way into the Bot database. Every record of every Bot module passes through it.
function fixture() {
  const db = new IDBFactory();
  const host = { vaultId: () => 'vault-a', databases: () => db } as unknown as BotHost;
  const read = async (key: IDBValidKey) => {
    let request!: IDBRequest;
    await withStore(host, 'readonly', store => { request = store.get(key); });
    return request.result as unknown;
  };
  return { db, host, read };
}

test('the first use creates one database per vault with the known name, version and store', async () => {
  const { db, host, read } = fixture();
  assert.equal(await withStore(host, 'readwrite', store => { store.put('one', 'key'); }), undefined);
  host.vaultId = () => 'vault-b';
  assert.equal(await read('key'), undefined);
  assert.deepEqual((await db.databases()).map(item => [item.name, item.version]).sort(), [['tangrow:bot:v1:vault-a', 1], ['tangrow:bot:v1:vault-b', 1]]);
  const opened = await new Promise<{ objectStoreNames: Iterable<string> }>((resolve, reject) => {
    const request = db.open('tangrow:bot:v1:vault-a');
    request.onsuccess = () => resolve(request.result as unknown as { objectStoreNames: Iterable<string> });
    request.onerror = reject;
  });
  assert.deepEqual([...opened.objectStoreNames], ['threads']);
  host.vaultId = () => 'vault-a';
  assert.equal(await read('key'), 'one');
});

test('records written before this version are read as they are', async () => {
  const { db, read } = fixture();
  await new Promise<void>((resolve, reject) => {
    const request = db.open('tangrow:bot:v1:vault-a', 1);
    request.onerror = reject;
    request.onupgradeneeded = () => { request.result.createObjectStore('threads'); };
    request.onsuccess = () => {
      const tx = request.result.transaction('threads', 'readwrite');
      tx.objectStore('threads').put({ draft: 'old', selected: [], turns: [] }, 'main');
      tx.oncomplete = () => { request.result.close(); resolve(); };
    };
  });
  assert.deepEqual(await read('main'), { draft: 'old', selected: [], turns: [] });
});

test('it resolves only after the commit, and a later request in the same transaction is part of it', async () => {
  const { host, read } = fixture();
  let committed = false;
  await withStore(host, 'readwrite', store => {
    store.put(1, 'a').onsuccess = () => { store.put(2, 'b'); };
    store.transaction.addEventListener('complete', () => { committed = true; });
  });
  assert.equal(committed, true);
  assert.deepEqual([await read('a'), await read('b')], [1, 2]);
});

test('mode and durability reach the transaction', async t => {
  const { host } = fixture();
  await withStore(host, 'readonly', () => {});
  const seen: unknown[] = [];
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    seen.push(args.slice(1));
    return transaction.apply(this, args);
  });
  await withStore(host, 'readonly', () => {});
  await withStore(host, 'readwrite', () => {}, 'strict');
  assert.deepEqual(seen, [['readonly', { durability: 'default' }], ['readwrite', { durability: 'strict' }]]);
  await assert.rejects(withStore(host, 'readonly', store => { store.put(1, 'key'); }), { name: 'ReadOnlyError' });
});

test('a callback that throws, an abort and a failed request all reject and leave nothing behind', async () => {
  const { host, read } = fixture();
  await assert.rejects(withStore(host, 'readwrite', store => { store.put(1, 'thrown'); throw new Error('stop'); }), /^Error: stop$/);
  await assert.rejects(withStore(host, 'readwrite', store => { store.put(1, 'aborted').onsuccess = () => store.transaction.abort(); }));
  await withStore(host, 'readwrite', store => { store.put(1, 'taken'); });
  await assert.rejects(withStore(host, 'readwrite', store => { store.put(1, 'before'); store.add(2, 'taken'); }), { name: 'ConstraintError' });
  assert.deepEqual([await read('thrown'), await read('aborted'), await read('before'), await read('taken')], [undefined, undefined, undefined, 1]);
});

test('no storage, a storage that throws and an open that fails reject without running the callback', async () => {
  const { host } = fixture();
  const run = () => assert.fail('must not run');
  host.databases = () => undefined;
  await assert.rejects(withStore(host, 'readwrite', run), error => error === undefined);
  host.databases = () => { throw new Error('blocked'); };
  await assert.rejects(withStore(host, 'readwrite', run), /blocked/);
  const newer = new IDBFactory();
  await new Promise<void>((resolve, reject) => {
    const request = newer.open('tangrow:bot:v1:vault-a', 2);
    request.onerror = reject;
    request.onsuccess = () => { request.result.close(); resolve(); };
  });
  host.databases = () => newer;
  await assert.rejects(withStore(host, 'readwrite', run), { name: 'VersionError' });
});

test('access is checked before opening, before creating the database and before the callback', async () => {
  for (const [allowed, exists] of [[0, false], [1, false], [1, true], [2, false]] as const) {
    const { db, host, read } = fixture();
    if (exists) await withStore(host, 'readwrite', store => { store.put(1, 'key'); });
    let checks = 0;
    let ran = false;
    await assert.rejects(withStore(host, 'readwrite', store => { ran = true; store.put(2, 'key'); }, undefined, () => checks++ < allowed),
      allowed === 1 && !exists ? { name: 'AbortError' } : AccessChanged);
    assert.equal(ran, false);
    assert.equal(checks, allowed + 1);
    if (allowed < 2 && !exists) assert.deepEqual(await db.databases(), [], 'a removed Bot does not come back as an empty database');
    if (exists) assert.equal(await read('key'), 1);
  }
  const { host, read } = fixture();
  await withStore(host, 'readwrite', store => { store.put(3, 'key'); }, undefined, () => true);
  assert.equal(await read('key'), 3);
});

test('the vault is read once, so a switch while opening cannot move the records', async () => {
  const { db, host } = fixture();
  let reads = 0;
  host.vaultId = () => reads++ ? 'vault-b' : 'vault-a';
  await withStore(host, 'readwrite', store => { store.put(1, 'key'); });
  assert.equal(reads, 1);
  assert.deepEqual((await db.databases()).map(item => item.name), ['tangrow:bot:v1:vault-a']);
});

test('the connection is closed after every outcome, so removing Bot is never blocked', async t => {
  const { db, host } = fixture();
  let open = 0;
  const transaction = IDBDatabase.prototype.transaction, close = IDBDatabase.prototype.close;
  t.mock.method(IDBDatabase.prototype, 'close', function(this: IDBDatabase) { open--; return close.call(this); });
  const factory = db.open.bind(db);
  t.mock.method(db, 'open', (...args: Parameters<typeof factory>) => {
    const request = factory(...args);
    request.addEventListener('success', () => { open++; });
    return request;
  });
  await withStore(host, 'readwrite', () => {});
  await assert.rejects(withStore(host, 'readwrite', () => { throw new Error('stop'); }));
  let checks = 0;
  await assert.rejects(withStore(host, 'readwrite', () => {}, undefined, () => checks++ < 1));
  await assert.rejects(withStore(host, 'readwrite', store => { store.transaction.abort(); }));
  const failing = t.mock.method(IDBDatabase.prototype, 'transaction', () => { throw new Error('no transaction'); });
  await assert.rejects(withStore(host, 'readwrite', () => {}), /no transaction/);
  failing.mock.restore();
  assert.equal(open, 0);
  assert.equal(IDBDatabase.prototype.transaction, transaction);
  await new Promise<void>((resolve, reject) => {
    const request = db.deleteDatabase('tangrow:bot:v1:vault-a');
    request.onblocked = () => reject(new Error('blocked'));
    request.onsuccess = () => resolve();
    request.onerror = reject;
  });
  assert.deepEqual(await db.databases(), []);
});

test('two windows write one after the other and neither loses the other record', async () => {
  const { host, read } = fixture();
  const add = (name: string) => withStore(host, 'readwrite', store => {
    const get = store.get('list');
    get.onsuccess = () => { store.put([...(get.result as string[] | undefined ?? []), name], 'list'); };
  });
  await Promise.all([add('one'), add('two'), add('three')]);
  assert.deepEqual(await read('list'), ['one', 'two', 'three']);
});
