import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import type { Briefs } from '../src/bot/briefs';
import { FollowUps, signal, type Follow } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import type { Schedule } from '../src/bot/scheduler';
import type { Splits } from '../src/bot/split';
import { withStore } from '../src/bot/storage/database';
import type { Ledger } from '../src/bot/storage/follow-up';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';
import { app } from './fixtures/bot-app';

const day = '2026-12-25';
const now = new Date(2026, 11, 25, 1).getTime();
const interval = 3 * 60 * 60 * 1000;
const key = ['follow-up', 'v1'];
const path = 'Work/Plan.md';
const task = (title: string, line: number) => ({ path, line, text: title + ' 📅 2020-01-01', done: false });

async function fixture(titles = ['Call'], ledger: Partial<Ledger> = {}, projects: string[] = []) {
  const db = new IDBFactory();
  const auth: Authorization = { version: 1, connection: 'local', recipient: 'test', model: 'fake', folders: ['Work'],
    memory: false, log: false, briefConsent: 'one', followUps: true };
  const settings: Schedule = { active: true, questions: true, brief: false, time: '08:30', weekends: true, limit: 40 };
  const tasks = titles.map(task);
  const state = { time: now, quiet: false, ready: true, readable: true, scans: 0, refreshes: 0 };
  const host: BotHost = {
    today: () => dayKey(state.time), vaultId: () => 'synthetic', databases: () => db,
    loadLocal: k => k === SCHEDULE_KEY ? settings : k === 'tangrow-bot-v1' ? structuredClone(auth) : undefined,
    saveLocal: () => assert.fail(), connections: () => [], note: () => null, read: async () => assert.fail(),
    request: async () => assert.fail('local only'),
    automatic: { now: () => new Date(state.time), quiet: () => state.quiet, desktop: () => true, watch: () => () => {} },
    index: () => ({ ready: state.ready, exclusions: {}, laterTag: 'later', tasks, notes: [{ path, modified: 1 }],
      projects: projects.map(path => ({ path, name: path, notePath: null, status: 'open', tasks: [], notes: [] })),
      original: item => state.readable ? '- [ ] ' + item.text : undefined }),
    taskItems: () => {
      state.scans++;
      return tasks.map(item => ({ ...item, label: item.text, key: String(item.line), noteName: 'Plan', modified: 1,
        status: ' ', pending: false, display: parseTaskDisplay(item.text), projects: [], areas: [], inSortScope: false }));
    },
    ...app({ refresh() { state.refreshes++; } } as BotHost['ui'])
  };
  const briefs = Object.assign(new EventTarget(), { started: true, approved: true, active: true, settings });
  const follow = new FollowUps(host, briefs as unknown as Briefs, { group: () => undefined } as unknown as Splits);
  await withStore(host, 'readwrite', store => store.put({ day, count: 0, next: 0, rows: [], ...ledger }, key));
  const saved = async () => {
    let read!: IDBRequest<Ledger>;
    await withStore(host, 'readonly', store => { read = store.get(key); });
    return read.result;
  };
  const start = async () => { briefs.dispatchEvent(new Event('change')); return saved(); };
  const poll = async (time: number) => { state.time = time; await follow.poll(); return saved(); };
  return { host, auth, settings, state, tasks, briefs, follow, start, poll };
}

test('a poll begun without follow-up permission cannot use a later grant', async t => {
  const { host, auth, state, follow, start, poll } = await fixture(['Call', 'Write']);
  const before = await start();
  const load = host.loadLocal;
  let first = true;
  t.mock.method(host, 'loadLocal', (key: string) => {
    if (key !== 'tangrow-bot-v1' || !first) return load(key);
    first = false;
    return { ...auth, followUps: undefined };
  });
  follow.invalidate();
  assert.deepEqual(await poll(before.next), before);
  assert.equal(state.scans, 1);
});

test('pausing or withdrawing access during the desktop check hides an existing question', async () => {
  for (const change of ['pause', 'remove', 'removing']) {
    const { host, settings, follow, start } = await fixture();
    await start();
    assert.ok(follow.question);
    host.automatic!.desktop = () => {
      if (change === 'pause') settings.active = false;
      else host.loadLocal = key => key === SCHEDULE_KEY ? settings
        : change === 'removing' ? { version: 1, removing: true } : undefined;
      return true;
    };
    assert.equal(follow.question, undefined, change);
  }
});

test('a detached clock stops polling before reading settings, and paused answers skip scanning', async t => {
  const { host, settings, state, follow, start } = await fixture();
  await start();
  const original = follow.question!;
  settings.active = false;
  assert.equal(await follow.respond(original, 'ignore'), false);
  assert.equal(state.scans, 1);
  host.automatic = undefined;
  const load = t.mock.method(host, 'loadLocal');
  await follow.poll();
  assert.equal(load.mock.callCount(), 0);
});

