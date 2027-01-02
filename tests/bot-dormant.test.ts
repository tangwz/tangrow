import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import * as obsidian from './obsidian-mock';
import labels from '../src/locales/bot.zh-CN.json';
import type { Draft } from '../src/bot/drafts';
import type { Bot } from '../src/bot/entry';
import type { Follow } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import { matchesSearch, orderSessions, provisionalTitle, type ChatSession, type ChatSessions } from '../src/chat-sessions';
import type { ItemView } from 'obsidian';
import { QuestionView } from '../src/bot/view/question';
import { followCard } from '../src/bot/view/follow-up';
import { relayCard } from '../src/bot/view/relay';
import { splitCard } from '../src/bot/view/split';
import { ViewElement } from './fixtures/bot-view';

const builds: Record<string, BuildOptions> = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);

interface Owner extends obsidian.Plugin {
  onload(): Promise<void>;
  onunload(): void;
  chatSessions: ChatSessions;
  bot: Bot;
  externalLinksReady: boolean;
  settings: { aiEnabled: boolean };
}

async function boot(options: BuildOptions, inspect?: (plugin: Owner, app: obsidian.MockApp) => Promise<void>,
  device?: { db: IDBFactory; storage: Map<string, unknown>; platform?: 'android' | 'ios' }) {
  const { outputFiles } = await build({ ...options, write: false });
  const effects: string[] = [];
  const reads: string[] = [];
  const module = { exports: {} as { default: new (app: obsidian.MockApp) => Owner } };
  const require = createRequire(import.meta.url);
  const request = () => { effects.push('request'); throw new Error('unexpected request'); };
  const platform = device?.platform;
  const api = { ...obsidian, requestUrl: request, Platform: platform ? {
    isDesktopApp: false, isMacOS: false, isMobile: true, isMobileApp: true, isAndroidApp: platform === 'android', isIosApp: platform === 'ios'
  } : obsidian.Platform };
  const timer = () => effects.push('timer');
  const database = { open: (name: string) => { effects.push('db:' + name); throw new Error('no database'); } };
  const win = { setTimeout: timer, setInterval: timer, clearInterval() {}, clearTimeout() {}, indexedDB: database, fetch: request };
  const globals = device ? Object.create(globalThis, { indexedDB: { value: device.db }, crypto: { value: globalThis.crypto } }) : globalThis;
  new Function('module', 'exports', 'require', 'window', 'indexedDB', 'setTimeout', 'setInterval', 'fetch', 'globalThis', outputFiles[0]!.text)(
    module, module.exports, (id: string) => id === 'obsidian' ? api : require(id), win, device?.db ?? database, timer, timer, request, globals);
  const storage = device?.storage ?? new Map<string, unknown>();
  const app = Object.assign(obsidian.createMockApp(), {
    loadLocalStorage(key: string) { reads.push(key); return storage.get(key) ?? null; },
    saveLocalStorage(key: string, value: unknown) { effects.push('save'); storage.set(key, structuredClone(value)); }
  });
  for (const emitter of [app.vault, app.workspace, app.metadataCache]) {
    const original = emitter.on;
    emitter.on = (...args) => { effects.push('event:' + args[0]); return original(...args); };
  }
  const plugin = new module.exports.default(app);
  const views: string[] = [];
  const commands = new Map<string, string>();
  Object.assign(plugin, {
    registerView: (id: string) => views.push(id),
    addCommand: (command: { id: string; name: string }) => commands.set(command.id, command.name)
  });
  await plugin.onload();
  assert.ok(plugin.chatSessions);
  try { await inspect?.(plugin, app); } finally { plugin.onunload(); }
  return { effects, reads, views, commands };
}

test('saved task proposals survive failed navigation and retry only opening Bot', async () => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const owner = plugin as Owner & { engine: object; settings: { language: string }; bot: { tab: { openTasks(): Promise<void> } } };
    owner.settings.language = 'en';
    const tasks = (owner.bot.questions as unknown as { host: BotHost }).host.ui!.tasks!;
    let saved = 0, opened = 0;
    const save = async () => ({ proposal: { id: 'saved-' + ++saved } });
    Object.assign(owner.engine, { submitBot: save, submitProjectCompletion: save });
    owner.bot.tab.openTasks = async () => { if (++opened % 3) throw Error('sidebar'); };
    const request = { path: 'Work/A.md', line: 0, original: '- [ ] Check', label: 'Check', status: ' ',
      edit: { kind: 'status', done: true } } as const;
    const submits = [
      () => tasks.submitBatch([request], 'grant'), () => tasks.manualBatch([request]),
      () => tasks.submit(request), () => tasks.completeProject!('Work/A.md', 'grant')
    ];
    for (const [i, submit] of submits.entries()) {
      owner.settings.language = i === 1 ? 'zh-CN' : 'en';
      const id = await submit();
      if (i === 0) assert.equal(id, 'saved-1');
      for (let attempt = 0; attempt < 2; attempt++) {
        await new Promise(resolve => setImmediate(resolve));
        const notice = obsidian.Notice.last!;
        const message = 'Changes saved for review. Could not open Bot.';
        assert.equal(notice.text, i === 1 ? labels[message] : message);
        const retry = notice.messageEl.children.find(el => el.tag === 'button')!;
        const action = 'Open proposal for review';
        assert.equal(retry.text, i === 1 ? labels[action] : action);
        retry.click();
        retry.click();
        assert.ok(notice.hidden);
      }
      assert.equal(saved, i + 1);
      assert.equal(opened, (i + 1) * 3);
    }
    Object.assign(owner.engine, { submitBot: async () => { throw Error('disk'); } });
    await assert.rejects(tasks.manualBatch([request]), /disk/);
    assert.equal(opened, submits.length * 3);
  });
});

test('task cards keep their submission lock while the saved proposal opens', async t => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const owner = plugin as Owner & { engine: object; bot: { tab: { openTasks(): Promise<void> } } };
    const { relays, splits, delegate, followUps } = owner.bot;
    const row = { path: 'Work/A.md', line: 0, original: '- [ ] Check 📅 2026-12-25' };
    const draft: Draft = { id: 'filed', at: 0, goal: 'Check', state: 'filed', changes: [],
      patch: { ...row, tag: 'bot', after: row.original }, relay: { row, version: '1', next: { owner: 'done', text: '' } } };
    const due = '2026-12-25';
    const overdue: Follow = { ...row, id: 'follow', raw: row.original, title: 'Check', due, list: 'today',
      linked: 0, first: due, changed: due, since: due, moves: 0, history: [] };
    // Keep the row eligible in each service while exercising its real submit path.
    Object.defineProperty(relays, 'list', { value: [draft] });
    Object.assign(delegate, { candidates: () => [row] });
    Object.assign(splits, { grants: () => ({}), progress: () => 1, canUndo: () => false });
    Object.defineProperty(followUps, 'today', { value: '2026-12-26' });
    Object.assign(followUps, { current: () => true, lookup: () => overdue });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    for (const name of ['relay', 'finished subtasks', 'overdue follow-up']) await t.test(name, async () => {
      let attempts = 0, saved = 0, opened = 0;
      const opening = Promise.withResolvers<void>();
      Object.assign(owner.engine, { submitBot: async () => {
        if (++attempts === 3) throw Error('disk');
        return { proposal: { id: String(++saved) } };
      } });
      owner.bot.tab.openTasks = async () => {
        if (++opened === 1) await opening.promise;
        else if (opened === 2) throw Error('sidebar');
      };
      const root = new ViewElement();
      const parent = root as unknown as HTMLElement;
      Object.assign(splits, { group: () => name === 'finished subtasks' ? { children: [row] } : undefined });
      if (name === 'relay') relayCard(parent, relays, draft, key => key);
      else if (name === 'finished subtasks') splitCard(parent, splits, row, key => key);
      else followCard(parent, followUps, overdue, key => key);
      const click = async () => {
        root.all().find(el => el.tag === 'button' && el.textContent === 'Mark complete')!.click();
        await settle();
      };
      const hasError = () => root.all().some(el => el.attributes.role === 'alert' && el.textContent);
      await click();
      assert.deepEqual([attempts, saved, opened], [1, 1, 1]);
      await click();
      assert.deepEqual([attempts, saved, opened], [1, 1, 1]);
      opening.resolve();
      await settle();

      // A fresh submission is allowed. If opening it fails, retry only navigation.
      const previous = obsidian.Notice.last;
      await click();
      assert.deepEqual([attempts, saved, opened], [2, 2, 2]);
      assert.equal(hasError(), false);
      const notice = obsidian.Notice.last!;
      assert.notEqual(notice, previous);
      const retry = notice.messageEl.children.find(el => el.tag === 'button')!;
      retry.click();
      retry.click();
      await settle();
      assert.deepEqual([attempts, saved, opened], [2, 2, 3]);

      // A rejected save must release the card for a real resubmission.
      await click();
      assert.deepEqual([attempts, saved, opened], [3, 2, 3]);
      assert.equal(hasError(), true);
      await click();
      assert.deepEqual([attempts, saved, opened], [4, 3, 4]);
    });
  });
});

test('local brief counts reuse a current Wiki count without scanning materials on a cache miss', async () => {
  await boot(builds.ownerBuildOptions!, async (plugin, app) => {
    const owner = plugin as Owner & { settings: { resourcesFolder: string }; wikiPendingCount(): Promise<number> };
    const host = (owner.bot.questions as unknown as { host: BotHost }).host;
    owner.settings.aiEnabled = true;
    const path = owner.settings.resourcesFolder + '/Research.md';
    app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
    const allowed = new Map([[path, 1]]);
    const materials = () => host.briefCounts!(allowed).materials;
    assert.equal(materials(), undefined);
    assert.equal(await owner.wikiPendingCount(), 1);
    assert.equal(materials(), 1);
    owner.settings.resourcesFolder = 'Other';
    assert.equal(materials(), undefined);
  });
});

