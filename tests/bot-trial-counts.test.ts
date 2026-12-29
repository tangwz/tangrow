import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import type { BotHost } from '../src/bot/host';
import { clear } from '../src/bot/store';
import { withStore } from '../src/bot/storage/database';
import { readTrial, recordTrial, stageTrial } from '../src/bot/storage/trial-counts';

import { stageBrief } from '../src/bot/storage/briefs';
import type { Brief } from '../src/bot/brief';
import { replaceDrafts, stageEdition, viewDraft } from '../src/bot/storage/drafts';
import { stageCommit, type Draft } from '../src/bot/drafts';
import { changeSplits } from '../src/bot/storage/splits';
import type { Group } from '../src/bot/split';

function fixture() {
  const db = new IDBFactory();
  let today = '2026-12-31', vault = 'demo', live = true;
  const host = { ownerTrial: true, today: () => today, vaultId: () => vault, databases: () => db, saveLocal: () => {} } as unknown as BotHost;
  const current = () => live;
  const read = () => readTrial(host, current);
  const record = (...events: Parameters<typeof recordTrial>[2]) => recordTrial(host, current, events);
  const raw = async () => {
    let request!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { request = store.getAll(); });
    return request.result;
  };
  return { host, read, record, raw, db, day: (day: string) => today = day, vault: (next: string) => vault = next,
    stop: () => live = false };
}

test('empty installation, no historical backfill, malformed reads are not zero', async () => {
  const f = fixture();
  assert.equal(await f.read(), undefined);
  const id = crypto.randomUUID();
  await f.record({ kind: 'openDraft', id }, { kind: 'openBrief', day: f.host.today() }, { kind: 'show', id });
  assert.deepEqual(await f.raw(), []);
  await withStore(f.host, 'readwrite', store => { store.put({ version: 42 }, ['trial-counts', 'v1']); });
  await assert.rejects(f.read());
  assert.deepEqual(await f.raw(), [{ version: 42 }]);
});

test('different windows, replay and undo preserve delivery-day counts and opaque identities', async () => {
  const f = fixture();
  const day = f.host.today(), id = crypto.randomUUID();
  await Promise.all(Array.from({ length: 6 }, () => recordTrial({ ...f.host }, () => true, [
    { kind: 'brief', day }, { kind: 'draft', id }, { kind: 'draft', id: 'Folder/Secret title.md' },
    { kind: 'draft', id, body: 'Private text', question: 'private?' } as { kind: 'draft'; id: string }
  ])));
  f.day('2027-01-01');
  await f.record({ kind: 'openBrief', day }, { kind: 'openDraft', id }, { kind: 'file', id }, { kind: 'file', id });
  assert.deepEqual(await f.read(), { briefs: [1, 1], drafts: [1, 1, 1], steps: [0, 0, 0, 0] });
  await f.record({ kind: 'unfile', id }, { kind: 'unfile', id });
  assert.deepEqual((await f.read())?.drafts, [1, 1, 0]);
  await f.record({ kind: 'file', id });
  assert.doesNotMatch(JSON.stringify(await f.raw()), /Folder|secret|private|question|body/iu);
  f.vault('different'); assert.equal(await f.read(), undefined);
  f.vault('demo'); f.day('2027-01-13');
  assert.deepEqual((await readTrial({ ...f.host }, () => true))?.drafts, [1, 1, 1]);
  f.day('2027-01-14');
  await f.record({ kind: 'file', id }, { kind: 'openDraft', id });
  assert.equal(await f.read(), undefined);
  assert.deepEqual(await f.raw(), []);
});

test('step requires presentation, no implicit rejection, edits win, undo restores previous outcome', async () => {
  const f = fixture();
  const id = crypto.randomUUID();
  await f.record({ kind: 'offer', id });
  assert.equal(await f.read(), undefined);
  await f.record({ kind: 'show', id }, { kind: 'show', id });
  assert.deepEqual((await f.read())?.steps, [1, 0, 0, 0]);
  await f.record({ kind: 'accept', id }, { kind: 'accept', id });
  assert.deepEqual((await f.read())?.steps, [1, 1, 0, 0]);
  await f.record({ kind: 'edit', id }, { kind: 'accept', id });
  assert.deepEqual((await f.read())?.steps, [1, 0, 1, 0]);
  await f.record({ kind: 'reject', id });
  assert.deepEqual((await f.read())?.steps, [1, 0, 0, 1]);
  await f.record({ kind: 'restore', id });
  assert.deepEqual((await f.read())?.steps, [1, 0, 1, 0]);
  f.day('2027-01-14');
  await f.record({ kind: 'show', id });
  assert.equal(await f.read(), undefined);
});

