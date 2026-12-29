import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import type { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import type TangrowPlugin from '../src/main';
import { emptyRuns } from '../src/engine/runs';
import type { MockApp, TFile } from './obsidian-mock';

const root = fileURLToPath(new URL('../', import.meta.url));
type Cache = MockApp['metadataCache'];
type NoteCache = Omit<Cache, 'getFileCache'> & {
  resolved?: boolean;
  inProgressTaskCount?: number;
  getFileCache(file: TFile): ReturnType<Cache['getFileCache']> | null;
};
type Bot = ReturnType<typeof createBot>;
type Bundle = typeof import('./obsidian-mock') & {
  Tangrow: new (app: MockApp) => TangrowPlugin & { savedData: unknown };
};

// Observe both sides of createBot so tests can exercise callbacks before the plugin receives its controller.
const built = await build({
  stdin: { contents: "export { default as Tangrow } from './src/main'; export * from './tests/obsidian-mock';", resolveDir: root },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  define: { __TANGROW_OWNER_BUILD__: 'true', __TANGROW_SYNTHETIC_VAULT__: 'null', __TANGROW_DEV_TASKS__: 'true' },
  plugins: [{ name: 'observe-owner', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(root, 'tests/obsidian-mock.ts') }));
    builder.onResolve({ filter: /^\.\/(bot\/entry|immersive)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
    builder.onLoad({ filter: /entry$/, namespace: 'fixture' }, () => ({ resolveDir: root, contents: `
      export * from './src/bot/entry';
      import { createBot as create } from './src/bot/entry';
      export function createBot(host) { beforeBot(host); return afterBot(create(host)); }
    ` }));
    builder.onLoad({ filter: /immersive$/, namespace: 'fixture' }, () => ({ contents: `
      export class ImmersiveCapture { constructor(_, close) { this.close = close; } open() {} }
      export class NoteImmersion { constructor(_, host, close) { this.close = close; } }
    ` }));
  } }]
});
const boot = new Function('module', 'exports', 'require', 'beforeBot', 'afterBot', built.outputFiles[0]!.text);

export async function launch(t: TestContext, before?: (plugin: TangrowPlugin, host: BotHost, app: MockApp) => void, foreign = false) {
  const bundle: { exports?: Bundle } = {};
  const calls: { hosts: (BotHost | null)[]; bots: Bot[] } = { hosts: [], bots: [] };
  boot(bundle, {}, createRequire(import.meta.url), (host: BotHost | null) => {
    calls.hosts.push(host);
    if (!host) return;
    before?.(plugin, host, app);
    const connection = host.connections().find(item => item.id === 'anthropic');
    assert.ok(connection);
    host.saveLocal('tangrow-bot-v1', {
      version: 1, connection: connection.id, model: connection.model, recipient: connection.recipient, folders: ['Work'],
      questions: true, memory: true, memoryGrant: crypto.randomUUID(), log: false,
      briefConsent: 'sample', trialConsent: 'owner-v2:sample', proactive: true
    });
  }, (bot: Bot) => { calls.bots.push(bot); return bot; });
  const mock = bundle.exports!;
  const storage = new Map<string, unknown>();
  const queue = { tail: Promise.resolve() };
  const app = Object.assign(mock.createMockApp(), {
    appId: 'test-vault', [Symbol.for('tangrow.persistence-coordinator')]: queue,
    loadLocalStorage: (key: string) => storage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => { storage.set(key, value); }
  });
  const workspace = Object.assign(app.workspace, { layoutReady: true });
  Object.assign(workspace, { getLeavesOfType: (type: string) => type === 'markdown' ? workspace.rootLeaves : [] });
  const cache: NoteCache = Object.assign(app.metadataCache, { resolved: true });
  const intervals = new Map<number, { ms: number; tick: () => void }>();
  let id = 0;
  const win = Object.assign(new EventTarget(), {
    navigator: { locks: mock.testWebLocks() }, localStorage: mock.memoryStorage(),
    setTimeout: (run: () => void, ms: number) => { if (ms === 50) queueMicrotask(run); return 0; }, clearTimeout() {},
    setInterval: (tick: () => void, ms: number) => { intervals.set(++id, { ms, tick }); return id; },
    clearInterval: (key: number) => { intervals.delete(key); }
  });
  const doc = new EventTarget();
  const globals = { window: win, document: doc, navigator: win.navigator, indexedDB: new IDBFactory(), IDBKeyRange };
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const plugin = new mock.Tangrow(app);
  let unloaded = false;
  const unload = () => { if (!unloaded) { unloaded = true; plugin.onunload(); } };
  t.after(async () => {
    try { unload(); await queue.tail; }
    finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  plugin.agentHostFactory = () => null;
  plugin.providerFactory = () => { throw Error('Unexpected provider'); };
  plugin.savedData = {
    version: 5, onboardingCompleted: true, settings: { language: 'en', autoOpen: false, aiEnabled: true, aiProvider: 'anthropic', aiApiKey: 'fake' },
    engine: { ...emptyRuns(), changeSets: foreign ? [{
      device: 'elsewhere', source: 'bot', proposalId: 'p', record: {
        version: 1, id: 'foreign', taskId: 'distill-cards', taskVersion: 1, state: 'applied', appliedAt: new Date().toISOString(),
        changes: [{ id: 'a', kind: 'add-task', text: 'Task', target: 'A.md', sources: [], reason: '', confidence: 'high' }],
        items: { a: { status: 'done' } }, chain: { 'A.md': 'revision' }, broken: [], sources: {}
      }
    }] : [] }
  };
  await plugin.onload();
  const edit = (file: TFile, text: string) => {
    const view = new mock.MarkdownView();
    view.file = file;
    view.editor.setValue(text);
    workspace.rootLeaves.push({ view });
    return view;
  };
  return { plugin, calls, app, workspace, cache, mock, edit, intervals, win, doc, unload };
}

export async function setup(t: TestContext, before?: Parameters<typeof launch>[1]) {
  const f = await launch(t, before);
  const { hosts: [host], bots: [bot] } = f.calls;
  assert.ok(host && bot);
  return { ...f, host, bot };
}
