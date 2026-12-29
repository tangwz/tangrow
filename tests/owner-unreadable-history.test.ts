import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { revisionOfParts } from '../src/engine/revision';
import { emptyRuns, type StoredChangeSet } from '../src/engine/runs';
import type { Provider } from '../src/engine/providers/types';
import type TangrowPlugin from '../src/main';
import * as obsidian from './obsidian-mock';

const { ownerBuildOptions }: { ownerBuildOptions: BuildOptions } = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
const { outputFiles } = await build({ ...ownerBuildOptions, write: false });
const bundle = new Function('module', 'exports', 'require', 'window', 'globalThis', 'IDBKeyRange', outputFiles[0]!.text);
const require = createRequire(import.meta.url);
type Plugin = Omit<TangrowPlugin, keyof obsidian.Plugin> & obsidian.Plugin & {
  bot: unknown;
  writes: Promise<void>;
  persist(): Promise<void>;
  persistEngine(target?: 'bot' | 'both'): Promise<void>;
};

function device(t: TestContext, engine: unknown, language = 'en') {
  t.mock.method(console, 'error', () => {});
  obsidian.notices.length = 0;
  const app = obsidian.createMockApp();
  const localStorage = obsidian.memoryStorage();
  localStorage.setItem('tangrow:engine-device:v1', 'here');
  const storage = new Map<string, unknown>();
  Object.assign(app, { appId: 'history-test', loadLocalStorage: (key: string) => storage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => storage.set(key, value) });
  let autosave: (() => void) | undefined;
  const win = Object.assign(new EventTarget(), {
    localStorage, navigator: { locks: obsidian.testWebLocks() },
    setTimeout(fn: () => void, delay: number) { if (delay === 350) autosave = fn; return 1; },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  });
  const module = { exports: {} as { default: new (app: obsidian.MockApp) => Plugin } };
  const globals = Object.create(globalThis, { indexedDB: { value: new IDBFactory() }, crypto: { value: globalThis.crypto } });
  bundle(module, module.exports, (id: string) => id === 'obsidian' ? obsidian : require(id), win, globals, IDBKeyRange);
  const disk: { data: Record<string, unknown> } = { data: {
    version: 5, settings: { language, autoOpen: false }, onboardingCompleted: true, scratch: 'Draft',
    composer: { capture: 'Capture', scratchTitle: 'Title' }, taskViewState: { list: 'later', collapsed: [] }, engine
  } };
  async function open() {
    const plugin = new module.exports.default(app);
    Object.defineProperty(plugin, 'savedData', {
      get: () => structuredClone(disk.data), set: value => { disk.data = value; }
    });
    await plugin.onload();
    await plugin.chatSessions.load();
    return plugin;
  }
  return { open, app, disk, autosave() { assert.ok(autosave); autosave(); } };
}

async function close(plugin: Plugin) {
  plugin.onunload();
  await plugin.writes;
  await plugin.chatSessions.flush();
}

for (const [label, engine] of Object.entries({
  'empty object': {}, 'wrong type': 'unknown', 'false': false,
  'invalid proposals': { ...emptyRuns(), proposals: { keep: true } },
  'invalid change sets': { ...emptyRuns(), changeSets: null },
  'invalid receipts': { ...emptyRuns(), assignmentReceipts: 1 },
  'invalid log': { ...emptyRuns(), pendingLog: 'keep' }
})) test(label + ' pauses organizing and Bot without blocking startup or settings saves', async t => {
  const { open, disk } = device(t, engine, 'zh-CN');
  const plugin = await open();
  assert.equal(plugin.bot, null);
  assert.equal(obsidian.notices.length, 1);
  assert.match(obsidian.notices[0]!, /整理.*糖果.*暂停.*保留.*重新加载/);
  assert.ok(plugin.saveCalls > 0);
  assert.deepEqual(disk.data.engine, engine);
  assert.equal(plugin.loadWritingDraft().text, 'Draft');
  assert.equal(plugin.loadComposer().capture, 'Capture');
  assert.equal(plugin.loadTaskViewState().list, 'later');
  await plugin.setLanguage('en');
  assert.equal((disk.data.settings as { language: string }).language, 'en');
  assert.deepEqual(disk.data.engine, engine);
  await close(plugin);
  assert.deepEqual(disk.data.engine, engine);
});

