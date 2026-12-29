import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { Briefs } from '../src/bot/briefs';
import { FollowUps } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import type { Splits } from '../src/bot/split';
import { withStore } from '../src/bot/storage/database';
import type { Ledger } from '../src/bot/storage/follow-up';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';

const key = ['follow-up', 'v1'];
const start = new Date(2026, 11, 25, 9).getTime();

async function fixture(t: { mock: typeof test.mock }) {
  const db = new IDBFactory();
  const auth: Authorization = { version: 1, connection: 'local', recipient: 'test', model: 'fake', folders: ['Work'],
    memory: false, log: false, briefConsent: 'one', followUps: true };
  const settings = { active: true, questions: true, brief: false, time: '08:30', weekends: true, limit: 40 };
  const state = { time: start, path: 'Work/Plan.md', titles: ['Call 📅 2020-01-01', 'Write 📅 2020-01-01'] };
  const tasks = () => state.titles.map((text, line) => ({ path: state.path, line, text, done: false }));
  const host: BotHost = {
    today: () => dayKey(state.time), vaultId: () => 'synthetic', databases: () => db,
    loadLocal: k => k === SCHEDULE_KEY ? settings : k === 'tangrow-bot-v1' ? structuredClone(auth) : undefined,
    saveLocal: () => assert.fail(), connections: () => [], note: () => null, read: async () => assert.fail(),
    request: async () => assert.fail('local only'),
    automatic: { now: () => new Date(state.time), quiet: () => false, desktop: () => true, watch: () => () => {} },
    index: () => ({ ready: true, exclusions: {}, laterTag: 'later', tasks: tasks(), notes: [{ path: state.path, modified: 1 }], projects: [],
      original: item => '- [ ] ' + item.text }),
    taskItems: () => tasks().map(item => ({ ...item, label: item.text, key: String(item.line), noteName: 'Plan', modified: 1,
      status: ' ', pending: false, display: parseTaskDisplay(item.text), projects: [], areas: [], inSortScope: false }))
  };
  let writes = 0;
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    if (JSON.stringify(args[1]) === JSON.stringify(key)) writes++;
    return put.apply(this, args);
  });
  const saved = async () => {
    let read!: IDBRequest<Ledger>;
    await withStore(host, 'readonly', store => { read = store.get(key); });
    return read.result;
  };
  /** A new launch of the app over the same database. */
  const launch = async () => {
    const briefs = Object.assign(new EventTarget(), { started: true, approved: true, active: true, settings });
    const follow = new FollowUps(host, briefs as unknown as Briefs, { group: () => undefined } as unknown as Splits);
    writes = 0;
    briefs.dispatchEvent(new Event('change'));
    await saved();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(follow.visible);
    return follow;
  };
  return { state, saved, launch, writes: () => writes };
}

test('starting again or rescanning with nothing new leaves the saved record alone', async t => {
  const { state, saved, launch, writes } = await fixture(t);
  const first = await launch();
  assert.equal(writes(), 1);
  const before = await saved();
  const asked = first.question?.title;
  assert.ok(asked);
  state.time += 60000;
  const again = await launch();
  assert.equal(writes(), 0);
  assert.equal(again.question?.title, asked);
  assert.equal(again.highlights.length, 2);
  again.invalidate();
  await again.poll();
  assert.ok(again.visible);
  assert.equal(writes(), 0);
  assert.deepEqual(await saved(), before);
});

test('after an unchanged start, real changes are still saved', async t => {
  const { state, saved, launch, writes } = await fixture(t);
  await launch();
  state.time += 60000;
  const follow = await launch();
  assert.equal(writes(), 0);
  // An edited task
  state.titles[1] = 'Write 📅 2020-01-02';
  follow.invalidate();
  await follow.poll();
  assert.equal(writes(), 1);
  assert.equal((await saved()).rows[1]!.due, '2020-01-02');
  // The user's own answer
  assert.ok(await follow.respond(follow.question!, 'snooze', '2026-12-28'));
  assert.equal(writes(), 2);
  assert.equal((await saved()).rows.find(row => row.reminder)?.reminder, '2026-12-28');
  // The next question, three hours later
  state.time += 3 * 60 * 60 * 1000;
  await follow.poll();
  assert.equal(writes(), 3);
  assert.equal((await saved()).count, 2);
});

test('a renamed note is saved under its new path and keeps its history', async t => {
  const { state, saved, launch, writes } = await fixture(t);
  await launch();
  const { rows } = await saved();
  state.time += 60000;
  const follow = await launch();
  state.path = 'Work/Renamed.md';
  follow.renamed('Work/Plan.md', state.path);
  await follow.poll();
  assert.equal(writes(), 1);
  assert.deepEqual((await saved()).rows, rows.map(row => ({ ...row, path: state.path })));
});
