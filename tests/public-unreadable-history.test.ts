import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { prepareChangeSet } from '../src/engine/apply';
import type { Provider } from '../src/engine/providers/types';
import { revisionOfParts } from '../src/engine/revision';
import { emptyRuns } from '../src/engine/runs';
import type { Proposal } from '../src/engine/types';
import type TangrowPlugin from '../src/main';
import * as obsidian from './obsidian-mock';

// Only the public bundle exercises the guards that survive removal of ownerBot labels.
const { buildOptions }: { buildOptions: BuildOptions } = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
const { outputFiles } = await build({ ...buildOptions, write: false });
const bundle = new Function('module', 'exports', 'require', 'window', 'globalThis', 'IDBKeyRange', outputFiles[0]!.text);
const require = createRequire(import.meta.url);
type Plugin = Omit<TangrowPlugin, keyof obsidian.Plugin> & obsidian.Plugin & {
  writes: Promise<void>;
  persist(): Promise<void>;
  persistEngine(): Promise<void>;
  externalInbox: { scan(): Promise<void> };
};

function device(engine: unknown, language = 'en') {
  obsidian.notices.length = 0;
  const storage = new Map<string, unknown>();
  const app = Object.assign(obsidian.createMockApp(), {
    appId: 'public-history', loadLocalStorage: (key: string) => storage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => storage.set(key, value)
  });
  const localStorage = obsidian.memoryStorage();
  localStorage.setItem('tangrow:engine-device:v1', 'here');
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
    version: 5, settings: { language, autoOpen: false }, onboardingCompleted: true, recentOpened: [], scratch: 'Draft',
    ...(engine !== undefined ? { engine: structuredClone(engine) } : {})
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
  'future version': { ...emptyRuns(), version: 2, extra: ['keep', null] },
  'empty object': {}, 'array': [], 'string': 'cut', 'false': false, 'zero': 0,
  'missing proposals': { version: 1, changeSets: [] },
  'missing change sets': { version: 1, proposals: [] },
  'invalid proposals': { ...emptyRuns(), proposals: { keep: true } },
  'invalid change sets': { ...emptyRuns(), changeSets: 'cut' }
})) test(label + ' survives switching to English, unloading and reloading', async () => {
  const { open, disk } = device(engine, 'zh-CN');
  const plugin = await open();
  assert.equal(plugin.saveCalls, 0);
  await plugin.setLanguage('en');
  assert.equal((disk.data.settings as { language: string }).language, 'en');
  assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(engine));
  await close(plugin);
  const next = await open();
  assert.equal(next.loadWritingDraft().text, 'Draft');
  await close(next);
  assert.deepEqual(disk.data.engine, engine);
  assert.equal(obsidian.notices.length, 2);
  assert.match(obsidian.notices[0]!, /整理记录.*暂停.*原样保留.*更新 Tangrow.*备份.*重新加载/);
  assert.match(obsidian.notices[1]!, /organizing history.*paused.*preserved.*update Tangrow.*backup.*reload/i);
  assert.doesNotMatch(obsidian.notices.join(' '), /Bot|糖果/);
});

test('startup saves, autosave and unload retain successive sync replacements until a fresh load', async () => {
  const { open, disk, autosave } = device({ version: 2 });
  delete disk.data.recentOpened;
  const plugin = await open();
  assert.ok(plugin.saveCalls > 0);
  assert.deepEqual(disk.data.engine, { version: 2 });
  const synced = { version: 3, future: [{ unknown: '原样', extra: null }] };
  plugin.saveComposer({ capture: 'New capture' });
  autosave();
  disk.data.engine = structuredClone(synced);
  await plugin.writes;
  assert.deepEqual(disk.data.composer, { capture: 'New capture', scratchTitle: '' });
  assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(synced));
  const repaired = { ...emptyRuns(), usageLedger: [{ at: Date.now(), provider: 'anthropic', tier: 'strong', taskId: 'chat', input: 4, output: 7, costUsd: null }] };
  disk.data.engine = structuredClone(repaired);
  await plugin.setLanguage('zh-CN');
  assert.deepEqual(disk.data.engine, repaired);
  await assert.rejects(plugin.persistEngine(), /organizing history/i);
  plugin.saveScratch('New draft');
  await close(plugin);
  assert.deepEqual(disk.data.engine, repaired);
  const next = await open();
  assert.equal(next.loadWritingDraft().text, 'New draft');
  assert.equal(next.engine.usageSummary().total.input, 4);
  await next.persistEngine();
  await close(next);
  assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(repaired));
  assert.equal(obsidian.notices.length, 1);
});

