import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBKeyRange as KeyRange } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import type { Authorization } from '../src/bot/store';
import { withStore } from '../src/bot/storage/database';
import { Threads, type Thread, type Turn } from '../src/bot/threads';
import { BotPanel } from '../src/bot/view/panel';
import { QuestionView } from '../src/bot/view/question';
import { ViewElement } from './fixtures/bot-view';

const header = ['main-thread', 'draft'];
const at = (n: number) => ['main-thread', n];
const turn = (n: number): Turn => ({ question: 'Question ' + n, selected: [], at: n, connection: 'fixture', outcome: {
  state: 'done', requests: 1, blocks: [{ text: 'Answer ' + n, evidence: [] }], listed: [], steps: [], read: [], usage: { input: 1, output: 1 }, missing: '', dropped: 0
} });
const thread = (from: number, to: number, draft = ''): Thread => ({ draft, selected: [], edited: !!draft,
  turns: Array.from({ length: to - from }, (_, i) => turn(from + i)) });
const split = (count: number, rows = count): [IDBValidKey, unknown][] => [
  [header, { draft: 'Kept', selected: [], edited: true, count, revision: 'r' }],
  ...Array.from({ length: rows }, (_, i): [IDBValidKey, unknown] => [at(i), turn(i)])];
const without = (rows: [IDBValidKey, unknown][], key: IDBValidKey) => rows.filter(([k]) => JSON.stringify(k) !== JSON.stringify(key));
const replaced = (rows: [IDBValidKey, unknown][], key: IDBValidKey, value: unknown): [IDBValidKey, unknown][] => [...without(rows, key), [key, value]];

const kinds: Record<string, [IDBValidKey, unknown][]> = {
  'an old record that is not a conversation': [['main', 'garbage']],
  'an old record without turns': [['main', { draft: 'x', selected: [] }]],
  'an old record with a text turn': [['main', { ...thread(0, 3), turns: [turn(0), 'garbage', turn(2)] }]],
  'an old record with an empty turn': [['main', { ...thread(0, 3), turns: [turn(0), null, turn(2)] }]],
  'a bad old record next to split ones': [...split(5), ['main', 'garbage']],
  'a bad count': replaced(split(5), header, { draft: '', selected: [], count: 'x', revision: 'r' }),
  'a header that is not a record': replaced(split(5), header, 'garbage'),
  'a missing turn': without(split(5), at(2)),
  'a text turn': replaced(split(5), at(2), 'garbage'),
  'a missing header': without(split(5), header),
  'a missing header and first turn': without(without(split(5), header), at(0)),
  'a missing header next to an old record': [...without(split(5), header), ['main', thread(5, 7)]],
  'a count reset after the header was lost': split(0, 5)
};

async function fixture(records: [IDBValidKey, unknown][]) {
  const db = new IDBFactory();
  const grant = {} as Authorization;
  const host = { vaultId: () => 'synthetic', databases: () => db, saveLocal() {} } as unknown as BotHost;
  const seed = (list: [IDBValidKey, unknown][]) => withStore(host, 'readwrite', store => { for (const [key, value] of list) store.put(value, key); });
  const rows = async () => {
    let keys!: IDBRequest<IDBValidKey[]>;
    let all!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => { keys = store.getAllKeys(); all = store.getAll(); });
    return new Map(keys.result.map((key, i) => [JSON.stringify(key), all.result[i]]));
  };
  await seed([...records, ['chat/other', thread(0, 1)], [['brief', 'latest'], 'brief']]);
  return { host, db, seed, rows, open: () => new Threads(host, () => grant) };
}

