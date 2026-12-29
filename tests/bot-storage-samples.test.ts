import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import type { Brief } from '../src/bot/brief';
import type { Delegate } from '../src/bot/delegate';
import { drafts, markOpened, persist, type Draft } from '../src/bot/drafts';
import { facts, headingGuard } from '../src/bot/facts';
import type { BotHost } from '../src/bot/host';
import { journal } from '../src/bot/journal-log';
import { schedule } from '../src/bot/scheduler';
import { Splits, type Group } from '../src/bot/split';
import { withStore } from '../src/bot/storage/database';
import type { Authorization } from '../src/bot/store';
import { Threads, type Thread } from '../src/bot/threads';
import type { JournalEvent } from '../src/engine/journal';
import { memoryContent, projectHeadingEdit } from '../src/engine/memory-patch';

Object.assign(globalThis, { IDBKeyRange });

// Records exactly as Bot wrote them on 2026-12-29 (main at 9e178ae), from a scripted run on made-up notes.
// People have records like these on their devices. Do not regenerate the file to make a test pass:
// a new format needs its own sample next to these, and these must stay readable.
// A property that was undefined is missing here, because JSON has no such value.
type Row = [IDBValidKey, unknown];
const samples = JSON.parse(readFileSync('tests/fixtures/bot-records.json', 'utf8')) as Record<string, Row[]>;
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const value = <T>(name: string) => structuredClone(samples[name]![0]![1]) as T;

async function open(rows: Row[]) {
  const db = new IDBFactory();
  const host = {
    vaultId: () => 'synthetic', databases: () => db, today: () => '2026-12-26', loadLocal: () => undefined, saveLocal() {},
    index: () => ({ ready: true, projects: [], notes: [], tasks: [], exclusions: {}, laterTag: 'later', original: () => undefined })
  } as unknown as BotHost;
  await withStore(host, 'readwrite', store => { for (const [key, row] of rows) store.put(row, key); });
  const all = async () => {
    let keys!: IDBRequest<IDBValidKey[]>;
    let values!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { keys = store.getAllKeys(); values = store.getAll(); });
    return keys.result.map((key, i) => [key, values.result[i]] as Row);
  };
  return { host, all };
}

/** Names the operations that reach the database from now on. */
function operations(t: TestContext) {
  const seen: string[] = [];
  for (const op of ['get', 'getAllKeys', 'put', 'delete'] as const) {
    const before = IDBObjectStore.prototype[op] as (this: IDBObjectStore, ...args: unknown[]) => unknown;
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, ...args: unknown[]) {
      seen.push(op);
      return before.apply(this, args);
    });
  }
  return seen;
}

/** Runs `change` while the database is being opened for the nth time from now on. */
function whileOpening(host: BotHost, nth: number, change: () => void) {
  const db = host.databases();
  let count = 0;
  host.databases = () => { if (++count === nth) change(); return db; };
}

test('the main conversation, a chat lookup and its retry marker are read as they were saved', async () => {
  const rows = samples.threads!;
  const { host, all } = await open(rows);
  const q = new Threads(host, () => ({}) as Authorization);
  const main = await q.load('main');
  assert.equal(q.failed, false);
  assert.deepEqual(main.turns.map(turn => turn.question), ['What is left for the reading club?', '下周先做哪一件？']);
  assert.deepEqual(main.turns[0], rows[2]![1]);
  assert.equal(main.turns[1]!.outcome?.state, 'stopped', 'a question interrupted by a restart');
  assert.deepEqual([main.draft, main.selected, main.edited], ['还有一句没发出去', ['Work/Topic.md'], true]);
  const chat = await q.load('chat/reading-club');
  assert.deepEqual(chat, rows[0]![1]);
  assert.deepEqual(await q.retryChats(), [{ id: 'reading-club', at: 1798272120000 }]);
  assert.deepEqual([...await q.searchQuestions(['reading-club'])], [['reading-club', 'Find the meeting notes']]);
  assert.deepEqual(await all(), rows, 'reading rewrites nothing');

  q.draft('main', 'Later', []);
  await q.flush();
  const saved = await all();
  assert.deepEqual(saved.slice(0, 4), rows.slice(0, 4), 'a new draft leaves the saved turns alone');
  const { revision, ...header } = saved[4]![1] as Record<string, unknown>;
  assert.deepEqual(header, { draft: 'Later', selected: [], edited: true, count: 2 });
  assert.notEqual(revision, (rows[4]![1] as { revision: string }).revision);
  await q.forget('reading-club');
  assert.deepEqual((await all()).map(([key]) => key), rows.slice(2).map(([key]) => key));
  assert.equal(await q.reviewClear(() => true)(true), true);
  assert.deepEqual(await all(), []);
});