test('the memory host distinguishes deletion, replacement and missing metadata while the global index is busy', async () => {
  await boot(builds.ownerBuildOptions!, async ({ bot }, app) => {
    const host = (bot.questions as unknown as { host: BotHost }).host;
    const path = bot.memory.path()!;
    const file = app.vault.seedFile(path, '## Your rules\n- Initial');
    Object.assign(app.workspace, { layoutReady: true });
    const cache = Object.assign(app.metadataCache, { inProgressTaskCount: 0 });
    host.connections = () => [{ id: 'local', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true }];
    assert.ok(await bot.confirm(await bot.review(), { connection: 'local', folders: [], memory: true, log: false }));
    const page = (await bot.memory.page())!;
    assert.ok(page.exists);
    cache.inProgressTaskCount = 1;
    assert.equal(host.note(path), null);
    assert.ok(page.authorized());
    const get = cache.getFileCache;
    Object.assign(cache, { getFileCache: () => null });
    assert.equal(await bot.memory.page(), undefined);
    Object.assign(cache, { getFileCache: get });
    await app.vault.delete(file);
    assert.equal(page.authorized(), false);
    assert.equal((await bot.memory.page())?.exists, false);
    app.vault.seedFile(path, '## Your rules\n- Initial');
    assert.equal(page.authorized(), false);
    assert.ok((await bot.memory.page())?.exists);
    Object.assign(cache, { getFileCache: () => ({ frontmatter: { tangrow_ai: false } }) });
    assert.equal(await bot.memory.page(), undefined);
  });
});

test('Bot can start after the resolved event when layout and every note cache are ready, without enabling external proposals', async () => {
  await boot(builds.ownerBuildOptions!, async (plugin, app) => {
    const { bot } = plugin;
    const file = app.vault.seedFile('Work/Target.md', 'text');
    app.vault.seedFile('Work/Denied.md', '---\ntangrow_ai: false\n---\nexcluded');
    for (let i = 0; i < 4; i++) app.vault.seedFile('Work/Note' + i + '.md', 'sample');
    const workspace = Object.assign(app.workspace, { layoutReady: false });
    const cache = Object.assign(app.metadataCache, { resolved: undefined as boolean | undefined, inProgressTaskCount: 0 as number | undefined });
    const get = cache.getFileCache;
    let missing = false;
    Object.assign(cache, { getFileCache: (note: obsidian.TFile) => missing && note === file ? null : get(note) });
    plugin.settings.aiEnabled = true;
    Object.assign(plugin, {
      connectionList: () => [{ id: 'codex', state: 'ready', isDefault: true }],
      aiProviderConfig: () => ({ agent: 'codex', model: 'fixture' })
    });
    assert.equal(bot.preview().loading, true);
    workspace.layoutReady = true;
    cache.inProgressTaskCount = undefined;
    assert.equal(bot.preview().loading, true);
    cache.inProgressTaskCount = 1;
    assert.equal(bot.preview().loading, true);
    cache.inProgressTaskCount = 0;
    cache.resolved = false;
    assert.equal(bot.preview().loading, true);
    cache.resolved = undefined;
    missing = true;
    assert.equal(bot.preview().loading, true);
    missing = false;
    assert.equal(bot.preview().loading, false);
    assert.equal(plugin.externalLinksReady, false);
    assert.equal(await bot.confirm(await bot.review(), { connection: 'codex', folders: ['Work'], memory: false, log: false }), true);
    const target = { kind: 'note' as const, path: file.path };
    assert.equal(await bot.permits(target), true);
    assert.equal((await bot.questions.prepare({ thread: 'main', goal: 'query', selected: [file.path] })).kind, 'selected');
    assert.equal(await bot.permits({ kind: 'note', path: 'Work/Denied.md' }), false);
    missing = true;
    assert.equal(await bot.permits(target), false);
    assert.equal(bot.questions.candidates('Target').length, 0);
    plugin.externalLinksReady = true;
    assert.equal(bot.preview().loading, true);
    assert.equal(await bot.permits(target), false);
    missing = false;
    assert.equal(bot.preview().loading, false);
  });
});

async function mountComposer(bot: Bot, host: BotHost) {
  const root = new ViewElement();
  const view = new QuestionView(root as unknown as HTMLElement, host.ui!, bot.questions, key => key, () => {}, () => {});
  const thread = await bot.questions.load('main');
  const timers: Array<() => void> = [];
  const input = Object.assign(root.all().find(el => el.tag === 'textarea')!, {
    isConnected: true, setSelectionRange() {},
    ownerDocument: Object.assign(new EventTarget(), { defaultView: { setTimeout: (callback: () => void) => timers.push(callback) } })
  });
  const send = root.all().find(el => el.attributes['aria-label'] === 'Send question')!;
  const composingEnter = () => {
    for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', ...flags });
      input.dispatchEvent(event);
      assert.equal(event.defaultPrevented, false);
    }
  };
  return { root, view, thread, input, send, composingEnter, settle: () => timers.splice(0).forEach(callback => callback()) };
}

for (const platform of [undefined, 'ios'] as const) test('Bot protects preedit across blur and remount, then accepts an untrusted composition end on ' + (platform ?? 'desktop'), async () => {
  await withLookups(platform)(async ({ bot }, host) => {
    const q = bot.questions;
    const thread = await q.load('main');
    q.draft('main', '草稿', ['Work/A.md']);
    const mount = async () => {
      const composer = await mountComposer(bot, host);
      const { input, send } = composer;
      const start = () => {
        input.dispatchEvent(new Event('compositionstart'));
        input.value = '草稿ni';
        input.dispatchEvent(new Event('input'));
        composer.composingEnter();
        send.click();
      };
      return { ...composer, start };
    };
    const first = await mount();
    first.start();
    first.input.dispatchEvent(new Event('blur'));
    await q.flush();
    assert.equal(thread.draft, '草稿');
    assert.equal(first.send.disabled, true);
    first.view.destroy();
    first.input.dispatchEvent(new Event('compositionend'));
    first.settle();
    const next = await mount();
    assert.equal(next.input.value, '草稿');
    next.start();
    next.input.dispatchEvent(new Event('compositionend'));
    next.input.dispatchEvent(new Event('blur'));
    next.settle();
    assert.equal(thread.draft, '草稿');
    assert.equal(next.input.value, '草稿');
    next.start();
    next.input.value = '草稿你';
    const end = new Event('compositionend');
    assert.equal(end.isTrusted, false);
    next.input.dispatchEvent(end);
    next.settle();
    next.view.destroy();
    await q.flush();
    assert.equal(thread.draft, '草稿你');
    assert.deepEqual(thread.selected, ['Work/A.md']);
    assert.deepEqual(thread.turns, []);
  });
});

const meeting = 'Inbox/Meeting.md';

function withLookups(platform?: 'android' | 'ios', shared = { db: new IDBFactory(), storage: new Map<string, unknown>() }) {
  const device = { ...shared, platform };
  return (inspect: (plugin: Owner, host: BotHost) => Promise<void>) => boot(builds.ownerBuildOptions!, async (plugin, app) => {
    const { bot, chatSessions } = plugin;
    await chatSessions.load();
    app.vault.seedFile(meeting, 'private meeting text');
    Object.assign(app.workspace, { layoutReady: true });
    Object.assign(app.metadataCache, { inProgressTaskCount: 0 });
    const host = (bot.questions as unknown as { host: BotHost }).host;
    host.connections = () => [{ id: 'codex', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true }];
    host.read = async path => path === meeting ? { body: 'private meeting text', fields: null } : null;
    if (!bot.established) assert.ok(await bot.confirm(await bot.review(), { connection: 'codex', folders: [], memory: false, log: false }));
    await inspect(plugin, host);
    await Promise.all([chatSessions.flush(), bot.questions.flush()]);
  }, device);
}

test('a returning owner can find the saved local Bot connection before opening ordinary chat', async () => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  await withLookups(undefined, device)(async ({ bot }) => assert.ok(bot.established));
  for (const enabled of [false, true]) {
    await boot(builds.ownerBuildOptions!, async (plugin, app) => {
      const located: string[] = [];
      Object.assign(plugin, {
        onboardingCompleted: true,
        agentHostFactory: () => ({ locate: async (id: string) => {
          located.push(id);
          return id === 'codex' ? { command: '/fixture/codex' } : null;
        } })
      });
      plugin.settings.aiEnabled = enabled;
      assert.equal(plugin.bot.grants?.connection, 'codex');
      Object.assign(plugin.bot, { start() {} }); // No schedulers or status bar in this host.
      app.workspace.emitLayoutReady();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(located.filter(id => id === 'codex').length, enabled ? 1 : 0);
      const host = (plugin.bot.questions as unknown as { host: BotHost }).host;
      assert.equal(host.connections().some(c => c.id === 'codex'), enabled);
    }, device);
  }
});

test('Android saves the first composing word immediately and invalidates previews on input and final replacement', async () => {
  await withLookups('android')(async ({ bot }, host) => {
    const { root, view, thread, input, send, composingEnter } = await mountComposer(bot, host);
    input.dispatchEvent(new Event('compositionstart'));
    input.value = 'teh';
    input.dispatchEvent(Object.assign(new Event('input'), { isComposing: true, inputType: 'insertCompositionText' }));
    assert.deepEqual([thread.draft, send.disabled], ['teh', false]);
    composingEnter();
    const preview = () => root.all().some(el => el.textContent === 'Confirm and send');
    bot.questions.draft('main', input.value, [meeting]);
    send.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preview(), true);
    input.value = 'the';
    input.dispatchEvent(new Event('compositionend'));
    assert.equal(thread.draft, 'the');
    assert.equal(preview(), false);
    send.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(preview(), true);
    input.value = 'the word';
    input.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
    assert.equal(thread.draft, 'the word');
    assert.equal(preview(), false);
    assert.deepEqual(thread.turns, []);
    view.destroy();
  });
});