test('autosave and unload retain the latest synced engine until a fresh load', async t => {
  const { open, app, disk, autosave } = device(t, { version: 2 });
  const plugin = await open();
  assert.match(obsidian.notices[0]!, /organizing history.*Bot.*paused.*preserved.*Reload/);
  const synced = { version: 3, unknown: [{ extra: '原样', value: null }], proposals: 'future' };
  disk.data.engine = structuredClone(synced);
  plugin.saveComposer({ capture: 'New capture' });
  plugin.saveTaskViewState({ list: 'ready', collapsed: [] });
  autosave();
  await plugin.writes;
  assert.deepEqual(disk.data.composer, { capture: 'New capture', scratchTitle: 'Title' });
  assert.deepEqual(disk.data.taskViewState, { list: 'ready', collapsed: [] });
  assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(synced));
  await plugin.capture('Ordinary capture');
  assert.match(app.vault.getMarkdownFiles()[0]!.content, /Ordinary capture/);
  await plugin.startFocus(25);
  await plugin.pauseFocus();
  assert.equal(plugin.snapshot().focus?.endsAt, null);
  assert.deepEqual(disk.data.engine, synced);
  const repaired = { ...emptyRuns(), usageLedger: [{ at: Date.now(), provider: 'anthropic', tier: 'strong', taskId: 'chat', input: 4, output: 7, costUsd: null }] };
  disk.data.engine = structuredClone(repaired);
  await assert.rejects(plugin.persistEngine(), /Organizing history/);
  plugin.saveScratch('New draft');
  await close(plugin);
  assert.deepEqual(disk.data.engine, repaired);
  assert.equal(disk.data.scratch, 'New draft');
  const reloaded = await open();
  assert.ok(reloaded.bot);
  assert.equal(reloaded.loadWritingDraft().text, 'New draft');
  assert.equal(reloaded.loadComposer().capture, 'New capture');
  assert.equal(reloaded.loadTaskViewState().list, 'ready');
  assert.equal(reloaded.snapshot().focus?.endsAt, null);
  await reloaded.resumeFocus();
  assert.equal(typeof reloaded.snapshot().focus?.endsAt, 'number');
  await reloaded.persistEngine();
  assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(repaired));
  await close(reloaded);
});

test('a missing file, a failed reread and a synced removal are distinct', async t => {
  const { open, disk } = device(t, { version: 2, extra: 'first' });
  const plugin = await open();
  const synced = { version: 3, extra: 'latest' };
  disk.data.engine = structuredClone(synced);
  await plugin.persist();
  const read = t.mock.method(plugin, 'loadData', async () => null);
  await plugin.persist();
  assert.deepEqual(disk.data.engine, synced);
  const before = plugin.saveCalls;
  read.mock.mockImplementation(async () => { throw Error('read failed'); });
  await assert.rejects(plugin.persist(), /read failed/);
  assert.equal(plugin.saveCalls, before);
  read.mock.restore();
  disk.data.engine = null;
  await plugin.persist();
  assert.equal(disk.data.engine, null);
  delete disk.data.engine;
  await close(plugin);
  assert.equal(Object.hasOwn(disk.data, 'engine'), false);
});