test('the main conversation from before it was split into records opens and is upgraded', async () => {
  const [, , first, second, header] = samples.threads!;
  const { draft, selected, edited } = header![1] as Thread;
  const { host, all } = await open([['main', { draft, selected, edited, turns: [first![1], second![1]] }]]);
  const q = new Threads(host, () => ({}) as Authorization);
  assert.equal((await q.load('main')).draft, '还有一句没发出去');
  assert.equal(q.failed, false);
  const saved = await all();
  assert.deepEqual(saved.slice(0, 2), [first, second]);
  assert.deepEqual({ ...saved[2]![1] as object, revision: '' }, { ...header![1] as object, revision: '' });
  assert.equal(saved.length, 3);
});

test('returned and filed drafts are read as they were saved, also in the older list form', async () => {
  for (const name of ['returned', 'filed']) {
    const rows = samples[name]!;
    const { host, all } = await open(rows);
    assert.deepEqual(await drafts(host), rows[0]![1]);
    assert.deepEqual(await all(), rows);
  }
  const { items } = value<{ items: Draft[] }>('returned');
  const older = await open([[['assignment', 'drafts'], items]]);
  assert.deepEqual(await drafts(older.host), { version: '', items });
  items[0]!.state = 'working';
  assert.equal((await drafts((await open([[['assignment', 'drafts'], items]])).host)).items[0]!.state, 'decision');
  await assert.rejects(drafts((await open([[['assignment', 'drafts'], { items }]])).host));
});

test('a saved draft keeps its form, and a mark or a stale writer changes only what it should', async () => {
  const { host, all } = await open(samples.returned!);
  const { version, items } = await drafts(host);
  const item = items[0]!;
  item.opened = undefined;
  const next = await persist(host, version, items, () => true);
  assert.deepEqual(plain(await all()), [[['assignment', 'drafts'], { version: next, items: plain(value<{ items: Draft[] }>('returned').items) }]],
    'an opened draft stays opened');
  const before = await all();
  await assert.rejects(persist(host, version, [], () => true), /Drafts changed/);
  await assert.rejects(persist(host, next, [], () => false), /Drafts changed/);
  assert.deepEqual(await all(), before);
  item.opened = undefined;
  item.returnedAt!++;
  const revised = await persist(host, next, items, () => true);
  assert.equal(await markOpened(host, value<{ items: Draft[] }>('returned').items[0]!, () => true), false);
  assert.equal(await markOpened(host, item, () => false), false);
  assert.equal(await markOpened(host, item, () => true), true);
  const after = await drafts(host);
  assert.deepEqual([after.version, after.items[0]!.opened], [revised, true]);
});

