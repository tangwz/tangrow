import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { BotHost, PilePort } from '../src/bot/host';
import type { Prepared } from '../src/bot/pile';
import { Piles } from '../src/bot/piles';
import { withStore } from '../src/bot/storage/database';
import { load, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';

// Records exactly as Bot wrote them on 2026-12-29 (main at 9e178ae), from a scripted run on made-up notes.
// People have records like these on their devices. Do not regenerate the file to make a test pass:
// a new format needs its own sample next to these, and these must stay readable.
type Row = [IDBValidKey, unknown];
type Name = 'reviewed' | 'archived' | 'queued';
interface Batch { id: string; attempted: string[]; prepared: Prepared[]; complete: boolean; log: { checkpoint?: string }[] }
interface Queue { items: { path: string; card: boolean; filing: boolean }[] }
const samples = JSON.parse(readFileSync('tests/fixtures/bot-pile-records.json', 'utf8')) as Record<Name, Row[]>
  & Record<'access' | 'queuedAccess', [string, unknown][]>;
const batches = (rows: Row[]) => rows.find(([key]) => String(key) === 'organizing')?.[1] as Batch[];
const queue = (rows: Row[]) => rows.find(([key]) => String(key) === 'organizing-queue')?.[1] as Queue;
const versions = (rows: Row[]) => rows.filter(([key]) => (key as string[])[0] === 'organizing-version');
const others = (rows: Row[], name: string) => rows.filter(([key]) => String(key) !== name);
const [checkpoint] = batches(samples.reviewed)[0]!.log.map(entry => entry.checkpoint);

async function open(name: Name, days = 0, rows = samples[name]) {
  const db = new IDBFactory();
  const local = new Map(structuredClone(samples[name === 'queued' ? 'queuedAccess' : 'access']));
  const state = { now: new Date(2026, 11, 26 + days, 11), quiet: false, busy: false, undoable: true, sent: 0 };
  const modified = Date.UTC(2026, 11, 25, 10);
  const fields = { tangrow_kind: 'capture' };
  const notes = ['Inbox/Idea.md', ...name === 'queued' ? ['Inbox/Later.md'] : []].map(path => ({ path, modified, fields }));
  let lock = Promise.resolve();
  let producers = Promise.resolve();
  const port: PilePort = {
    preparing(work) { const next = producers.then(work); producers = next.then(() => {}, () => {}); return next; },
    exclusive(work) { const next = lock.then(work); lock = next.then(() => {}, () => {}); return next; },
    busy: () => state.busy, exclusions: () => ({}), destinations: () => [], avoidNames: () => [], language: () => 'en',
    settings: () => ({ cardFolder: 'Cards', inboxFolder: 'Inbox', taskOverviewPath: '' }), exists: () => false, resolveLink: () => null,
    checkpoint: () => undefined, canUndo: () => state.undoable, undo: async id => ({ undone: [id], skipped: [] }),
    apply: async input => ({ changeSetId: input.checkpoint, summary: { done: input.selected, paused: [] } }),
    async prepare(job, runtime, signal) {
      const card = job.task === 'distill-cards';
      for (const path of card ? [job.source] : job.candidates) if (!await runtime.open(path)) throw new Error('Nothing to prepare');
      await runtime.request({ id: 'custom' } as never, { system: '', messages: [], schema: {}, maxTokens: 1 } as never, signal, () => {});
      const prepared = structuredClone(batches(samples.reviewed)[0]!.prepared[card ? 0 : 1]!);
      prepared.proposal.id = 'new-' + (card ? job.source : 'filing');
      return prepared;
    }
  };
  const host = {
    databases: () => db, vaultId: () => 'synthetic', today: () => dayKey(state.now.getTime()), pile: port,
    loadLocal: (key: string) => structuredClone(local.get(key)), saveLocal: (key: string, value: unknown) => { local.set(key, value); },
    automatic: { now: () => state.now, desktop: () => true, quiet: () => state.quiet, watch: () => () => {} },
    connections: () => [{ id: 'custom', recipient: 'test', model: 'fixture', label: 'test', isDefault: true }],
    index: () => ({ ready: true, laterTag: 'later', exclusions: {}, notes, tasks: [], projects: [], original: () => undefined }),
    note: (path: string) => notes.some(note => note.path === path) ? { exclusions: {}, fields } : null,
    read: async () => ({ fields, body: 'Example [[Private]]' }),
    request: async (_: unknown, __: unknown, dispatch: () => Promise<void>) => { await dispatch(); state.sent++; return { json: {}, usage: { input: 1, output: 1 } }; }
  } as unknown as BotHost;
  await withStore(host, 'readwrite', store => { for (const [key, row] of rows) store.put(row, key); });
  const all = async () => {
    let keys!: IDBRequest<IDBValidKey[]>;
    let values!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { keys = store.getAllKeys(); values = store.getAll(); });
    return keys.result.map((key, i) => [key, values.result[i]] as Row).filter(([key]) => String(key).startsWith('organizing'));
  };
  const piles = new Piles(host, () => load(host) as Authorization | null);
  const start = async () => { piles.start(); await producers; await lock; };
  return { host, state, local, notes, piles, start, all, pile: () => piles.screens[0]!.pile };
}

