import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, type TestContext } from 'node:test';
import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import type { Briefs } from '../src/bot/briefs';
import { FollowUps, type Follow } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import { journal } from '../src/bot/journal-log';
import type { Splits } from '../src/bot/split';
import { withStore } from '../src/bot/storage/database';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import type { JournalEvent } from '../src/engine/journal';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';
import { app } from './fixtures/bot-app';

Object.assign(globalThis, { IDBKeyRange });

// The captured timestamps and the scheduler's local day must agree in every time zone.
const timezone = process.env.TZ;
process.env.TZ = 'UTC';
after(() => {
  if (timezone === undefined) delete process.env.TZ;
  else process.env.TZ = timezone;
});

// Captured through FollowUps on 4dafab0 with fictional tasks. A quiet first scan produced the older
// shape without latest, project or askedProjects. JSON omits properties whose value was undefined.
type Row = [IDBValidKey, unknown];
type Name = 'legacy' | 'normal' | 'moved' | 'asked' | 'once' | 'twice' | 'undone' | 'ignored'
  | 'renamed' | 'unreadable' | 'recovered' | 'removed' | 'project';
const samples = JSON.parse(readFileSync('tests/fixtures/bot-follow-up-records.json', 'utf8')) as Record<Name, Row[]>;
const ledger = (rows: Row[]) => rows.at(-1)![1] as { rows: Follow[]; latest?: string; project?: string };
const records = (name: Name) => ledger(samples[name]).rows;
const task = ({ path, line, raw }: Follow) => ({ path, line, text: raw.slice(6), done: false, pending: false });
const project = { path: 'Club/Meetup', name: 'Meetup', status: 'open', notePath: null, tasks: [], notes: [] };
const auth: Authorization = { version: 1, connection: 'stub', recipient: 'mock', model: 'fake', folders: ['Club'],
  memory: false, log: false, briefConsent: 'sample', followUps: true };
const read = 'readwrite strict get follow-up/v1';
const save = read + ' put follow-up/v1';
const ignore = save + ' put journal';

// Restore only the undefined fields written by this step. Older JSON inputs stay untouched.
function written(name: 'asked' | 'project' | 'once' | 'undone' | 'ignored') {
  const rows = structuredClone(samples[name]);
  const state = ledger(rows);
  if (name === 'project') state.latest = undefined;
  else {
    const row = state.rows[0]!;
    if (name === 'asked') { state.project = undefined; row.reminder = undefined; }
    if (name !== 'ignored') row.previous = undefined;
    if (name === 'undone' || name === 'ignored') row.history.at(-1)!.value = undefined;
  }
  return rows;
}

