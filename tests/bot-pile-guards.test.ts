import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { budget } from '../src/bot/budget';
import type { BotHost, PilePort } from '../src/bot/host';
import type { Prepared } from '../src/bot/pile';
import { permitted } from '../src/bot/pile-preparation';
import { waitingDrafts } from '../src/bot/pile-queue';
import { Piles } from '../src/bot/piles';
import { persist, type Draft } from '../src/bot/drafts';
import { changeSchedule, type Schedule } from '../src/bot/scheduler';
import { withStore } from '../src/bot/storage/database';
import { load, SCHEDULE_KEY, type Authorization } from '../src/bot/store';
import { dayKey } from '../src/model';

// When automatic organizing may prepare a note, what it does when it is interrupted half way,
// and what a later session continues. Only the engine and the model are stand-ins.
const ACCESS = 'tangrow-bot-v1';
const access: Partial<Authorization> = {
  version: 1, connection: 'custom', recipient: 'test', model: 'fixture', folders: ['Inbox'], memory: false, log: false,
  briefConsent: 'consent', automaticPile: true, pileFrom: '2026-12-24'
};
const today = '2026-12-25'; // A Friday.
const yesterday = new Date(2026, 11, 24, 11).getTime();
const idea = 'Inbox/Idea.md';
const scope = (cards = 'Cards') => JSON.stringify(['consent', null, {}, { cardFolder: cards, inboxFolder: 'Inbox', taskOverviewPath: '' }]);

const change = (id: string) => ({ id, kind: 'create-note', target: 'Cards/' + id + '.md', reason: '', sources: [idea], confidence: 'high',
  objectId: id, fields: { tangrow_kind: 'card', tangrow_origin: 'ai', tangrow_stage: 'seed' }, body: '# ' + id + '\n' });
const prepared = (id: string, cards: string[]) => ({
  proposal: { id, taskId: cards.length ? 'distill-cards' : 'para-file', taskVersion: 1, createdAt: '', revisions: {}, dropped: [],
    changes: cards.length ? cards.map(change) : [{ id: 'processed', kind: 'mark-processed', target: idea, reason: '', sources: [idea], confidence: 'high', at: '' }] },
  plan: { taskId: cards.length ? 'distill-cards' : 'para-file', taskVersion: 1, sources: [{ path: idea, revision: '', role: cards.length ? 'source' : 'inbox-item', sent: 'full' }],
    targets: [], createFolders: [], allowedChanges: [], estimatedTokens: 1 },
  readPaths: [idea]
}) as unknown as Prepared;

interface Batch { id: string; day: string; scope: string; created: number; attempted: string[]; complete: boolean; prepared: Prepared[]; log: object[] }
const batch = (patch: Partial<Batch> = {}): Batch => ({ id: 'saved', day: today, scope: scope(), created: new Date(2026, 11, 25, 9).getTime(),
  attempted: [idea, 'filing'], complete: true, prepared: [prepared('cards', ['A', 'B'])], log: [], ...patch });
interface Queue { scope: string; from: string; through: string; items: { path: string; modified: number; card: boolean; filing: boolean }[]; continued?: string }
const queued = (patch: Partial<Queue> = {}): Queue => ({ scope: scope(), from: '2026-12-24', through: '2026-12-24',
  items: [{ path: idea, modified: yesterday, card: true, filing: true }], ...patch });