/** Runs `change` while the database is being opened for the nth time from now on. */
function whileOpening(host: BotHost, nth: number, change: () => void) {
  const db = host.databases();
  let count = 0;
  host.databases = () => { if (++count === nth) change(); return db; };
}

/** Refuses the first request after its reservation was saved. Returns what was stored at that moment. */
function refuseLate(f: Awaited<ReturnType<typeof open>>, then = () => {}) {
  const seen: { staged?: Row[] } = {};
  const read = f.host.read;
  f.host.request = async (_, __, dispatch) => {
    f.host.read = async path => {
      if (!seen.staged) { seen.staged = await f.all(); f.state.quiet = true; then(); }
      return read(path);
    };
    await dispatch();
    return assert.fail('must be refused');
  };
  return seen;
}

/** Lists each transaction on these records: its mode, its durability, and what it did in which order. */
function transactions(t: TestContext) {
  const seen = new Map<IDBTransaction, string[]>();
  for (const name of ['get', 'getKey', 'put', 'delete'] as const) {
    const original = IDBObjectStore.prototype[name] as (...args: unknown[]) => unknown;
    t.mock.method(IDBObjectStore.prototype, name, function(this: IDBObjectStore, ...args: unknown[]) {
      const [kind] = [args[name === 'put' ? 1 : 0]].flat();
      if (String(kind).startsWith('organizing')) {
        const tx = this.transaction;
        if (!seen.has(tx)) seen.set(tx, [tx.mode, tx.durability]);
        seen.get(tx)!.push(name + ' ' + kind);
      }
      return original.apply(this, args);
    } as never);
  }
  return async (run: () => Promise<unknown>) => {
    seen.clear();
    await run();
    return [...seen.values()].map(row => row.join(', '));
  };
}

test('a half-reviewed batch opens where it was left, and opening it rewrites nothing', async () => {
  const f = await open('reviewed');
  await f.start();
  assert.equal(f.pile().position, 3);
  assert.deepEqual(f.pile().receipts.map(r => [r.id, r.state]), [[checkpoint, 'applied']]);
  assert.equal(f.state.sent, 0);
  assert.deepEqual(await f.all(), samples.reviewed);
});

test('a decision, a skip and an undo each change only their own log entry', async () => {
  const f = await open('reviewed');
  await f.start();
  const [batch] = structuredClone(batches(samples.reviewed)) as [Batch];
  const [cards, filing] = batch.prepared.map(item => item.proposal.id);
  const expect = async (...log: object[]) => {
    const rows = await f.all();
    assert.deepEqual(batches(rows), [{ ...batch, log }]);
    assert.deepEqual(others(rows, 'organizing'), others(samples.reviewed, 'organizing'));
  };
  await f.pile().decide(f.pile().current!, false);
  const declined = { proposalId: cards, item: 'card-3', selected: [] };
  await expect(...batch.log, declined);
  const hidden = f.host.note;
  f.host.note = () => null;
  await f.pile().decide(f.pile().current!, false);
  const skipped = { proposalId: filing, selected: [], item: '', skip: true };
  await expect(...batch.log, declined, skipped);
  f.host.note = hidden;
  await f.pile().undo();
  await expect({ ...batch.log[0], undo: 'undone' }, batch.log[1]!, declined, skipped);
});