test('a check in progress stops with its listener even if the grant still exists', async t => {
  const { host, briefs, follow, start } = await fixture();
  await start();
  assert.ok(follow.visible);
  t.mock.method(host.automatic!, 'now', () => {
    briefs.started = false;
    briefs.dispatchEvent(new Event('change'));
    return new Date(now);
  }, { times: 1 });
  assert.equal(follow.visible, false);
});

for (const stage of ['read', 'commit'] as const) {
  for (const change of ['briefConsent', 'epoch', 'questionEpoch', 'quiet'] as const) {
    test(`${change} changes at ledger ${stage} before a question is shown`, async t => {
      const { auth, settings, state, tasks, follow, start, poll } = await fixture();
      const before = await start();
      tasks.push(task('Write', 1));
      follow.invalidate();
      const switchDuringPoll = () => {
        if (change === 'briefConsent') auth.briefConsent = 'two';
        else if (change === 'quiet') state.quiet = true;
        else settings[change] = 'two';
      };
      const get = IDBObjectStore.prototype.get;
      t.mock.method(IDBObjectStore.prototype, 'get', function(this: IDBObjectStore, ...args: Parameters<typeof get>) {
        const request = get.apply(this, args);
        if (stage === 'read') switchDuringPoll();
        else this.transaction.addEventListener('complete', switchDuringPoll);
        return request;
      }, { times: 1 });
      const result = await poll(now + interval);
      assert.equal(follow.question?.title, undefined);
      if (change === 'briefConsent' || change === 'epoch') {
        assert.equal(state.refreshes, 1);
        assert.equal(follow.visible, false);
        if (stage === 'read') assert.deepEqual(result, before);
        else assert.equal(result.count, 2);
      } else {
        assert.equal(follow.highlights.length, 2);
        assert.equal(result.count, stage === 'read' ? 1 : 2);
        assert.equal(result.next, now + interval * result.count);
        state.quiet = false;
        await follow.poll();
        assert.equal(follow.question?.title, 'Write');
        assert.equal(state.scans, stage === 'read' ? 3 : 2);
      }
    });
  }
}

test('edits refresh the list during focus and with questions off, without spending a slot', async () => {
  const { follow, state, settings, tasks, start, poll } = await fixture();
  const first = await start();
  state.quiet = true;
  tasks.push(task('Write', 1));
  follow.invalidate();
  const quiet = await poll(now + 1);
  assert.deepEqual(follow.highlights.map(row => row.title), ['Call', 'Write']);
  assert.equal(follow.question?.title, undefined);
  state.quiet = false;
  assert.deepEqual(await poll(now + 2), quiet);
  assert.equal(follow.question?.id, first.latest);
  assert.equal(state.scans, 2);
  settings.questions = false;
  tasks.push(task('Read', 2));
  follow.invalidate();
  const off = await poll(first.next);
  assert.equal(follow.highlights.length, 3);
  assert.equal(follow.question?.title, undefined);
  assert.deepEqual([off.next, off.count], [first.next, first.count]);
  settings.questions = true;
  assert.equal((await poll(first.next)).count, 2);
  assert.equal(follow.question?.title, 'Write');
});

test('an unavailable index and missing original text preserve the row until the retry', async () => {
  const { follow, state, start, poll } = await fixture();
  const first = await start();
  state.ready = false;
  follow.invalidate();
  assert.deepEqual(await poll(first.next), first);
  assert.equal(follow.visible, false);
  state.ready = true;
  state.readable = false;
  assert.deepEqual(await poll(first.next), first);
  assert.equal(follow.highlights.length, 0);
  state.readable = true;
  await poll(first.next + 59_999);
  assert.equal(state.scans, 2);
  await poll(first.next + 60_000);
  assert.equal(follow.highlights[0]?.id, first.latest);
});

test('midnight refreshes the list but keeps the remaining wait from yesterday', async () => {
  const { state, start, poll } = await fixture(['Call', 'Write'], { day: '2026-12-24' });
  state.time = now - 2 * 60 * 60 * 1000;
  const first = await start();
  assert.deepEqual(await poll(now), first);
  assert.equal(state.scans, 2);
  const second = await poll(first.next);
  assert.deepEqual([second.day, second.count, second.rows[1]?.asked], [day, 1, day]);
});

const tomorrow = '2026-12-26';
const ahead = '2026-12-27';
const row = (title: string, line: number, patch: Partial<Follow>): Follow => ({
  id: title, path, line, raw: '- [ ] ' + task(title, line).text, title, list: 'today', linked: 0, due: '2020-01-01',
  first: day, changed: day, since: day, moves: 0, history: [], ...patch
});