test('drafts and the log entries saved with them are committed together or not at all', async t => {
  const pending = samples.journal![0]![1] as JournalEvent;
  const { host, all } = await open(samples.returned!);
  host.memory = { path: (day: string) => 'Support/Bot log/' + day + '.md' } as NonNullable<BotHost['memory']>;
  let token = pending.grant;
  const log = journal(host, () => token).capture()!;
  const { version, items } = await drafts(host);
  const before = await all();
  await assert.rejects(persist(host, version, items, () => true, store => {
    log.stage(store, 'collected');
    log.retry(store, pending);
    throw new Error('disk');
  }));
  assert.deepEqual(await all(), before);

  const seen: unknown[] = [];
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    seen.push(args.slice(1));
    return transaction.apply(this, args);
  });
  const next = await persist(host, version, items, () => true, store => {
    log.stage(store, 'collected');
    log.retry(store, pending);
  });
  assert.deepEqual(seen, [['readwrite', { durability: 'strict' }]]);
  const saved = await all();
  assert.deepEqual(saved.map(([key]) => Array.isArray(key) ? key : String(key).slice(0, 18)),
    ['journal/2026-12-26', 'journal/2026-12-26', ['assignment', 'drafts']]);
  assert.deepEqual(saved.flatMap(([key, row]) => typeof key === 'string' ? [(row as JournalEvent).event] : []).sort(), ['collected', pending.event].sort());

  token = 'another consent';
  await persist(host, next, items, () => true, store => {
    log.stage(store, 'collected');
    log.retry(store, pending);
  });
  assert.equal((await all()).length, 3, 'a withdrawn consent adds nothing to the log');
});

test('a split task is read as it was saved and keeps its form when it is changed', async () => {
  const { host, all } = await open(samples.splits!);
  const [group] = value<Group[]>('splits');
  host.assignment = {} as NonNullable<BotHost['assignment']>;
  let grants: Authorization | null = {} as Authorization;
  const splits = new Splits(host, { tag: 'bot' } as Delegate, () => grants);
  await splits.restore();
  assert.deepEqual(splits.group(group!.parent), group);
  assert.deepEqual(await all(), samples.splits);
  await splits.dismiss(group!, false);
  const changed = { ...group!, self: true };
  assert.deepEqual(await all(), [[['task-splits', 'v1'], [changed]]]);
  // Another window saved since, so this one may not overwrite it.
  await withStore(host, 'readwrite', store => { store.put([{ ...changed, dismissed: true }], ['task-splits', 'v1']); });
  const other = await all();
  await assert.rejects(splits.dismiss(splits.group(group!.parent) as Group, true));
  assert.deepEqual(await all(), other);
  grants = null;
  await assert.rejects(splits.dismiss(changed, true));
  assert.deepEqual(await all(), other);
});

test('memory facts are read as they were saved, and both an undo and a settled habit keep their form', async () => {
  const { host, all } = await open(samples.facts!);
  const sample = value<{ pending: { consent: string; source: { id: string; day: string } }[]; days: object; proof: {
    path: string; version: string; revision: string; device: string; undo: string[]; positions: object[]; predecessors: Record<string, object> } }>('facts');
  const { proof, pending: [waiting] } = sample;
  let version = proof.version;
  host.memory = { path: () => proof.path, device: () => proof.device, fileVersion: () => version } as unknown as NonNullable<BotHost['memory']>;
  const memory = facts(host, () => waiting!.consent, () => 'read', () => undefined);
  const [latest, first] = proof.undo;
  assert.equal(await memory.undoGuard(proof.path, first!, proof.revision), undefined);
  assert.equal(await memory.undoGuard(proof.path, latest!, 'r:other'), undefined);
  const guard = await memory.undoGuard(proof.path, latest!, proof.revision);
  assert.ok(guard);
  assert.ok(guard.valid());
  assert.deepEqual(await all(), samples.facts);
  version = '3';
  await guard.committed('r:before', '2');
  assert.deepEqual(await all(), samples.facts, 'a file that changed again is not recorded');
  await guard.committed('r:before', '3');
  const undone = { ...sample, proof: { ...proof, revision: 'r:before', version: '3', undo: [first],
    positions: [proof.predecessors[latest!]], predecessors: {} } };
  assert.deepEqual(await all(), [[['memory', 'facts-v1'], undone]]);

  const { source } = waiting!;
  await memory.settle({ day: host.today(), consent: waiting!.consent,
    factBatch: { day: source.day, ids: [source.id], epoch: schedule(host).epoch } } as Brief);
  assert.deepEqual(await all(), [[['memory', 'facts-v1'], { ...undone, pending: [] }]]);
});

