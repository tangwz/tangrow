import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import { budget, type Job } from '../src/bot/budget';
import { localCheck } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import { changeSchedule, schedule, type Permit, type Schedule } from '../src/bot/scheduler';
import { Scheduler } from './bot-scheduler';
import { load, SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { AgentSetupBlocked } from '../src/engine/providers/types';
import { dayKey } from '../src/model';

// Each automatic job starts, pauses and stops here. These tests change one condition at a time,
// at one stage of a job, so that removing a single check from the scheduler fails at least one of them.
const ACCESS = 'tangrow-bot-v1';
const access: Partial<Authorization> = {
  version: 1, connection: 'codex', recipient: 'synthetic', model: 'test', folders: ['Work'], memory: false, log: false,
  briefConsent: 'consent', automaticBrief: true, followUps: true
};
const day = '2026-12-25'; // A Friday.

function fixture() {
  const saved: Schedule = { active: true, brief: true, time: '08:30', weekends: true, limit: 40, epoch: 'one', briefEpoch: 'one' };
  const local = new Map<string, unknown>([[ACCESS, access], [SCHEDULE_KEY, saved]]);
  const db = new IDBFactory();
  const state = { now: new Date(2026, 11, 25, 12), today: undefined as string | undefined, desktop: true, vault: 'synthetic', ready: true,
    excluded: ['Private'], model: 'test', opened: 0, quietAt: 0, asked: 0, onAsk: undefined as ((n: number) => void) | undefined };
  const clock = {
    now: () => state.now, desktop: () => state.desktop,
    /** Focus begins at the nth time the scheduler asks, counted from the last call of `quietIn`. */
    quiet: () => { state.asked++; state.onAsk?.(state.asked); return state.quietAt > 0 && state.asked >= state.quietAt; }
  };
  const host = {
    databases: () => { state.opened++; return db; }, vaultId: () => state.vault, today: () => state.today ?? dayKey(state.now.getTime()),
    loadLocal: (key: string) => structuredClone(local.get(key)),
    saveLocal: (key: string, value: unknown) => { local.set(key, structuredClone(value)); },
    automatic: { ...clock, watch: () => () => {} },
    connections: () => [{ id: 'codex', recipient: 'synthetic', model: state.model, label: 'Local', isDefault: true }],
    index: () => ({ ready: state.ready, exclusions: { aiExcludedFolders: state.excluded }, laterTag: 'later', notes: [], tasks: [], projects: [], original: () => undefined })
  } as unknown as BotHost;
  let stopped = false;
  const scheduler = new class extends Scheduler {
    override stop() { stopped = true; super.stop(); }
  }(host, clock);
  const check = () => localCheck(host, host.automatic!, () => stopped);
  const set = (patch: Partial<Schedule>) => local.set(SCHEDULE_KEY, { ...schedule(host), ...patch });
  const allow = (patch: Partial<Authorization> | null) => { if (patch) local.set(ACCESS, { ...access, ...patch }); else local.delete(ACCESS); };
  const quietIn = (n: number) => { state.asked = 0; state.quietAt = n; };
  const charge = async (job: Job, count: number) => {
    for (let i = 0; i < count; i++) assert.ok((await budget(host, day, { job, limit: () => 60, active: () => true })).granted);
  };
  const used = async () => { state.vault = 'synthetic'; return (await budget(host, day)).used; };
  /** Runs one job and says how far it got. */
  const run = async (job: Job, work: (permit: Permit) => Promise<unknown> = async permit => { await permit.dispatch(); }, s = scheduler) => {
    let started = false;
    const result = await s.tick(job, async permit => { started = true; await work(permit); return 'done'; });
    return result ?? (started ? 'started' : 'nothing');
  };
  return { host, local, state, scheduler, check, set, allow, quietIn, charge, used, run };
}
type Fixture = ReturnType<typeof fixture>;
type Change = (f: Fixture) => void;

// Any of these ends the approval that a running job started with.
const ENDINGS: Record<string, Change> = {
  'Bot stops': f => f.scheduler.stop(),
  'another device type': f => { f.state.desktop = false; },
  'midnight on the clock': f => { f.state.today = day; f.state.now = new Date(2026, 11, 26, 12); },
  'midnight in the vault': f => { f.state.today = '2026-12-26'; },
  'another vault': f => { f.state.vault = 'other'; },
  'access removed': f => f.allow(null),
  'access changed': f => f.allow({ folders: ['Work', 'Home'] }),
  'paused in another window': f => f.set({ active: false }),
  'paused and resumed': f => { changeSchedule(f.host, { active: false }); changeSchedule(f.host, { active: true }); }
};

test('a job starts only while every condition holds', async () => {
  const cases: Record<string, [Change, Job[]]> = {
    'stopped': [f => f.scheduler.stop(), ['brief', 'knowledge', 'other']],
    'not a desktop': [f => { f.state.desktop = false; }, ['brief', 'knowledge', 'other']],
    'the vault is on another day': [f => { f.state.today = '2026-12-24'; }, ['brief', 'knowledge', 'other']],
    'no access': [f => f.allow(null), ['brief', 'knowledge', 'other']],
    'removing Bot': [f => { f.local.set(ACCESS, { version: 1, removing: true }); }, ['brief', 'knowledge', 'other']],
    'paused': [f => f.set({ active: false }), ['brief', 'knowledge', 'other']],
    'focus': [f => f.quietIn(1), ['brief', 'knowledge', 'other']],
    'notes are still loading': [f => { f.state.ready = false; }, ['brief', 'knowledge', 'other']],
    'briefs off': [f => f.set({ brief: false }), ['brief']],
    'this brief was skipped': [f => f.set({ skipBriefDay: day }), ['brief']],
    'one minute early': [f => { f.state.now = new Date(2026, 11, 25, 8, 29, 59); }, ['brief']],
    'a weekend off': [f => { f.state.now = new Date(2026, 11, 26, 12); f.set({ weekends: false }); }, ['brief']]
  };
  for (const [name, [change, blocked]] of Object.entries(cases)) for (const job of ['brief', 'knowledge', 'other'] as const) {
    const f = fixture();
    change(f);
    assert.equal(await f.run(job), blocked.includes(job) ? 'nothing' : 'done', name + ' · ' + job);
    assert.equal(f.state.opened > 0, !blocked.includes(job), 'reads no records either: ' + name + ' · ' + job);
  }
  const boundaries: Change[] = [f => { f.state.now = new Date(2026, 11, 25, 8, 30); }, f => f.set({ skipBriefDay: '2026-12-24' }),
    f => { f.state.now = new Date(2026, 11, 26, 12); }, f => f.set({ weekends: false })];
  for (const change of boundaries) {
    const f = fixture();
    change(f);
    assert.equal(await f.run('brief'), 'done');
  }
});

test('one controller runs one job at a time, and is free again afterwards', async () => {
  const f = fixture();
  await f.run('other', async () => { assert.equal(await f.run('knowledge'), 'nothing'); });
  assert.equal(await f.run('knowledge'), 'done');
  await assert.rejects(f.run('other', async permit => { await permit.dispatch(); throw new Error('provider failed'); }), /provider failed/);
  assert.equal(await f.run('knowledge'), 'done');
});

test('a job whose approval ended before the request sends nothing and costs nothing', async () => {
  for (const [name, change] of Object.entries(ENDINGS)) for (const job of ['brief', 'knowledge', 'other'] as const) {
    const f = fixture();
    const sent = await f.run(job, async permit => {
      change(f);
      await assert.rejects(permit.dispatch(), name);
      if (permit.step) await assert.rejects(permit.step(), name);
    });
    assert.equal(sent, 'started', name);
    assert.equal(await f.used(), 0, name + ' · ' + job);
  }
});

test('a result that arrives after the approval ended is dropped, but one that arrives during focus is kept', async () => {
  for (const [name, change] of Object.entries(ENDINGS)) for (const job of ['brief', 'knowledge', 'other'] as const) {
    const f = fixture();
    assert.equal(await f.run(job, async permit => { await permit.dispatch(); change(f); }), 'started', name + ' · ' + job);
    assert.equal(await f.used(), 1);
  }
  const f = fixture();
  assert.equal(await f.run('knowledge', async permit => { await permit.dispatch(); f.quietIn(1); }), 'done');
  // Nothing was sent, so there is no result to show.
  assert.equal(await fixture().run('knowledge', async () => {}), 'started');
});

test('changing the brief time or weekends ends a running brief only', async () => {
  for (const patch of [{ time: '08:00' }, { weekends: false }] as const) for (const job of ['brief', 'knowledge'] as const) {
    const f = fixture();
    const result = await f.run(job, async permit => {
      await permit.dispatch();
      // Changed there and back in another window: the settings look the same again.
      changeSchedule(f.host, patch);
      changeSchedule(f.host, { time: '08:30', weekends: true });
    });
    assert.equal(result, job === 'brief' ? 'started' : 'done');
  }
});

test('a pause, a stop or new brief settings abort the request that is running', async () => {
  const cases: [Job, Change, boolean][] = [
    ['knowledge', f => f.scheduler.change({ active: false }), true], ['knowledge', f => f.scheduler.stop(), true],
    ['brief', f => f.scheduler.change({ brief: false }), true], ['brief', f => f.scheduler.change({ time: '08:00' }), true],
    ['brief', f => f.scheduler.change({ weekends: false }), true], ['brief', f => f.scheduler.change({ limit: 60 }), false],
    ['knowledge', f => f.scheduler.change({ brief: false }), false], ['knowledge', f => f.scheduler.change({ time: '08:00' }), false]
  ];
  for (const [job, change, aborted] of cases) {
    const f = fixture();
    await f.run(job, async permit => { change(f); assert.equal(permit.signal.aborted, aborted, job + ' ' + change); });
  }
});

test('focus that begins while a request is being charged still stops it', async () => {
  // The scheduler asks before the charge, inside its transaction and after it.
  for (const [n, used] of [[1, 0], [2, 0], [3, 1]] as const) {
    const f = fixture();
    assert.equal(await f.run('knowledge', async permit => { f.quietIn(n); await permit.dispatch(); }), 'started');
    assert.equal(await f.used(), used, 'dispatch ' + n);
    const g = fixture();
    assert.equal(await g.run('other', async permit => { g.quietIn(n); await permit.step!(); }), 'started');
    assert.equal(await g.used(), used, 'step ' + n);
    // A brief that was not sent gets its charge back.
    const h = fixture();
    assert.equal(await h.run('brief', async permit => { h.quietIn(n); await permit.dispatch(); }), 'started');
    assert.equal(await h.used(), 0, 'brief ' + n);
    h.quietIn(0);
    assert.equal(await h.run('brief'), 'done');
  }
  const f = fixture();
  assert.equal(await f.run('brief', async permit => { await permit.dispatch(() => { throw new Error('changed'); }); }).catch(e => e.message), 'changed');
  assert.equal(await f.used(), 0);
});

test('focus that begins before the job starts leaves it for later', async () => {
  const f = fixture();
  f.quietIn(2);
  assert.equal(await f.run('knowledge'), 'nothing');
  f.quietIn(0);
  assert.equal(await f.run('knowledge'), 'done');
});

test('one job sends one request, or at most six steps', async () => {
  const f = fixture();
  await f.run('other', async permit => { await permit.dispatch(); await assert.rejects(permit.dispatch()); });
  assert.equal(await f.used(), 1);
  await f.run('other', async permit => {
    for (let i = 0; i < 6; i++) await permit.step!();
    await assert.rejects(permit.step!());
  });
  assert.equal(await f.used(), 7);
  for (const job of ['brief', 'knowledge'] as const) await f.run(job, async permit => { assert.equal(permit.step, undefined); });
});

test('nothing starts once the daily limit or the twelve organizing requests are used, across restarts', async () => {
  const f = fixture();
  f.set({ limit: 20 });
  await f.charge('knowledge', 11);
  assert.equal(await f.run('knowledge'), 'done');
  assert.equal(await f.run('knowledge'), 'nothing');
  await f.charge('other', 7);
  assert.equal(await f.run('other'), 'done');
  const later = new Scheduler(f.host, f.host.automatic!);
  for (const job of ['brief', 'knowledge', 'other'] as const) assert.equal(await f.run(job, undefined, later), 'nothing');
  assert.equal(await f.used(), 20);
  f.set({ limit: 40 });
  assert.equal(await f.run('other', undefined, later), 'done');
  assert.equal(await f.run('knowledge', undefined, later), 'nothing');
  // The next day starts from zero.
  f.state.now = new Date(2026, 11, 26, 12);
  assert.equal(await f.run('knowledge', undefined, later), 'done');
});

test('a local check needs its own consent, today, and an unchanged pause state', async () => {
  assert.ok(fixture().check().canAsk());
  const before: Record<string, Change> = {
    'check-ins off': f => f.allow({ followUps: undefined }), 'no consent': f => f.allow({ briefConsent: undefined }),
    'paused': f => f.set({ active: false }), ...ENDINGS
  };
  delete before['another vault']; delete before['access changed']; delete before['paused and resumed'];
  for (const [name, change] of Object.entries(before)) {
    const f = fixture();
    change(f);
    if (name === 'midnight in the vault') continue;
    assert.equal(f.check().valid(), false, name);
  }
  const during: Record<string, Change> = { ...ENDINGS, 'check-ins off': f => f.allow({ followUps: undefined }), 'new consent': f => f.allow({ briefConsent: 'other' }) };
  delete during['another vault']; delete during['access changed'];
  for (const [name, change] of Object.entries(during)) {
    const f = fixture();
    const check = f.check();
    change(f);
    assert.equal(check.valid(), false, name);
    assert.equal(check.canAsk(), false, name);
  }
  // Paused when the check began, and resumed without a new epoch by an older window.
  const f = fixture();
  f.set({ active: false });
  const check = f.check();
  f.set({ active: true });
  assert.equal(check.valid(), false);
});

test('a question also needs questions switched on since the check began, and no focus', async () => {
  const cases: [Change, Change][] = [
    [f => f.set({ questions: false }), () => {}], [() => {}, f => { changeSchedule(f.host, { questions: false }); }],
    [() => {}, f => { changeSchedule(f.host, { questions: false }); changeSchedule(f.host, { questions: true }); }], [() => {}, f => f.quietIn(1)]
  ];
  for (const [before, during] of cases) {
    const f = fixture();
    f.set({ questions: true });
    before(f);
    const check = f.check();
    during(f);
    assert.equal(check.valid(), true);
    assert.equal(check.canAsk(), false);
  }
});

const blocked = async (permit: Permit): Promise<void> => { await permit.dispatch(); throw new AgentSetupBlocked(); };
async function outcome(f: Fixture, work = blocked, s = f.scheduler) {
  const seen: boolean[] = [];
  let started = false;
  await s.tick('brief', async permit => { started = true; await work(permit); }, async pending => { seen.push(pending); })
    .catch(error => { if (!(error instanceof AgentSetupBlocked)) throw error; });
  return { started, seen };
}
const minute = (f: Fixture, ms = 60_000) => { f.state.now = new Date(f.state.now.getTime() + ms); };

test('a brief that never left the computer is tried once more after a minute, also after a restart', async () => {
  const f = fixture();
  assert.deepEqual(await outcome(f), { started: true, seen: [true] });
  minute(f, 59_999);
  assert.deepEqual(await outcome(f), { started: false, seen: [true] });
  minute(f, 1);
  const later = new Scheduler(f.host, f.host.automatic!);
  // The second failure is reported to the caller like any other.
  await assert.rejects(later.tick('brief', blocked, async () => {}), AgentSetupBlocked);
  assert.equal(await f.used(), 2);
  minute(f);
  assert.deepEqual(await outcome(f, blocked, later), { started: false, seen: [false] });
});

test('no retry is recorded if anything it depends on changed, or no slot is left today', async () => {
  const cases: Record<string, Change> = {
    ...ENDINGS, 'other exclusions': f => { f.state.excluded = []; }, 'not automatic': f => f.allow({ automaticBrief: undefined }),
    'too late today': f => { f.state.now = new Date(2026, 11, 25, 23, 59, 30); }, 'a lower limit': f => f.set({ limit: 20 })
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture();
    await f.charge('other', 19);
    await outcome(f, async permit => { await permit.dispatch(); change(f); throw new AgentSetupBlocked(); })
      .catch(error => { assert.ok(error instanceof AccessChanged); assert.equal(name, 'other exclusions'); });
    f.state.vault = 'synthetic';
    assert.equal((await budget(f.host, day)).pending, undefined, name);
  }
});

test('no retry is recorded if access, exclusions or settings change while it is being saved', async () => {
  const cases: Record<string, Change> = { 'access changed': f => f.allow({ folders: [] }), 'other exclusions': f => { f.state.excluded = []; },
    'paused': f => f.set({ active: false }), 'another model': f => { f.state.model = 'other'; } };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture();
    const databases = f.host.databases;
    await outcome(f, async permit => {
      await permit.dispatch();
      f.host.databases = () => { f.host.databases = databases; change(f); return databases(); };
      throw new AgentSetupBlocked();
    }).catch(() => {});
    f.host.databases = databases;
    assert.equal((await budget(f.host, day)).pending, undefined, name);
  }
});