test('Android keeps the Gboard word through blur, compositionend and a fresh plugin load', async () => {
  const run = withLookups('android');
  await run(async ({ bot }, host) => {
    const { view, thread, input, send, settle } = await mountComposer(bot, host);
    input.value = 'Hello ';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('compositionstart'));
    input.value = 'Hello world';
    input.dispatchEvent(Object.assign(new Event('input'), { isComposing: true, inputType: 'insertCompositionText' }));
    input.dispatchEvent(new Event('blur'));
    input.dispatchEvent(new Event('compositionend'));
    settle();
    assert.deepEqual([input.value, thread.draft, send.disabled], ['Hello world', 'Hello world', false]);
    view.destroy();
  });
  await run(async ({ bot }, host) => {
    const { view, thread, input, send } = await mountComposer(bot, host);
    assert.deepEqual([input.value, thread.draft, send.disabled], ['Hello world', 'Hello world', false]);
    assert.deepEqual(thread.turns, []);
    view.destroy();
  });
});

test('the first dispatched lookup has a recoverable parent before any answer, including stop and failure', async () => {
  const run = withLookups();
  const ids: string[] = [];
  let requests = 0;
  await run(async ({ bot, chatSessions }, host) => {
    const q = bot.questions;
    for (const mode of ['stop', 'error', 'crash']) {
      const session = chatSessions.create();
      ids.push(session.id);
      const ask = { thread: 'chat/' + session.id, selected: [meeting], goal: 'First lookup ' + mode };
      const preview = await q.prepare(ask);
      assert.equal(session.stored, false);
      let started!: () => void;
      const waiting = new Promise<void>(resolve => { started = resolve; });
      host.request = async (_, _request, dispatch) => {
        await dispatch();
        requests++;
        started();
        if (mode === 'stop') q.stop();
        if (mode === 'crash') await new Promise(() => {});
        throw Error();
      };
      const pending = q.send(preview);
      if (mode === 'crash') await Promise.race([waiting, pending]);
      else await pending;
      assert.ok(chatSessions.list().includes(session), mode);
      assert.equal(session.stored, true);
      assert.deepEqual(session.history(), []);
      assert.deepEqual(session.sources, []);
    }
  });
  await run(async ({ bot, chatSessions }) => {
    for (const [index, id] of ids.entries()) {
      const parent = chatSessions.get(id)!;
      assert.ok(chatSessions.list().includes(parent));
      assert.deepEqual(parent.history(), []);
      assert.deepEqual(parent.sentPaths(), []);
      assert.deepEqual(parent.sources, []);
      const thread = await bot.questions.load('chat/' + id);
      assert.equal(thread.turns[0]!.outcome?.state, index === 1 ? 'error' : 'stopped');
      assert.equal(thread.turns[0]!.outcome?.steps[0]!.sent[0]!.path, meeting);
      assert.equal(thread.draft, thread.turns[0]!.question);
      assert.deepEqual(thread.selected, [meeting]);
    }
    await chatSessions.remove(chatSessions.get(ids[0]!)!);
    assert.deepEqual((await bot.questions.load('chat/' + ids[0])).turns, []);
    await chatSessions.clear();
  });
  await run(async ({ bot, chatSessions }) => {
    assert.deepEqual(chatSessions.list(), []);
    for (const id of ids) {
      const thread = await bot.questions.load('chat/' + id);
      assert.deepEqual([thread.turns, thread.draft, thread.selected], [[], '', []]);
    }
  });
  assert.equal(requests, 3);
});

test('deletion invalidates a prepared lookup and clearing during a request cannot restore its thread', async () => {
  const run = withLookups();
  const keys: string[] = [];
  await run(async ({ bot, chatSessions }, host) => {
    const q = bot.questions;
    let count = 0;
    for (const dispatchFirst of [false, true]) {
      const session = chatSessions.create();
      session.stored = true;
      chatSessions.changed(session);
      const thread = 'chat/' + session.id;
      keys.push(thread);
      await q.load(thread);
      q.draft(thread, 'do not restore', [meeting]);
      const plan = await q.prepare({ thread, goal: 'do not restore', selected: [meeting] });
      let sent!: () => void;
      const waiting = new Promise<void>(resolve => { sent = resolve; });
      let release!: () => void;
      const late = new Promise<void>(resolve => { release = resolve; });
      host.request = async (_, _req, dispatch) => {
        await dispatch();
        count++;
        sent();
        if (dispatchFirst) await late;
        throw Error();
      };
      if (!dispatchFirst) {
        await chatSessions.remove(session);
        await assert.rejects(q.send(plan));
      } else {
        const pending = q.send(plan);
        await Promise.race([waiting, pending]);
        await chatSessions.clear();
        release();
        await pending;
      }
    }
    assert.equal(count, 1);
  });
  await run(async ({ bot, chatSessions }) => {
    assert.deepEqual(chatSessions.list(), []);
    for (const key of keys) assert.deepEqual((await bot.questions.load(key)).turns, []);
  });
});

async function savedLookup({ bot, chatSessions }: Owner, host: BotHost, goal: string, parent = chatSessions.create()) {
  const thread = 'chat/' + parent.id;
  const q = bot.questions;
  host.request = async (_, _req, dispatch) => {
    await dispatch();
    return { json: { action: 'finish', complete: true, blocks: [{ text: 'answer for ' + goal }] }, usage: { input: 1, output: 1 } };
  };
  await q.send(await q.prepare({ thread, selected: [meeting], goal }));
  q.draft(thread, 'next draft for ' + goal, [meeting]);
  await Promise.all([q.flush(), chatSessions.flush()]);
  return parent;
}

async function checkLookup({ bot, chatSessions }: Owner, id: string, goal?: string) {
  const parent = chatSessions.get(id);
  assert.equal(!!parent?.stored, !!goal);
  const thread = await bot.questions.load('chat/' + id);
  if (!goal) {
    assert.deepEqual([thread.turns, thread.draft, thread.selected], [[], '', []]);
    return;
  }
  assert.deepEqual(parent!.history(), []);
  assert.deepEqual(parent!.sources, []);
  assert.equal(thread.turns.length, 1);
  assert.equal(thread.turns[0]?.outcome?.blocks[0]?.text, 'answer for ' + goal);
  assert.deepEqual(thread.turns[0]?.selected, [meeting]);
  assert.equal(thread.draft, 'next draft for ' + goal);
  assert.deepEqual(thread.selected, [meeting]);
  assert.equal((await chatSessions.searchQuestions())?.get(id), goal);
}

for (const operation of ['remove', 'clear']) {
  test('an aborted chat deletion retains Bot answers, sources and newer drafts across restart for ' + operation, async t => {
    const run = withLookups();
    let id = '';
    const deleted: string[] = [];
    await run(async (plugin, host) => {
      if (operation === 'clear') deleted.push((await savedLookup(plugin, host, 'before')).id);
      id = (await savedLookup(plugin, host, 'retained')).id;
      if (operation === 'clear') deleted.push((await savedLookup(plugin, host, 'after')).id);
    });
    await run(async plugin => {
      const { chatSessions } = plugin;
      const parent = chatSessions.get(id)!;
      const original = IDBObjectStore.prototype.delete;
      const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
        const request = original.call(this, key);
        if (this.transaction.db.name.startsWith('tangrow:chat:') && key === id) this.transaction.abort();
        return request;
      });
      const errors = t.mock.method(console, 'error', () => {});
      await assert.rejects(operation === 'remove' ? chatSessions.remove(parent) : chatSessions.clear(), /could not be deleted/);
      fault.mock.restore();
      errors.mock.restore();
      assert.deepEqual(chatSessions.list(), [parent]);
      await checkLookup(plugin, id, 'retained');
      for (const other of deleted) await checkLookup(plugin, other);
    });
    await run(async plugin => {
      await checkLookup(plugin, id, 'retained');
      for (const other of deleted) await checkLookup(plugin, other);
      if (operation === 'remove') await plugin.chatSessions.remove(plugin.chatSessions.get(id)!);
      else await plugin.chatSessions.clear();
    });
    await run(async plugin => {
      for (const old of [id, ...deleted]) await checkLookup(plugin, old);
      assert.deepEqual(plugin.chatSessions.list(), []);
    });
  });
}

async function rawRecords(db: IDBFactory, prefix: string) {
  const name = (await db.databases()).find(info => info.name?.startsWith('tangrow:' + prefix + ':'))?.name;
  assert.ok(name);
  return new Promise<Map<string, unknown>>((resolve, reject) => {
    const open = db.open(name);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const store = open.result.transaction(open.result.objectStoreNames[0]!).objectStore(open.result.objectStoreNames[0]!);
      const keys = store.getAllKeys();
      const values = store.getAll();
      store.transaction.onabort = () => reject(store.transaction.error);
      store.transaction.oncomplete = () => resolve(new Map(keys.result.map((key, i) => [String(key), values.result[i]])));
      open.result.close();
    };
  });
}