test('count commits with its source, removal and late callbacks cannot resurrect it', async () => {
  const f = fixture();
  const event = { kind: 'brief' as const, day: f.host.today() };
  await assert.rejects(withStore(f.host, 'readwrite', store => {
    stageTrial(store, f.host.today(), [event]);
    store.transaction.abort();
  }));
  assert.equal(await f.read(), undefined);
  await f.record(event);
  assert.deepEqual((await f.read())?.briefs, [1, 0]);
  f.stop();
  await clear(f.host, () => assert.fail());
  await assert.rejects(f.record(event));
  assert.deepEqual(await f.db.databases(), []);
});

test('one transaction may deliver a brief and its first step without either event replacing the other', async () => {
  const f = fixture(), day = f.host.today(), id = crypto.randomUUID();
  await withStore(f.host, 'readwrite', shared => {
    stageTrial(shared, day, [{ kind: 'brief', day }]);
    stageTrial(shared, day, [{ kind: 'offer', id }]);
  });
  await f.record({ kind: 'show', id });
  assert.deepEqual(await f.read(), { briefs: [1, 0], drafts: [0, 0, 0], steps: [1, 0, 0, 0] });
});

test('only a committed brief delivery counts, not waiting or ordinary storage', async () => {
  const f = fixture();
  const brief: Brief = { day: f.host.today(), consent: 'private', tasks: [] };
  await withStore(f.host, 'readwrite', store => { store.put(brief, ['brief', 'waiting']); });
  assert.equal(await f.read(), undefined);
  await withStore({ ...f.host, ownerTrial: undefined }, 'readwrite', store => stageBrief(store, brief, () => undefined));
  assert.equal(await f.read(), undefined);
  await withStore(f.host, 'readwrite', store => stageBrief(store, brief, () => undefined));
  assert.deepEqual((await f.read())?.briefs, [1, 0]);
});

test('only delivered versions count, restored collection and undo do not inflate them', async () => {
  const f = fixture();
  const item = { id: crypto.randomUUID(), state: 'working', outcome: { blocks: [{ text: 'private' }] } } as Draft;
  let version = '';
  async function save(item: Draft, edition = false) {
    version = await replaceDrafts(f.host, version, [item], () => true, () => {},
      edition ? store => stageEdition(store, f.host.today(), item) : undefined);
  }
  await save(item);
  assert.equal(await f.read(), undefined);
  item.state = 'returned';
  await save(item, true);
  await save(item);
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
  const first = item.id;
  await f.record({ kind: 'openDraft', id: first });
  item.collecting = {} as Draft['collecting'];
  await save(item);
  assert.deepEqual((await f.read())?.drafts, [1, 1, 0]);
  item.state = 'filed';
  await save(item);
  assert.deepEqual((await f.read())?.drafts, [1, 1, 1]);
  item.state = 'returned';
  await save(item);
  assert.deepEqual((await f.read())?.drafts, [1, 1, 0]);
  item.state = 'working';
  await save(item);
  item.state = 'returned';
  await save(item, true);
  assert.equal(item.id, first);
  assert.deepEqual((await f.read())?.drafts, [2, 1, 0]);
});

test('adding a recommendation counts on success, survives restore and reverts only with its actual receipt', async () => {
  const f = fixture(), id = crypto.randomUUID();
  const group = { id: crypto.randomUUID(), first: true } as Group;
  await f.record({ kind: 'offer', id }, { kind: 'show', id });
  await changeSplits(f.host, () => [{ ...group, phase: 'adding' }], id);
  assert.deepEqual((await f.read())?.steps, [1, 0, 0, 0]);
  await changeSplits(f.host, () => [group]);
  await changeSplits(f.host, () => [{ ...group, phase: 'undoing' }]);
  assert.deepEqual((await f.read())?.steps, [1, 1, 0, 0]);
  await changeSplits(f.host, () => []);
  assert.deepEqual((await f.read())?.steps, [1, 0, 0, 0]);
});

