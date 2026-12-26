import assert from 'node:assert/strict';
import test from 'node:test';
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
    export { createMockApp } from './tests/obsidian-mock';
    export { EngineRuntime } from './src/engine/runtime';
    export { ObsidianEngineHost } from './src/engine/obsidian-host';
    export { prepareBackgroundProposal } from './src/engine/background-organize';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: './tests/obsidian-mock.ts' },
  define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('./obsidian-mock') & typeof import('../src/engine/runtime')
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
    checkpoint(id) {
      const entry = runtime.changeSet(id);
      if (entry) return { proposalId: entry.proposalId, result: { changeSetId: id,
        summary: {
          done: entry.record.changes.filter(c => entry.record.items[c.id]?.status === 'done').map(c => c.id),
          paused: entry.record.changes.filter(c => entry.record.items[c.id]?.status === 'paused')
        } } };
    },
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
  return { start, host, port, now, sent, undone, local, engineHost, db, notes, app,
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
  (await f.start()).stop();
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