for (const operation of ['remove', 'clear']) {
  test('returning to owner history after official ' + operation + ' leaves unrelated Bot records alone', async t => {
    const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
    const owner = withLookups(undefined, device);
    let first = '';
    let second = '';
    await owner(async (plugin, host) => {
      first = (await savedLookup(plugin, host, 'deleted in official')).id;
      second = (await savedLookup(plugin, host, 'second question')).id;
    });
    const threads = await rawRecords(device.db, 'bot');
    const parents = await rawRecords(device.db, 'chat');
    assert.equal(threads.size, 2);
    assert.equal(parents.size, 2);
    const expected = operation === 'remove' ? new Map([[second, parents.get(second)]]) : new Map();
    const opened = t.mock.method(device.db, 'open');
    await boot(builds.buildOptions!, async ({ chatSessions }) => {
      await chatSessions.load();
      if (operation === 'remove') await chatSessions.remove(chatSessions.get(first)!);
      else await chatSessions.clear(new Set([first, second]));
      assert.equal(chatSessions.searchQuestions(), undefined);
    }, device);
    assert.equal(opened.mock.calls.some(call => call.arguments[0].startsWith('tangrow:bot:')), false);
    opened.mock.restore();
    assert.deepEqual(await rawRecords(device.db, 'bot'), threads);
    assert.deepEqual(await rawRecords(device.db, 'chat'), expected);
    await owner(async ({ chatSessions }) => {
      for (let i = 0; i < 2; i++) {
        await chatSessions.refreshHistory();
        assert.deepEqual(chatSessions.list().map(session => session.id), [...expected.keys()]);
        const search = await chatSessions.searchQuestions();
        assert.equal(search?.has(first), false);
        assert.equal(search?.get(second), operation === 'remove' ? 'second question' : undefined);
      }
    });
    assert.deepEqual(await rawRecords(device.db, 'bot'), threads);
    assert.deepEqual(await rawRecords(device.db, 'chat'), expected);
  });
}

for (const direct of [true, false]) for (const operation of ['remove', 'clear']) {
  test((direct ? 'direct switch: ' : '') + 'a stale retry marker cannot revive a saved parent after official ' + operation, async t => {
    const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
    const owner = withLookups(undefined, device);
    let id = '';
    let aborts = 0;
    const del = IDBObjectStore.prototype.delete;
    const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
      const request = del.call(this, key);
      if (String(key).startsWith('retry/chat/')) { aborts++; this.transaction.abort(); }
      return request;
    });
    const errors = t.mock.method(console, 'error', () => {});
    await owner(async (plugin, host) => {
      id = (await savedLookup(plugin, host, 'saved before restart')).id;
    });
    fault.mock.restore();
    errors.mock.restore();
    const marker = 'retry/chat/' + id;
    const original = await rawRecords(device.db, 'bot');
    assert.equal(aborts, 4);
    assert.equal(typeof original.get(marker), 'number');
    assert.ok((await rawRecords(device.db, 'chat')).has(id));
    let reconciled = false;
    if (!direct) await owner(async ({ chatSessions }) => {
      if (operation === 'remove') {
        await Promise.all([chatSessions.refreshHistory(), chatSessions.refreshHistory()]);
        reconciled = !(await rawRecords(device.db, 'bot')).has(marker);
      }
      chatSessions.rename(chatSessions.get(id)!, 'Saved again');
      await chatSessions.flush();
      assert.equal(chatSessions.problem, null);
    });
    const opened = t.mock.method(device.db, 'open');
    await boot(builds.buildOptions!, async ({ chatSessions }) => {
      await chatSessions.load();
      assert.ok(chatSessions.get(id));
      if (!direct) assert.equal(chatSessions.get(id)?.title, 'Saved again');
      if (operation === 'remove') await chatSessions.remove(chatSessions.get(id)!);
      else assert.equal(await chatSessions.clear(), 'deleted');
    }, device);
    assert.equal(opened.mock.calls.some(call => call.arguments[0].startsWith('tangrow:bot:')), false);
    opened.mock.restore();
    await owner(async ({ chatSessions }) => {
      await chatSessions.refreshHistory();
      assert.deepEqual(chatSessions.list().map(session => session.id), []);
      assert.equal((await chatSessions.searchQuestions())?.has(id), false);
    });
    assert.equal((await rawRecords(device.db, 'chat')).size, 0);
    if (!direct && operation === 'remove') assert.ok(reconciled);
    original.delete(marker);
    assert.deepEqual(await rawRecords(device.db, 'bot'), original);
  });
}

test('a failed marker cleanup cannot hide a later recovery or allow a partial clear', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const owner = withLookups(undefined, device);
  let saved = '';
  let missing = '';
  let aborts = 0;
  const del = IDBObjectStore.prototype.delete;
  const cleanup = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
    const request = del.call(this, key);
    if (key === 'retry/chat/' + saved) { aborts++; this.transaction.abort(); }
    return request;
  });
  const put = IDBObjectStore.prototype.put;
  const write = t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, value: { id?: string }, key?: IDBValidKey) {
    const request = put.call(this, value, key);
    if (this.transaction.db.name.startsWith('tangrow:chat:') && value.id === missing) this.transaction.abort();
    return request;
  });
  t.mock.method(console, 'error', () => {});
  await owner(async (plugin, host) => {
    const { chatSessions } = plugin;
    const parents = [chatSessions.create(), chatSessions.create()].sort((a, b) => a.id < b.id ? -1 : 1);
    saved = parents[0]!.id;
    missing = parents[1]!.id;
    await savedLookup(plugin, host, 'already saved', parents[0]);
    assert.equal(chatSessions.problem, null);
    await savedLookup(plugin, host, 'needs recovery', parents[1]);
    assert.equal(chatSessions.problem, 'save');
  });
  write.mock.restore();
  const before = await rawRecords(device.db, 'bot');
  const parents = await rawRecords(device.db, 'chat');
  assert.deepEqual([...parents.keys()], [saved, 'saved-parent,' + saved]);
  assert.deepEqual(parents.get('saved-parent,' + saved), { id: ['saved-parent', saved] });
  assert.deepEqual([...before.keys()].filter(k => k.startsWith('retry/')), [saved, missing].map(id => 'retry/chat/' + id));
  assert.equal(aborts, 4);
  await owner(async plugin => {
    const { chatSessions } = plugin;
    const notices = obsidian.notices.length;
    await chatSessions.refreshHistory();
    assert.equal(aborts, 6);
    assert.deepEqual(chatSessions.list().map(s => s.id).sort(), [saved, missing]);
    await checkLookup(plugin, saved, 'already saved');
    await checkLookup(plugin, missing, 'needs recovery');
    assert.equal(chatSessions.problem, null);
    assert.match(obsidian.notices.slice(notices).join(''), /糖果查找|Bot lookup/);
    assert.equal(await chatSessions.clear(new Set([saved])), 'changed');
    await assert.rejects(chatSessions.clear(new Set([saved, missing])), /could not be deleted/);
    assert.equal(obsidian.notices.length, notices + 1);
    assert.equal(chatSessions.problem, null);
    assert.deepEqual(await rawRecords(device.db, 'bot'), before);
    assert.deepEqual(await rawRecords(device.db, 'chat'), parents);
    cleanup.mock.restore();
    await chatSessions.refreshHistory();
    assert.equal(chatSessions.problem, null);
    assert.equal(chatSessions.list().length, 2);
    before.delete('retry/chat/' + saved);
    assert.deepEqual(await rawRecords(device.db, 'bot'), before);
    assert.equal(await chatSessions.clear(new Set([saved, missing])), 'deleted');
    assert.equal((await rawRecords(device.db, 'bot')).size, 0);
  });
});

test('a cold marker scan failure does not mark a durable ordinary conversation unsaved', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const owner = withLookups(undefined, device);
  await owner(async () => {});
  let id = '';
  let scans = 0;
  const keys = IDBObjectStore.prototype.getAllKeys;
  const fault = t.mock.method(IDBObjectStore.prototype, 'getAllKeys', function (this: IDBObjectStore) {
    const request = keys.call(this);
    if (this.transaction.db.name.startsWith('tangrow:bot:') && ++scans === 1) this.transaction.abort();
    return request;
  });
  await owner(async ({ chatSessions }) => {
    const session = chatSessions.create();
    id = session.id;
    session.stored = true;
    chatSessions.rename(session, 'Ordinary saved');
    await chatSessions.flush();
    assert.equal(scans, 1);
    assert.equal(session.persisted, true);
    assert.ok((await rawRecords(device.db, 'chat')).has(id));
    assert.equal(chatSessions.problem, null);
    await chatSessions.refreshHistory();
    assert.equal(scans, 2);
    assert.equal(chatSessions.problem, null);
  });
  fault.mock.restore();
  const opened = t.mock.method(device.db, 'open');
  await boot(builds.buildOptions!, async ({ chatSessions }) => {
    await chatSessions.load();
    assert.equal(chatSessions.get(id)?.title, 'Ordinary saved');
  }, device);
  assert.equal(opened.mock.calls.some(call => call.arguments[0].startsWith('tangrow:bot:')), false);
});