test('reading drafts and refusing a change write nothing', async t => {
  const { host } = await open([...samples.returned!, ...samples.facts!]);
  const { proof } = value<{ proof: { path: string; version: string; revision: string; device: string; undo: string[] } }>('facts');
  let version = proof.version;
  host.memory = { path: () => proof.path, device: () => proof.device, fileVersion: () => version } as unknown as NonNullable<BotHost['memory']>;
  const seen = operations(t);
  await drafts(host);
  await markOpened(host, value<{ items: Draft[] }>('returned').items[0]!, () => true);
  assert.deepEqual(seen, ['get', 'get']);
  const guard = await facts(host, () => undefined, () => 'read', () => undefined).undoGuard(proof.path, proof.undo[0]!, proof.revision);
  version = '3';
  whileOpening(host, 1, () => { version = '4'; });
  await guard!.committed('r:before', '3');
  assert.deepEqual(seen, ['get', 'get', 'get', 'get']);
});

test('a renamed project heading updates the saved positions, but not after the device changed', async () => {
  const note = '## Your rules\r\n- Keep it short.\r\n\r\n## About you\r\n## Project · Atlas  \r\n- Review the outline.\r\n'
    + '- use the Atlas boat for chapter two (You said · 2026-12-26)\r\n';
  const edit = projectHeadingEdit(note, 'Atlas', 'Harbor')!;
  for (const changes of [false, true]) {
    const { host, all } = await open(samples.facts!);
    const sample = value<{ proof: { path: string; version: string; device: string; positions: { digest: string }[] } }>('facts');
    let { version, device } = sample.proof;
    host.memory = { path: () => sample.proof.path, device: () => device, fileVersion: () => version,
      owned: () => [], read: async () => memoryContent(note, edit) } as unknown as NonNullable<BotHost['memory']>;
    const guard = headingGuard(host, 'read', () => true);
    version = '3';
    if (changes) {
      whileOpening(host, 1, () => { device = 'another-device'; });
      await assert.rejects(guard.committed(note, edit, '3'), AccessChanged);
      assert.deepEqual(await all(), samples.facts);
      continue;
    }
    await guard.committed(note, edit, '3');
    const [[, saved]] = await all() as [[unknown, typeof sample]];
    assert.equal(saved.proof.version, '3');
    assert.equal(saved.proof.positions.length, 1);
    assert.notEqual(saved.proof.positions[0]!.digest, sample.proof.positions[0]!.digest);
    assert.deepEqual({ ...saved, proof: undefined }, { ...sample, proof: undefined });
  }
});

test('a split list that arrives after the Bot was stopped is ignored', async () => {
  const { host } = await open(samples.splits!);
  const [group] = value<Group[]>('splits');
  host.assignment = {} as NonNullable<BotHost['assignment']>;
  const splits = new Splits(host, { tag: 'bot' } as Delegate, () => ({}) as Authorization);
  const db = host.databases();
  host.databases = () => { splits.cancel(true); return db; };
  await splits.restore();
  assert.equal(splits.group(group!.parent), undefined);
});

