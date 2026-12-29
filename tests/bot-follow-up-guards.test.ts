import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { Briefs } from '../src/bot/briefs';
import { FollowUps, type Follow } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import type { Splits } from '../src/bot/split';
import { withStore } from '../src/bot/storage/database';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';

// When a check-in may ask, how often, and what stops it from saving. The records are written first,
// as an earlier session would have left them, so each limit is met exactly.
const ACCESS = 'tangrow-bot-v1';
const access: Partial<Authorization> = {
  version: 1, connection: 'codex', recipient: 'synthetic', model: 'test', folders: ['Work'], memory: false, log: false,
  briefConsent: 'consent', followUps: true
};
const key = ['follow-up', 'v1'];
const today = '2026-12-25';
const path = 'Work/Plan.md';
interface Ledger { day: string; count: number; next: number; rows: Partial<Follow>[]; latest?: string; project?: string; askedProjects?: [string, string][] }

async function until(condition: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.fail('condition not reached');
}

/** A task that is overdue, so it may be asked about at once. */
const overdue = (title: string) => title + ' 📅 2026-12-01';
const row = (title: string, line: number, patch: Partial<Follow> = {}): Partial<Follow> => ({
  id: title, path, line, raw: '- [ ] ' + overdue(title), title, list: 'today', linked: 0, due: '2026-12-01',
  first: '2026-12-01', changed: '2026-12-01', since: '2026-12-24', moves: 0, history: [], ...patch
});