for (const operation of ['remove', 'clear', 'clear then rename']) {
  test('history offers a retry after restart when both lookup deletion and parent repair abort during ' + operation, async t => {
    const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
    const run = withLookups(undefined, device);
    let id = '';
    let sibling = '';
    let preview = '';
    await run(async (plugin, host) => {
      const { chatSessions, bot } = plugin;
      const parent = await savedLookup(plugin, host, 'retained');
      id = parent.id;
      sibling = (await savedLookup(plugin, host, 'deleted')).id;
      if (operation === 'remove') await chatSessions.remove(chatSessions.get(sibling)!);
      preview = chatSessions.create().id;
      const key = 'chat/' + preview;
      await bot.questions.load(key);
      bot.questions.draft(key, 'not dispatched', [meeting]);
      await bot.questions.prepare({ thread: key, goal: 'not dispatched', selected: [meeting] });
      await bot.questions.send(await bot.questions.prepare({ thread: 'main', goal: 'main only', selected: [meeting] }));
      await Promise.all([chatSessions.flush(), bot.questions.flush()]);
      const del = IDBObjectStore.prototype.delete;
      const put = IDBObjectStore.prototype.put;
      const faults: string[] = [];
      const remove = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
        const request = del.call(this, key);
        if (key === 'chat/' + id) { faults.push('lookup'); this.transaction.abort(); }
        return request;
      });
      const repair = t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, record: { id: string }, key?: IDBValidKey) {
        const request = put.call(this, record, key);
        if (this.transaction.db.name.startsWith('tangrow:chat:') && record.id === id) {
          faults.push('repair');
          this.transaction.abort();
        }
        return request;
      });
      const errors = t.mock.method(console, 'error', () => {});
      const deleting = operation === 'remove' ? chatSessions.remove(parent) : chatSessions.clear();
      await Promise.all([assert.rejects(deleting), chatSessions.refreshHistory()]);
      assert.deepEqual(faults, ['lookup', 'repair']);
      assert.equal(chatSessions.problem, 'save');
      await checkLookup(plugin, id, 'retained');
      remove.mock.restore();
      repair.mock.restore();
      errors.mock.restore();
    });
    const retained = await rawRecords(device.db, 'bot');
    const retryKey = 'retry/chat/' + id;
    assert.deepEqual([...retained.keys()].filter(key => key.startsWith('retry/')), [retryKey]);
    assert.equal(typeof retained.get(retryKey), 'number');
    await run(async (plugin, host) => {
      const { chatSessions } = plugin;
      assert.deepEqual(chatSessions.list(), []);
      if (operation === 'remove') {
        const keys = IDBObjectStore.prototype.getAllKeys;
        const blocked = t.mock.method(IDBObjectStore.prototype, 'getAllKeys', function (this: IDBObjectStore) {
          const request = keys.call(this);
          this.transaction.abort();
          return request;
        });
        const errors = t.mock.method(console, 'error', () => {});
        await chatSessions.refreshHistory();
        assert.equal(chatSessions.problem, 'load');
        assert.deepEqual(chatSessions.list(), []);
        blocked.mock.restore();
        errors.mock.restore();
        await chatSessions.refreshHistory();
        assert.equal(chatSessions.problem, null);
      } else {
        const other = await savedLookup(plugin, host, 'recent');
        assert.equal(await chatSessions.clear(new Set([other.id])), 'changed');
        await checkLookup(plugin, other.id, 'recent');
      }
      await checkLookup(plugin, id, 'retained');
      await checkLookup(plugin, sibling);
      await chatSessions.refreshHistory();
      assert.equal((await rawRecords(device.db, 'bot')).get(retryKey), retained.get(retryKey));
      assert.ok(!chatSessions.get(preview));
      assert.doesNotMatch(chatSessions.get(id)!.title!, /retained|Meeting|draft/);
      const del = IDBObjectStore.prototype.delete;
      const abort = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
        const request = del.call(this, key);
        if (key === retryKey) this.transaction.abort();
        return request;
      });
      await assert.rejects(plugin.bot.questions.forget(id));
      abort.mock.restore();
      const again = await rawRecords(device.db, 'bot');
      for (const key of [retryKey, 'chat/' + id]) assert.deepEqual(again.get(key), retained.get(key));
      if (operation === 'clear then rename') {
        chatSessions.rename(chatSessions.get(id)!, 'Restored');
        await chatSessions.flush();
        assert.equal((await rawRecords(device.db, 'bot')).has(retryKey), false);
      }
    });
    if (operation === 'clear then rename') {
      await boot(builds.buildOptions!, async ({ chatSessions }) => {
        await chatSessions.load();
        assert.equal(chatSessions.get(id)?.title, 'Restored');
        assert.equal(await chatSessions.clear(), 'deleted');
      }, device);
      await run(async ({ chatSessions }) => {
        await chatSessions.refreshHistory();
        assert.deepEqual(chatSessions.list(), []);
        assert.equal((await chatSessions.searchQuestions())?.has(id), false);
      });
      assert.deepEqual((await rawRecords(device.db, 'bot')).get('chat/' + id), retained.get('chat/' + id));
      return;
    }
    await run(async plugin => {
      const { chatSessions } = plugin;
      assert.equal(chatSessions.get(id), undefined);
      await Promise.all([chatSessions.refreshHistory(), chatSessions.refreshHistory()]);
      await checkLookup(plugin, id, 'retained');
      assert.equal(chatSessions.list().length, operation === 'remove' ? 1 : 2);
      if (operation === 'remove') await chatSessions.remove(chatSessions.get(id)!);
      else assert.equal(await chatSessions.clear(new Set(chatSessions.list().map(s => s.id))), 'deleted');
    });
    assert.equal((await rawRecords(device.db, 'bot')).has(retryKey), false);
    await run(async plugin => {
      await plugin.chatSessions.refreshHistory();
      assert.deepEqual(plugin.chatSessions.list(), []);
      for (const key of [id, sibling]) await checkLookup(plugin, key);
      assert.equal((await plugin.bot.questions.load('chat/' + preview)).draft, 'not dispatched');
      assert.equal((await plugin.bot.questions.load('main')).turns[0]?.question, 'main only');
    });
  });
}

test('a stopped first dispatch survives failed parent writes until a rename succeeds', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const owner = withLookups(undefined, device);
  let id = '';
  const put = IDBObjectStore.prototype.put;
  const blocked = t.mock.method(IDBObjectStore.prototype, 'put', function (this: IDBObjectStore, value: { id?: string }, key?: IDBValidKey) {
    const request = put.call(this, value, key);
    if (this.transaction.db.name.startsWith('tangrow:chat:') && value.id === id) this.transaction.abort();
    return request;
  });
  t.mock.method(console, 'error', () => {});
  const goal = 'stopped after dispatch';
  await owner(async ({ chatSessions, bot }, host) => {
    id = chatSessions.create().id;
    host.request = async (_, _req, dispatch) => { await dispatch(); bot.questions.stop(); throw Error(); };
    await bot.questions.send(await bot.questions.prepare({ thread: 'chat/' + id, goal, selected: [meeting] }));
    await Promise.all([bot.questions.flush(), chatSessions.flush()]);
    await chatSessions.refreshHistory();
  });
  assert.equal((await rawRecords(device.db, 'chat')).size, 0);
  const retryKey = 'retry/chat/' + id;
  const retry = (await rawRecords(device.db, 'bot')).get(retryKey);
  assert.equal(typeof retry, 'number');
  for (const fail of [true, false]) {
    if (!fail) blocked.mock.restore();
    await owner(async ({ chatSessions, bot }) => {
      await chatSessions.refreshHistory();
      assert.equal((await chatSessions.searchQuestions())?.get(id), goal);
      const thread = await bot.questions.load('chat/' + id);
      assert.deepEqual([thread.draft, thread.selected, thread.turns[0]?.outcome?.state], [goal, [meeting], 'stopped']);
      const parent = chatSessions.get(id)!;
      assert.deepEqual([parent.history(), parent.sources], [[], []]);
      chatSessions.rename(parent, 'Restored');
      await chatSessions.flush();
      assert.equal(chatSessions.problem, fail ? 'save' : null);
    });
    assert.equal((await rawRecords(device.db, 'bot')).get(retryKey), fail ? retry : undefined);
  }
  await boot(builds.buildOptions!, async ({ chatSessions }) => {
    await chatSessions.load();
    assert.equal(chatSessions.get(id)?.title, 'Restored');
    await chatSessions.remove(chatSessions.get(id)!);
  }, device);
  await owner(async ({ chatSessions }) => {
    await chatSessions.refreshHistory();
    assert.equal(chatSessions.get(id), undefined);
    assert.equal((await chatSessions.searchQuestions())?.has(id), false);
  });
});

test('an unavailable Bot store leaves the original parent intact before deletion', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const owner = withLookups(undefined, device);
  let id = '';
  await owner(async (plugin, host) => {
    const parent = await savedLookup(plugin, host, 'still here');
    id = parent.id;
    const parents = await rawRecords(device.db, 'chat');
    const open = device.db.open.bind(device.db);
    const down = t.mock.method(device.db, 'open', (name: string, version?: number) => {
      if (name.startsWith('tangrow:bot:')) throw Error('unavailable');
      return open(name, version);
    });
    const del = t.mock.method(IDBObjectStore.prototype, 'delete');
    const put = t.mock.method(IDBObjectStore.prototype, 'put');
    t.mock.method(console, 'error', () => {});
    await assert.rejects(plugin.chatSessions.remove(parent));
    down.mock.restore();
    assert.equal(del.mock.callCount(), 0);
    assert.equal(put.mock.callCount(), 0);
    assert.deepEqual(await rawRecords(device.db, 'chat'), parents);
    assert.equal(plugin.chatSessions.get(id), parent);
    del.mock.restore();
    put.mock.restore();
    const original = IDBObjectStore.prototype.delete;
    let cleanup = 0;
    const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
      const request = original.call(this, key);
      if (key === 'chat/' + id || key === 'retry/chat/' + id && ++cleanup === 1) this.transaction.abort();
      return request;
    });
    await assert.rejects(plugin.chatSessions.remove(parent));
    fault.mock.restore();
    assert.equal(cleanup, 2);
    assert.deepEqual(await rawRecords(device.db, 'chat'), parents);
    assert.equal((await rawRecords(device.db, 'bot')).has('retry/chat/' + id), false);
    assert.equal(plugin.chatSessions.problem, null);
  });
  await owner(async plugin => {
    await checkLookup(plugin, id, 'still here');
    await plugin.chatSessions.remove(plugin.chatSessions.get(id)!);
  });
  assert.equal((await rawRecords(device.db, 'bot')).size, 0);
});