test('a recorded retry is given up if anything changed since, or the limit is reached', async () => {
  const cases: Record<string, Change> = { 'folders': f => f.allow({ folders: [] }), 'exclusions': f => { f.state.excluded = []; },
    'time': f => { changeSchedule(f.host, { time: '08:00' }); }, 'pause': f => f.set({ epoch: 'two' }) };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture();
    await outcome(f);
    minute(f);
    change(f);
    assert.deepEqual(await outcome(f), { started: false, seen: [false] }, name);
    assert.equal((await budget(f.host, day)).pending, undefined, name);
  }
  for (const wait of [30_000, 60_000]) {
    const f = fixture();
    await outcome(f);
    minute(f, wait);
    await f.charge('other', 19);
    f.set({ limit: 20 });
    assert.deepEqual(await outcome(f), { started: false, seen: [false] });
  }
});

test('two windows cannot both use the same retry', async () => {
  const f = fixture();
  await outcome(f);
  minute(f);
  const both = await Promise.all([0, 1].map(() => outcome(f, blocked, new Scheduler(f.host, f.host.automatic!))));
  assert.deepEqual(both.map(b => b.started).sort(), [false, true]);
  assert.equal(await f.used(), 2);
});

test('a retry is not claimed once access ended while the claim was being saved', async () => {
  const f = fixture();
  await outcome(f);
  minute(f);
  const databases = f.host.databases;
  let opened = 0;
  // The first opening reads the usage. The second one claims the retry.
  f.host.databases = () => { if (++opened === 2) f.allow({ folders: [] }); return databases(); };
  assert.equal((await outcome(f).catch(() => undefined))?.started ?? false, false);
  f.host.databases = databases;
  assert.equal(opened, 2);
  assert.ok((await budget(f.host, day)).pending);
});

