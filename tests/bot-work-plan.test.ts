import assert from 'node:assert/strict';
import test from 'node:test';
import { plan, type PlanInput, type WorkPlan } from '../src/bot/work-plan';

type Candidate = PlanInput['candidates'][number];
type Row = NonNullable<ReturnType<PlanInput['records']['get']>>;
const friday = '2026-03-06', saturday = '2026-03-07', yesterday = '2026-03-08', today = '2026-03-09', tomorrow = '2026-03-10';
const at = (time: string, day = today) => new Date(day + 'T' + time).getTime();
const now = at('09:00'), midnight = at('00:00', tomorrow), minute = 60_000, interval = 180 * minute;
const settings: PlanInput['settings'] = { active: true, brief: true, weekends: true, time: '08:30', limit: 40 };
const usage = { used: 0, knowledge: 0 };
// Ids sort against the order of work, so that order cannot come from them.
const brief = { id: 'z', kind: 'brief', day: today } as const;
const future = { ...brief, id: 'future', day: tomorrow };
const prep = { id: 'b', kind: 'proactive' } as const;
const pile = { id: 'a', kind: 'pile', sourceDay: yesterday } as const;
const poll = { id: 'f', kind: 'follow-up' } as const;
const empty: WorkPlan = { poll: [], show: [], stop: [], unknown: [] };
const row = ({ id, kind }: Candidate, state: Row['state'], day = today, due?: number): [string, Row] =>
  [id, { kind, state, day, due }];
function input(candidates: Candidate[], rows: [string, Row][] = [], patch: Partial<PlanInput> = {}): PlanInput {
  return { now, desktop: true, quiet: false, settings, usage, candidates, records: new Map(rows), running: new Set(), ...patch };
}

test('only work that was never sent can start again, and only if nobody is working on it', () => {
  for (const state of ['todo', 'preparing', 'sent', 'ready', 'waiting', 'done', 'stopped', 'unknown'] as const) {
    const rows = [row(prep, state)];
    const again = state === 'todo' || state === 'preparing';
    assert.deepEqual(plan(input([prep, pile, poll], rows)), { ...empty, poll: ['f'], model: again ? 'b' : 'a',
      show: state === 'ready' ? ['b'] : [], unknown: state === 'sent' ? ['b'] : [] }, state);
    // One request at a time: a live one also holds back the rest.
    assert.deepEqual(plan(input([prep, pile, poll], rows, { running: new Set(['b']) })), { ...empty, poll: ['f'] }, state);
  }
});

test('a check-in and a finished result do not wait for the model, nor the model for them', () => {
  const rows = [row(poll, 'preparing'), row(prep, 'ready')];
  assert.deepEqual(plan(input([brief, poll], rows, { running: new Set(['f']) })), { ...empty, model: 'z', show: ['b'] });
  assert.deepEqual(plan(input([brief, poll], [row(pile, 'sent'), row(prep, 'ready')], { running: new Set(['a']) })),
    { ...empty, poll: ['f'], show: ['b'] });
  // A lock without a record may be a request.
  assert.equal(plan(input([brief], [], { running: new Set(['other']) })).model, undefined);
});

test('the brief goes first, then preparation, then organizing, chosen again after every note', () => {
  const second = { ...pile, id: 'c' };
  const work = [second, prep, brief, pile];
  for (const [count, id] of ['z', 'b', 'a', 'c', undefined].entries()) {
    const done = [brief, prep, pile, second].slice(0, count).map(c => row(c, 'done'));
    assert.equal(plan(input(work, done)).model, id);
  }
  // A brief that becomes due while notes are being organized comes before the next note.
  const retry = row(brief, 'todo', today, now + minute);
  assert.equal(plan(input([second, pile, brief], [retry])).model, 'a');
  assert.equal(plan(input([second, pile, brief], [retry, row(pile, 'done')], { now: now + minute })).model, 'z');
});