test('history skips a failed send with no dispatch and keeps its draft outside the deletion scope', async () => {
  const run = withLookups();
  let key = '';
  await run(async ({ bot, chatSessions }, host) => {
    key = 'chat/' + chatSessions.create().id;
    host.request = async () => { throw Error('before dispatch'); };
    const turn = await bot.questions.send(await bot.questions.prepare({ thread: key, goal: 'unsent', selected: [meeting] }));
    assert.equal(turn.outcome?.requests, 0);
  });
  await run(async ({ chatSessions, bot }) => {
    await chatSessions.refreshHistory();
    assert.deepEqual(chatSessions.list(), []);
    await chatSessions.clear();
    assert.equal((await bot.questions.load(key)).draft, 'unsent');
  });
});

for (const build of ['buildOptions', 'ownerBuildOptions']) {
  test(build + ' retries an aborted ordinary read on opening history without Bot or repeated full reads', async t => {
    const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
    const ids: string[] = [];
    const previous = { connection: 'saved', model: 'previous', effort: null };
    const chosen = { connection: 'current', model: 'new', effort: null };
    await boot(builds[build]!, async ({ chatSessions }) => {
      await chatSessions.load();
      for (const title of ['One', 'Two']) {
        const session = chatSessions.create();
        session.stored = true;
        chatSessions.nameFirstQuestion(session, title);
        if (title === 'Two') chatSessions.choose(session, previous);
        chatSessions.changed(session);
        ids.push(session.id);
      }
      await chatSessions.flush();
    }, device);
    const before = await rawRecords(device.db, 'chat');
    const getAll = IDBObjectStore.prototype.getAll;
    let reads = 0;
    const fault = t.mock.method(IDBObjectStore.prototype, 'getAll', function (this: IDBObjectStore) {
      const request = getAll.call(this);
      if (this.transaction.db.name.startsWith('tangrow:chat:') && ++reads === 1) this.transaction.abort();
      return request;
    });
    t.mock.method(console, 'error', () => {});
    await boot(builds[build]!, async ({ chatSessions }) => {
      await chatSessions.load();
      assert.equal(chatSessions.problem, 'load');
      assert.deepEqual(chatSessions.list(), []);
      assert.equal(chatSessions.lastChoice, null);
      const draft = chatSessions.create();
      if (build === 'ownerBuildOptions') chatSessions.choose(draft, chosen);
      await Promise.all([chatSessions.refreshHistory(), chatSessions.refreshHistory()]);
      assert.deepEqual(chatSessions.lastChoice, build === 'ownerBuildOptions' ? chosen : previous);
      assert.deepEqual(chatSessions.list().map(session => session.id).sort(), ids.sort());
      assert.equal(chatSessions.problem, null);
      assert.equal(chatSessions.get(draft.id), draft);
      assert.equal(draft.stored, false);
      await chatSessions.refreshHistory();
      assert.equal(reads, 2);
      assert.equal((await device.db.databases()).some(db => db.name?.startsWith('tangrow:bot:')), false);
    }, device);
    fault.mock.restore();
    assert.deepEqual(await rawRecords(device.db, 'chat'), before);
  });
}

test('opening and clearing history leaves Bot storage untouched in the official and unconfigured owner builds', async () => {
  for (const build of [builds.buildOptions!, builds.ownerBuildOptions!]) {
    const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
    await boot(build, async ({ chatSessions }) => {
      await chatSessions.load();
      const parent = chatSessions.create();
      parent.stored = true;
      chatSessions.rename(parent, 'Ordinary only');
      await chatSessions.flush();
      await chatSessions.refreshHistory();
      assert.equal(await chatSessions.clear(new Set([parent.id])), 'deleted');
      assert.equal((await device.db.databases()).some(db => db.name?.startsWith('tangrow:bot:')), false);
    }, device);
  }
});

for (const persistent of [false, true]) {
  test('clear retries an incomplete chat read before deleting either database, persistent fault ' + persistent, async t => {
    const run = withLookups();
    let old = '';
    let recent = '';
    await run(async (plugin, host) => { old = (await savedLookup(plugin, host, 'before restart')).id; });
    const original = IDBObjectStore.prototype.getAll;
    let failures = 0;
    const fault = t.mock.method(IDBObjectStore.prototype, 'getAll', function (this: IDBObjectStore) {
      const request = original.call(this);
      if (this.transaction.db.name.startsWith('tangrow:chat:') && (persistent || !failures)) {
        failures++;
        this.transaction.abort();
      }
      return request;
    });
    const errors = t.mock.method(console, 'error', () => {});
    await run(async (plugin, host) => {
      const { chatSessions, bot } = plugin;
      assert.equal(chatSessions.problem, 'load');
      assert.equal(chatSessions.get(old), undefined);
      recent = (await savedLookup(plugin, host, 'after restart')).id;
      const draft = chatSessions.create();
      const key = 'chat/' + draft.id;
      await bot.questions.load(key);
      bot.questions.draft(key, 'not sent yet', [meeting]);
      if (persistent) {
        await assert.rejects(chatSessions.clear(), /could not be deleted/);
        await checkLookup(plugin, recent, 'after restart');
        assert.ok(failures >= 2);
      }
      fault.mock.restore();
      errors.mock.restore();
      assert.equal(await chatSessions.clear(new Set([recent])), 'changed');
      await checkLookup(plugin, old, 'before restart');
      await checkLookup(plugin, recent, 'after restart');
      assert.equal(await chatSessions.clear(new Set([old, recent])), 'deleted');
      assert.deepEqual(chatSessions.list(), []);
      assert.equal(chatSessions.get(draft.id), draft);
      assert.equal((await bot.questions.load(key)).draft, 'not sent yet');
    });
    await run(async plugin => {
      await checkLookup(plugin, old);
      await checkLookup(plugin, recent);
    });
  });
}

test('a Bot database open failure leaves the parent, answer and sources discoverable after restart', async () => {
  const run = withLookups();
  let id = '';
  await run(async ({ bot, chatSessions }, host) => {
    const session = chatSessions.create();
    id = session.id;
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'saved answer' }] }, usage: { input: 1, output: 1 } };
    };
    const q = bot.questions;
    await q.send(await q.prepare({ thread: 'chat/' + id, selected: [meeting], goal: 'Remember' }));
    await Promise.all([q.flush(), chatSessions.flush()]);
    host.databases = () => undefined;
    await assert.rejects(chatSessions.remove(session));
    assert.ok(chatSessions.list().includes(session));
    assert.equal((await q.load('chat/' + id)).turns[0]?.outcome?.blocks[0]?.text, 'saved answer');
  });
  await run(async ({ bot, chatSessions }) => {
    const parent = chatSessions.get(id)!;
    assert.ok(parent.stored);
    const thread = await bot.questions.load('chat/' + id);
    assert.equal(thread.turns[0]?.outcome?.blocks[0]?.text, 'saved answer');
    assert.deepEqual(thread.turns[0]?.selected, [meeting]);
    await chatSessions.remove(parent);
  });
  await run(async ({ bot, chatSessions }) => {
    assert.equal(chatSessions.get(id), undefined);
    assert.deepEqual((await bot.questions.load('chat/' + id)).turns, []);
  });
});

test('an aborted Bot deletion during clear can be retried before a late answer arrives', async t => {
  const run = withLookups();
  let id = '';
  await run(async ({ bot, chatSessions }, host) => {
    const session = chatSessions.create();
    id = session.id;
    const q = bot.questions;
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let release!: () => void;
    const late = new Promise<void>(resolve => { release = resolve; });
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      start();
      await late;
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'late answer' }] }, usage: { input: 1, output: 1 } };
    };
    const pending = q.send(await q.prepare({ thread: 'chat/' + id, selected: [meeting], goal: 'Interrupted' }));
    await Promise.race([started, pending]);
    await Promise.all([q.flush(), chatSessions.flush()]);
    const original = IDBObjectStore.prototype.delete;
    const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
      const request = original.call(this, key);
      if (key === 'chat/' + id) this.transaction.abort();
      return request;
    });
    await assert.rejects(chatSessions.clear());
    fault.mock.restore();
    assert.equal(chatSessions.get(id), session);
    await chatSessions.clear();
    release();
    await pending;
    assert.deepEqual(chatSessions.list(), []);
  });
  await run(async ({ bot, chatSessions }) => {
    assert.deepEqual(chatSessions.list(), []);
    const thread = await bot.questions.load('chat/' + id);
    assert.deepEqual([thread.draft, thread.selected, thread.turns], ['', [], []]);
  });
});