// Obsidian has the global range API; some other hosts do not.
for (const ranges of [true, false]) {
  const describe = (name: string, run: () => Promise<void>) => test(name + (ranges ? '' : ' without key ranges'), async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
    Object.defineProperty(globalThis, 'IDBKeyRange', { value: ranges ? KeyRange : undefined, configurable: true, writable: true });
    try { await run(); } finally {
      if (before) Object.defineProperty(globalThis, 'IDBKeyRange', before);
      else delete (globalThis as { IDBKeyRange?: unknown }).IDBKeyRange;
    }
  });

  for (const [name, records] of Object.entries(kinds)) {
    describe('opening ' + name + ' warns, sends nothing and leaves every record as it was', async () => {
      const f = await fixture(records);
      const before = await f.rows();
      const q = f.open();
      const shown = await q.load('main');
      assert.equal(q.failedFor('main'), true);
      assert.equal(await q.sameMain(shown), false, 'a question must not be sent');
      q.draft('main', 'Local');
      shown.turns.push(turn(9));
      q.save('main');
      assert.equal(q.failedFor('main'), true, 'the warning stays while a retry is queued');
      await q.flush();
      assert.equal(q.failedFor('main'), true);
      assert.deepEqual(await f.rows(), before);
      assert.equal(shown.draft, 'Local');
    });

    describe('an explicit clear removes ' + name + ' and the conversation works again', async () => {
      const f = await fixture(records);
      const q = f.open();
      const shown = await q.load('main');
      const before = await f.rows();
      const clear = q.reviewClear(() => true);
      assert.equal(await clear(false), true);
      assert.deepEqual(await f.rows(), before, 'reviewing deletes nothing');
      assert.equal(await clear(true), true);
      assert.deepEqual([...(await f.rows()).keys()].sort(), ['"chat/other"', '["brief","latest"]']);
      assert.equal(q.failed, false);
      assert.equal(await q.load('main'), shown);
      shown.turns.push(turn(0));
      q.save('main');
      await q.flush();
      assert.equal(q.failed, false);
      assert.equal(await q.sameMain(shown), true);
      assert.deepEqual((await f.open().load('main')).turns, [turn(0)]);
    });
  }

  describe('healthy records are never taken for damaged ones', async () => {
    for (const records of [[], split(0), split(1), split(20), split(45), [['main', thread(0, 45, 'Kept')]], [...split(25), ['main', thread(25, 27)]]] as [IDBValidKey, unknown][][]) {
      const f = await fixture(records);
      const q = f.open();
      const shown = await q.load('main');
      assert.deepEqual([q.failed, q.mainDamaged], [false, false]);
      assert.equal(await q.sameMain(shown), true);
      while (q.hasEarlier(shown)) await q.earlier(shown);
      const count = shown.turns.length;
      shown.turns.push(turn(99));
      q.save('main');
      await q.flush();
      assert.equal(q.failed, false);
      const again = f.open(), later = await again.load('main');
      while (again.hasEarlier(later)) await again.earlier(later);
      assert.equal(later.turns.length, count + 1);
    }
  });
}

test('a record that could not be read for another reason still has to be reopened before it is cleared', async () => {
  const f = await fixture(split(5));
  const q = f.open();
  f.host.databases = () => undefined;
  await q.load('main');
  assert.deepEqual([q.failed, q.mainDamaged], [true, false]);
  f.host.databases = () => f.db;
  assert.equal(await q.reviewClear(() => true)(true), false);
  await q.load('main');
  assert.equal(q.failed, false);
  assert.equal(await q.reviewClear(() => true)(true), true);
});

test('a conversation started in another window after the damage was cleared there is reviewed, not deleted unseen', async () => {
  const f = await fixture(kinds['a missing header']!);
  const [one, two] = [f.open(), f.open()];
  const mine = await one.load('main');
  const theirs = await two.load('main');
  const stale = one.reviewClear(() => true);
  assert.equal(await stale(false), true);
  assert.equal(await two.reviewClear(() => true)(true), true);
  theirs.turns.push(turn(7));
  two.save('main');
  await two.flush();
  assert.equal(await stale(true), false);
  assert.equal((await f.open().load('main')).turns.length, 1);
  const clear = one.reviewClear(() => true);
  assert.equal(await clear(false), true);
  assert.deepEqual(mine.turns, [turn(7)], 'the new conversation is loaded before it can be deleted');
  assert.deepEqual([one.failed, one.mainDamaged], [false, false]);
  assert.equal(await clear(true), true);
});

test('text typed into a damaged conversation stops the clear and is reported as the reason', async () => {
  const f = await fixture(kinds['a missing header']!);
  const q = f.open();
  await q.load('main');
  assert.deepEqual([q.mainDamaged, q.unsavedDamage], [true, false]);
  q.draft('main', 'Keep this');
  await q.flush();
  assert.equal(q.unsavedDamage, true);
  const before = await f.rows();
  const clear = q.reviewClear(() => true);
  assert.deepEqual([await clear(false), await clear(true)], [false, false]);
  assert.deepEqual(await f.rows(), before);
  const restarted = f.open();
  await restarted.load('main');
  assert.equal(await restarted.reviewClear(() => true)(true), true);
  assert.deepEqual([restarted.mainDamaged, restarted.unsavedDamage], [false, false]);
});

for (const change of ['typing', 'an answer in progress']) {
  test('a confirmed clear of a damaged conversation stops on ' + change, async () => {
    const f = await fixture(kinds['a bad count']!);
    const q = f.open();
    await q.load('main');
    let idle = true;
    const clear = q.reviewClear(() => idle);
    assert.equal(await clear(false), true);
    const before = await f.rows();
    if (change === 'typing') q.draft('main', 'new');
    else idle = false;
    assert.equal(await clear(true), false);
    await q.flush();
    assert.deepEqual(await f.rows(), before);
  });
}