async function open(t: TestContext, name?: Name) {
  const db = new IDBFactory();
  const initial = name ?? 'legacy';
  const morning = ['legacy', 'normal', 'moved'].includes(initial);
  // The project sample was saved at 12:01. Reading it any earlier means the clock was set back.
  const state = { now: new Date('2026-12-25T' + (morning ? '09:00' : name === 'project' ? '12:01' : '12:00') + 'Z'), quiet: initial === 'legacy',
    consent: true, active: true, logging: true, group: () => {} };
  const tasks = records(initial).map(task);
  if (name === 'unreadable') tasks[1]!.pending = true;
  const projects = name === 'project' ? [project] : [];
  const events: string[] = [];
  const host: BotHost = {
    vaultId: () => 'synthetic', databases: () => db, today: () => dayKey(state.now.getTime()),
    loadLocal: key => key === SCHEDULE_KEY ? { active: state.active, brief: false, time: '08:30', weekends: true, limit: 40 }
      : key === 'tangrow-bot-v1' && state.consent ? structuredClone(auth) : undefined, saveLocal() {},
    automatic: { now: () => state.now, desktop: () => true, quiet: () => state.quiet, watch: () => () => {} },
    index: () => ({ ready: true, projects, tasks, laterTag: 'later', exclusions: {}, original: row => '- [ ] ' + row.text,
      notes: tasks.map(({ path }) => ({ path, modified: 1 })) }),
    taskItems: () => tasks.map(row => ({ ...row, label: row.text, key: String(row.line), noteName: 'Plan', modified: 1, status: ' ',
      display: parseTaskDisplay(row.text), projects: [], areas: [], inSortScope: false })),
    connections: () => [], note: () => null, read: async () => assert.fail(), request: async () => assert.fail('local only'),
    ...app({ refresh() { events.push('refresh'); } } as BotHost['ui']),
    memory: { path: day => 'Support/Bot log/' + day + '.md', async log(row) { events.push(row.event); } } as BotHost['memory']
  };
  const log = journal(host, () => 'fixture').capture()!;
  const flush = log.flush;
  log.flush = async () => { events.push('flush'); };
  const briefs = Object.assign(new EventTarget(), { started: true, approved: true, active: true, settings: { questions: true } });
  const splits = { group() { state.group(); return undefined; } } as unknown as Splits;
  const follow = new FollowUps(host, briefs as unknown as Briefs, splits, () => state.logging ? log : undefined);
  follow.addEventListener('change', () => events.push('change'));
  await withStore(host, 'readwrite', store => { if (name) for (const [key, value] of samples[name]) store.put(value, key); });

  // Keep requests issued by success handlers in the transaction that issued the read.
  const seen = new Map<IDBTransaction, string[]>();
  const transaction = IDBDatabase.prototype.transaction;
  t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
    const tx = transaction.apply(this, args);
    seen.set(tx, [args[1] + ' ' + args[2]?.durability]);
    tx.addEventListener('complete', () => { if (seen.has(tx)) events.push('complete'); });
    tx.addEventListener('abort', () => events.push('abort'));
    return tx;
  });
  const hooks = new Map<string, (tx: IDBTransaction) => void>();
  for (const op of ['get', 'getAllKeys', 'put', 'delete'] as const) {
    const before = IDBObjectStore.prototype[op] as (this: IDBObjectStore, ...args: unknown[]) => unknown;
    t.mock.method(IDBObjectStore.prototype, op, function(this: IDBObjectStore, ...args: unknown[]) {
      const key = args[op === 'put' ? 1 : 0];
      const operation = op + ' ' + (Array.isArray(key) ? key.join('/') : key instanceof IDBKeyRange ? key.lower : String(key).split('/')[0]);
      seen.get(this.transaction)?.push(operation);
      const request = before.apply(this, args);
      hooks.get(operation)?.(this.transaction);
      return request;
    });
  }
  async function check(...steps: string[]) {
    let keys!: IDBRequest<IDBValidKey[]>;
    let values!: IDBRequest<unknown[]>;
    await withStore(host, 'readonly', store => {
      seen.delete(store.transaction);
      keys = store.getAllKeys();
      values = store.getAll();
    });
    assert.deepEqual([...seen.values()].map(items => items.join(' ')), steps);
    seen.clear();
    return keys.result.map((key, i) => [key, values.result[i]] as Row);
  }
  async function start() {
    briefs.dispatchEvent(new Event('change'));
    // Startup always reconciles. A restored record that already matches is only read.
    const rows = await check(name ? read : save);
    assert.ok(follow.visible);
    events.length = 0;
    return rows;
  }
  if (name) assert.deepEqual(await start(), samples[name]);
  const row = () => follow.find(host.taskItems!()[0]!)!;
  return { host, db, state, tasks, projects, log, flush, follow, row, hooks, events, check, start };
}

for (const name of Object.keys(samples) as Name[]) {
  test('restoring ' + name + ' preserves the record and inspecting it opens no transaction', async t => {
    const { follow, check, events } = await open(t, name);
    const visible = records(name).filter(row => name !== 'unreadable' || row.path === 'Society/Books.md');
    for (const row of visible) {
      assert.deepEqual(follow.find({ ...row, label: row.raw.slice(6) }), row);
      assert.deepEqual(follow.lookup(row), row);
    }
    const asked = ['asked', 'once', 'twice', 'undone', 'renamed', 'recovered'].includes(name);
    assert.deepEqual(follow.question, asked ? visible[0] : undefined);
    assert.equal(follow.projectQuestion?.path, name === 'project' ? project.path : undefined);
    await follow.poll();
    assert.deepEqual(await check(), samples[name]);
    assert.deepEqual(events, []);
  });
}