test('two windows reporting the same work, in any order, give one plan and change nothing', () => {
  const tasks = [poll, { ...poll, id: 'e' }, poll, { ...prep, changedAt: now }, prep, pile, pile];
  const rows = (['ready', 'sent', 'todo'] as const).flatMap(state =>
    ['2', '1'].map(n => row({ ...prep, id: state + n }, state, yesterday)));
  rows.push(row({ ...poll, id: 'old2' }, 'todo', yesterday), row({ ...poll, id: 'old1' }, 'todo', yesterday));
  const expected = { model: 'a', poll: ['e', 'f'], show: ['ready1', 'ready2'], stop: ['old1', 'old2'], unknown: ['sent1', 'sent2'] };
  for (const candidates of [tasks, [...tasks].reverse()]) for (const records of [rows, [...rows].reverse()]) {
    const data = input(candidates, records);
    const before = structuredClone(data);
    [...Object.values(data), ...candidates, ...data.records.values(), data].forEach(Object.freeze);
    assert.deepEqual(plan(data), expected);
    assert.deepEqual(data, before);
  }
});

test('after three days asleep only today is made up for, but older notes can still be organized', () => {
  const old = { ...brief, id: 'old', day: friday };
  const data = input([old, brief, future, pile], [row(old, 'preparing', friday), row(prep, 'todo', yesterday),
    row({ ...prep, id: 'lost' }, 'sent', yesterday)]);
  assert.deepEqual(plan(data), { ...empty, model: 'z', stop: ['old'], unknown: ['lost'] });
  assert.equal(plan({ ...data, candidates: [old, future, pile] }).model, 'a');
  assert.deepEqual(plan(input([prep], [row(prep, 'preparing', yesterday)])), { ...empty, model: 'b' });
  assert.equal(plan(input([old, future])).model, undefined);
  assert.equal(plan(input([{ ...pile, sourceDay: today }])).model, undefined);
  assert.deepEqual(plan(input([], [row(old, 'ready', friday)])), empty);
  assert.deepEqual(plan(input([], [row(pile, 'ready', friday)])).show, ['a']);
  // Another window is still finishing it.
  assert.deepEqual(plan(input([], [row(old, 'preparing', friday)], { running: new Set(['old']) })), empty);
});

test('one brief a day, with old briefs and follow-ups stopped at midnight', () => {
  const early = { settings: { ...settings, time: '00:00' } };
  assert.deepEqual(plan(input([brief], [], { ...early, now: midnight - minute })), { ...empty, model: 'z' });
  for (const state of ['todo', 'preparing'] as const) {
    const data = input([brief, future, poll], [row(brief, state), row(poll, state)], early);
    assert.deepEqual(plan({ ...data, now: midnight - minute }), { ...empty, model: 'z', poll: ['f'] });
    assert.deepEqual(plan({ ...data, now: midnight + minute }), { ...empty, model: 'future', stop: ['f', 'z'] });
  }
  for (const state of ['sent', 'ready', 'waiting', 'done', 'stopped', 'unknown'] as const) {
    assert.equal(plan(input([brief], [row({ ...brief, id: 'other' }, state)])).model, undefined, state);
  }
});