test('using the same previous outcome or collecting twice never offers a second suggestion', async () => {
  const f = fixture(), id = crypto.randomUUID();
  let version = '';
  const item = { id, state: 'working', outcome: { state: 'done', blocks: [{ text: 'private' }] } } as Draft;
  async function save(edition = false) {
    version = await replaceDrafts(f.host, version, [item], () => true, () => {},
      edition ? store => stageEdition(store, f.host.today(), item) : undefined);
  }
  await save(); item.state = 'returned'; await save(true);
  item.state = 'working'; await save(); item.state = 'decision'; await save();
  item.state = 'returned'; await save();
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
  for (let i = 0; i < 2; i++) {
    item.state = 'filed';
    item.relay = { version: crypto.randomUUID(), next: { owner: 'user', text: 'private' } } as Draft['relay'];
    await save();
    await f.record({ kind: 'show', id });
    assert.deepEqual((await f.read())?.steps, [1, 0, 0, 0]);
    item.state = 'returned'; delete item.relay; await save();
  }
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
});

test('returning to the previous delivery after a restart does not create another edition', async () => {
  const f = fixture(), id = crypto.randomUUID();
  const item = { id, state: 'working', outcome: { state: 'done', blocks: [{ text: 'old' }] } } as Draft;
  await f.record({ kind: 'draft', id });
  const version = await replaceDrafts(f.host, '', [item], () => true, () => {});
  // Restart changed "working" into a decision in memory only. User selected the prior version.
  await replaceDrafts(f.host, version, [{ ...item, state: 'returned' }], () => true, () => {});
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
});

test('a partial counts only upon acceptance and never again after a timeout', async () => {
  const f = fixture(), id = crypto.randomUUID();
  const item = { id, state: 'decision', outcome: { state: 'step-limit', blocks: [{ text: 'partial' }] } } as Draft;
  let version = await replaceDrafts(f.host, '', [item], () => true, () => {}, store => stageEdition(store, f.host.today(), item));
  assert.equal(await f.read(), undefined);
  f.day('2027-01-01');
  for (const state of ['returned', 'working', 'decision', 'returned'] as const) {
    version = await replaceDrafts(f.host, version, [{ ...item, state }], () => true, () => {},
      state === 'returned' ? stageCommit(f.host, { acceptedPartial: item.id }) : undefined);
  }
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
  f.day('2027-01-14');
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
});

test('a stale window cannot mark a new edition or a replaced relay visible', async () => {
  const f = fixture(), id = crypto.randomUUID(), version = crypto.randomUUID();
  const draft = { id, state: 'filed', changes: ['changed'], returnedAt: 10, relay: { version, next: { owner: 'user' } } } as Draft;
  await replaceDrafts(f.host, '', [draft], () => true, () => {});
  await f.record({ kind: 'draft', id }, { kind: 'offer', id });
  await viewDraft(f.host, () => true, { kind: 'openDraft', id, returnedAt: 10, revisions: 0 });
  await viewDraft(f.host, () => true, { kind: 'showRelay', id, version: crypto.randomUUID() });
  assert.deepEqual(await f.read(), { drafts: [1, 0, 0], steps: [0, 0, 0, 0], briefs: [0, 0] });
  await viewDraft(f.host, () => true, { kind: 'openDraft', id, returnedAt: 10, revisions: 1 });
  await viewDraft(f.host, () => true, { kind: 'showRelay', id, version });
  assert.deepEqual(await f.read(), { drafts: [1, 1, 0], steps: [1, 0, 0, 0], briefs: [0, 0] });
});

test('revising an unaccepted partial cannot retroactively count it as a delivery', async () => {
  const f = fixture(), id = crypto.randomUUID();
  const partial = { id, state: 'decision', outcome: { state: 'step-limit', blocks: [{ text: 'partial' }] } } as Draft;
  const complete = { id, state: 'returned', outcome: { state: 'done', blocks: [{ text: 'complete' }] } } as Draft;
  let version = await replaceDrafts(f.host, '', [partial], () => true, () => {}, store => stageEdition(store, f.host.today(), partial));
  version = await replaceDrafts(f.host, version, [{ ...partial, state: 'working' }], () => true, () => {});
  await replaceDrafts(f.host, version, [complete], () => true, () => {}, store => stageEdition(store, f.host.today(), complete));
  assert.deepEqual((await f.read())?.drafts, [1, 0, 0]);
});

test('failure of a statistics request cannot reject a successful delivery', async () => {
  const f = fixture();
  const brief: Brief = { day: f.host.today(), consent: 'private', tasks: [] };
  await withStore(f.host, 'readwrite', store => {
    const put = store.put.bind(store);
    store.put = (value, key) => {
      if (Array.isArray(key) && key[0] === 'trial-counts') throw new DOMException('statistic unavailable');
      return put(value, key);
    };
    stageBrief(store, brief, () => undefined);
  });
  assert.deepEqual(await f.raw(), [brief]);
});