test('a missing file retains the last sync, failed reads prevent writes and intentional removal sticks', async t => {
  const { open, disk } = device({ version: 2 });
  const plugin = await open();
  const latest = { version: 3, extra: 'synced' };
  disk.data.engine = structuredClone(latest);
  await plugin.persist();
  const read = t.mock.method(plugin, 'loadData', async () => null);
  await plugin.persist();
  assert.deepEqual(disk.data.engine, latest);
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

const proposal: Proposal = {
  id: 'p', taskId: 'daily-review', taskVersion: 1, createdAt: new Date().toISOString(),
  changes: [{ id: 'a', target: 'A.md', reason: '', sources: [], confidence: 'high', kind: 'append-section', heading: 'Added', text: 'Review' }],
  revisions: { 'A.md': revisionOfParts(null, '', 'Untouched') }, dropped: []
};
const record = prepareChangeSet(proposal, new Set(['a']), { id: 'pending', now: proposal.createdAt, locale: 'en' });

test('a valid pending write in a broken history cannot resume until repaired and reloaded', async () => {
  const changeSets = [{ device: 'here', proposalId: proposal.id, record }];
  const broken = { version: 1, proposals: {}, changeSets };
  const { open, app, disk } = device(broken);
  const note = app.vault.seedFile('A.md', 'Untouched');
  const plugin = await open();
  app.workspace.emitLayoutReady();
  await plugin.engine.whenIdle();
  assert.equal(note.content, 'Untouched');
  assert.deepEqual(plugin.engine.changeSets(), []);
  assert.deepEqual(await plugin.engine.recover(), []);
  await close(plugin);
  assert.deepEqual(disk.data.engine, broken);
  disk.data.engine = { version: 1, proposals: [], changeSets };
  const next = await open();
  assert.deepEqual(await next.engine.recover(), ['pending']);
  assert.match(note.content, /## Added/);
  await close(next);
});

test('organizing, applying, editing, undo, retries and external imports stop before model requests or note writes', async () => {
  const broken = { version: 1, proposals: [{ proposal, sources: [] }], changeSets: 'cut' };
  const { open, app, disk } = device(broken);
  const note = app.vault.seedFile('A.md', 'Untouched');
  const plugin = await open();
  assert.ok(plugin.access.startTrial().ok);
  const { engine } = plugin;
  const paused = /organizing history/i;
  const provider: Provider = { id: 'anthropic', generate: async () => assert.fail('unexpected model request') };
  const prompt = { system: '', messages: [], schema: {}, maxTokens: 10 };
  const task = { id: 'daily-review', version: 1, allowedChanges: [], buildPrompt: () => prompt, toChanges: () => [] } as const;
  const plan = { taskId: task.id, taskVersion: 1, allowedChanges: [], sources: [], targets: [], createFolders: [] };
  assert.deepEqual(engine.proposals(), []);
  await assert.rejects(plugin.organize('daily-review', null), paused);
  await assert.rejects(plugin.runWikiCompile(), paused);
  await assert.rejects(plugin.captureText('Do not write'), paused);
  await assert.rejects(engine.run({ task, plan, provider }), paused);
  await assert.rejects(engine.generateWikiPrompt(prompt, provider, new AbortController().signal), paused);
  await assert.rejects(engine.importExternal({ key: 'k', path: 'a.json', digest: 'd', submissionId: 'i' }, { ...proposal, source: 'external' }, []), paused);
  await assert.rejects(engine.apply('p', new Set(['a'])), paused);
  await assert.rejects(engine.edit('p', 'a', { text: 'Updated' }), paused);
  await assert.rejects(engine.undo('pending'), paused);
  await assert.rejects(engine.retry('pending'), paused);
  await assert.rejects(engine.saveRecord(record), paused);
  await assert.rejects(engine.clearUsage(), paused);
  assert.equal(plugin.saveCalls, 0);
  assert.equal(note.content, 'Untouched');
  assert.deepEqual(app.vault.createdPaths, []);
  await plugin.capture('Ordinary capture');
  assert.ok(app.vault.getMarkdownFiles().some(file => file.content.includes('Ordinary capture')));
  await close(plugin);
  assert.deepEqual(disk.data.engine, broken);
});

test('background review and external scanning wait without extra notices or consuming today’s run', async t => {
  const { open, app } = device({});
  const plugin = await open();
  assert.ok(plugin.access.startTrial().ok);
  Object.assign(plugin.settings, { aiEnabled: true, aiApiKey: 'test-only', prepareDailyReview: true });
  Object.assign(app.metadataCache, { resolved: true });
  const scan = t.mock.method(plugin.externalInbox, 'scan', async () => {});
  const organize = t.mock.method(plugin, 'organize', async () => ({ state: 'cancelled', proposalId: null }));
  app.workspace.emitLayoutReady();
  await app.vault.rename(app.vault.seedFile('Old.md', 'Note'), 'New.md');
  await plugin.engine.whenIdle();
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(organize.mock.callCount(), 0);
  assert.equal(app.loadLocalStorage('tangrow-daily-review-prepared'), null);
  assert.equal(obsidian.notices.length, 1);
  await close(plugin);
});

test('a panel task stops before consent or recording a run', async t => {
  const { open } = device({}, 'zh-CN');
  const plugin = await open();
  const session = plugin.chatSessions.create();
  const consent = t.mock.fn(async () => true);
  obsidian.notices.length = 0;
  await plugin.chatSessions.runTask(session, { task: 'daily-review', name: 'Today', path: null, title: 'Review', consent });
  assert.equal(consent.mock.callCount(), 0);
  assert.deepEqual(session.runs, []);
  assert.match(obsidian.notices[0]!, /整理记录/);
  await close(plugin);
});

test('chat keeps answers with their own usage and prior proposal status, but adds nothing to the shared usage', async () => {
  const broken = { version: 2, usageLedger: ['unknown'] };
  const { open, disk } = device(broken);
  const plugin = await open();
  assert.ok(plugin.access.startTrial().ok);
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
  assert.equal(plugin.saveCalls, 0);
  await close(plugin);
  assert.deepEqual(disk.data.engine, broken);
  const next = await open();
  const saved = next.chatSessions.get(session.id);
  assert.equal(saved?.turns[0]?.answer?.blocks[0]?.text, 'Answer');
  assert.deepEqual(saved?.turns[0]?.usage, usage);
  assert.deepEqual(saved?.runs[0]?.outcome, outcome);
  await close(next);
});

test('failed and late chat responses do not attempt to persist usage', async t => {
  const { open } = device({ version: 2 });
  const plugin = await open();
  assert.ok(plugin.access.startTrial().ok);
  const errors = t.mock.method(console, 'error', () => {});
  const usage = { input: 1, output: 2 };
  for (const late of [false, true]) {
    let report: (() => void) | undefined;
    const provider: Provider = { id: 'anthropic', generate: async request => {
      if (late) report = () => request.onUsage?.(usage);
      else request.onUsage?.(usage);
      throw Error('offline');
    } };
    const prompt = { system: '', messages: [], schema: {}, maxTokens: 10 };
    await assert.rejects(plugin.engine.chat(prompt, provider, new AbortController().signal), /offline/);
    report?.();
    await plugin.engine.whenIdle();
  }
  assert.equal(plugin.saveCalls, 0);
  assert.equal(errors.mock.callCount(), 0);
  assert.deepEqual(plugin.engine.toJSON().usageLedger, []);
  await close(plugin);
});

test('new, readable and legacy histories keep their serialized output', async () => {
  const fresh = { version: 1, proposals: [], changeSets: [], usage: null, usageLedger: [] };
  const legacy = { version: 1, proposals: [{ proposal, sources: [], usage: null }], changeSets: [{ device: 'here', proposalId: 'p', record }],
    usage: { month: '2026-10', input: 7, output: 3 } };
  const current = { ...legacy, usageLedger: [] };
  for (const [engine, expected] of [[undefined, fresh], [null, fresh], [current, current], [legacy, current]] as const) {
    const { open, disk } = device(engine);
    const plugin = await open();
    assert.deepEqual(obsidian.notices, []);
    await plugin.persistEngine();
    const before = JSON.stringify(disk.data);
    await close(plugin);
    assert.equal(JSON.stringify(disk.data.engine), JSON.stringify(expected));
    assert.equal(JSON.stringify(disk.data), before);
  }
});

test('public saves keep unreadable entries in place without hiding readable neighbours or upgrading the raw entries', async () => {
  const good = { proposal, sources: [], usage: null };
  const damaged = { ...good, sources: [null], extra: ['原样', { nested: 1 }] };
  const pending = { device: 'here', proposalId: proposal.id, record };
  const broken = { ...pending, record: { ...record, items: {}, extra: ['unknown'] } };
  const legacy = {
    version: 1, proposals: [damaged, good, false], changeSets: [null, pending, broken],
    usage: { month: '2026-10', input: 7, output: 3 }
  };
  const { open, disk, autosave } = device(legacy);
  const plugin = await open();
  assert.deepEqual(obsidian.notices, []);
  assert.deepEqual(plugin.engine.proposals(), [good]);
  assert.deepEqual(plugin.engine.changeSets(), [pending]);
  await plugin.setLanguage('zh-CN');
  assert.equal((disk.data.settings as { language: string }).language, 'zh-CN');
  assert.deepEqual(disk.data.engine, { ...legacy, usageLedger: [] });
  plugin.saveScratch('Updated draft');
  autosave();
  await plugin.writes;
  await close(plugin);
  const next = await open();
  assert.equal(next.loadWritingDraft().text, 'Updated draft');
  assert.deepEqual(next.engine.proposals(), [good]);
  assert.deepEqual(next.engine.changeSets(), [pending]);
  await close(next);
  assert.deepEqual(disk.data.engine, { ...legacy, usageLedger: [] });
});

test('a damaged neighbour never executes and survives applying a good proposal, reloading and undoing', async () => {
  const badProposal = { proposal: { ...proposal, changes: [null] }, sources: [] };
  const badSet = { device: 'here', proposalId: 'bad', record: { ...record, version: 2, extension: { keep: true } } };
  const { open, app, disk } = device({ ...emptyRuns(), proposals: [badProposal, { proposal, sources: [] }], changeSets: [badSet] });
  const note = app.vault.seedFile('A.md', 'Untouched');
  const plugin = await open();
  assert.deepEqual(await plugin.engine.recover(), []);
  assert.equal(note.content, 'Untouched');
  assert.deepEqual(plugin.engine.changeSets(), []);
  await plugin.engine.edit('p', 'a', { text: 'Edited preview' });
  assert.ok(plugin.access.startTrial().ok); // The mock window uses in-memory storage only.
  const { changeSetId } = await plugin.engine.apply('p', new Set(['a']));
  assert.match(note.content, /Edited preview/);
  await close(plugin);
  const next = await open();
  assert.deepEqual(next.engine.proposals(), []);
  assert.deepEqual(next.engine.changeSets().map(e => e.record.id), [changeSetId]);
  assert.deepEqual((await next.engine.undo(changeSetId)).undone, ['a']);
  assert.equal(note.content, 'Untouched');
  await close(next);
  const saved = disk.data.engine as { proposals: unknown[]; changeSets: unknown[] };
  assert.deepEqual(saved.proposals, [badProposal]);
  assert.deepEqual(saved.changeSets, [badSet, next.engine.changeSets()[0]]);
});

test('a damaged timestamp cannot trigger recovery or make its credential vanish on completion', async () => {
  const damaged = { device: 'here', proposalId: 'p', record: { ...record, appliedAt: 'cut' } };
  const { open, app, disk } = device({ ...emptyRuns(), changeSets: [damaged] });
  const note = app.vault.seedFile('A.md', 'Untouched');
  const plugin = await open();
  assert.deepEqual(await plugin.engine.recover(), []);
  assert.equal(note.content, 'Untouched');
  await close(plugin);
  assert.deepEqual(disk.data.engine, { ...emptyRuns(), changeSets: [damaged] });
});

test('preserving unreadable entries does not resurrect dismissed, duplicate or expired records', async () => {
  const good = { proposal, sources: [] };
  const old = '2000-01-01T00:00:00.000Z';
  const expired = { ...good, proposal: { ...proposal, id: 'old', createdAt: old } };
  const expiredSet = { device: 'here', proposalId: 'old', record: { ...record, appliedAt: old, state: 'applied' } };
  const damaged = { ...expiredSet, record: { ...expiredSet.record, id: 'unknown-date', appliedAt: 'cut' } };
  const { open, disk } = device({ ...emptyRuns(), proposals: [good, good, expired, 'cut'], changeSets: [damaged, expiredSet, 0, 0] });
  const plugin = await open();
  await plugin.engine.dismiss('p');
  await close(plugin);
  const next = await open();
  assert.deepEqual(next.engine.proposals(), []);
  assert.deepEqual(next.engine.changeSets(), []);
  await close(next);
  assert.deepEqual(disk.data.engine, { ...emptyRuns(), proposals: ['cut'], changeSets: [damaged, 0, 0] });
});

test('a save around unreadable entries uses the latest synced entries and respects their removal', async () => {
  const good = { proposal, sources: [], usage: null };
  const { open, disk } = device({ ...emptyRuns(), proposals: [good, 'old'] });
  const plugin = await open();
  const synced = { ...emptyRuns(), proposals: [good, { newer: ['raw'] }], changeSets: ['new'] };
  disk.data.engine = structuredClone(synced);
  await plugin.setLanguage('zh-CN');
  assert.deepEqual(disk.data.engine, synced);
  const cleaned = { ...emptyRuns(), proposals: [good] };
  disk.data.engine = structuredClone(cleaned);
  await close(plugin);
  assert.deepEqual(disk.data.engine, cleaned);
});

test('a repaired entry blocks stale review writes but not drafts, even if the file then disappears during sync', async t => {
  const good = { proposal, sources: [], usage: null };
  const { open, disk, autosave } = device({ ...emptyRuns(), proposals: [good, 'cut'] });
  const plugin = await open();
  const repaired = { ...emptyRuns(), proposals: [good, { ...good, proposal: { ...proposal, id: 'repaired' } }] };
  disk.data.engine = structuredClone(repaired);
  await assert.rejects(plugin.engine.dismiss('p'), /organizing history/i);
  assert.deepEqual(plugin.engine.proposals(), [good]);
  assert.equal(plugin.saveCalls, 0);
  assert.deepEqual(disk.data.engine, repaired);
  const read = t.mock.method(plugin, 'loadData', async () => null);
  await assert.rejects(plugin.engine.dismiss('p'), /organizing history/i);
  plugin.saveScratch('After sync');
  autosave();
  await plugin.writes;
  assert.equal(disk.data.scratch, 'After sync');
  assert.deepEqual(disk.data.engine, repaired);
  read.mock.restore();
  plugin.saveScratch('At unload');
  await close(plugin);
  const next = await open();
  assert.equal(next.loadWritingDraft().text, 'At unload');
  assert.deepEqual(next.engine.proposals().map(p => p.proposal.id), ['p', 'repaired']);
  await close(next);
});