const oldPile = { ...pile, sourceDay: '2026-03-05' };
for (const job of [oldPile, prep]) {
  for (const state of ['todo', 'preparing'] as const) {
    test(`${state} ${job.kind} can resume across midnight while its source still reports it`, () => {
      const data = input([job], [row(job, state)], { settings: { ...settings, time: '00:00' } });
      const expected = { ...empty, model: job.id };
      assert.deepEqual(plan({ ...data, now: midnight - minute }), expected);
      assert.deepEqual(plan({ ...data, now: midnight + minute }), expected);
      assert.deepEqual(plan({ ...data, now: midnight + minute, candidates: [] }), empty);
      assert.deepEqual(plan({ ...data, now: midnight + minute, running: new Set([job.id]) }), empty);
    });

    test(`${state} ${job.kind} still respects timing and limits three days later`, () => {
      const data = input([job], [row(job, state, friday)]);
      const expected = { ...empty, model: job.id };
      assert.deepEqual(plan({ ...data, quiet: true }), empty);
      assert.deepEqual(plan({ ...data, usage: { ...usage, used: settings.limit } }), empty);
      assert.deepEqual(plan({ ...data, usage: { used: 12, knowledge: 12 } }), job.kind === 'pile' ? empty : expected);
      assert.deepEqual(plan({ ...data, now: at('08:29') }), job.kind === 'pile' ? empty : expected);
      assert.deepEqual(plan({ ...data, now: at('08:30'), usage: { used: 39, knowledge: 11 } }), expected);
      const edited = { ...data, candidates: [{ ...job, changedAt: now }] };
      const retry = input([job], [row(job, state, friday, now + minute)]);
      for (const waiting of [edited, retry]) {
        assert.deepEqual(plan({ ...waiting, now: now + minute - 1 }), empty);
        assert.deepEqual(plan({ ...waiting, now: now + minute }), expected);
      }
    });
  }
}

test('after three days the new brief still precedes interrupted preparation and organizing', () => {
  const jobs = [oldPile, prep, brief];
  const rows = [row(oldPile, 'preparing', friday), row(prep, 'todo', friday)];
  assert.deepEqual(plan(input(jobs, rows)), { ...empty, model: 'z' });
  rows.push(row(brief, 'done'));
  assert.deepEqual(plan(input(jobs, rows)), { ...empty, model: 'b' });
  rows.push(row(prep, 'done'));
  assert.deepEqual(plan(input(jobs, rows)), { ...empty, model: 'a' });
});

test('sent work is still unknown three days later and never offered again', () => {
  const jobs = [oldPile, prep, poll, { ...brief, day: friday }];
  const data = input(jobs, jobs.map(job => row(job, 'sent', friday)));
  assert.deepEqual(plan({ ...data, running: new Set(jobs.map(job => job.id)) }), empty);
  assert.deepEqual(plan(data), { ...empty, unknown: ['a', 'b', 'f', 'z'] });
});

test('a missing or repeated hour still gives one brief', () => {
  for (const [day, time] of [[yesterday, '02:30'], ['2026-11-01', '01:30']] as const) {
    const item = { ...brief, day };
    const run = (now: number, rows: [string, Row][] = []) => plan(input([item], rows, { now, settings: { ...settings, time } })).model;
    assert.equal(run(at('00:59', day)), undefined);
    let sent = 0;
    for (let now = at('00:00', day); now < at('05:00', day); now += 15 * minute) if (run(now, sent ? [row(item, 'done', day)] : [])) sent++;
    assert.equal(sent, 1);
  }
});

test('a clock that ran ahead and was set back releases waiting work, and repeats nothing', () => {
  const rows = [row(future, 'done', tomorrow), row(poll, 'todo', tomorrow, now + interval + 1)];
  const data = input([brief, poll, { ...prep, changedAt: midnight }], rows);
  assert.deepEqual(plan(data), { ...empty, model: 'z', poll: ['f'] });
  assert.deepEqual(plan({ ...data, records: new Map([...rows, row(brief, 'done')]) }), { ...empty, model: 'b', poll: ['f'] });
  assert.equal(plan(input([brief, future], [...rows, row(brief, 'done')], { now: at('09:00', tomorrow) })).model, undefined);
  // A check-in just scheduled for three hours from now is not a wrong clock.
  assert.deepEqual(plan(input([poll], [row(poll, 'todo', today, now + interval)])), empty);
  // A retry waits one minute at most.
  for (const job of [brief, prep, pile]) {
    assert.equal(plan(input([job], [row(job, 'todo', today, now + minute)])).model, undefined);
    assert.equal(plan(input([job], [row(job, 'todo', today, now + minute + 1)])).model, job.id);
  }
  // A brief made for tomorrow by mistake is shown tomorrow.
  const ready = input([], [row(future, 'ready', tomorrow)]);
  assert.deepEqual(plan(ready), empty);
  assert.deepEqual(plan({ ...ready, now: midnight }), { ...empty, show: ['future'] });
});