test('an accepted card is saved before it is applied, then again with its result', async () => {
  const f = await open('reviewed');
  await f.start();
  const seen: unknown[] = [];
  const apply = f.host.pile!.apply;
  f.host.pile!.apply = async input => { seen.push(batches(await f.all())[0]!.log.at(-1)); return apply(input); };
  await f.pile().decide(f.pile().current!, true);
  const entry = batches(await f.all())[0]!.log.at(-1)!;
  const intent = { proposalId: batches(samples.reviewed)[0]!.prepared[0]!.proposal.id, item: 'card-3', selected: ['card-3'], checkpoint: entry.checkpoint };
  assert.deepEqual(seen, [intent]);
  assert.deepEqual(entry, { ...intent, result: { changeSetId: entry.checkpoint, summary: { done: ['card-3'], paused: [] } } });
});

test('an expired batch keeps only the receipts that can still be undone', async () => {
  const f = await open('archived', 8);
  await f.start();
  assert.deepEqual(f.pile().receipts, (batches(samples.archived)[0] as Batch & { archived: object[] }).archived);
  assert.deepEqual(await f.all(), samples.archived);

  const old = await open('reviewed', 8);
  await old.start();
  const [batch] = batches(samples.reviewed) as [Batch];
  assert.deepEqual(batches(await old.all()), [{ ...batch, scope: '', attempted: [], prepared: [], archived: old.pile().receipts,
    log: [{ ...batch.log[0], selected: [], result: undefined }] }]);

  const gone = await open('reviewed', 8);
  gone.state.undoable = false;
  await gone.start();
  assert.deepEqual(batches(await gone.all()), []);
});

test('the waiting queue is read as it was saved, and a rename changes only the renamed paths', async () => {
  const f = await open('queued');
  f.state.busy = true;
  await f.start();
  assert.deepEqual(await f.all(), samples.queued);
  await f.piles.renamed('Inbox/Other.md', 'Inbox/New.md');
  assert.deepEqual(await f.all(), samples.queued);
  await f.piles.renamed('Inbox/Later.md', 'Inbox/Moved.md');
  const saved = await f.all();
  const before = queue(samples.queued);
  assert.deepEqual(queue(saved), { ...before, items: before.items.map(item => item.path === 'Inbox/Later.md' ? { ...item, path: 'Inbox/Moved.md' } : item) });
  assert.deepEqual(others(saved, 'organizing-queue'), others(samples.queued, 'organizing-queue'));
  await f.piles.renamed('Inbox/Moved.md', 'Elsewhere/Moved.md');
  assert.deepEqual(queue(await f.all()).items.map(item => item.path), ['Inbox/Idea.md']);
});

test('a rename writes nothing if the consent changed while the database was opening', async () => {
  for (const change of [{ briefConsent: 'another' }, { automaticPile: undefined }, undefined]) {
    const f = await open('queued');
    f.state.busy = true;
    await f.start();
    const [[key, access]] = samples.queuedAccess as [[string, object]];
    whileOpening(f.host, 1, () => { if (change) f.local.set(key, { ...access, ...change }); else f.local.delete(key); });
    await f.piles.renamed('Inbox/Later.md', 'Inbox/Moved.md');
    assert.deepEqual(await f.all(), samples.queued);
  }
});

test('a note that was already prepared is not sent again', async () => {
  const rows = [...samples.queued, ...versions(samples.reviewed)];
  const f = await open('queued', 0, rows);
  f.notes.pop();
  f.host.pile!.waiting = () => [];
  await f.start();
  assert.equal(f.state.sent, 0);
  const saved = await f.all();
  assert.deepEqual(queue(saved).items, []);
  assert.deepEqual(versions(saved), versions(samples.reviewed));
  assert.deepEqual(batches(saved), []);
});