async function fixture(titles: string[] = ['Call'], ledger?: Partial<Ledger>, projects: string[] = []) {
  const local = new Map<string, unknown>([[ACCESS, access], [SCHEDULE_KEY, { active: true, brief: false, time: '08:30', weekends: true, limit: 40, epoch: 'one' }]]);
  const db = new IDBFactory();
  const state = { now: new Date(2026, 11, 25, 12), quiet: false, opened: 0, opening: () => {}, onQuiet: () => {}, unreadable: [] as string[] };
  const watchers = new Set<() => void>();
  const tasks = titles.map((title, line) => ({ path, line, text: overdue(title), done: false }));
  const host = {
    databases: () => { state.opened++; state.opening(); return db; }, vaultId: () => 'synthetic', today: () => dayKey(state.now.getTime()),
    loadLocal: (name: string) => structuredClone(local.get(name)), saveLocal: (name: string, value: unknown) => { local.set(name, structuredClone(value)); },
    index: () => ({ ready: true, exclusions: {}, laterTag: 'later', tasks, notes: [path, 'Work/Other.md'].map(path => ({ path, modified: 1 })),
      projects: projects.map(name => ({ path: name, name, notePath: null, status: 'unknown', tasks: [], notes: [] })),
      original: (task: { text: string }) => '- [ ] ' + task.text }),
    taskItems: () => tasks.map(task => ({ ...task, label: task.text, key: String(task.line), noteName: 'Plan', modified: 1, status: ' ',
      pending: state.unreadable.includes(task.path), display: parseTaskDisplay(task.text), projects: [], areas: [], inSortScope: false })),
    automatic: { now: () => state.now, desktop: () => true, quiet: () => { state.onQuiet(); return state.quiet; },
      watch: (run: () => void) => { watchers.add(run); return () => { watchers.delete(run); }; } }
  } as unknown as BotHost;
  if (ledger) await withStore(host, 'readwrite', store => { store.put({ day: today, count: 0, next: 0, rows: [], ...ledger }, key); });
  const briefs = Object.assign(new EventTarget(), { started: true, approved: true, active: true, settings: { questions: true } });
  const follow = new FollowUps(host, briefs as unknown as Briefs, { group: () => undefined } as unknown as Splits);
  const sync = () => { briefs.dispatchEvent(new Event('change')); };
  const saved = async () => {
    let read!: IDBRequest<Ledger | undefined>;
    await withStore(host, 'readonly', store => { read = store.get(key); });
    state.opened--;
    return read.result!;
  };
  const start = async () => { sync(); await until(() => follow.visible); };
  const at = (day: number, hour: number, minute = 0, second = 0, ms = 0) => { state.now = new Date(2026, 11, day, hour, minute, second, ms); };
  return { host, local, state, tasks, watchers, briefs, follow, sync, saved, start, at };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

test('the next question waits three hours, also after a restart', async () => {
  const now = new Date(2026, 11, 25, 12).getTime();
  for (const [next, asked] of [[now + 1, false], [now, true]] as const) {
    const f = await fixture(['Call'], { next, count: 1 });
    await f.start();
    const saved = await f.saved();
    assert.equal(!!saved.latest, asked);
    assert.equal(saved.count, asked ? 2 : 1);
    assert.equal(saved.next, asked ? now + 3 * 60 * 60 * 1000 : next);
  }
});

test('five questions a day, counted again the next day but never on an earlier one', async () => {
  const count = async (ledger: Partial<Ledger>) => { const f = await fixture(['Call'], ledger); await f.start(); const { count, day, latest } = await f.saved(); return [count, day, latest]; };
  assert.deepEqual(await count({ count: 4, rows: [row('Call', 0)] }), [5, today, 'Call']);
  assert.deepEqual(await count({ count: 5, rows: [row('Call', 0)] }), [5, today, undefined]);
  assert.deepEqual(await count({ count: 5, day: '2026-12-24', rows: [row('Call', 0)] }), [1, today, 'Call']);
  // The clock went back, or another device was ahead.
  assert.deepEqual(await count({ count: 2, day: '2026-12-26', rows: [row('Call', 0)] }), [2, '2026-12-26', undefined]);
});

test('an unanswered task rests for three days, and a reminder waits for its own day', async () => {
  const asked = async (patch: Partial<Follow>) => { const f = await fixture(['Call'], { rows: [row('Call', 0, patch)] }); await f.start(); return !!(await f.saved()).latest; };
  assert.equal(await asked({ asked: '2026-12-23' }), false);
  assert.equal(await asked({ asked: '2026-12-22' }), true);
  assert.equal(await asked({ asked: today, reminder: '2026-12-26' }), false);
  assert.equal(await asked({ asked: today, reminder: today }), true);
});

test('a project without tasks also rests for three days, even while it is missing from the list', async () => {
  const f = await fixture([], { askedProjects: [['Work/A', '2026-12-23'], ['Work/B', '2026-12-22'], ['Gone/New', '2026-12-23'], ['Gone/Old', '2026-12-22']] }, ['Work/A', 'Work/B']);
  await f.start();
  const saved = await f.saved();
  assert.equal(saved.project, 'Work/B');
  assert.deepEqual(saved.askedProjects, [['Work/A', '2026-12-23'], ['Work/B', today], ['Gone/New', '2026-12-23']]);
  const g = await fixture([], { askedProjects: [['Work/A', '2026-12-23']] }, ['Work/A']);
  await g.start();
  assert.equal((await g.saved()).project, undefined);
});

test('focus records the tasks without asking, then asks once when it ends', async () => {
  const f = await fixture();
  f.state.quiet = true;
  await f.start();
  assert.deepEqual([(await f.saved()).count, f.follow.question], [0, undefined]);
  const opened = f.state.opened;
  for (let i = 0; i < 3; i++) await f.follow.poll();
  assert.equal(f.state.opened, opened, 'no work while focus lasts');
  f.state.quiet = false;
  await f.follow.poll();
  await f.follow.poll();
  assert.equal((await f.saved()).count, 1);
  assert.ok(f.follow.question);
});

test('a wake does nothing before the next question is due, except on a new day', async () => {
  const f = await fixture();
  await f.start();
  const opened = f.state.opened;
  const wake = async () => { for (const run of f.watchers) run(); await new Promise(resolve => setTimeout(resolve, 10)); };
  f.at(25, 14, 59, 59, 999);
  await wake();
  assert.equal(f.state.opened, opened);
  f.at(25, 15);
  await wake();
  assert.equal(f.state.opened, opened + 1);

  const g = await fixture(['Call'], { next: new Date(2026, 11, 26, 12).getTime() });
  await g.start();
  const before = g.state.opened;
  g.at(26, 0, 1);
  await g.follow.poll();
  assert.equal(g.state.opened, before + 1);
});

test('wakes that arrive together save once', async () => {
  const f = await fixture();
  await f.start();
  const opened = f.state.opened;
  f.at(25, 15);
  await Promise.all([f.follow.poll(), f.follow.poll(), f.follow.poll()]);
  assert.equal(f.state.opened, opened + 1);
  assert.equal((await f.saved()).day, today);
});

test('tasks that cannot be read yet are looked at again after a minute, without using up a question', async () => {
  const f = await fixture(['Call'], undefined, ['Work/A']);
  f.state.unreadable = [path];
  await f.start();
  assert.deepEqual([(await f.saved()).count, (await f.saved()).next], [0, 0]);
  const opened = f.state.opened;
  f.state.unreadable = [];
  f.at(25, 12, 0, 59, 999);
  await f.follow.poll();
  assert.equal(f.state.opened, opened);
  f.at(25, 12, 1);
  await f.follow.poll();
  assert.equal((await f.saved()).count, 1);
  assert.equal(f.follow.question?.title, 'Call');

  // With one readable note the question is asked now, and the other note is still read again soon.
  const g = await fixture(['Call', 'Write']);
  g.tasks[1]!.path = 'Work/Other.md';
  g.state.unreadable = ['Work/Other.md'];
  await g.start();
  assert.equal((await g.saved()).count, 1);
  g.state.unreadable = [];
  g.at(25, 12, 1);
  await g.follow.poll();
  assert.deepEqual((await g.saved()).rows.map(r => r.title), ['Call', 'Write']);
  assert.equal((await g.saved()).count, 1);

  // A question that is due sooner than that is not put off.
  const next = new Date(2026, 11, 25, 12, 0, 30).getTime();
  const h = await fixture(['Call', 'Write'], { next });
  h.tasks[1]!.path = 'Work/Other.md';
  h.state.unreadable = ['Work/Other.md'];
  await h.start();
  h.at(25, 12, 0, 30);
  await h.follow.poll();
  assert.equal((await h.saved()).count, 1);
});

const ENDINGS: Record<string, (f: Fixture) => void> = {
  'check-ins off': f => { f.local.set(ACCESS, { ...access, followUps: undefined }); }, 'access removed': f => { f.local.delete(ACCESS); },
  'paused': f => { f.local.set(SCHEDULE_KEY, { ...f.local.get(SCHEDULE_KEY) as object, active: false }); }, 'midnight': f => f.at(26, 0, 1),
  'not approved': f => { f.briefs.approved = false; }, 'the tasks changed': f => f.follow.invalidate()
};

test('nothing is saved if access, the day or the tasks change while the records are opened or updated', async () => {
  for (const [name, change] of Object.entries(ENDINGS)) for (const stage of ['opening', 'onQuiet'] as const) {
    const f = await fixture(['Call'], { rows: [row('Call', 0)] });
    const before = await f.saved();
    let done = false;
    f.state[stage] = () => {
      // Focus is asked about once before the records are opened. The second time is inside the transaction.
      if (done || stage === 'onQuiet' && !f.state.opened) return;
      done = true;
      f.briefs.started = false;
      change(f);
    };
    f.state.opened = 0;
    f.sync();
    await until(() => done);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(await f.saved(), before, name + ' · ' + stage);
    assert.equal(f.follow.visible, false);
  }
});

test('a change that arrives just after saving is not hidden behind the older result', async (t: TestContext) => {
  const f = await fixture();
  await f.start();
  f.at(25, 15);
  const put = IDBObjectStore.prototype.put;
  const mock = t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, ...args: Parameters<typeof put>) {
    f.follow.invalidate();
    return put.apply(this, args);
  });
  await f.follow.poll();
  mock.mock.restore();
  assert.equal(f.follow.visible, false);
  await f.follow.poll();
  assert.equal(f.follow.visible, true);
});

test('results are hidden and the wake listener is removed as soon as check-ins may not run', async () => {
  for (const [name, change] of Object.entries(ENDINGS)) {
    if (name === 'midnight') continue; // The next wake replaces the list.
    const f = await fixture();
    await f.start();
    change(f);
    assert.equal(f.follow.visible, false, name);
    assert.deepEqual([f.follow.question, f.follow.highlights, f.follow.projects], [undefined, [], []], name);
  }
  const off: ((f: Fixture) => void)[] = [f => { f.briefs.approved = false; }, f => { f.briefs.active = false; }, f => { f.briefs.started = false; }, ENDINGS['check-ins off']!];
  for (const change of off) {
    const f = await fixture();
    await f.start();
    assert.equal(f.watchers.size, 1);
    change(f);
    f.sync();
    assert.equal(f.watchers.size, 0);
    const opened = f.state.opened;
    await f.follow.poll();
    assert.equal(f.state.opened, opened);
  }
});

test('a new consent replaces the old listener instead of adding one', async () => {
  const f = await fixture();
  await f.start();
  f.local.set(ACCESS, { ...access, briefConsent: 'other' });
  f.sync();
  assert.equal(f.watchers.size, 1);
  await until(() => f.follow.visible);
});
