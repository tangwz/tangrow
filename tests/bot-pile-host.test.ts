import assert from 'node:assert/strict';
import test from 'node:test';
import { ViewElement } from './fixtures/bot-view';
import { pileHistory } from '../src/engine/pile-approval';
import { build } from 'esbuild';
import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { dayKey } from '../src/model';
import { createBot } from '../src/bot/entry';
import type { BotHost, PilePort } from '../src/bot/host';
import { budget } from '../src/bot/budget';
import { changeSchedule } from '../src/bot/scheduler';

const bundle = await build({
  stdin: { contents: `
    export { mountPile } from './src/bot/view/pile';
    export { createMockApp } from './tests/obsidian-mock';
    export { EngineRuntime } from './src/engine/runtime';
    export { ObsidianEngineHost } from './src/engine/obsidian-host';
    export { prepareBackgroundProposal } from './src/engine/background-organize';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: './tests/obsidian-mock.ts' },
  define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('../src/bot/view/pile') & typeof import('./obsidian-mock') & typeof import('../src/engine/runtime')
  & typeof import('../src/engine/obsidian-host') & typeof import('../src/engine/background-organize') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

async function fixture(grant = true) {
  const app = owner.exports.createMockApp();
  app.metadataCache.getFirstLinkpathDest = link => app.vault.getMarkdownFiles().find(file => file.path === link || file.path === link + '.md' || file.basename === link) ?? null;
  const source = 'Inbox/Idea.md';
  app.vault.seedFile(source, '---\ntangrow_kind: capture\n---\nExample [[Private]]');
  app.vault.seedFile('Inbox/Private.md', '---\ntangrow_ai: false\n---\nSensitive');
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const now = new Date();
  now.setHours(11);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const sent: string[] = [];
  const undone: string[] = [];
  let persisted: unknown;
  let beforeSave: (() => void) | undefined;
  const engineHost = new owner.exports.ObsidianEngineHost(app as unknown as App, record => runtime.saveRecord(record));
  engineHost.allowTaskEdit = () => true;
  function boot(): import('../src/engine/runtime').EngineRuntime {
    const engine = new owner.exports.EngineRuntime({ host: engineHost, canUse: () => true,
      persist: async () => { persisted = structuredClone(engine.toJSON()); beforeSave?.(); },
      now: Date.now, id: () => crypto.randomUUID(), locale: () => 'en', device: () => 'local', notify() {} });
    engine.load(persisted);
    return engine;
  }
  let runtime = boot();
  let lock = Promise.resolve();
  let preparations = Promise.resolve();
  const port: PilePort = {
    preparing(work) {
      const next = preparations.then(work);
      preparations = next.then(() => {}, () => {});
      return next;
    },
    exclusive(work) {
      const next = lock.then(work);
      lock = next.then(() => {}, () => {});
      return next;
    },
    settings: () => ({ cardFolder: 'Cards', inboxFolder: 'Inbox', taskOverviewPath: '' }),
    exclusions: () => ({}), destinations: () => [], avoidNames: () => [], language: () => 'en',
    exists: path => engineHost.exists(path), resolveLink: (link, from) => engineHost.resolveLink(link, from),
    prepare: owner.exports.prepareBackgroundProposal,
    apply: input => runtime.applyPile(input),
    checkpoint: id => pileHistory(runtime).checkpoint(id),
    canUndo: id => !!runtime.changeSet(id) && runtime.undoable(runtime.changeSet(id)!),
    undo: id => { undone.push(id); return runtime.undo(id); }
  };
  const exclusions = {};
  const notes = [{ path: source, modified: yesterday.getTime(), fields: { tangrow_kind: 'capture' } },
    { path: 'Inbox/Private.md', modified: yesterday.getTime(), fields: { tangrow_ai: false } }];
  const host: BotHost = {
    automatic: { now: () => now, desktop: () => true, quiet: () => false, watch: () => () => {} },
    pile: port, databases: () => db, vaultId: () => 'test', today: () => dayKey(now.getTime()),
    connections: () => [{ id: 'custom', recipient: 'test', model: 'fixture', label: 'test', isDefault: true }],
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    index: () => ({ ready: true, laterTag: 'later', exclusions, notes, tasks: [], projects: [], original: () => undefined }),
    note: path => ({ exclusions, fields: notes.find(n => n.path === path)?.fields }),
    read: async path => engineHost.split((await engineHost.read(path))!),
    request: async (_, req, dispatch, background) => {
      assert.ok(background);
      await dispatch();
      sent.push(JSON.stringify(req));
      const common = { reason: 'Useful', confidence: 'high' };
      return { usage: { input: 1, output: 1 }, json: {
        cards: ['Alpha', 'Beta', 'Gamma'].map(title => ({ ...common, title, body: 'Original.' })),
        items: [{ ...common, path: source, action: 'processed' }]
      } };
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), { connection: 'custom', folders: ['Inbox'], memory: false, log: false }, false, false, { pile: grant }));
  const start = async () => {
    const window = createBot(host)!;
    window.start();
    await preparations;
    await lock;
    return window;
  };
  return { start, host, port, now, drain: async () => { await preparations; await lock; }, sent, undone, local, engineHost, db, notes, app,
    restart: () => { runtime = boot(); return runtime; }, intercept: (fn: () => void) => { beforeSave = fn; } };
}

test('owner Bot requires independent consent, shares one budget and one decision journal across two windows and restart', async () => {
  const off = await fixture(false);
  await off.start();
  assert.equal(off.sent.length, 0);
  const f = await fixture();
  const [a, b] = await Promise.all([f.start(), f.start()]);
  assert.equal(f.sent.length, 2);
  assert.equal((await budget(f.host, f.host.today())).knowledge, 2);
  assert.deepEqual(await a.briefs.usage(), { used: 2, tokens: 4, reported: 2 });
  assert.doesNotMatch(f.sent.join(''), /Private|Sensitive/u);
  assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
  const [one, two] = [a, b].map(bot => bot.piles.screens[0]!.pile) as [import('../src/bot/pile').Pile, import('../src/bot/pile').Pile];
  assert.equal(one.total, 4);
  const first = one.current!;
  assert.equal(first.kind, 'card');
  await Promise.all([one.decide(first, true, [{ id: first.card.id, body: 'Mine' }]), two.decide(two.current!, true)]);
  assert.equal(two.error, 'decision');
  assert.match((await f.engineHost.read('Cards/Alpha.md'))!, /Mine/u);
  await one.decide(one.current!, false);
  a.stop(); b.stop();
  f.restart();
  const restored = await f.start();
  const pile = restored.piles.screens[0]!.pile;
  assert.equal(pile.position, 3);
  assert.equal(f.sent.length, 2);
  await pile.decide(pile.current!, true);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  pile.choose(filing, filing.rows[0]!, true);
  await pile.decide(filing, true);
  assert.equal(pile.receipts.length, 3);
  await pile.undo(pile.receipts[0]);
  await pile.undo();
  assert.deepEqual(f.undone, [0, 2, 1].map(i => pile.receipts[i]!.id));
  assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
  assert.equal(await f.engineHost.read('Cards/Gamma.md'), null);
  await restored.remove();
  assert.deepEqual(await f.db.databases(), []);
});

test('pause, expiry and revocation after the first engine checkpoint prevent writes', async () => {
  for (const mode of ['pause', 'expiry', 'revoke']) {
    const f = await fixture();
    const bot = await f.start();
    const pile = bot.piles.screens[0]!.pile;
    if (mode === 'pause') changeSchedule(f.host, { active: false });
    if (mode === 'expiry') f.now.setDate(f.now.getDate() + 8);
    if (mode === 'revoke') f.intercept(() => f.local.clear());
    await pile.decide(pile.current!, true);
    assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
    assert.equal(pile.available, false);
  }
});

test('a rejected version stays rejected after a timestamp-only change and a fresh body is eligible again', async () => {
  const f = await fixture();
  const a = await f.start();
  const pile = a.piles.screens[0]!.pile;
  while (pile.current) await pile.decide(pile.current, false);
  a.stop();
  function nextDay() {
    f.notes[0]!.modified = f.now.getTime();
    f.now.setDate(f.now.getDate() + 1);
  }
  nextDay();
  (await f.start()).stop();
  assert.equal(f.sent.length, 2);
  nextDay();
  await f.engineHost.replace('Inbox/Idea.md', (await f.engineHost.read('Inbox/Idea.md'))!, '---\ntangrow_kind: capture\n---\nNew content');
  await f.start();
  assert.equal(f.sent.length, 4);
});

test('ten marked drafts pause distillation and only show a count outside the approved folders', async () => {
  const f = await fixture();
  const index = f.host.index;
  f.host.index = () => ({ ...index(), notes: [...index().notes, ...Array.from({ length: 10 }, (_, i) => ({
    path: 'Cards/Private' + i + '.md', modified: f.now.getTime(), fields: { tangrow_kind: 'card', tangrow_origin: 'ai' }
  }))] });
  const bot = await f.start();
  assert.deepEqual(bot.piles.rewrite, { count: 10, paths: [] });
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0]!, /Private/u);
  assert.equal(bot.piles.screens[0]?.pile.current?.kind, 'filing');
});

test('a crash after persisting approval intent cannot replay a pending write on recovery', async () => {
  const f = await fixture();
  const bot = await f.start();
  const pile = bot.piles.screens[0]!.pile;
  f.intercept(() => { throw new Error('Simulated crash after checkpoint'); });
  await pile.decide(pile.current!, true);
  assert.equal(pile.error, 'decision');
  bot.stop();
  f.intercept(() => {});
  const engine = f.restart();
  assert.equal((await engine.recover()).length, 1);
  assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
  const restored = await f.start();
  assert.equal(restored.piles.screens[0]?.pile.position, 2);
  assert.equal(restored.piles.screens[0]?.pile.error, 'paused');
  assert.equal(f.sent.length, 2);
});

test('undo follows the engine window after draft expiry or pausing the scheduler', async () => {
  for (const pause of [false, true]) {
    const f = await fixture();
    const a = await f.start();
    const old = a.piles.screens[0]!.pile;
    f.now.setDate(f.now.getDate() + 6);
    await old.decide(old.current!, true);
    assert.ok(f.engineHost.exists('Cards/Alpha.md'));
    a.stop();
    if (pause) changeSchedule(f.host, { active: false });
    else f.now.setDate(f.now.getDate() + 2);
    f.restart();
    const b = await f.start();
    const restored = b.piles.screens[0]!.pile;
    assert.equal(restored.current, undefined);
    assert.equal(restored.receipts.length, 1);
    assert.deepEqual(b.piles.screens[0]!.paths, []);
    await restored.undo();
    assert.equal(f.engineHost.exists('Cards/Alpha.md'), false);
  }
});

test('a skipped opt-out advances the durable cursor without disclosing that source', async () => {
  const f = await fixture();
  const path = 'Inbox/Second.md';
  f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nA second note');
  f.notes.push({ ...f.notes[0]!, path });
  const bot = await f.start();
  const previous = f.host.note;
  f.host.note = path => path === 'Inbox/Idea.md' ? null : previous(path);
  await bot.piles.tick();
  const screen = bot.piles.screens[0]!;
  assert.deepEqual(screen.paths, [path]);
  assert.equal(screen.pile.available, false);
  await screen.pile.decide(screen.pile.current!, false);
  assert.equal(screen.pile.position, 4);
  bot.stop();
  const next = (await f.start()).piles.screens[0]!.pile;
  assert.equal(next.position, 4);
  await next.decide(next.current!, true);
  assert.ok(f.engineHost.exists('Cards/Alpha (2).md'));
});

test('a slow provider does not hold the review lock or overwrite concurrent decisions', async () => {
  const f = await fixture();
  const bot = await f.start();
  const first = bot.piles.screens[0]!.pile;
  const path = 'Inbox/Next.md';
  f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nNext day');
  f.notes.push({ ...f.notes[0]!, path, modified: f.now.getTime() });
  f.now.setDate(f.now.getDate() + 1);
  let ready!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const delay = new Promise<void>(resolve => { release = resolve; });
  const request = f.host.request!;
  f.host.request = async (...args) => { const response = await request(...args); ready(); await delay; return response; };
  const tick = bot.piles.tick();
  await started;
  await first.decide(first.current!, false);
  release();
  await tick;
  assert.equal(bot.piles.screens[1]?.pile, first);
  const restored = await f.start();
  assert.equal(restored.piles.screens[1]?.pile.position, 2);
});

test('a full twelve-call queue reserves the last call for filing', async () => {
  const f = await fixture();
  for (let i = 1; i < 12; i++) {
    const path = 'Inbox/Extra' + i + '.md';
    f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nItem ' + i);
    f.notes.push({ ...f.notes[0]!, path });
  }
  const bot = await f.start();
  assert.equal(f.sent.length, 12);
  assert.match(f.sent.at(-1)!, /file quick captures/u);
  assert.equal(bot.piles.screens[0]?.pile.total, 34);
});

test('a new source after eleven previously reviewed versions still receives a draft', async () => {
  const f = await fixture();
  for (let i = 1; i < 11; i++) {
    const path = 'Inbox/Repeated' + i + '.md';
    f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nOld ' + i);
    f.notes.push({ ...f.notes[0]!, path });
  }
  const prior = await f.start();
  const old = prior.piles.screens[0]!.pile;
  while (old.current) await old.decide(old.current, false);
  prior.stop();
  for (const note of f.notes) note.modified = f.now.getTime();
  const path = 'Inbox/Fresh.md';
  f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nFresh idea');
  f.notes.push({ ...f.notes[0]!, path });
  f.now.setDate(f.now.getDate() + 1);
  await f.start();
  assert.equal(f.sent.length, 14);
  assert.match(f.sent[12]!, /Fresh idea/u);
  assert.match(f.sent[13]!, /file quick captures/u);
});

test('two proposed cards with the same title can both be accepted after a restart', async () => {
  const f = await fixture();
  const path = 'Inbox/Second.md';
  f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nSecond');
  f.notes.push({ ...f.notes[0]!, path });
  const a = await f.start();
  const pile = a.piles.screens[0]!.pile;
  await pile.decide(pile.current!, true);
  await pile.decide(pile.current!, false);
  await pile.decide(pile.current!, false);
  a.stop();
  f.restart();
  const resumed = (await f.start()).piles.screens[0]!.pile;
  const second = resumed.current!;
  assert.equal(second.kind, 'card');
  assert.equal(second.card.target, 'Cards/Alpha (2).md');
  await resumed.decide(second, true, [{ id: second.card.id, body: 'Rewritten' }]);
  assert.match((await f.engineHost.read('Cards/Alpha.md'))!, /Original/u);
  assert.match((await f.engineHost.read('Cards/Alpha (2).md'))!, /Rewritten/u);
});

test('brief and check-ins off: resume oldest queued work after quota exhaustion, restart and a missed day', async () => {
  const f = await fixture();
  changeSchedule(f.host, { brief: false, questions: false, limit: 20 });
  const day = f.host.today();
  for (let n = 0; n < 19; n++) {
    await budget(f.host, day, { job: 'other', limit: () => 20, active: () => true });
  }
  const a = await f.start();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!, /file quick captures/u);
  assert.equal((await budget(f.host, day)).used, 20);
  a.stop();
  f.now.setDate(f.now.getDate() + 2);
  const [b, c] = await Promise.all([f.start(), f.start()]);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1]!, /distill permanent/u);
  assert.equal((await budget(f.host, f.host.today())).knowledge, 1);
  assert.equal(b.piles.screens[0]?.pile.current?.kind, 'card');
  await Promise.all([b.piles.tick(), c.piles.tick()]);
  assert.equal(f.sent.length, 2);
});

test('a full queue rolls the excess cards and filing rows into tomorrow without replaying the first eight', async () => {
  const f = await fixture();
  for (let i = 1; i < 13; i++) {
    const path = 'Inbox/Source' + i + '.md';
    f.app.vault.seedFile(path, '---\ntangrow_kind: capture\n---\nSource ' + i);
    f.notes.push({ ...f.notes[0]!, path });
  }
  const a = await f.start();
  assert.equal(f.sent.length, 12);
  assert.ok(a.piles.backlog);
  await a.piles.continueToday();
  assert.equal(a.piles.backlog, undefined);
  a.stop();
  f.now.setDate(f.now.getDate() + 1);
  const b = await f.start();
  assert.ok(b.piles.backlog);
  assert.equal(f.sent.length, 12);
  await b.piles.continueToday();
  assert.equal(f.sent.length, 15);
  assert.match(f.sent[12]!, /Source11.md/u);
  assert.match(f.sent[13]!, /Source12.md/u);
  assert.match(f.sent[14]!, /Source8.md/u);
  assert.doesNotMatch(f.sent[14]!, /Source7.md|Idea.md/u);
});

test('a stale task approval pauses only knowledge work and removing it unblocks the waiting queue', async () => {
  const f = await fixture();
  f.port.waiting = () => Array(13).fill({ id: 'one', count: 1, created: f.now.getTime() - 4 * 86400000 });
  const a = await f.start();
  assert.deepEqual(a.piles.backlog, { count: 1, oldest: 'one' });
  assert.equal(f.sent.length, 0);
  f.port.waiting = () => [];
  await a.piles.tick();
  assert.equal(f.sent.length, 2);
});

test('focus and foreground work defer admission, pausing via the status control preserves progress across restart', async () => {
  const f = await fixture();
  let quiet = true;
  let busy = true;
  f.host.automatic!.quiet = () => quiet;
  f.port.busy = () => busy;
  const a = await f.start();
  quiet = false;
  await a.piles.tick();
  assert.equal(f.sent.length, 0);
  busy = false;
  await a.piles.tick();
  const pile = a.piles.screens[0]!.pile;
  await pile.decide(pile.current!, false);
  a.briefs.setActive(false);
  await f.drain();
  assert.equal(pile.available, false);
  a.stop();
  const b = await f.start();
  b.briefs.setActive(true);
  await f.drain();
  assert.equal(b.piles.screens[0]?.pile.position, 2);
  assert.equal(f.sent.length, 2);
});

test('pause cancels a pending provider, ignores its late reply and never auto-applies it', async () => {
  const f = await fixture();
  const window = createBot(f.host)!;
  const request = f.host.request!;
  f.host.request = async (...args) => {
    const reply = await request(...args);
    window.briefs.setActive(false);
    assert.equal(args[1].signal.aborted, true);
    return reply;
  };
  window.start();
  await f.drain();
  assert.equal(f.sent.length, 1);
  assert.equal(window.piles.screens.length, 0);
  assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
  assert.equal((await budget(f.host, f.host.today())).knowledge, 1);
});

test('an approval already recorded by this device survives competing undo and a second engine load', async () => {
  const f = await fixture();
  const first = await f.start();
  const pile = first.piles.screens[0]!.pile;
  await pile.decide(pile.current!, true);
  while (pile.current) await pile.decide(pile.current, false);
  first.stop();
  const engine = f.restart();
  assert.equal(engine.changeSets().length, 1);
  const [a, b] = await Promise.all([f.start(), f.start()]);
  await Promise.all([a, b].map(view => view.piles.screens[0]!.pile.undo()));
  assert.equal(f.undone.length, 1);
  assert.equal(f.restart().changeSets()[0]?.record.state, 'undone');
  assert.equal((await f.start()).piles.screens[0]?.pile.receipts[0]?.state, 'undone');
});

test('focus during the last durable reservation keeps the source queued and spends no request', async () => {
  const f = await fixture();
  const exclusive = f.port.exclusive;
  let quiet = false;
  let transactions = 0;
  f.host.automatic!.quiet = () => quiet;
  f.port.exclusive = work => exclusive(async () => {
    const result = await work();
    // First read, then the durable intent immediately before provider dispatch.
    if (++transactions === 2) quiet = true;
    return result;
  });
  const a = await f.start();
  assert.equal(f.sent.length, 0);
  assert.equal((await budget(f.host, f.host.today())).used, 0);
  a.stop();
  quiet = false;
  const b = await f.start();
  assert.equal(f.sent.length, 2);
  assert.equal(b.piles.screens[0]?.pile.total, 4);
});

test('queued file and folder renames preserve only pending work and recheck authorization', async () => {
  for (const moveOutside of [false, true]) {
    const f = await fixture();
    let busy = true;
    f.port.busy = () => busy;
    const a = await f.start();
    const note = f.notes[0]!;
    const old = note.path;
    note.path = 'Inbox/Staged/Idea.md';
    await f.app.vault.rename(f.app.vault.getAbstractFileByPath(old)!, note.path);
    await a.piles.renamed(old, note.path);
    const folder = moveOutside ? 'Other' : 'Inbox/Moved';
    note.path = folder + '/Idea.md';
    await f.app.vault.rename(f.app.vault.getAbstractFileByPath('Inbox/Staged')!, folder);
    await a.piles.renamed('Inbox/Staged', folder);
    a.stop();
    busy = false;
    f.now.setDate(f.now.getDate() + 1);
    await f.start();
    assert.equal(f.sent.length, moveOutside ? 0 : 2);
    if (!moveOutside) assert.ok(f.sent.every(prompt => prompt.includes('Inbox/Moved/Idea.md')));
  }
});

// Drive both producers through a confirmed owner host. Each window has its
// own controller but shares the local database, locks, clock and vault.
async function combinedQueue() {
  const f = await fixture(false);
  const { host, now } = f;
  const task = 'Inbox/Tasks.md';
  f.app.vault.seedFile('Inbox/Anchor.md', 'Anchor');
  const rows: string[] = [];
  const read = host.read;
  host.read = async path => path === task ? { fields: null, body: rows.map(s => '- [ ] ' + s).join('\n') } : read(path);
  const note = host.note;
  host.note = path => path === task ? { exclusions: {}, fields: { tangrow_ai: !state.excluded }, revision: rows.join('|') } : note(path);
  const sent: string[] = [];
  const index = host.index;
  const request = host.request!;
  const clock = host.automatic!;
  const state = { quiet: true, excluded: false, slow: false, waiting: 0 };
  clock.quiet = () => state.quiet;
  f.port.waiting = () => [{ id: 'manual', created: now.getTime(), count: state.waiting }];
  host.index = () => ({
    ...index(), notes: [...f.notes, { path: 'Inbox/Anchor.md', modified: 0 }, { path: task, modified: 0, fields: state.excluded ? { tangrow_ai: false } : {} }],
    tasks: rows.map((text, line) => ({ text, line, path: task, done: false })),
    original: row => '- [ ] ' + rows[row.line]
  });
  host.assignment = {
    destination: tag => ({ tag, inbox: 'Inbox', overview: task }),
    overview: async () => assert.fail('No append'),
    apply: async (action, _, valid) => {
      assert.equal(action.kind, 'verify');
      assert.equal(action.patch.after, '- [ ] ' + rows[action.patch.line]);
      assert.ok(valid());
    }
  };
  host.request = async (connection, input, dispatch, background) => {
    if (!input.system.startsWith('Help the user')) return request(connection, input, dispatch, background);
    assert.equal(background, true);
    await dispatch();
    sent.push(input.messages[0]!.content);
    return { usage: { input: 1, output: 1 }, json: state.slow
      ? { action: 'look', calls: [{ tool: 'tasks', query: 'check' }] }
      : { action: 'finish', complete: true, blocks: [{ text: 'Prepared', evidence: [] }], missing: '' } };
  };
  const bot = createBot(host)!;
  const grant = async (enabled: boolean) => {
    assert.ok(await bot.confirm(await bot.review(), { connection: 'custom', folders: enabled ? ['Inbox'] : [], memory: false, log: false },
      false, false, { pile: enabled, autoTag: enabled }));
  };
  await grant(true);
  changeSchedule(host, { brief: false, limit: 20 });
  return { ...f, rows, tasksSent: sent, state, grant, bot };
}

test('soak: fourteen local days, two windows, four repeated wakes per day, shared pause, backlog and restart', async () => {
  const f = await combinedQueue();
  const { host, rows, now, state, tasksSent, sent } = f;
  // Cross a daylight saving boundary in America/Los_Angeles. Day changes are
  // calendar operations, never a fixed 24-hour interval.
  now.setFullYear(2026, 2, 2);
  now.setHours(11, 0, 0, 0);
  await f.grant(true);
  for (let i = 0; i < 14; i++) {
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const note = f.notes[0]!;
    note.modified = yesterday.getTime();
    const body = '---\ntangrow_kind: capture\n---\nVersion ' + i;
    await f.app.vault.process(f.app.vault.getMarkdownFiles().find(file => file.path === note.path)!, () => body);
    state.quiet = true;
    rows.push('Outline ' + i + ' #bot');
    const [a, b] = await Promise.all([f.start(), f.start()]);
    const wake = async () => {
      await Promise.all([a.proactive.tick(), b.piles.tick(), b.proactive.tick(), a.piles.tick()]);
      await f.drain();
    };
    await wake();
    assert.equal((await budget(host, host.today())).used, 0);
    a.briefs.setActive(false);
    state.quiet = false;
    await wake();
    assert.equal((await budget(host, host.today())).used, 0);
    state.waiting = 11;
    a.briefs.setActive(true);
    await wake();
    assert.ok(a.piles.backlog);
    assert.equal((await budget(host, host.today())).used, 0);
    await a.piles.continueToday();
    await wake();
    await wake();
    const ledger = await budget(host, host.today());
    assert.equal(ledger.used, 3, host.today());
    assert.equal(ledger.knowledge, 2);
    assert.equal(tasksSent.length, i + 1);
    assert.equal(sent.length, 2 * (i + 1));
    assert.ok(tasksSent[i]!.includes(rows[i]!));
    assert.equal(await f.engineHost.read(note.path), body);
    assert.equal(await f.engineHost.read('Cards/Alpha.md'), null);
    a.stop(); b.stop(); f.restart();
    now.setDate(now.getDate() + 1);
  }
  assert.doesNotMatch([...tasksSent, ...sent].join(''), /Private|Sensitive/u);
});

for (const limit of [20, 40, 60] as const) test(`soak: six-step assignments, cards and filing share the last twenty slots of ${limit}, no replay tomorrow`, async () => {
  const f = await combinedQueue();
  changeSchedule(f.host, { limit });
  for (let i = 0; i < limit - 20; i++) {
    const usage = await budget(f.host, f.host.today(), { job: 'other', limit: () => limit, active: () => true });
    assert.equal(usage.granted, true);
  }
  f.state.slow = true;
  f.rows.push(...Array.from({ length: 4 }, (_, i) => 'Outline ' + i + ' #bot'));
  const a = await f.start();
  f.state.quiet = false;
  await a.piles.tick();
  for (let i = 0; i < 6; i++) await a.proactive.tick();
  assert.equal(f.tasksSent.length, 18);
  assert.equal(f.sent.length, 2);
  assert.equal((await budget(f.host, f.host.today())).used, limit);
  assert.equal(a.delegate.count, 3);
  a.stop();
  f.now.setDate(f.now.getDate() + 1);
  f.state.slow = false;
  const b = await f.start();
  await b.proactive.tick();
  assert.equal(f.tasksSent.length, 19);
  assert.match(f.tasksSent[18]!, /Outline 3/u);
  assert.equal((await budget(f.host, f.host.today())).used, 1);
  assert.equal(b.delegate.count, 3);
  assert.equal(f.sent.length, 2);
  b.stop();
});

test('soak: regrant after a folder move cannot revive stale windows or send now-excluded titles', async () => {
  const f = await combinedQueue();
  const old = await f.start();
  f.rows.push('Restricted #bot');
  await f.grant(false);
  f.state.quiet = false;
  await Promise.all([old.proactive.tick(), old.piles.tick()]);
  assert.equal(f.sent.length + f.tasksSent.length, 0);
  const source = f.notes[0]!;
  const before = source.path;
  source.path = 'Other/Restricted.md';
  await f.app.vault.rename(f.app.vault.getAbstractFileByPath(before)!, source.path);
  await old.piles.renamed(before, source.path);
  f.state.excluded = true;
  await f.grant(true);
  const current = await f.start();
  await Promise.all([old.proactive.tick(), current.proactive.tick(), current.piles.tick()]);
  assert.equal(f.sent.length + f.tasksSent.length, 0);
  f.rows[0] = 'Authorized #bot';
  f.state.excluded = false;
  await old.proactive.tick();
  assert.equal(f.tasksSent.length, 0);
  await current.proactive.tick();
  assert.equal(f.tasksSent.length, 1);
  assert.doesNotMatch(f.tasksSent[0]!, /Restricted/u);
  current.stop(); old.stop();
});

test('the current day receipt survives restart and moves off the main thread the next day', async () => {
  const f = await fixture();
  const a = await f.start();
  const pile = a.piles.todayReview!;
  await pile.decide(pile.current!, true);
  assert.equal(pile.reviewed, false);
  while (pile.current) await pile.decide(pile.current, false);
  assert.ok(pile.reviewed);
  a.stop();
  f.restart();
  const b = await f.start();
  assert.ok(b.piles.todayReview?.reviewed);
  const requests = f.sent.length;
  let updated = false;
  b.piles.addEventListener('change', () => { updated = true; });
  f.host.automatic!.quiet = () => true;
  f.now.setDate(f.now.getDate() + 1);
  await b.piles.tick();
  assert.ok(updated);
  assert.equal(b.piles.todayReview, undefined);
  assert.ok(b.piles.screens[0]?.pile.reviewed);
  assert.equal(f.sent.length, requests);
  b.stop();
});

function denied(path: string) {
  return Object.assign(new Error('Locked'), {
    code: path.startsWith('Cards/') ? 'EPERM' : 'EBUSY', syscall: 'open', path: 'C:\\Vault\\' + path.replaceAll('/', '\\')
  });
}

for (const kind of ['card', 'filing'] as const) test(kind + ' write failure retries the same approved checkpoint after restart', async () => {
  const f = await fixture();
  const bot = await f.start();
  const pile = bot.piles.screens[0]!.pile;
  if (kind === 'filing') {
    await pile.decide(pile.current!, true);
    while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  }
  const item = pile.current!;
  assert.equal(item.kind, kind);
  if (item.kind === 'filing') pile.choose(item, item.rows[0]!, true);
  const method = kind === 'card' ? 'create' : 'processFrontMatter';
  const original = f.engineHost[method];
  f.engineHost[method] = async (path: string) => { throw denied(path); };
  const attempts: string[] = [];
  const apply = f.port.apply;
  f.port.apply = input => { attempts.push(input.checkpoint); return apply(input); };
  const before = await f.engineHost.read('Inbox/Idea.md');
  await pile.decide(item, true, item.kind === 'card' ? [{ id: item.card.id, body: 'My rewrite' }] : []);
  assert.equal(pile.current, item);
  assert.equal(pile.retryCheckpoint, attempts[0]);
  assert.equal(await f.engineHost.read('Inbox/Idea.md'), before);
  assert.equal(pile.receipts.length, kind === 'card' ? 0 : 1);
  bot.stop();
  Object.assign(f.engineHost, { [method]: original });
  f.restart();
  const restored = (await f.start()).piles.screens[0]!.pile;
  assert.equal(restored.retryCheckpoint, attempts[0]);
  assert.equal(attempts.length, 1);
  const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null } });
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    const box = create(options);
    return Object.assign(box, { contains: (node: ViewElement) => box.all().includes(node) });
  };
  const release = owner.exports.mountPile(root as unknown as HTMLElement, restored, () => 'zh-CN', true);
  const retry = root.querySelectorAll('button').find(button => button.text === '重试');
  assert.ok(retry);
  retry.click();
  retry.click();
  await f.drain();
  assert.doesNotMatch(root.text, /重试/u);
  release();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(restored.retryCheckpoint, undefined);
  assert.equal(restored.receipts.at(-1)?.id, attempts[0]);
  assert.equal(f.sent.length, 2);
  if (kind === 'card') assert.match((await f.engineHost.read('Cards/Alpha.md'))!, /My rewrite/u);
  else assert.match((await f.engineHost.read('Inbox/Idea.md'))!, /tangrow_processed_at/u);
});

test('retry rejects stale approvals and changed sources; skip advances durably without writing', async () => {
  const f = await fixture();
  const a = await f.start();
  const b = await f.start();
  const pile = a.piles.screens[0]!.pile;
  const stale = b.piles.screens[0]!.pile;
  let writes = 0;
  f.engineHost.create = async path => { writes++; throw denied(path); };
  await pile.decide(pile.current!, true);
  await stale.decide(stale.current!, true);
  assert.equal(stale.error, 'decision');
  assert.equal(writes, 1);
  const checkpoint = pile.retryCheckpoint;
  assert.ok(checkpoint);
  await pile.decide(pile.current!, true);
  assert.equal(pile.retryCheckpoint, checkpoint);
  assert.equal(writes, 2);
  const path = 'Inbox/Idea.md';
  await f.engineHost.replace(path, (await f.engineHost.read(path))!, 'Changed');
  await pile.decide(pile.current!, true);
  assert.equal(pile.error, 'decision');
  assert.equal(writes, 2);
  await pile.decide(pile.current!, false);
  a.stop(); b.stop();
  f.restart();
  const restored = (await f.start()).piles.screens[0]!.pile;
  assert.equal(restored.position, 2);
  assert.equal(restored.retryCheckpoint, undefined);
  assert.equal(restored.receipts.length, 0);
});

test('a write that landed before the host threw is never offered for retry', async () => {
  const f = await fixture();
  const pile = (await f.start()).piles.screens[0]!.pile;
  const create = f.engineHost.create.bind(f.engineHost);
  f.engineHost.create = async (...args) => { await create(...args); throw new Error('After write'); };
  await pile.decide(pile.current!, true);
  assert.equal(pile.position, 2);
  assert.equal(pile.retryCheckpoint, undefined);
  assert.equal(pile.receipts.length, 1);
  assert.ok(await f.engineHost.read('Cards/Alpha.md'));
});

test('retry rechecks the target and consent before writing', async () => {
  for (const mode of ['conflict', 'revoked']) {
    const f = await fixture();
    const pile = (await f.start()).piles.screens[0]!.pile;
    const create = f.engineHost.create;
    f.engineHost.create = async path => { throw denied(path); };
    await pile.decide(pile.current!, true);
    assert.ok(pile.retryCheckpoint);
    f.engineHost.create = create;
    const path = 'Cards/Alpha.md';
    if (mode === 'conflict') f.app.vault.seedFile(path, 'Manual');
    else f.intercept(() => f.local.clear());
    await pile.decide(pile.current!, true);
    assert.equal(await f.engineHost.read(path), mode === 'conflict' ? 'Manual' : null);
    assert.equal(pile.receipts.length, 0);
    if (mode === 'conflict') assert.equal(pile.retryCheckpoint, undefined);
    else assert.equal(pile.available, false);
  }
});

test('a card moved before create threw is not retried, even without a rename notification', async () => {
  for (const notify of [false, true]) {
    const f = await fixture();
    const bot = await f.start();
    const pile = bot.piles.screens[0]!.pile;
    const path = 'Cards/Alpha.md';
    const moved = 'Cards/Moved.md';
    const create = f.app.vault.create.bind(f.app.vault);
    f.app.vault.create = async (...args) => {
      const file = await create(...args);
      await f.app.vault.rename(file, moved);
      throw new Error('Lost acknowledgement');
    };
    await pile.decide(pile.current!, true);
    f.app.vault.create = create;
    bot.stop();
    if (notify) await f.restart().renamed(path, moved);
    f.restart();
    const restored = (await f.start()).piles.screens[0]!.pile;
    if (restored.retryCheckpoint) await restored.decide(restored.current!, true);
    assert.equal(await f.engineHost.read(path), null);
    assert.ok(await f.engineHost.read(moved));
    assert.equal(pile.retryCheckpoint, undefined);
    assert.equal(restored.retryCheckpoint, undefined);
    assert.equal(restored.error, 'paused');
  }
});