test('drafts, split tasks, facts and log entries are written with strict durability', async t => {
  const { host, all } = await open([...samples.returned!, ...samples.splits!, ...samples.facts!]);
  const { pending: [waiting] } = value<{ pending: { consent: string; source: { id: string; day: string } }[] }>('facts');
  const [group] = value<Group[]>('splits');
  host.assignment = {} as NonNullable<BotHost['assignment']>;
  host.memory = { path: (day?: string) => day ? 'Support/Bot log/' + day + '.md' : 'Support/Bot memory.md', log: async () => {} } as unknown as NonNullable<BotHost['memory']>;
  const seen: string[] = [];
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    seen.push(args[1] + ' ' + args[2]?.durability);
    return transaction.apply(this, args);
  });
  const steps = async (run: () => Promise<unknown>) => { seen.length = 0; await run(); return [...seen]; };
  const read = 'readonly default', write = 'readwrite strict';
  const { version, items } = await drafts(host);
  assert.deepEqual(await steps(() => drafts(host)), [write]);
  assert.deepEqual(await steps(() => persist(host, version, items, () => true)), [write]);
  assert.deepEqual(await steps(() => markOpened(host, items[0]!, () => true)), [write]);
  const splits = new Splits(host, { tag: 'bot' } as Delegate, () => ({}) as Authorization);
  assert.deepEqual(await steps(() => splits.restore()), [read]);
  assert.deepEqual(await steps(() => splits.dismiss(group!, false)), [write]);
  const memory = facts(host, () => waiting!.consent, () => 'read', () => undefined);
  const { source } = waiting!;
  assert.deepEqual(await steps(() => memory.settle({ day: host.today(), consent: waiting!.consent,
    factBatch: { day: source.day, ids: [source.id], epoch: schedule(host).epoch } } as Brief)), [read, write]);
  assert.deepEqual(await steps(() => journal(host, () => 'consent').record('brief')), [write, read, read, write]);
  assert.equal((await all()).length, 3);
});

test('withdrawing consent while the database opens stops each step of the log', async t => {
  const rows = samples.journal!;
  const { grant } = rows[0]![1] as JournalEvent;
  for (const [nth, steps] of [[1, []], [2, ['getAllKeys']], [3, ['getAllKeys', 'get']]] as const) {
    const { host, all } = await open(rows);
    let token = grant;
    host.memory = { path: (day: string) => 'Support/Bot log/' + day + '.md', log: async () => {} } as unknown as NonNullable<BotHost['memory']>;
    whileOpening(host, nth, () => { token = 'withdrawn'; });
    const seen = operations(t);
    await journal(host, () => token).flush();
    assert.deepEqual(seen, steps);
    t.mock.restoreAll();
    assert.deepEqual(await all(), rows);
  }
  const { host, all } = await open([]);
  let token = grant;
  host.memory = { path: (day: string) => 'Support/Bot log/' + day + '.md' } as NonNullable<BotHost['memory']>;
  whileOpening(host, 1, () => { token = 'withdrawn'; });
  await assert.rejects(journal(host, () => token).record('brief'), AccessChanged);
  assert.deepEqual(await all(), []);
});

test('a waiting log entry follows a moved support folder and keeps its file name', async () => {
  const row = { ...samples.journal![0]![1] as JournalEvent, path: 'Old/Bot 日志/2026-12-26.md' };
  const { host, all } = await open([]);
  host.memory = { path: (day: string) => 'New/Bot log/' + day + '.md', log: async () => { throw new Error('offline'); } } as unknown as NonNullable<BotHost['memory']>;
  await journal(host, () => row.grant).capture()!.send(row);
  assert.deepEqual((await all()).map(([, saved]) => saved), [{ ...row, path: 'New/Bot 日志/2026-12-26.md' }]);
});

test('waiting log entries are delivered once and in order, and only with the consent they were made under', async () => {
  const rows = samples.journal!;
  const { host, all } = await open(rows);
  const sent: JournalEvent[] = [];
  let fail = true;
  host.memory = { path: (day: string) => 'Support/Bot log/' + day + '.md', async log(row: JournalEvent) {
    if (fail) throw new Error('offline');
    sent.push(row);
  } } as unknown as NonNullable<BotHost['memory']>;
  await journal(host, () => 'another consent').flush();
  const log = journal(host, () => (rows[0]![1] as JournalEvent).grant);
  await log.flush();
  assert.equal(log.failure, 'write');
  assert.deepEqual(await all(), rows);
  fail = false;
  await log.flush();
  assert.equal(log.failure, undefined);
  assert.deepEqual(sent, rows.map(([, row]) => row));
  assert.deepEqual(await all(), []);
  fail = true;
  await log.record('brief');
  const [[key, row]] = await all() as [[string, JournalEvent]];
  assert.equal(key, 'journal/' + row.day + '/' + row.time + '/' + row.id);
  assert.deepEqual(Object.keys(row).sort(), Object.keys(rows[0]![1] as object).sort());
});
