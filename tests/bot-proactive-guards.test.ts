import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { budget } from '../src/bot/budget';
import type { Briefs } from '../src/bot/briefs';
import type { Delegate } from '../src/bot/delegate';
import type { Draft } from '../src/bot/drafts';
import type { BotHost } from '../src/bot/host';
import type { Piles } from '../src/bot/piles';
import { Proactive } from '../src/bot/proactive';
import { changeSchedule, schedule } from '../src/bot/scheduler';
import { SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';

// When automatic preparation may pick a task, and what makes it let go of one. Everything around
// the scheduler is a stand-in, so each test can change one condition at one moment.
const ACCESS = 'tangrow-bot-v1';
const access: Partial<Authorization> = {
  version: 1, connection: 'codex', recipient: 'synthetic', model: 'test', folders: ['Work'], memory: false, log: false,
  briefConsent: 'consent', proactive: true, autoTag: true
};
const path = 'Work/Plan.md';
const today = '2026-12-25';
interface Options { valid(): boolean; signal: AbortSignal; preparation: { day: string; source: string; missing: boolean }; step(): Promise<void> }
interface Item { text: string; when?: 'today' | 'tomorrow'; path?: string }

function fixture(items: Item[] = [{ text: 'Outline #bot' }], allow: Partial<Authorization> = {}) {
  const local = new Map<string, unknown>([[ACCESS, { ...access, ...allow }],
    [SCHEDULE_KEY, { active: true, brief: false, time: '08:30', weekends: true, limit: 40, epoch: 'one' }]]);
  const db = new IDBFactory();
  const state = {
    now: new Date(2026, 11, 25, 12), today: undefined as string | undefined, desktop: true, quiet: false, ready: true, revision: 'one', gone: false,
    modified: 0 as number | undefined, previous: [] as object[], watching: 0, waits: 0, snapshots: 0, pileBusy: false, tag: 'bot', busy: false,
    briefsBusy: false, active: true, approved: true, blocked: false,
    /** Runs between choosing to look and choosing a task. */
    during: () => {}, prepare: async (_: Options) => {}
  };
  const tasks = items.map(({ text, path: own = path }, line) => ({ path: own, line, text, done: false, labelPending: false }));
  const original = (task: { line: number }) => '- [ ] ' + tasks[task.line]!.text;
  let queue = Promise.resolve();
  const pile = { busy: () => state.pileBusy, preparing<T>(work: () => Promise<T>) { state.waits++; const next = queue.then(work); queue = next.then(() => {}, () => {}); return next; } };
  const host = {
    databases: () => db, vaultId: () => 'synthetic', today: () => state.today ?? dayKey(state.now.getTime()),
    loadLocal: (key: string) => structuredClone(local.get(key)), saveLocal: (key: string, value: unknown) => { local.set(key, structuredClone(value)); },
    automatic: { now: () => state.now, desktop: () => state.desktop, quiet: () => state.quiet,
      watch: () => { state.watching++; return () => { state.watching--; }; } },
    pile, assignment: {},
    index: () => ({ ready: state.ready, exclusions: {}, laterTag: 'later', projects: [], tasks, original,
      notes: state.modified === undefined ? [] : [...new Set(tasks.map(t => t.path))].map(path => ({ path, modified: state.modified })) }),
    note: () => state.gone ? null : { exclusions: {}, revision: state.revision }
  } as unknown as BotHost;
  const briefs = {
    get active() { return state.active; }, get approved() { return state.approved; }, get busy() { return state.briefsBusy; },
    restore: async () => { restored++; state.during(); },
    page: () => restored ? { visible: tasks.flatMap((task, i) => {
      const when = items[i]!.when;
      return when ? [{ key: JSON.stringify([task.path, task.line]), raw: original(task), prepare: true, current: when === 'today',
        planned: when === 'today' ? today : '2026-12-26' }] : [];
    }) } : undefined
  } as unknown as Briefs;
  let restored = 0;
  const seen: (Options & { line: number })[] = [];
  const delegate = {
    get tag() { return state.tag; }, get busy() { return state.busy; },
    candidates: () => tasks.map(task => ({ path: task.path, line: task.line, original: original(task) })),
    snapshot: async () => { state.snapshots++; return state.previous as Draft[]; },
    async prepare(row: { line: number }, options: Options) { seen.push({ ...options, line: row.line }); await state.prepare(options); }
  } as unknown as Delegate;
  const piles = { blocked: async () => state.blocked } as unknown as Piles;
  const proactive = new Proactive(host, briefs, delegate, piles);
  state.quiet = true;
  proactive.start();
  state.quiet = false;
  const set = (key: string, patch: object) => local.set(key, { ...local.get(key) as object, ...patch });
  const picked = async () => { seen.length = 0; await proactive.tick(); return seen.map(s => [s.line, s.preparation.source]); };
  /** `tick` swallows what a job throws, so note what `check` finds and compare it afterwards. */
  const inside = async <T>(check: (options: Options) => T | Promise<T>) => {
    const found: T[] = [];
    state.prepare = async options => { found.push(await check(options)); };
    await proactive.tick();
    return found;
  };
  return { host, local, state, tasks, proactive, seen, set, picked, inside };
}
type Fixture = ReturnType<typeof fixture>;
type Change = (f: Fixture) => void;
const draft = (source: string, day = today) => ({ patch: { path: 'Work/Other.md', line: 0, after: '' }, preparation: { day, source, missing: false } });
// Waiting for a folder needs no request, so nothing after the first checks would stop it.
const outside: Item[] = [{ text: 'Outline #bot', path: 'Home/Plan.md' }];

test('nothing is looked at while Bot is paused, busy or not allowed', async () => {
  const cases: Record<string, Change> = {
    'inactive': f => { f.state.active = false; }, 'not approved': f => { f.state.approved = false; },
    'not a desktop': f => { f.state.desktop = false; }, 'focus': f => { f.state.quiet = true; }, 'notes are still loading': f => { f.state.ready = false; },
    'an assignment is running': f => { f.state.busy = true; }, 'a brief is running': f => { f.state.briefsBusy = true; },
    'organizing is running': f => { f.state.pileBusy = true; }, 'stopped': f => f.proactive.stop(),
    'no access': f => { f.local.delete(ACCESS); }, 'paused in another window': f => f.set(SCHEDULE_KEY, { active: false })
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture(outside);
    change(f);
    const waits = f.state.waits;
    assert.deepEqual(await f.picked(), [], name);
    assert.equal(f.state.snapshots, 0, name);
    // Except for access and the shared pause, it does not even wait for its turn.
    if (!['no access', 'paused in another window'].includes(name)) assert.equal(f.state.waits, waits, name);
  }
  assert.deepEqual(await fixture(outside).picked(), [[0, 'tag']]);
});

test('one controller looks once at a time, and waits behind other automatic work', async () => {
  const f = fixture(outside);
  await Promise.all([f.proactive.tick(), f.proactive.tick()]);
  assert.equal(f.state.snapshots, 1);
  const cases: Record<string, Change> = { 'not approved': g => { g.state.approved = false; }, 'restarted': g => g.proactive.invalidate(),
    'paused': g => g.set(SCHEDULE_KEY, { active: false }), 'no access': g => { g.local.delete(ACCESS); } };
  for (const [name, change] of Object.entries(cases)) {
    const g = fixture(outside);
    let release!: () => void;
    const earlier = g.host.pile!.preparing(() => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const tick = g.proactive.tick();
    g.state.quiet = true; // Keeps the restarted controller itself from looking.
    change(g);
    g.state.quiet = false;
    release();
    await Promise.all([earlier, tick]);
    assert.equal(g.state.snapshots, 0, name);
  }
});

test('too many waiting decisions block new preparation', async () => {
  const f = fixture();
  f.state.blocked = true;
  assert.deepEqual(await f.picked(), []);
  f.state.blocked = false;
  assert.deepEqual(await f.picked(), [[0, 'tag']]);
});

test('a task is left alone until its note has been still for one minute', async () => {
  const f = fixture();
  const now = f.state.now.getTime();
  const at = async (modified: number | undefined) => { f.state.modified = modified; return (await f.picked()).length; };
  assert.deepEqual([await at(now - 59_999), await at(now - 60_000), await at(undefined)], [0, 1, 0]);
  f.state.modified = 0;
  f.proactive.modified(path);
  assert.equal((await f.picked()).length, 0);
  f.state.now = new Date(now + 30_000);
  // An edit elsewhere must not end the wait of the first note.
  f.proactive.modified('Work/Other.md');
  assert.equal((await f.picked()).length, 0);
  f.state.now = new Date(now + 59_999);
  assert.equal((await f.picked()).length, 0);
  f.state.now = new Date(now + 60_000);
  assert.equal((await f.picked()).length, 1);

  // Another note does not have to wait for it.
  const g = fixture([{ text: 'Outline A #bot' }, { text: 'Outline B #bot', path: 'Work/Other.md' }]);
  g.proactive.modified(path);
  assert.deepEqual(await g.picked(), [[1, 'tag']]);
});

test('three preparations a day: two before 15:00, and one kept for tomorrow', async () => {
  const items: Item[] = [{ text: 'Outline A', when: 'today' }, { text: 'Outline B', when: 'tomorrow' }];
  const now = [0, 'today'], next = [1, 'tomorrow'];
  const cases: [number, object[], unknown[]][] = [
    [9, [], [now]], [9, [draft('today')], [now]], [9, [draft('today'), draft('today')], []],
    [14, [draft('today'), draft('today')], []], [15, [draft('today'), draft('today')], [next]],
    [15, [draft('tomorrow'), draft('today')], [now]], [15, [draft('tomorrow'), draft('today'), draft('today')], []],
    // Yesterday's preparations and tagged assignments do not count.
    [9, [draft('today', '2026-12-24'), draft('today', '2026-12-24'), draft('today', '2026-12-24')], [now]],
    [9, [draft('tag'), draft('tag'), draft('tag')], [now]],
    [15, [draft('today'), draft('today'), draft('tomorrow', '2026-12-24')], [next]]
  ];
  for (const [hour, previous, expected] of cases) {
    const f = fixture(items, { autoTag: undefined });
    f.state.now = new Date(2026, 11, 25, hour);
    f.state.previous = previous;
    assert.deepEqual(await f.picked(), expected, hour + ' ' + JSON.stringify(previous));
  }
  const only = async (hour: number, item: Item, previous: object[] = []) => {
    const f = fixture([item], { autoTag: undefined });
    f.state.now = new Date(2026, 11, 25, hour);
    f.state.previous = previous;
    return (await f.picked()).length;
  };
  assert.deepEqual([await only(14, items[1]!), await only(15, items[1]!), await only(15, items[1]!, [draft('tomorrow')])], [0, 1, 0]);
  assert.equal(await only(15, items[0]!, [draft('today'), draft('today')]), 1);
});

test('each choice allows only its own kind of preparation', async () => {
  const plain: Item[] = [{ text: 'Outline A', when: 'today' }];
  const tagged: Item[] = [{ text: 'Outline A #bot', when: 'today' }];
  assert.deepEqual(await fixture(plain, { autoTag: undefined }).picked(), [[0, 'today']]);
  assert.deepEqual(await fixture(plain, { proactive: undefined }).picked(), []);
  assert.deepEqual(await fixture(tagged, { autoTag: undefined }).picked(), []);
  assert.deepEqual(await fixture(tagged, { proactive: undefined }).picked(), [[0, 'tag']]);
});

const ENDINGS: Record<string, Change> = {
  'restarted': f => { f.state.quiet = true; f.proactive.invalidate(); f.state.quiet = false; },
  'paused in another window': f => { f.set(SCHEDULE_KEY, { active: false }); },
  'paused and resumed': f => { changeSchedule(f.host, { active: false }); changeSchedule(f.host, { active: true }); },
  'another device type': f => { f.state.desktop = false; }, 'midnight': f => { f.state.today = '2026-12-26'; },
  'another tag': f => { f.state.tag = 'other'; }, 'not approved': f => { f.state.approved = false; },
  'access changed': f => f.set(ACCESS, { folders: ['Work', 'Other'] }), 'access removed': f => { f.local.delete(ACCESS); },
  'the note changed': f => { f.state.revision = 'two'; }, 'the note is gone': f => { f.state.gone = true; },
  'notes are loading': f => { f.state.ready = false; }, 'the task is done': f => { f.tasks[0]!.done = true; },
  'the task is being edited': f => { f.tasks[0]!.labelPending = true; }, 'the task changed': f => { f.tasks[0]!.text += '!'; },
  'the task is gone': f => { f.tasks.pop(); }, 'the note was just edited': f => f.proactive.modified(f.tasks[0]!.path)
};

test('a preparation loses its permission when anything it was based on changes', async () => {
  for (const [name, change] of Object.entries(ENDINGS)) {
    const f = fixture();
    assert.deepEqual(await f.inside(({ valid }) => { const before = valid(); change(f); return [before, valid()]; }), [[true, false]], name);
  }
  const paused = fixture();
  // An older window can pause without a new epoch.
  assert.deepEqual(await paused.inside(({ valid }) => {
    paused.set(SCHEDULE_KEY, { active: false, epoch: schedule(paused.host).epoch });
    return valid();
  }), [false]);
});

test('nothing is prepared if focus, other work or a change arrives while choosing the task', async () => {
  const cases: Record<string, Change> = { 'focus': f => { f.state.quiet = true; }, 'an assignment': f => { f.state.busy = true; },
    'organizing': f => { f.state.pileBusy = true; }, 'paused and resumed': ENDINGS['paused and resumed']!, 'midnight': ENDINGS['midnight']! };
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture(outside);
    f.state.during = () => change(f);
    assert.deepEqual(await f.picked(), [], name);
    assert.equal(f.state.snapshots, 1, name);
  }
});

test('stopping or restarting aborts the request and removes the old wake listener', async () => {
  for (const change of [f => f.proactive.stop(), ENDINGS['restarted']!] as Change[]) {
    const f = fixture();
    assert.deepEqual(await f.inside(({ signal }) => { change(f); return signal.aborted; }), [true]);
  }
  const f = fixture();
  assert.equal(f.state.watching, 1);
  f.state.quiet = true;
  f.proactive.invalidate();
  assert.equal(f.state.watching, 1);
  f.proactive.stop();
  assert.equal(f.state.watching, 0);
});

test('each step is charged to the shared daily limit, and waiting for a folder costs nothing', async () => {
  const f = fixture();
  f.state.prepare = async ({ step }) => { await step(); await step(); };
  await f.picked();
  assert.equal((await budget(f.host, today)).used, 2);
  const g = fixture(outside);
  assert.deepEqual(await g.inside(async ({ step, preparation }) => [preparation.missing, await step().then(() => 'charged', () => 'refused')]),
    [[true, 'refused']]);
  assert.equal((await budget(g.host, today)).used, 0);
});