test('a quiet first scan, three plan changes and the next question keep the original ledger shape', async t => {
  const { follow, tasks, state, start, check, row } = await open(t);
  t.mock.method(crypto, 'randomUUID', () => records('legacy')[0]!.id, { times: 1 });
  assert.deepEqual(await start(), samples.legacy);
  state.quiet = false;
  await follow.poll();
  assert.deepEqual(await check(save), samples.normal);
  for (let n = 2; n <= 4; n++) {
    tasks[0]!.text = 'Print posters ⏳ 2027-01-0' + n + ' 📅 2027-01-12';
    follow.invalidate();
    await follow.poll();
    assert.equal(row().moves, n - 1);
    const saved = await check(save);
    if (n === 4) assert.deepEqual(saved, samples.moved);
  }
  state.now = new Date('2026-12-25T12:00Z');
  await follow.poll();
  const asked = written('asked');
  assert.deepEqual(await check(save), asked);
  assert.deepEqual(follow.question, ledger(asked).rows[0]);
});

test('an empty project is asked about once and retains its cooldown after a rescan', async t => {
  const { tasks, projects, state, start, follow, check } = await open(t);
  tasks.length = 0;
  projects.push(project);
  state.quiet = false;
  state.now = new Date('2026-12-25T12:01Z');
  assert.deepEqual(await start(), written('project'));
  assert.equal(follow.projectQuestion?.path, project.path);
  follow.invalidate();
  await follow.poll();
  assert.deepEqual(await check(read), written('project'));
});

test('two snoozes and undo preserve the previous reminder, stale or invalid answers never write', async t => {
  const { follow, row, check, events } = await open(t, 'asked');
  const original = row();
  assert.equal(await follow.respond(original, 'snooze', follow.today), false);
  assert.equal(await follow.respond(original, 'undo'), false);
  assert.deepEqual(await check(), samples.asked);
  assert.deepEqual(events, []);
  assert.equal(await follow.respond(original, 'snooze', '2026-12-27'), true);
  assert.deepEqual(await check(save), written('once'));
  const once = row();
  assert.equal(await follow.respond(once, 'snooze', '2026-12-30'), true);
  assert.deepEqual(await check(save), samples.twice);
  assert.deepEqual(row(), records('twice')[0]);
  assert.deepEqual(events, ['complete', 'change', 'refresh', 'complete', 'change', 'refresh']);
  events.length = 0;
  const stale = [once, { ...row(), previous: undefined }, { ...row(), reminder: '2026-12-29' }, { ...row(), raw: 'changed' },
    { ...row(), line: 5 }, { ...row(), id: 'other' }];
  for (const answer of stale) {
    assert.equal(await follow.respond(answer, 'ignore'), false);
    assert.deepEqual(await check(read), samples.twice);
  }
  assert.deepEqual(events, Array(stale.length).fill('complete'));
  assert.equal(await follow.respond(row(), 'undo'), true);
  const undone = written('undone');
  assert.deepEqual(await check(save), undone);
  assert.deepEqual(row(), ledger(undone).rows[0]);
});

test('renames survive an abort, pending rows stay on disk only and missing tasks leave an empty ledger', async t => {
  const { tasks, follow, row, check, state, hooks } = await open(t, 'twice');
  follow.renamed('Club', 'Society');
  tasks[0]!.path = 'Society/Plan.md';
  hooks.set('put follow-up/v1', tx => tx.abort());
  await assert.rejects(follow.poll());
  assert.deepEqual(await check(save), samples.twice);
  assert.equal(follow.visible, false);
  hooks.clear();
  await follow.poll();
  assert.deepEqual(await check(save), samples.renamed);
  const renamed = row();
  tasks[0]!.pending = true;
  tasks[0]!.line = 9;
  const other = records('unreadable')[0]!;
  tasks.push(task(other));
  t.mock.method(crypto, 'randomUUID', () => other.id, { times: 1 });
  follow.invalidate();
  await follow.poll();
  assert.deepEqual(await check(save), samples.unreadable);
  assert.equal(follow.lookup(renamed), undefined);
  assert.equal(follow.question, undefined);
  assert.equal(await follow.respond(renamed, 'ignore'), false);
  assert.deepEqual(await check(read), samples.unreadable);
  tasks[0]!.pending = false;
  state.now = new Date('2026-12-25T12:01Z');
  await follow.poll();
  assert.deepEqual(await check(save), samples.recovered);
  assert.equal(row().id, renamed.id);
  tasks.length = 0;
  follow.invalidate();
  await follow.poll();
  assert.deepEqual(await check(save), samples.removed);
  assert.equal(follow.question, undefined);
});

function checkIgnored(rows: Row[]) {
  const [key, entry] = rows[0]! as [string, JournalEvent];
  const { id, time, day } = entry;
  assert.equal(key, 'journal/' + day + '/' + time + '/' + id);
  const expected = written('ignored');
  expected[0] = [key, { ...expected[0]![1] as JournalEvent, id, time }];
  assert.deepEqual(rows, expected);
}