test('the reservation, the queue and the note version are saved together before a request', async () => {
  const f = await open('queued');
  f.notes.pop();
  const staged: Row[][] = [];
  const request = f.host.request!;
  f.host.request = async (connection, input, dispatch, background) => {
    const reply = await request(connection, input, dispatch, background);
    staged.push(await f.all());
    return reply;
  };
  await f.start();
  assert.equal(f.state.sent, 2);
  assert.deepEqual(staged.map(rows => batches(rows).map(b => [b.attempted, b.prepared.length, b.complete])),
    [[[['Inbox/Idea.md'], 0, false]], [[['Inbox/Idea.md', 'filing'], 1, false]]]);
  assert.deepEqual(staged.map(rows => queue(rows).items.map(item => [item.card, item.filing])), [[[false, true]], []]);
  assert.deepEqual(staged.map(rows => versions(rows).length), [1, 2]);
  const saved = await f.all();
  assert.deepEqual(batches(saved).map(b => [b.attempted, b.prepared.length, b.complete]), [[['Inbox/Idea.md', 'filing'], 2, true]]);
  assert.deepEqual(queue(saved).items, []);
  assert.deepEqual(versions(saved), versions(samples.reviewed));
});

test('a reservation that was never sent is taken back together with its queue entry and note version', async () => {
  const f = await open('queued');
  f.notes.pop();
  const seen = refuseLate(f);
  await f.start();
  assert.deepEqual(batches(seen.staged!).map(b => b.attempted), [['Inbox/Idea.md']]);
  assert.equal(versions(seen.staged!).length, 1);
  const saved = await f.all();
  assert.deepEqual(batches(saved), batches(seen.staged!).map(b => ({ ...b, attempted: [] })));
  assert.deepEqual(queue(saved).items, queue(samples.queued).items.filter(item => item.path === 'Inbox/Idea.md'));
  assert.deepEqual(versions(saved), []);
});

test('nothing is saved or taken back once access is withdrawn while the database opens', async () => {
  const f = await open('reviewed');
  await f.start();
  whileOpening(f.host, 2, () => f.local.clear());
  await f.pile().decide(f.pile().current!, false);
  assert.equal(f.pile().error, 'decision');
  assert.deepEqual(await f.all(), samples.reviewed);

  const g = await open('queued');
  g.notes.pop();
  // The batches are read once more, then written back.
  const seen = refuseLate(g, () => whileOpening(g.host, 2, () => g.local.clear()));
  await g.start();
  assert.equal(g.local.size, 0);
  assert.deepEqual(await g.all(), seen.staged);
});

test('each step uses the same transactions, and every change is written with strict durability', async t => {
  const steps = transactions(t);
  const expect = async (run: () => Promise<unknown>, expected: string[]) => assert.deepEqual(await steps(run), expected);
  const read = 'readonly, default, get organizing';
  const readQueue = 'readonly, default, get organizing-queue';
  const known = 'readonly, default, getKey organizing-version';
  const decision = 'readwrite, strict, put organizing';
  const save = decision + ', put organizing-queue';
  const reserve = save + ', put organizing-version';
  const takeBack = save + ', delete organizing-version';

  const f = await open('reviewed');
  await expect(() => f.start(), [read, readQueue, read]);
  await expect(() => f.pile().decide(f.pile().current!, false), [read, decision]);
  const g = await open('queued');
  g.state.busy = true;
  await g.start();
  await expect(() => g.piles.renamed('Inbox/Later.md', 'Inbox/Moved.md'),
    ['readwrite, strict, get organizing-queue, put organizing-queue']);
  await expect(() => g.piles.renamed('Inbox/Other.md', 'Inbox/New.md'), ['readwrite, strict, get organizing-queue']);
  const h = await open('queued');
  h.notes.pop();
  const job = [known, read, reserve, read, save];
  await expect(() => h.start(), [read, readQueue, ...job, ...job, read, save, read, save]);
  const i = await open('queued');
  i.notes.pop();
  refuseLate(i);
  await expect(() => i.start(), [read, readQueue, known, read, reserve, read, takeBack, read, save]);
});