test('a successful lookup updates activity after dispatch and keeps its place after restart', async t => {
  const run = withLookups();
  let id = '';
  let clock = Date.now();
  let answered = 0;
  await run(async ({ bot, chatSessions }, host) => {
    const now = t.mock.method(Date, 'now', () => clock);
    const parent = chatSessions.create();
    id = parent.id;
    const q = bot.questions;
    const thread = 'chat/' + id;
    const other = chatSessions.create();
    let atDispatch = 0;
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      atDispatch = parent.updated;
      clock += 1000;
      other.stored = true;
      chatSessions.touch(other);
      chatSessions.changed(other);
      q.draft(thread, 'newer input', [meeting]);
      clock += 1000;
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'answer' }] }, usage: { input: 1, output: 1 } };
    };
    clock += 1000;
    const turn = await q.send(await q.prepare({ thread, selected: [meeting], goal: 'Timed question' }));
    answered = clock;
    assert.equal(turn.outcome?.state, 'done');
    assert.equal(atDispatch, clock - 2000);
    assert.equal(parent.updated, clock);
    assert.equal(orderSessions(chatSessions.list(), null)[0], parent);
    assert.equal((await q.load(thread)).draft, 'newer input');
    assert.deepEqual(parent.history(), []);
    const failure = chatSessions.create();
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      clock += 1000;
      throw Error('after dispatch');
    };
    const failed = await q.send(await q.prepare({ thread: 'chat/' + failure.id, selected: [meeting], goal: 'Failed' }));
    now.mock.restore();
    assert.equal(failed.outcome?.state, 'error');
    assert.equal(failure.updated, clock - 1000);
    await chatSessions.remove(failure);
  });
  await run(async ({ chatSessions }) => {
    assert.equal(chatSessions.get(id)?.updated, answered);
    assert.equal(orderSessions(chatSessions.list(), null)[0]?.id, id);
  });
});

test('the first lookup uses the local provisional title and respects anchors, existing titles and renames', async () => {
  const run = withLookups();
  const goal = 'What did I promise this week?';
  const expected = [provisionalTitle(null, goal), provisionalTitle('Meeting', goal), 'My title', 'Existing'];
  const ids: string[] = [];
  let calls = 0;
  await run(async ({ bot, chatSessions }, host) => {
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      calls++;
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'answer' }] }, usage: { input: 1, output: 1 } };
    };
    for (const [index, title] of expected.entries()) {
      const session = chatSessions.create(index === 1 ? [{ path: meeting, name: 'Meeting' }] : []);
      ids.push(session.id);
      if (index === 2) chatSessions.rename(session, title);
      if (index === 3) { session.title = title; session.stored = true; }
      const question = { thread: 'chat/' + session.id, selected: [meeting], goal };
      await bot.questions.send(await bot.questions.prepare(question));
      assert.equal(session.title, title);
      assert.deepEqual(session.history(), []);
      assert.deepEqual(session.turns, []);
    }
  });
  await run(async ({ chatSessions }) => {
    assert.deepEqual(ids.map(id => chatSessions.get(id)?.title), expected);
    assert.equal(chatSessions.get(ids[2]!)?.titleEdited, true);
  });
  assert.equal(calls, 4);
});

test('local search finds dispatched lookup questions past the title cut, without answers, drafts or sources', async () => {
  const run = withLookups();
  let id = '';
  await run(async ({ bot, chatSessions }, host) => {
    const q = bot.questions;
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'unsearchable' }] }, usage: { input: 1, output: 1 } };
    };
    const session = chatSessions.create();
    id = session.id;
    const thread = 'chat/' + id;
    const goal = 'What did I promise this week?';
    await q.send(await q.prepare({ thread, selected: [meeting], goal }));
    q.draft(thread, 'unfinished');
    assert.equal((await chatSessions.searchQuestions())?.get(id), goal);
    await q.send(await q.prepare({ thread, selected: [meeting], goal: 'Next month?' }));
    q.draft(thread, 'unfinished');
  });
  await run(async ({ chatSessions }) => {
    const session = chatSessions.get(id)!;
    const text = (await chatSessions.searchQuestions())?.get(id);
    assert.equal(matchesSearch(session, 'PrOmise month', text), true);
    for (const word of ['unsearchable', 'unfinished', 'meeting']) assert.equal(matchesSearch(session, word, text), false);
    assert.deepEqual(session.history(), []);
    await chatSessions.remove(session);
    assert.equal((await chatSessions.searchQuestions())?.has(id), false);
  });
});

test('a stored conversation with only a Bot answer can start over without adding lookup history to chat', async () => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const { ui } = (plugin.bot.questions as unknown as { host: BotHost }).host;
    const panel = ui!.chat({} as ItemView, { sessions() {}, warning: () => '' }) as unknown as {
      blank(session: ChatSession): boolean;
    };
    const session = plugin.chatSessions.create([]);
    assert.equal(panel.blank(session), true);
    session.stored = true;
    assert.equal(panel.blank(session), false);
    plugin.chatSessions.discard(session);
    assert.equal(plugin.chatSessions.get(session.id), session);
    assert.deepEqual(session.history(), []);
    assert.equal(panel.blank(plugin.chatSessions.create([{ path: 'Work/A.md', name: 'A' }])), false);
  });
});

test('unconfigured owner startup reads one vault marker and adds no work over the same build with the stub', async () => {
  const stub = await boot({ ...builds.buildOptions, define: builds.ownerBuildOptions!.define });
  const owner = await boot(builds.ownerBuildOptions!);
  const activity = 'tangrow:editing-activity:v1';
  assert.deepEqual(stub.reads, [activity]);
  assert.equal(stub.views.includes('tangrow-bot'), false);
  assert.equal(owner.views.filter(type => type === 'tangrow-bot').length, 1);
  assert.equal(owner.commands.get('open-assistant'), '打开糖果');
  assert.notEqual(stub.commands.get('open-assistant'), '打开糖果');
  assert.deepEqual(owner.reads.filter(key => key !== activity), ['tangrow-bot-v1']);
  assert.deepEqual(owner.effects, stub.effects);
  assert.equal(owner.effects.filter(effect => /^(db:|request|save)/.test(effect)).length, 0);
});

test('owner request bridge keeps foreground available during background generation and releases failures', async () => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const host = (plugin.bot.questions as unknown as { host: BotHost }).host;
    plugin.settings.aiEnabled = true;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    Object.assign((plugin as unknown as { access: object }).access, { canUse: () => true });
    Object.assign(plugin, {
      persistEngine: async () => {},
      aiProviderConfig: () => ({ agent: 'codex', model: 'fixture' }),
      providerFactory: () => ({ id: 'codex', async generate({ system }: { system: string }) {
        if (system === 'slow') { entered(); await hold; }
        if (system === 'fail') throw new Error('offline');
        return { json: system, usage: { input: 1, output: 1 } };
      } })
    });
    const send = (system: string, background = false) => host.request!(
      { id: 'codex', label: 'Fake', recipient: 'test', model: 'fixture', isDefault: true },
      { system, messages: [], maxTokens: 10, schema: {}, signal: new AbortController().signal },
      async () => {}, background);
    const pending = send('slow', true);
    await started;
    await assert.rejects(send('second', true), /busy/);
    assert.equal((await send('foreground')).json, 'foreground');
    release();
    await pending;
    await assert.rejects(send('fail', true), /offline/);
    assert.equal((await send('after', true)).json, 'after');
    const foreground = send('user');
    await assert.rejects(send('scheduled', true), /busy/);
    await foreground;
  });
});

test('official deletion after an interrupted owner prepare suppresses recovery, aborted deletion keeps the parent', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const owner = withLookups(undefined, device);
  let id = '';
  t.mock.method(console, 'error', () => {});
  await owner(async (plugin, host) => {
    const parent = await savedLookup(plugin, host, 'ordinary deletion');
    id = parent.id;
    const q = plugin.bot.questions;
    const prepare = q.prepareDelete.bind(q);
    t.mock.method(q, 'prepareDelete', async (key: string, protect: () => Promise<void>) => {
      await prepare(key, protect);
      throw new Error('interrupted after preparation');
    });
    await assert.rejects(plugin.chatSessions.remove(parent));
  });
  const before = await rawRecords(device.db, 'chat');
  assert.ok(before.has(id));
  assert.deepEqual(before.get('saved-parent,' + id), { id: ['saved-parent', id] });
  assert.ok((await rawRecords(device.db, 'bot')).has('retry/chat/' + id));
  const opened = t.mock.method(device.db, 'open');
  await boot(builds.buildOptions!, async ({ chatSessions }) => {
    await chatSessions.load();
    const del = IDBObjectStore.prototype.delete;
    const blocked = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
      const request = del.call(this, key);
      if (key === id) this.transaction.abort();
      return request;
    });
    await assert.rejects(chatSessions.clear());
    blocked.mock.restore();
    assert.deepEqual(await rawRecords(device.db, 'chat'), before);
    assert.ok(chatSessions.get(id));
    await chatSessions.remove(chatSessions.get(id)!);
  }, device);
  assert.equal(opened.mock.calls.some(call => call.arguments[0].startsWith('tangrow:bot:')), false);
  opened.mock.restore();
  await owner(async ({ chatSessions }) => {
    await chatSessions.refreshHistory();
    assert.deepEqual(chatSessions.list(), []);
    assert.equal((await chatSessions.searchQuestions())?.has(id), false);
  });
  assert.equal((await rawRecords(device.db, 'chat')).size, 0);
  assert.equal((await rawRecords(device.db, 'bot')).has('retry/chat/' + id), false);
});

test('authorization loss during coordinated deletion restores the parent and retryable Bot lookup', async t => {
  const run = withLookups();
  let id = '';
  await run(async (plugin, host) => {
    const parent = await savedLookup(plugin, host, 'kept');
    id = parent.id;
    const q = plugin.bot.questions;
    const forget = q.forget.bind(q);
    const read = host.loadLocal;
    const fault = t.mock.method(q, 'forget', async (key: string, coordinated: boolean) => {
      assert.equal(coordinated, true);
      const deleting = forget(key, coordinated);
      host.loadLocal = () => { throw new Error('temporarily offline'); };
      try { await deleting; }
      finally { host.loadLocal = read; }
    });
    await assert.rejects(plugin.chatSessions.remove(parent), /could not be deleted/);
    fault.mock.restore();
    await checkLookup(plugin, id, 'kept');
  });
  await run(async plugin => {
    await checkLookup(plugin, id, 'kept');
    await plugin.chatSessions.remove(plugin.chatSessions.get(id)!);
  });
  await run(async plugin => {
    await checkLookup(plugin, id);
    assert.deepEqual(plugin.chatSessions.list(), []);
  });
});