test('unreadable history never starts work, resumes a pending write or claims a durable save', async t => {
  const entry: StoredChangeSet = { device: 'here', proposalId: 'p', record: {
    version: 1, id: 'pending', taskId: 'daily-review', taskVersion: 1, state: 'applying', appliedAt: new Date().toISOString(),
    changes: [{ id: 'a', kind: 'append-section', target: 'A.md', heading: 'Added', text: 'Review', sources: [], reason: '', confidence: 'high' }],
    items: { a: { status: 'pending' } }, chain: { 'A.md': revisionOfParts(null, '', 'Untouched') }, broken: [], sources: {}
  } };
  const broken = { ...emptyRuns(), proposals: 'bad', changeSets: [entry] };
  const { open, app, disk } = device(t, broken);
  const note = app.vault.seedFile('A.md', 'Untouched');
  const plugin = await open();
  const { engine } = plugin;
  app.workspace.emitLayoutReady();
  await engine.whenIdle();
  assert.deepEqual(await engine.recover(), []);
  assert.deepEqual(engine.changeSets(), []);
  const provider: Provider = { id: 'anthropic', generate: async () => assert.fail('unexpected model request') };
  const prompt = { system: '', messages: [], schema: {}, maxTokens: 10 };
  const task = { id: 'daily-review', version: 1, allowedChanges: [], buildPrompt: () => prompt, toChanges: () => [] } as const;
  const plan = { taskId: task.id, taskVersion: 1, allowedChanges: [], sources: [], targets: [], createFolders: [] };
  const paused = /Organizing history/;
  const before = plugin.saveCalls;
  await assert.rejects(plugin.organize('daily-review', null), paused);
  await assert.rejects(plugin.runWikiCompile(), paused);
  await assert.rejects(plugin.captureText('Do not write'), paused);
  await assert.rejects(engine.run({ task, plan, provider }), paused);
  await assert.rejects(engine.generateWikiPrompt(prompt, provider, new AbortController().signal), paused);
  await assert.rejects(engine.apply('p', new Set(['a'])), paused);
  await assert.rejects(engine.undo('pending'), paused);
  await assert.rejects(engine.retry('pending'), paused);
  await assert.rejects(engine.saveRecord(entry.record), paused);
  await assert.rejects(engine.clearUsage(), paused);
  for (const target of [undefined, 'both', 'bot'] as const) await assert.rejects(plugin.persistEngine(target), paused);
  assert.equal(plugin.saveCalls, before);
  assert.equal(note.content, 'Untouched');
  assert.deepEqual(app.vault.createdPaths, []);
  assert.deepEqual(disk.data.engine, broken);
  await close(plugin);
  disk.data.engine = { ...emptyRuns(), changeSets: [entry] };
  const reloaded = await open();
  assert.deepEqual(await reloaded.engine.recover(), ['pending']);
  assert.match(note.content, /## Added/);
  await close(reloaded);
});

test('conversations keep answers, usage and existing proposal status while history is unreadable', async t => {
  const broken = { version: 2, usageLedger: ['unknown'] };
  const { open, disk } = device(t, broken);
  const plugin = await open();
  Object.assign(plugin.settings, { aiEnabled: true, aiApiKey: 'test-only' });
  const usage = { input: 10, output: 20 };
  plugin.providerFactory = () => ({ id: 'anthropic', generate: async () => ({ json: { blocks: [{ text: 'Answer' }] }, usage }) });
  const session = plugin.chatSessions.create();
  const outcome = { open: true, expired: false, dismissed: false, pending: true, sets: [] };
  session.runs.push({ id: 1, task: 'daily-review', path: null, name: 'Today', state: 'proposal', started: Date.now(),
    controller: new AbortController(), proposalId: 'p', outcome });
  const turn = await plugin.chatSessions.ask(session, 'Question');
  assert.equal(turn?.state, 'answered', turn?.error);
  await plugin.engine.whenIdle();
  await plugin.chatSessions.flush();
  await close(plugin);
  assert.deepEqual(disk.data.engine, broken);
  const next = await open();
  const saved = next.chatSessions.get(session.id);
  assert.equal(saved?.turns[0]?.answer?.blocks[0]?.text, 'Answer');
  assert.deepEqual(saved?.turns[0]?.usage, usage);
  assert.deepEqual(saved?.runs[0]?.outcome, outcome);
  await close(next);
});

test('readable history and the legacy null default keep the normal serialized output', async t => {
  for (const value of [null, emptyRuns()]) {
    const { open, disk } = device(t, value);
    const plugin = await open();
    assert.ok(plugin.bot);
    assert.deepEqual(obsidian.notices, []);
    const before = JSON.stringify(disk.data);
    await plugin.persistEngine();
    await close(plugin);
    assert.equal(JSON.stringify(disk.data.engine), '{"version":1,"proposals":[],"changeSets":[],"usage":null,"usageLedger":[]}');
    assert.equal(JSON.stringify(disk.data), before);
  }
});

for (const [state, engine] of [['unreadable', { version: 2 }], ['readable', emptyRuns()]] as const) {
  test('with ' + state + ' history, renaming shows no error and the daily preparation ' + (state === 'readable' ? 'runs' : 'waits'), async t => {
    const { open, app, disk } = device(t, engine);
    const plugin = await open();
    Object.assign(plugin.settings, { aiEnabled: true, aiApiKey: 'test-only', prepareDailyReview: true });
    Object.assign(app.metadataCache, { resolved: true });
    const started: string[] = [];
    plugin.organize = async task => { started.push(task); return { state: 'cancelled', proposalId: null }; };
    obsidian.notices.length = 0;
    app.workspace.emitLayoutReady();
    const note = app.vault.seedFile('Old.md', 'Note');
    await app.vault.rename(note, 'New.md');
    await plugin.engine.whenIdle();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(obsidian.notices, []);
    // Today's preparation is still available after the records are readable again.
    const prepared = (app as unknown as { loadLocalStorage(key: string): unknown }).loadLocalStorage('tangrow-daily-review-prepared');
    assert.deepEqual([started, !!prepared], state === 'readable' ? [['daily-review'], true] : [[], false]);
    await close(plugin);
    assert.deepEqual(disk.data.engine, engine);
  });
}