test('a wake recovers from a fast clock on the same day without a note change', async () => {
  const { state, start, poll } = await fixture(['Call', 'Write']);
  state.time = now + 1;
  const first = await start();
  assert.deepEqual(await poll(now + 1), first);
  assert.equal(state.scans, 1);
  const recovered = await poll(now);
  assert.equal(recovered.count, 2);
  assert.equal(recovered.next, now + interval);
});

test('on restart only a wait longer than three hours is discarded', async () => {
  for (const extra of [0, 1]) {
    const { start } = await fixture(['Call'], { next: now + interval + extra });
    const result = await start();
    assert.equal(result.count, extra);
    assert.equal(result.next, now + interval);
  }
});

test('a ledger more than one day ahead returns to today without a fresh quota', async () => {
  for (const [count, next] of [[4, 0], [5, now + 2 * interval]] as const) {
    const { start } = await fixture(['Call'], { day: ahead, count, next });
    const result = await start();
    assert.deepEqual([result.day, result.count, result.next], [day, 5, now + interval]);
    assert.equal(result.rows[0]?.asked, count === 4 ? day : undefined);
  }
});

test('a one-day difference preserves the ledger without scanning on every wake', async () => {
  const next = now + 24 * 60 * 60 * 1000;
  const { start, poll, state } = await fixture(['Call'], { day: tomorrow, count: 2, next });
  const before = await start();
  assert.deepEqual([before.day, before.count, before.next, before.latest], [tomorrow, 2, next, undefined]);
  assert.deepEqual(await poll(now + 15_000), before);
  assert.equal(state.scans, 1);
});

test('the first empty check after a clock correction starts a normal wait across restart', async () => {
  const empty = await fixture([], { next: now + 2 * interval });
  const saved = await empty.start();
  assert.equal(saved.next, now + interval);
  const restored = await fixture(['Call'], saved);
  assert.equal((await restored.start()).count, 0);
  assert.equal((await restored.poll(saved.next)).count, 1);
});

test('a wrong wait is corrected on disk even when nothing is left to ask', async () => {
  const { start } = await fixture(['Call'], { count: 1, next: now + 2 * interval, rows: [row('Call', 0, { asked: day })] });
  const saved = await start();
  assert.deepEqual([saved.count, saved.next], [1, now + interval]);
});

test('only the selected task loses a far-future cooldown, and snooze dates survive', async () => {
  const rows = [row('Near', 0, { asked: tomorrow }), row('Far', 1, { asked: ahead }),
    row('Later', 2, { asked: ahead }), row('Snoozed', 3, { asked: ahead, reminder: '2027-01-02', previous: '2027-01-01' })];
  const { start } = await fixture(rows.map(r => r.title), { rows });
  const result = await start();
  assert.equal(result.latest, 'Far');
  assert.deepEqual(result.rows.map(r => r.asked), [tomorrow, day, ahead, ahead]);
  assert.equal(result.rows[3]?.reminder, '2027-01-02');
  assert.equal(result.rows[3]?.previous, '2027-01-01');
});

test('only the selected project loses a far-future cooldown, including after an absence', async () => {
  const { start } = await fixture([], { askedProjects: [
    ['Near', tomorrow], ['Far', ahead], ['Later', ahead], ['Absent', ahead]
  ] }, ['Near', 'Far', 'Later']);
  const result = await start();
  assert.equal(result.project, 'Far');
  assert.deepEqual(result.askedProjects, [['Near', tomorrow], ['Far', day], ['Later', ahead], ['Absent', ahead]]);
});

test('future since and changed still delay Today and idle signals', () => {
  const today = row('Today', 0, { due: undefined, since: ahead });
  const idle = row('Idle', 1, { due: undefined, list: 'upcoming', since: '2026-12-01', changed: ahead });
  assert.equal(signal(today, day), undefined);
  assert.equal(signal(today, '2026-12-29'), 'today');
  assert.equal(signal(idle, day), undefined);
  assert.equal(signal(idle, '2027-01-10'), 'idle');
});

test('a temporary jump years into the past preserves tasks and user dates, then normal limits apply', async () => {
  const { start, poll } = await fixture(['Remind', 'A', 'B', 'C', 'D', 'E', 'F'], {
    rows: [row('Remind', 0, { reminder: '2027-01-02', previous: '2027-01-01' })], next: now + interval
  });
  const dates = (ledger: Ledger) => ledger.rows.map(r => [r.id, r.since, r.changed, r.reminder, r.previous]);
  const original = dates(await start());
  assert.deepEqual(dates(await poll(new Date(2023, 0, 1, 12).getTime())), original);
  const restored = await poll(now + interval);
  assert.deepEqual(dates(restored), original);
  assert.equal(restored.count, 1);
  for (let i = 2; i <= 6; i++) {
    const due = now + i * interval;
    assert.equal((await poll(due - 1)).count, i - 1);
    assert.equal((await poll(due)).count, Math.min(i, 5));
  }
});