for (const kind of ['chat', 'organizing'] as const) test('a lookup waits for other foreground ' + kind + ' work between its requests, and stopping ends the wait', async () => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  await boot(builds.ownerBuildOptions!, async (plugin, app) => {
    const { bot } = plugin;
    app.vault.seedFile('Work/Target.md', 'text');
    Object.assign(app.workspace, { layoutReady: true });
    Object.assign(app.metadataCache, { inProgressTaskCount: 0 });
    plugin.settings.aiEnabled = true;
    const engine = (plugin as unknown as { engine: { running: number } }).engine;
    const occupy = (busy: boolean) => {
      if (kind === 'chat') Object.assign(plugin, { chatInFlight: busy });
      else engine.running = busy ? 1 : 0;
    };
    let calls = 0;
    let waited = 0;
    Object.assign(plugin, {
      connectionList: () => [{ id: 'codex', state: 'ready', isDefault: true }],
      aiProviderConfig: () => ({ agent: 'codex', model: 'fixture' }),
      providerFactory: () => ({ id: 'codex', generate: async () => {
        const looking = calls++ % 2 === 0;
        const json = looking ? { action: 'look', calls: [{ tool: 'search', query: 'text' }] }
          : { action: 'finish', complete: true, blocks: [{ text: 'answer' }] };
        // Work that starts before the next request of this lookup.
        if (looking) setTimeout(() => { occupy(true); waited = calls; blocked(); }, 0);
        return { json, usage: { input: 1, output: 1 } };
      } })
    });
    let blocked = () => {};
    const host = (bot.questions as unknown as { host: BotHost }).host;
    const read = host.read;
    host.read = async path => { await new Promise(resolve => setTimeout(resolve, 5)); return read(path); };
    assert.equal(await bot.confirm(await bot.review(), { connection: 'codex', folders: ['Work'], memory: false, log: false }), true);
    const q = bot.questions;
    const ask = async () => q.send(await q.prepare({ thread: 'main', goal: 'query', selected: ['Work/Target.md'] }));

    let busy = new Promise<void>(resolve => { blocked = resolve; });
    const first = ask();
    await busy;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(calls, waited, 'nothing goes out while other work runs');
    occupy(false);
    const { outcome } = await first;
    assert.deepEqual([outcome?.state, outcome?.requests, outcome?.error], ['done', 2, undefined]);

    busy = new Promise<void>(resolve => { blocked = resolve; });
    const second = ask();
    await busy;
    await new Promise(resolve => setTimeout(resolve, 60));
    q.stop();
    assert.equal((await second).outcome?.state, 'stopped');
    assert.equal(calls, 3);
    occupy(false);
  }, device);
});

for (const release of [false, true]) test('clearing every conversation deletes a record that cannot be read once that is confirmed, release build ' + release, async () => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const options = release ? builds.buildOptions! : builds.ownerBuildOptions!;
  const seed = async (plugin: Owner) => {
    const { chatSessions } = plugin;
    await chatSessions.load();
    const session = chatSessions.create();
    session.stored = true;
    chatSessions.rename(session, 'Readable');
    await chatSessions.flush();
  };
  await boot(options, seed, device);
  const name = (await device.db.databases()).find(db => db.name?.startsWith('tangrow:chat:'))!.name!;
  const open = async (mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = device.db.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await new Promise<unknown>((resolve, reject) => {
      const request = run(db.transaction('sessions', mode).objectStore('sessions'));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return result;
  };
  await open('readwrite', store => store.put({ id: 'damaged', v: 99 }));
  const warn = console.warn;
  console.warn = () => {};
  try {
    await boot(options, async ({ chatSessions }) => {
      await chatSessions.load();
      const listed = chatSessions.list().map(session => session.id);
      assert.equal(listed.length, 1);
      assert.equal(await chatSessions.clear(new Set(listed)), 'changed', 'the user has not agreed to delete it yet');
      assert.deepEqual([...chatSessions.unreadable], ['damaged']);
      assert.equal(chatSessions.list().length, 1);
      assert.equal(await chatSessions.clear(new Set([...listed, 'damaged'])), 'deleted');
      assert.equal(chatSessions.problem, null);
    }, device);
  } finally { console.warn = warn; }
  assert.deepEqual(await open('readonly', store => store.getAllKeys()), []);
});

test('an unreadable conversation still identifies its lookup after clear fails and can be retried after restart', async t => {
  const device = { db: new IDBFactory(), storage: new Map<string, unknown>() };
  const run = withLookups(undefined, device);
  let id = '';
  await run(async (plugin, host) => {
    id = (await savedLookup(plugin, host, 'stored lookup')).id;
  });
  const name = (await device.db.databases()).find(db => db.name?.startsWith('tangrow:chat:'))!.name!;
  await new Promise<void>((resolve, reject) => {
    const request = device.db.open(name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction('sessions', 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.objectStore('sessions').put({ id, v: 99 });
      request.result.close();
    };
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const original = await rawRecords(device.db, 'bot');
  assert.ok(original.has('chat/' + id));
  assert.ok(!original.has('retry/chat/' + id));
  await run(async ({ chatSessions }) => {
    assert.equal(await chatSessions.clear(new Set()), 'changed');
    assert.deepEqual([...chatSessions.unreadable], [id]);
    const del = IDBObjectStore.prototype.delete;
    const fault = t.mock.method(IDBObjectStore.prototype, 'delete', function (this: IDBObjectStore, key: IDBValidKey) {
      const request = del.call(this, key);
      if (key === 'chat/' + id) this.transaction.abort();
      return request;
    });
    try { await assert.rejects(chatSessions.clear(new Set([id]))); }
    finally { fault.mock.restore(); }
  });
  assert.deepEqual(await rawRecords(device.db, 'bot'), original);
  await run(async ({ chatSessions }) => {
    await chatSessions.refreshHistory();
    assert.deepEqual([...chatSessions.unreadable], [id]);
    assert.equal(await chatSessions.clear(new Set([id])), 'deleted');
  });
  assert.ok(!(await rawRecords(device.db, 'chat')).has(id));
  assert.ok(!(await rawRecords(device.db, 'bot')).has('chat/' + id));
});

test('a redrawn brief coalesces submission and reopens its saved proposal after a navigation failure', async () => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const owner = plugin as Owner & { engine: object; bot: { tab: { openTasks(): Promise<void> } } };
    const tasks = (owner.bot.questions as unknown as { host: BotHost }).host.ui!.tasks!;
    const row = { path: 'Work/A.md', line: 0, original: '- [ ] Work', label: 'Work', status: ' ',
      edit: { kind: 'date', marker: '⏳', date: '2026-12-26' } } as const;
    let source = {};
    Object.defineProperty(owner.bot.briefs, 'unreadItem', { get: () => source });
    const opening = Promise.withResolvers<void>();
    let saved = 0, opened = 0, pending = true;
    Object.assign(owner.engine, {
      submitBot: async () => ({ proposal: { id: 'saved-' + ++saved } }),
      proposal: (id: string) => pending ? { proposal: { id, changes: [
        { ...row, kind: 'edit-task', target: row.path, briefConsent: 'grant' }
      ] } } : undefined, expired: () => false
    });
    owner.bot.tab.openTasks = async () => {
      if (++opened === 1) { await opening.promise; throw Error('sidebar'); }
    };
    const submit = () => tasks.submitBatch([{ ...row }], 'grant');
    const first = submit();
    await new Promise(resolve => setImmediate(resolve));
    const second = submit();
    opening.resolve();
    assert.deepEqual(await Promise.all([first, second]), ['saved-1', 'saved-1']);
    assert.deepEqual([saved, opened], [1, 1]);
    assert.equal(await submit(), 'saved-1');
    assert.deepEqual([saved, opened], [1, 2]);
    source = {};
    assert.equal(await submit(), 'saved-2');
    pending = false;
    assert.equal(await submit(), 'saved-3');
    assert.deepEqual([saved, opened], [3, 4]);
  });
});

test('planning the remaining row in the same brief reopens its partially approved proposal', async () => {
  await boot(builds.ownerBuildOptions!, async plugin => {
    const owner = plugin as Owner & { engine: object; bot: { tab: { openTasks(): Promise<void> } } };
    const tasks = (owner.bot.questions as unknown as { host: BotHost }).host.ui!.tasks!;
    Object.defineProperty(owner.bot.briefs, 'unreadItem', { value: {} });
    let saved = 0, opened = 0;
    const requests = [0, 1].map(line => ({ path: 'Work/A.md', line, original: '- [ ] Work ' + line,
      label: 'Work ' + line, status: ' ', edit: { kind: 'date', marker: '⏳', date: '2026-12-26' } } as const));
    const changes = requests.map(row => ({ ...row, target: row.path, kind: 'edit-task', briefConsent: 'grant' }));
    Object.assign(owner.engine, {
      submitBot: async () => ({ proposal: { id: 'saved-' + ++saved, changes } }),
      proposal: (id: string) => ({ proposal: { id, changes } }), expired: () => false
    });
    owner.bot.tab.openTasks = async () => { opened++; };
    assert.equal(await tasks.submitBatch(requests, 'grant'), 'saved-1');
    changes.shift();
    assert.equal(await tasks.submitBatch(requests.slice(1), 'grant'), 'saved-1');
    assert.deepEqual([saved, opened], [1, 2]);
  });
});