test('pause, focus, other devices, weekends and the brief settings', () => {
  const data = input([brief, prep, pile, poll], [row({ ...prep, id: 'r' }, 'ready')]);
  assert.deepEqual(plan({ ...data, quiet: true }), { ...empty, poll: ['f'] });
  assert.deepEqual(plan({ ...data, desktop: false }), empty);
  assert.deepEqual(plan({ ...data, settings: { ...settings, active: false } }), empty);
  const rows = [row(prep, 'sent'), row(pile, 'todo', yesterday), row(poll, 'todo', yesterday)];
  assert.deepEqual(plan(input([], rows, { desktop: false })), { ...empty, stop: ['f'], unknown: ['b'] });
  for (const change of [{ brief: false }, { skipBriefDay: today }]) {
    const options = { settings: { ...settings, ...change } };
    assert.equal(plan(input([brief, pile], [], options)).model, 'a');
    assert.deepEqual(plan(input([], [row(brief, 'ready')], options)), empty);
  }
  assert.equal(plan(input([brief], [], { settings: { ...settings, skipBriefDay: yesterday } })).model, 'z');
  for (const day of [saturday, yesterday]) {
    const tasks = [{ ...brief, day }, { ...pile, sourceDay: friday }];
    const weekend = (weekends: boolean) => ({ now: at('10:00', day), settings: { ...settings, weekends } });
    assert.equal(plan(input(tasks, [], weekend(true))).model, 'z');
    assert.equal(plan(input(tasks, [], weekend(false))).model, undefined);
    assert.deepEqual(plan(input([...tasks, prep, poll], [], weekend(false))), { ...empty, model: 'b', poll: ['f'] });
  }
});

test('the daily limit and the twelve organizing requests stop requests, not local work', () => {
  const data = input([brief, pile, prep, poll], [row({ ...pile, id: 'r' }, 'ready')]);
  for (const [used, limit] of [[40, 40], [21, 20]] as const) {
    assert.deepEqual(plan({ ...data, usage: { ...usage, used }, settings: { ...settings, limit } }), { ...empty, poll: ['f'], show: ['r'] });
  }
  for (const [knowledge, model] of [[11, 'a'], [12, undefined]] as const) {
    const quota = { used: 39, knowledge };
    assert.equal(plan(input([pile], [], { usage: quota })).model, model);
    assert.equal(plan({ ...data, usage: quota }).model, 'z');
  }
});

test('work starts at its exact moment, never a millisecond before', () => {
  const cases: [string, PlanInput, number, Partial<WorkPlan>][] = [
    ['brief time', input([brief]), at('08:30'), { model: 'z' }],
    ['organizing time', input([pile]), at('08:30'), { model: 'a' }],
    ['a still minute', input([{ ...prep, changedAt: now }]), now + minute, { model: 'b' }],
    ['the later of two edits', input([{ ...prep, changedAt: now }, { ...prep, changedAt: now - minute / 2 }]), now + minute, { model: 'b' }],
    ['three hours', input([poll], [row(poll, 'todo', today, now + interval)]), now + interval, { poll: ['f'] }],
    ['a retry', input([brief], [row(brief, 'todo', today, now + minute)]), now + minute, { model: 'z' }],
    ['midnight', input([], [row(prep, 'todo'), row(poll, 'todo')]), midnight, { stop: ['f'] }]
  ];
  for (const [name, data, moment, change] of cases) {
    assert.deepEqual(plan({ ...data, now: moment - 1 }), empty, name);
    assert.deepEqual(plan({ ...data, now: moment }), { ...empty, ...change }, name);
  }
});