test('a claimed retry is not sent, and refunded, if exclusions, access or the limit change on the way', async () => {
  const cases: [string, number, Change][] = [
    // Before the request asks to be charged.
    ['exclusions', 0, f => { f.state.excluded = []; }], ['another model', 0, f => { f.state.model = 'other'; }],
    // After the charge: 1 is asked before it, 2 inside its transaction, 3 after it.
    ['limit', 3, f => f.set({ limit: 20 })], ['exclusions', 3, f => { f.state.excluded = []; }]
  ];
  for (const [name, asked, change] of cases) {
    const f = fixture();
    await outcome(f);
    minute(f);
    await f.charge('other', 19);
    let sent = false;
    await outcome(f, async permit => {
      if (!asked) change(f);
      f.state.asked = 0;
      f.state.onAsk = n => { if (n === asked) change(f); };
      await permit.dispatch();
      sent = true;
    });
    f.state.onAsk = undefined;
    assert.equal(sent, false, name);
    assert.equal(await f.used(), 20, name);
  }
});

test('changing the settings gives a new identity only to what changed', () => {
  const f = fixture();
  f.set({ questions: true, questionEpoch: 'one' });
  const ids = (s: Schedule) => [s.epoch, s.questionEpoch, s.briefEpoch].map(id => id === 'one');
  const reset = () => f.set({ active: true, brief: true, questions: true, time: '08:30', weekends: true, epoch: 'one', questionEpoch: 'one', briefEpoch: 'one' });
  const cases: [Partial<Schedule>, boolean[]][] = [
    [{ active: false }, [false, true, true]], [{ questions: false }, [true, false, true]], [{ brief: false }, [true, true, false]],
    [{ time: '09:00' }, [true, true, false]], [{ weekends: false }, [true, true, false]], [{ limit: 60 }, [true, true, true]]
  ];
  for (const [patch, expected] of cases) { reset(); assert.deepEqual(ids(changeSchedule(f.host, patch)), expected, JSON.stringify(patch)); }
});