async function panel(records: [IDBValidKey, unknown][]) {
  const f = await fixture(records);
  let local: unknown;
  const sent: unknown[] = [];
  const connection = { id: 'codex', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true };
  const exclusions = { supportFolder: 'Support' };
  const host = Object.assign(f.host, {
    loadLocal: () => structuredClone(local), saveLocal: (_: string, value: unknown) => { local = structuredClone(value); },
    connections: () => [connection], today: () => '2026-12-26', note: () => ({ exclusions, revision: '1' }),
    read: async () => ({ fields: null, body: 'facts' }),
    index: () => ({ tasks: [], original: () => undefined, laterTag: '', ready: true, exclusions, projects: [],
      notes: [{ path: 'Work/A.md', modified: 1 }] }),
    request: async (_: unknown, _req: unknown, dispatch: () => Promise<void>) => {
      await dispatch();
      sent.push(1);
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'answer' }] }, usage: { input: 1, output: 1 } };
    }
  }) as unknown as BotHost;
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), { connection: 'codex', folders: ['Work'], memory: false, log: false }));
  const q = bot.questions;
  let extras!: Parameters<ViewHost['chat']>[1];
  const root = new ViewElement();
  const ui = { language: () => 'en', setIcon() {}, observeStatusBar: () => undefined, subscribe: () => () => {},
    chat: (_: unknown, actions: typeof extras) => { extras = actions; return { mount() {}, destroy() {}, refresh() {} }; } } as unknown as ViewHost;
  new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0], ui, bot, new EventTarget());
  const open = async () => {
    const body = new ViewElement();
    const view = new QuestionView(body as unknown as HTMLElement, ui, q, key => key, () => {}, () => {});
    const shown = await q.load('main');
    await new Promise<void>(resolve => setImmediate(resolve));
    return { shown, view, alerts: () => body.all().filter(el => el.attributes.role === 'alert').map(el => el.text) };
  };
  const ask = async (goal: string) => q.send(await q.prepare({ thread: 'main', goal, selected: ['Work/A.md'] }));
  return { ...f, q, sent, open, ask, review: () => extras.reviewMain!()! };
}

for (const name of ['a missing header', 'a count reset after the header was lost', 'a bad count', 'a text turn']) {
  test('the main view says that ' + name + ' prevents saving, before and after a question', async () => {
    const f = await panel(kinds[name]!);
    const before = await f.rows();
    const { view, alerts, shown } = await f.open();
    assert.equal(alerts().length, 1);
    assert.match(alerts()[0]!, /is damaged, so new messages cannot be saved.*Clear all conversations/);
    await f.ask('Lost?');
    await f.q.flush();
    assert.equal(f.sent.length, 0, 'an answer that cannot be kept is not requested');
    assert.match(alerts().join(), /is damaged/);
    assert.equal(shown.draft, 'Lost?', 'the question returns to the composer');
    assert.deepEqual(await f.rows(), before);
    view.destroy();
    const refused = f.review();
    assert.equal(await refused.check(false), false);
    assert.match(refused.failure, /record is damaged.*restart Obsidian/);
    assert.doesNotMatch(refused.failure, /access/);
  });

  test('clearing ' + name + ' from the menu starts a conversation that answers and saves', async () => {
    const f = await panel(kinds[name]!);
    (await f.open()).view.destroy();
    const review = f.review();
    assert.deepEqual([await review.check(false), await review.check(true)], [true, true]);
    const { view, alerts, shown } = await f.open();
    assert.deepEqual([alerts(), shown.turns.length], [[], 0]);
    await f.ask('Kept?');
    await f.q.flush();
    assert.deepEqual([f.sent.length, alerts(), f.q.failed], [1, [], false]);
    view.destroy();
    assert.deepEqual((await f.open()).shown.turns.map(item => item.question), ['Kept?']);
  });
}

test('other storage problems and healthy records keep their messages', async () => {
  const f = await panel(split(3));
  const normal = f.host.databases;
  f.host.databases = () => undefined;
  const { view, alerts } = await f.open();
  assert.deepEqual(alerts(), ['Could not save on this device. Keep this tab open.']);
  assert.match(f.review().failure, /Check your access and reopen it/);
  view.destroy();
  f.host.databases = normal;
  const again = await f.open();
  assert.deepEqual([again.alerts(), again.shown.turns.length], [[], 3]);
  assert.match(f.review().failure, /Check your access and reopen it/);
});