async function fixture(rows: { batches?: Batch[]; queue?: Queue } = {}, settings: Partial<Schedule> = {}) {
  const local = new Map<string, unknown>([[ACCESS, access],
    [SCHEDULE_KEY, { active: true, brief: false, time: '08:30', weekends: true, limit: 40, epoch: 'one', ...settings }]]);
  const db = new IDBFactory();
  const state = { now: new Date(2026, 11, 25, 11), today: undefined as string | undefined, desktop: true, quiet: false, ready: true, busy: false,
    cards: 'Cards', waiting: 0, watching: 0, opening: undefined as (() => void) | undefined,
    /** Runs inside a job before and after its request. */
    before: (_: number) => {}, after: (_: number) => {}, applying: (_: () => boolean) => {} };
  const notes = [{ path: idea, modified: yesterday, fields: { tangrow_kind: 'capture' } }];
  const jobs: string[] = [];
  const sent: string[] = [];
  const signals: AbortSignal[] = [];
  let producers = Promise.resolve();
  let lock = Promise.resolve();
  const port: PilePort = {
    preparing(work) { const next = producers.then(work); producers = next.then(() => {}, () => {}); return next; },
    exclusive(work) { const next = lock.then(work); lock = next.then(() => {}, () => {}); return next; },
    busy: () => state.busy, waiting: () => state.waiting ? [{ id: 'other', count: state.waiting, created: state.now.getTime() }] : [],
    exclusions: () => ({}), destinations: () => [], avoidNames: () => [], language: () => 'en',
    settings: () => ({ cardFolder: state.cards, inboxFolder: 'Inbox', taskOverviewPath: '' }), exists: () => false, resolveLink: () => null,
    checkpoint: () => undefined, canUndo: () => false, undo: async () => ({ undone: [], skipped: [] }),
    async apply({ checkpoint, selected, valid }) { state.applying(valid); return { changeSetId: checkpoint, summary: { done: selected, paused: [] } }; },
    async prepare(job, runtime, signal) {
      const name = job.task === 'distill-cards' ? job.source : 'filing';
      const n = jobs.push(name);
      signals.push(signal);
      for (const path of job.task === 'distill-cards' ? [job.source] : job.candidates) if (!await runtime.open(path)) throw new Error('Nothing to prepare');
      state.before(n);
      await runtime.request({ id: 'custom' } as never, { system: '', messages: [], schema: {}, maxTokens: 1 } as never, signal, () => {});
      sent.push(name);
      state.after(n);
      return prepared('new-' + name, name === 'filing' ? [] : [name.slice(6, -3)]);
    }
  };
  const host = {
    databases: () => { state.opening?.(); return db; }, vaultId: () => 'synthetic', today: () => state.today ?? dayKey(state.now.getTime()), pile: port,
    loadLocal: (key: string) => structuredClone(local.get(key)), saveLocal: (key: string, value: unknown) => { local.set(key, structuredClone(value)); },
    automatic: { now: () => state.now, desktop: () => state.desktop, quiet: () => state.quiet, watch: () => { state.watching++; return () => { state.watching--; }; } },
    connections: () => [{ id: 'custom', recipient: 'test', model: 'fixture', label: 'test', isDefault: true }],
    index: () => ({ ready: state.ready, laterTag: 'later', exclusions: {}, notes, tasks: [], projects: [], original: () => undefined }),
    note: () => ({ exclusions: {}, fields: { tangrow_kind: 'capture' } }), read: async (path: string) => ({ fields: { tangrow_kind: 'capture' }, body: 'Body of ' + path }),
    request: async (_: unknown, __: unknown, dispatch: () => Promise<void>) => { await dispatch(); return { json: {} }; }
  } as unknown as BotHost;
  await withStore(host, 'readwrite', store => {
    if (rows.batches) store.put(rows.batches, ['organizing']);
    if (rows.queue) store.put(rows.queue, ['organizing-queue']);
  });
  const all = async () => {
    const { opening } = state;
    state.opening = undefined;
    let batches!: IDBRequest<Batch[] | undefined>;
    let queue!: IDBRequest<Queue | undefined>;
    await withStore(host, 'readonly', store => { batches = store.get(['organizing']); queue = store.get(['organizing-queue']); });
    state.opening = opening;
    return { batches: batches.result, queue: queue.result };
  };
  const piles = new Piles(host, () => { const auth = load(host); return auth === 'removing' ? null : auth; });
  const settle = async () => { for (let i = 0; i < 4; i++) { await producers; await lock; } };
  const start = async () => { piles.start(); await settle(); };
  /** Runs `act` while the database is opened for the nth time from now on. */
  const onOpening = (nth: number, act: () => void) => { let n = 0; state.opening = () => { if (++n === nth) act(); }; };
  const allow = (patch: Partial<Authorization>) => { local.set(ACCESS, { ...access, ...patch }); };
  return { host, local, state, notes, port, jobs, sent, signals, piles, all, settle, start, onOpening, allow };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const repaused = (f: Fixture) => { changeSchedule(f.host, { active: false }); changeSchedule(f.host, { active: true }); };
const restarted = (f: Fixture) => { f.state.desktop = false; f.piles.invalidate(); };
const both = [idea, 'filing'];

test('organizing starts at the chosen time, on the chosen days, and only on an idle desktop', async () => {
  const at = async (now: Date, settings: Partial<Schedule> = {}) => { const f = await fixture({}, settings); f.state.now = now; await f.start(); return f.sent.length; };
  assert.equal(await at(new Date(2026, 11, 25, 8, 29, 59)), 0);
  assert.equal(await at(new Date(2026, 11, 25, 8, 30)), 2);
  assert.equal(await at(new Date(2026, 11, 26, 11), { weekends: false }), 0);
  assert.equal(await at(new Date(2026, 11, 26, 11)), 2);
  const cases: Record<string, (f: Fixture) => void> = { 'not a desktop': f => { f.state.desktop = false; }, 'notes are still loading': f => { f.state.ready = false; },
    'focus': f => { f.state.quiet = true; }, 'other work': f => { f.state.busy = true; }, 'paused': f => { changeSchedule(f.host, { active: false }); } };
  for (const [name, change] of Object.entries(cases)) {
    const f = await fixture();
    change(f);
    await f.start();
    assert.deepEqual(f.jobs, [], name);
    // The first two do not even record which notes are waiting.
    if (['not a desktop', 'notes are still loading'].includes(name)) assert.deepEqual(await f.all(), { batches: undefined, queue: undefined }, name);
  }
});

test('one window runs once at a time, and a finished day is not started again', async () => {
  const f = await fixture();
  let runs = 0;
  const { preparing } = f.port;
  f.port.preparing = work => { runs++; return preparing(work); };
  f.piles.start();
  await Promise.all([f.piles.tick(), f.piles.tick()]);
  await f.settle();
  assert.equal(runs, 1);
  assert.deepEqual(f.sent, both);
  assert.equal((await budget(f.host, today)).knowledge, 2);

  // Notes that did not fit in the quota wait for tomorrow, even if the limit is raised today.
  const g = await fixture({ batches: [batch({ attempted: ['Inbox/Earlier.md'] })], queue: queued() });
  await g.start();
  assert.deepEqual(g.jobs, []);
  g.state.now = new Date(2026, 11, 26, 11);
  await g.piles.tick();
  assert.deepEqual(g.sent, both);
});

test('a restart continues an unfinished day without repeating a request', async () => {
  const f = await fixture({ batches: [batch({ attempted: [idea], complete: false })], queue: queued() });
  await f.start();
  assert.deepEqual(f.sent, ['filing']);
  // New settings start a new batch, which still remembers what was tried today.
  const g = await fixture({ batches: [batch({ attempted: [idea], scope: scope('Old') })], queue: queued() });
  await g.start();
  assert.deepEqual(g.sent, ['filing']);
  assert.deepEqual((await g.all()).batches?.map(b => b.attempted), [both]);
});

test('focus or other work after the first request leaves the rest for later the same day', async () => {
  for (const key of ['quiet', 'busy'] as const) {
    const f = await fixture();
    f.state.after = n => { if (n === 1) f.state[key] = true; };
    await f.start();
    assert.deepEqual(f.sent, [idea], key);
    const [saved] = (await f.all()).batches!;
    assert.deepEqual([saved!.attempted, saved!.prepared.length, saved!.complete], [[idea], 1, false], key);
    assert.equal(f.piles.screens.length, 0);
    f.state[key] = false;
    await f.piles.tick();
    assert.deepEqual(f.sent, both, key);
    assert.equal((await f.all()).batches![0]!.complete, true);
    assert.equal(f.piles.screens.length, 1);
  }
  // The same, if it begins while the remaining quota is being read.
  const f = await fixture();
  f.state.after = () => {
    f.state.after = () => {};
    // Reading and saving the first result open the database twice. The third time reads the quota.
    f.onOpening(3, () => { f.state.busy = true; });
  };
  await f.start();
  assert.deepEqual([f.jobs, (await f.all()).batches![0]!.complete], [[idea], false]);
});

test('no more requests than the daily limit and the twelve organizing requests leave', async () => {
  const spend = async (f: Fixture, job: 'knowledge' | 'other', n: number) => {
    for (let i = 0; i < n; i++) await budget(f.host, today, { job, limit: () => 60, active: () => true });
  };
  for (const [job, spent, sent] of [['knowledge', 12, []], ['knowledge', 11, ['filing']], ['knowledge', 10, both],
    ['other', 20, []], ['other', 19, ['filing']], ['other', 18, both]] as const) {
    const f = await fixture({}, { limit: 20 });
    await spend(f, job, spent);
    await f.start();
    assert.deepEqual(f.sent, sent, job + ' ' + spent);
  }
});

test('a change while the waiting notes are being read stops the run before it saves or prepares anything', async () => {
  const cases: Record<string, (f: Fixture) => void> = { 'paused and resumed': repaused, 'midnight': f => { f.state.today = '2026-12-26'; },
    'restarted': restarted, 'other settings': f => { f.state.cards = 'Other'; } };
  for (const [name, change] of Object.entries(cases)) for (const nth of [1, 2]) {
    // The first opening reads the batches. The second one reads the queue.
    const f = await fixture();
    f.state.busy = true;
    f.onOpening(nth, () => { change(f); f.state.busy = false; });
    await f.start();
    f.state.opening = undefined;
    if (nth === 1 && name !== 'restarted') continue; // Those conditions are first read after the batches.
    assert.deepEqual(f.jobs, [], name);
    assert.deepEqual(await f.all(), { batches: undefined, queue: undefined }, name);
  }
});

test('a run that waited behind other work stops if Bot was restarted meanwhile', async () => {
  // After a restart only the new controller reads the batches.
  for (const [change, reads] of [[f => f.piles.stop(), 0], [restarted, 1]] as [(f: Fixture) => void, number][]) {
    const f = await fixture();
    let release!: () => void;
    const earlier = f.port.preparing(() => new Promise<void>(resolve => { release = resolve; }));
    f.piles.start();
    await Promise.resolve();
    let opened = 0;
    f.state.opening = () => { opened++; };
    change(f);
    release();
    await earlier;
    await f.settle();
    assert.equal(opened, reads);
  }
});

test('a rename while the batches are being read postpones the run, so it never uses the old path', async () => {
  const f = await fixture();
  f.onOpening(1, () => { void f.piles.renamed('Inbox/Idea.md', 'Inbox/New.md'); });
  await f.start();
  assert.deepEqual(f.jobs, []);
  f.state.opening = undefined;
  f.notes[0]!.path = 'Inbox/New.md';
  await f.piles.tick();
  assert.deepEqual(f.sent, ['Inbox/New.md', 'filing']);
});

test('a result is not saved if anything changed after the request, but the note stays used', async () => {
  const cases: Record<string, (f: Fixture) => void> = { 'paused and resumed': repaused, 'restarted': restarted, 'other settings': f => { f.state.cards = 'Other'; } };
  for (const [name, change] of Object.entries(cases)) for (const late of [false, true]) {
    const f = await fixture();
    // Either as the reply arrives, or while the batches are read again to save it.
    f.state.after = n => { if (n === 1) { const act = () => { change(f); f.state.desktop = false; }; if (late) f.onOpening(1, act); else act(); } };
    await f.start();
    f.state.opening = undefined;
    const saved = await f.all();
    assert.deepEqual(saved.batches?.map(b => [b.attempted, b.prepared.length]), [[[idea], 0]], name + ' ' + late);
    assert.deepEqual(saved.queue?.items.map(item => [item.card, item.filing]), [[false, true]], name);
    assert.deepEqual(f.sent, [idea]);
  }
});

test('a reservation is not taken back for a consent that ended meanwhile', async () => {
  const f = await fixture();
  let staged: unknown;
  const { read } = f.host;
  f.host.request = async (_, __, dispatch) => {
    f.host.read = async path => {
      if (!staged) {
        staged = await f.all();
        f.state.quiet = true;
        // The batches are read once more, then written back.
        f.onOpening(2, () => f.allow({ briefConsent: 'other' }));
      }
      return read(path);
    };
    await dispatch();
    return assert.fail('must be refused');
  };
  await f.start();
  f.state.opening = undefined;
  assert.ok(staged);
  assert.deepEqual(await f.all(), staged);
});

test('the list of waiting notes is not saved if Bot was paused while the batches were read again', async () => {
  const f = await fixture();
  f.state.now = new Date(2026, 11, 25, 8);
  f.onOpening(3, () => repaused(f));
  await f.start();
  f.state.opening = undefined;
  assert.equal((await f.all()).queue, undefined);
  await f.piles.tick();
  assert.equal((await f.all()).queue?.items.length, 1);
});

test('only finished work, or work from an earlier day, is offered and counted', async () => {
  const many = Array.from({ length: 11 }, (_, i) => 'Card ' + i);
  const rows = { batches: [batch({ attempted: [idea], complete: false, prepared: [prepared('cards', many)] })], queue: queued({ items: [] }) };
  const f = await fixture(rows);
  f.state.now = new Date(2026, 11, 25, 8);
  await f.start();
  assert.equal(f.piles.screens.length, 0);
  assert.equal(await f.piles.blocked(), false);
  f.state.now = new Date(2026, 11, 26, 8);
  await f.piles.tick();
  assert.equal(f.piles.screens.length, 1);
  assert.equal(await f.piles.blocked(), true);
});

test('focus does not change what is on screen', async () => {
  const f = await fixture({ batches: [batch()], queue: queued({ items: [] }) });
  f.state.quiet = true;
  await f.start();
  assert.equal(f.piles.screens.length, 0);
  f.state.quiet = false;
  await f.piles.tick();
  assert.equal(f.piles.screens.length, 1);
});

test('continuing despite waiting decisions counts for that day and that consent only', async () => {
  const blocked = async () => { const f = await fixture(); f.state.waiting = 11; await f.start(); assert.ok(f.piles.backlog); assert.deepEqual(f.jobs, []); return f; };
  const f = await blocked();
  await f.piles.continueToday();
  assert.deepEqual(f.sent, both);
  const cases: ((f: Fixture) => void)[] = [f => { f.state.now = new Date(2026, 11, 26, 11); }, f => f.allow({ briefConsent: 'other' })];
  for (const change of cases) {
    const g = await blocked();
    // Not used yet when the day or the consent changes.
    g.state.desktop = false;
    await g.piles.continueToday();
    g.state.desktop = true;
    change(g);
    await g.piles.tick();
    assert.deepEqual(g.jobs, []);
  }
});

test('a restart during a request aborts it, and the new controller continues by itself', async () => {
  const f = await fixture();
  f.state.before = n => { if (n === 1) { f.piles.invalidate(); assert.equal(f.state.watching, 1); } };
  await f.start();
  await f.settle();
  assert.equal(f.signals[0]!.aborted, true);
  assert.deepEqual(f.sent, both);
  f.piles.stop();
  assert.equal(f.state.watching, 0);
});

test('an approved card is not written after a pause, and a decision is not saved once access ended', async () => {
  const f = await fixture({ batches: [batch()], queue: queued({ items: [] }) });
  await f.start();
  const seen: boolean[] = [];
  f.state.applying = valid => { seen.push(valid()); repaused(f); seen.push(valid()); };
  const { pile } = f.piles.screens[0]!;
  await pile.decide(pile.current!, true);
  assert.deepEqual(seen, [true, false]);

  const g = await fixture({ batches: [batch()], queue: queued({ items: [] }) });
  await g.start();
  const before = await g.all();
  // The first opening reads the batches. The second one saves the decision.
  g.onOpening(2, () => { g.local.delete(ACCESS); });
  const other = g.piles.screens[0]!.pile;
  await other.decide(other.current!, false);
  g.state.opening = undefined;
  assert.deepEqual(await g.all(), before);
});

test('a batch can be decided for one week', async () => {
  for (const [ms, open] of [[0, true], [1, false]] as const) {
    const created = new Date(2026, 11, 25, 9).getTime();
    const f = await fixture({ batches: [batch()], queue: queued({ items: [] }) });
    f.state.now = new Date(created + 7 * 86_400_000 + ms);
    f.state.busy = true;
    await f.start();
    assert.equal(f.piles.screens.length, open ? 1 : 0);
  }
});

test('a proposal stays on offer only while its sources and its targets may be used', () => {
  const allowed = (note: ReturnType<BotHost['note']>, exclusions: ReturnType<PilePort['exclusions']> = {}) => permitted(
    { note: () => note } as unknown as BotHost, prepared('cards', ['A']), { exclusions: () => exclusions } as unknown as PilePort);
  const note = { fields: null, exclusions: {}, revision: 'one' };
  assert.equal(allowed(note), true);
  assert.equal(allowed(null), false, 'the source is gone');
  assert.equal(allowed({ ...note, exclusions: { aiExcludedFolders: ['Inbox'] } }), false, 'the source is excluded');
  assert.equal(allowed(note, { aiExcludedFolders: ['Cards'] }), false, 'the target is excluded');
});

test('only drafts that still need the user count as waiting', async () => {
  const databases = new IDBFactory();
  const host = { databases: () => databases, vaultId: () => 'drafts', today: () => today, assignment: {} } as unknown as BotHost;
  const draft = (id: string, patch: Partial<Draft>): Draft => ({ id, at: 7, goal: id, changes: [], state: 'decision',
    patch: { path: idea, line: 0, before: '', after: id, tag: 'bot' }, ...patch } as Draft);
  await persist(host, '', [
    draft('decide', {}), draft('dismissed', { dismissed: true }), draft('unread', { state: 'returned' }),
    draft('read', { state: 'returned', opened: true }), draft('filed', { state: 'filed' })
  ], () => true);
  assert.deepEqual(await waitingDrafts(host), [{ id: 'decide', created: 7, count: 1 }, { id: 'unread', created: 7, count: 1 }]);
  // Without task assignment, saved drafts are not even read.
  assert.deepEqual(await waitingDrafts({ databases: () => assert.fail('read') } as unknown as BotHost), []);
});