test('resuming after the brief time skips today, but a time that is still ahead keeps it', () => {
  const resume = (hour: number, allow = access, patch: Partial<Schedule> = { active: true }) => {
    const f = fixture();
    f.allow(allow);
    f.set({ active: false });
    f.state.now = new Date(2026, 11, 25, hour);
    changeSchedule(f.host, patch);
    return f;
  };
  assert.equal(schedule(resume(12).host).skipBriefDay, day);
  assert.equal(schedule(resume(8).host).skipBriefDay, undefined);
  assert.equal(schedule(resume(12, { automaticBrief: undefined }).host).skipBriefDay, undefined);
  const f = resume(12);
  changeSchedule(f.host, { limit: 60 });
  assert.equal(schedule(f.host).skipBriefDay, day);
  changeSchedule(f.host, { time: '09:00' });
  assert.equal(schedule(f.host).skipBriefDay, day);
  changeSchedule(f.host, { time: '18:00' });
  assert.equal(schedule(f.host).skipBriefDay, undefined);
});

test('settings that cannot be read start nothing', async () => {
  const f = fixture();
  f.local.set(SCHEDULE_KEY, { active: true, time: 'soon' });
  assert.deepEqual([schedule(f.host).active, schedule(f.host).brief], [false, false]);
  for (const job of ['brief', 'knowledge', 'other'] as const) assert.equal(await f.run(job), 'nothing');
  assert.ok(load(f.host));
});