test('ignoring with logging disabled writes only the follow-up record', async t => {
  const { follow, row, check, events, state } = await open(t, 'undone');
  state.logging = false;
  assert.equal(await follow.respond(row(), 'ignore'), true);
  assert.deepEqual(await check(save), written('ignored').slice(1));
  assert.deepEqual(events, ['complete', 'change', 'refresh']);
});

test('an abort or a throwing journal callback rolls back both writes and leaves the old question visible', async t => {
  const { follow, row, check, log, events, hooks } = await open(t, 'undone');
  const before = row();
  const stage = log.stage;
  hooks.set('put journal', tx => tx.abort());
  await assert.rejects(follow.respond(before, 'ignore'), error => error === null);
  assert.deepEqual(await check(ignore), samples.undone);
  hooks.clear();
  log.stage = (...args) => { stage(...args); throw new Error('disk'); };
  await assert.rejects(follow.respond(before, 'ignore'), { name: 'AbortError' });
  assert.deepEqual(await check(ignore), samples.undone);
  assert.equal(follow.question, before);
  assert.deepEqual(events, ['abort', 'abort']);
  events.length = 0;
  log.stage = stage;
  log.flush = async () => { events.push('flush'); throw new Error('offline'); };
  assert.equal(await follow.respond(before, 'ignore'), true);
  checkIgnored(await check(ignore));
  assert.deepEqual(events, ['complete', 'change', 'refresh', 'flush']);
  assert.equal(follow.question, undefined);
  assert.deepEqual(row(), ledger(written('ignored')).rows[0]);
  assert.equal(await follow.respond(before, 'ignore'), false);
  checkIgnored(await check(read));
});

test('a real journal flush reads and removes its row in separate transactions after publication', async t => {
  const { follow, row, check, log, flush, events } = await open(t, 'undone');
  log.flush = flush;
  assert.equal(await follow.respond(row(), 'ignore'), true);
  const rows = await check(ignore, 'readonly default getAllKeys journal/', 'readonly default get journal', 'readwrite strict delete journal');
  assert.deepEqual(rows, written('ignored').slice(1));
  assert.deepEqual(events, ['complete', 'change', 'refresh', 'complete', 'complete', 'ignored', 'complete']);
});

test('withdrawal while opening still queues the read, and pausing after get stops reconciliation too', async t => {
  const { host, db, follow, row, state, hooks, check, events } = await open(t, 'undone');
  const before = row();
  let groups = 0;
  state.group = () => { groups++; };
  t.mock.method(host, 'databases', () => { queueMicrotask(() => { state.consent = false; }); return db; }, { times: 1 });
  assert.equal(await follow.respond(before, 'ignore'), false);
  assert.deepEqual(await check(read), samples.undone);
  assert.equal(follow.visible, false);
  state.consent = true;
  hooks.set('get follow-up/v1', () => { state.active = false; });
  assert.equal(await follow.respond(before, 'ignore'), false);
  assert.deepEqual(await check(read), samples.undone);
  assert.equal(groups, 0);
  assert.deepEqual(events, ['complete', 'complete']);
  state.active = true;
  assert.equal(row(), before);
});

test('invalidation during reconciliation stops the write and a throwing callback aborts the read', async t => {
  const { follow, row, state, check, events } = await open(t, 'undone');
  const before = row();
  state.group = () => { throw new Error('split'); };
  await assert.rejects(follow.respond(before, 'ignore'), { name: 'AbortError' });
  assert.deepEqual(await check(read), samples.undone);
  assert.equal(row(), before);
  state.group = () => follow.invalidate();
  assert.equal(await follow.respond(before, 'ignore'), false);
  assert.deepEqual(await check(read), samples.undone);
  assert.equal(follow.visible, false);
  assert.deepEqual(events, ['abort', 'change', 'complete']);
});

test('revoking access at commit keeps both written rows but skips publication and flushing', async t => {
  const { follow, row, state, hooks, check, events } = await open(t, 'undone');
  const before = row();
  hooks.set('put journal', tx => tx.addEventListener('complete', () => { state.consent = false; }));
  assert.equal(await follow.respond(before, 'ignore'), false);
  checkIgnored(await check(ignore));
  assert.deepEqual(events, ['complete']);
  state.consent = true;
  assert.equal(row(), before);
});
