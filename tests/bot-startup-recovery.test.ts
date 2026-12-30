import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { revisionOfParts } from '../src/engine/revision';
import { testWebLocks } from './obsidian-mock';
import { emptyRuns, type StoredChangeSet, type StoredRuns } from '../src/engine/runs';

interface Saved { version: number; settings: { language: string; autoOpen: boolean }; onboardingCompleted: boolean; scratch: string; engine: StoredRuns; isolatedHistory?: string }
interface Plugin {
  savedData: Saved | null;
  saveFailures: number;
  bot: { established: boolean } | null;
  engineDevice(): string;
  engine: { load(runs: StoredRuns): void; changeSets(): StoredChangeSet[]; recover(): Promise<unknown[]>; undoable(entry: StoredChangeSet): boolean };
  onload(): Promise<void>;
  saveData(data: unknown): Promise<void>;
  onunload(): void;
  setLanguage(language: string): Promise<void>;
  persist(): Promise<void>;
  persistEngine(target?: 'bot' | 'both'): Promise<void>;
  writes: Promise<void>;
}
interface App { appId?: string; vault: { seedFile(path: string, content: string): { content: string } }; workspace: { emitLayoutReady(): void } }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundled = await build({
  absWorkingDir: root,
  stdin: { contents: "export { default as Plugin } from './src/main'; export * from './tests/obsidian-mock';", resolveDir: root, sourcefile: 'startup-entry.ts', loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  define: { __TANGROW_OWNER_BUILD__: 'true', __TANGROW_SYNTHETIC_VAULT__: 'null' },
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(root, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject = { exports: {} };
new Function('module', 'exports', 'require', bundled.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const { Plugin: TangrowPlugin, createMockApp, notices } = moduleObject.exports as {
  Plugin: new (app: App) => Plugin; createMockApp(): App; notices: string[];
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, String(value)); },
    removeItem: (key: string) => { values.delete(key); }, clear: () => { values.clear(); }
  };
}

const now = Date.now();
const entry = (id: string, device: string, bot = true, state: 'applied' | 'applying' = 'applied'): StoredChangeSet => ({
  ...(bot ? { source: 'bot' as const } : {}), device, proposalId: 'p-' + id,
  record: { version: 1, id, taskId: 'distill-cards', taskVersion: 1, state, appliedAt: new Date(now).toISOString(),
    changes: [{ id, kind: 'add-task', text: 'Added by ' + id, target: 'A.md', sources: [], reason: '', confidence: 'high' }],
    items: { [id]: { status: state === 'applied' ? 'done' : 'pending' } }, chain: { 'A.md': 'revision' }, broken: [], sources: {} }
});

const quiet = (t: TestContext) => { t.mock.method(console, 'error', () => {}); };
const mixed = (...changeSets: StoredChangeSet[]): StoredRuns => ({ ...emptyRuns(), changeSets });
const ids = (runs: Pick<StoredRuns, 'changeSets'>) => (runs.changeSets as StoredChangeSet[]).map(item => item.record.id).sort();

// One device: its plugin data arrives by sync, its local records stay on it.
function device(engine: StoredRuns, name = 'here') {
  const storage = new Map<string, unknown>();
  const app = Object.assign(createMockApp(), {
    appId: 'synthetic-vault', loadLocalStorage: (key: string) => storage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => { storage.set(key, value); }
  });
  const factory = new IDBFactory();
  const values = memoryStorage();
  values.setItem('tangrow:engine-device:v1', name);
  const state: { data: Saved; factory: IDBFactory | undefined } = {
    data: { version: 5, settings: { language: 'en', autoOpen: false }, onboardingCompleted: true, scratch: 'Ordinary draft', engine }, factory
  };
  const window = Object.assign(new EventTarget(), {
    localStorage: values, navigator: { locks: testWebLocks() },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  });
  async function open(run: (plugin: Plugin) => Promise<void>) {
    const globals = { window, indexedDB: state.factory, IDBKeyRange };
    const before = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    const plugin = new TangrowPlugin(app);
    // Plugin data is one file, whichever instance reads or writes it.
    Object.defineProperty(plugin, 'savedData', { get: () => state.data, set: value => { state.data = value; }, configurable: true });
    notices.length = 0;
    try {
      await plugin.onload();
      await run(plugin);
      plugin.onunload();
      await plugin.writes;
    } finally {
      for (const [key, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
  // Killed before the browser wrote localStorage out: strict IndexedDB commits and plugin data are kept,
  // but the device identity made in this session is gone, and nothing is flushed on the way out.
  async function kill(run: (plugin: Plugin) => Promise<void>) {
    let left: Saved | undefined;
    await open(async plugin => { await run(plugin); left = structuredClone(state.data); });
    state.data = left!;
    values.removeItem('tangrow:engine-device:v1');
  }
  return { state, app, open, kill, values, rename: (id: string) => { values.setItem('tangrow:engine-device:v1', id); } };
}

test('records from another device pause only Candy: ordinary features load and the records stay in plugin data', async t => {
  quiet(t);
  const foreign = entry('foreign', 'elsewhere');
  const f = device(mixed(entry('ordinary', 'here', false), foreign));
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /other features|Everything else works|其他功能照常/i);
    assert.deepEqual(plugin.engine.changeSets().map(item => item.record.id), ['ordinary']);
    assert.ok(plugin.engine.undoable(plugin.engine.changeSets()[0]!));
    await plugin.setLanguage('zh-CN');
    assert.equal(f.state.data.settings.language, 'zh-CN');
    assert.equal(f.state.data.scratch, 'Ordinary draft');
    assert.deepEqual(f.state.data.engine.changeSets, [entry('ordinary', 'here', false), foreign]);
  });
  assert.deepEqual(ids(f.state.data.engine), ['foreign', 'ordinary']);
});

test('a verified device starts with Candy and moves its own records out of plugin data', async () => {
  const f = device(mixed(entry('ordinary', 'here', false), entry('own', 'here')));
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(notices, []);
    assert.deepEqual(ids({ changeSets: plugin.engine.changeSets() }), ['ordinary', 'own']);
  });
  assert.deepEqual(ids(f.state.data.engine), ['ordinary']);
});

test('an unverified unfinished Candy change is never run, resumed, undone or saved over', async t => {
  quiet(t);
  const task = (id: string, owner: string, bot: boolean) => {
    const value = entry(id, owner, bot, 'applying');
    value.record.changes = [{ id, kind: 'append-section', target: id + '.md', heading: 'Added', text: 'By ' + id, sources: [], reason: '', confidence: 'high' }];
    value.record.taskId = 'daily-review';
    value.record.chain = { [id + '.md']: revisionOfParts(null, '', 'Untouched') };
    return value;
  };
  // An ordinary change of the same shape does resume, so the untouched notes below mean something.
  // The own Candy record next to a foreign one stays unverified as well.
  const candy = [task('own', 'here', true), task('foreign', 'elsewhere', true)];
  const f = device(mixed(task('ordinary', 'here', false), ...candy));
  const files = ['ordinary', 'own', 'foreign'].map(id => f.app.vault.seedFile(id + '.md', 'Untouched'));
  await f.open(async plugin => {
    await plugin.engine.recover();
    assert.match(files[0]!.content, /## Added/);
    await assert.rejects(plugin.persistEngine('bot'));
    await plugin.persistEngine('both');
  });
  assert.deepEqual(files.slice(1).map(file => file.content), ['Untouched', 'Untouched']);
  assert.deepEqual(f.state.data.engine.changeSets.slice(1), candy);
});

test('every kind of Candy record survives ordinary saves and restarts', async t => {
  quiet(t);
  const engine: StoredRuns = { ...mixed(entry('foreign', 'elsewhere')), legacyBotRecoveryOnly: true,
    proposals: [{ proposal: { source: 'bot', id: 'card', createdAt: new Date(now).toISOString() } }],
    assignmentReceipts: [{ device: 'elsewhere', id: 'receipt', at: now, digest: 'r:' + '0'.repeat(64) }],
    pendingLog: [{ device: 'elsewhere', id: 'foreign', row: { id: 'event', grant: 'token', event: 'added', day: '2026-12-26', path: 'Journal.md', time: '10:00' } }] };
  const f = device(structuredClone(engine));
  for (let i = 0; i < 2; i++) await f.open(plugin => plugin.setLanguage(i ? 'en' : 'zh-CN'));
  const { changeSets, proposals, assignmentReceipts, pendingLog, legacyBotRecoveryOnly } = f.state.data.engine;
  assert.deepEqual({ changeSets, proposals, assignmentReceipts, pendingLog, legacyBotRecoveryOnly }, {
    changeSets: engine.changeSets, proposals: engine.proposals, assignmentReceipts: engine.assignmentReceipts,
    pendingLog: engine.pendingLog, legacyBotRecoveryOnly: true });
});

test('sync is respected while Candy is paused: moved records stay moved and new ones are kept', async t => {
  quiet(t);
  const f = device(mixed(entry('foreign', 'elsewhere')));
  await f.open(async plugin => {
    f.state.data.engine.changeSets = [];
    await plugin.persist();
    assert.deepEqual(ids(f.state.data.engine), []);
    f.state.data.engine.changeSets = [entry('later', 'elsewhere')];
    await plugin.persist();
    assert.deepEqual(ids(f.state.data.engine), ['later']);
    f.state.data.engine.changeSets = [];
  });
  await f.open(async plugin => { assert.ok(plugin.bot); });
});

test('records are kept when plugin data is missing at the moment of a save', async t => {
  quiet(t);
  const f = device(mixed(entry('foreign', 'elsewhere')));
  await f.open(async plugin => {
    f.state.data = null as unknown as Saved;
    await plugin.setLanguage('zh-CN');
    assert.deepEqual(ids(f.state.data.engine), ['foreign']);
  });
});

test('records of another device arriving after migration pause Candy without touching the local copy', async t => {
  quiet(t);
  const f = device(mixed(entry('own', 'here')));
  await f.open(async plugin => { assert.ok(plugin.bot); await plugin.persist(); });
  assert.ok(f.state.data.isolatedHistory);
  f.state.data.engine.changeSets.push(entry('foreign', 'elsewhere'));
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    await plugin.setLanguage('zh-CN');
  });
  assert.deepEqual(ids(f.state.data.engine), ['foreign']);
  // As after a release build, the next verified load may only check unfinished Candy changes, not replay them.
  assert.equal(f.state.data.isolatedHistory, undefined);
  f.state.data.engine.changeSets = [];
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(plugin.engine.changeSets().map(item => item.record.id), ['own']);
  });
});

test('a failed cleanup resumes on the next load even after ordinary work in between', async t => {
  quiet(t);
  const f = device(mixed(entry('ordinary', 'here', false), entry('own', 'here')));
  const mock = t.mock.method(TangrowPlugin.prototype, 'saveData', async () => {
    mock.mock.restore();
    throw new Error('disk');
  });
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    // The durable copy exists already, so ordinary saves may finish the cleanup.
    assert.deepEqual(ids({ changeSets: plugin.engine.changeSets() }), ['ordinary']);
    await plugin.setLanguage('zh-CN');
  });
  assert.equal(f.state.data.settings.language, 'zh-CN');
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(ids({ changeSets: plugin.engine.changeSets() }), ['ordinary', 'own']);
  });
});

test('unavailable local storage pauses Candy for this session only', async t => {
  quiet(t);
  const f = device(mixed(entry('ordinary', 'here', false), entry('own', 'here')));
  const { factory } = f.state;
  f.state.factory = undefined;
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    await plugin.setLanguage('zh-CN');
  });
  assert.deepEqual(ids(f.state.data.engine), ['ordinary', 'own']);
  f.state.factory = factory;
  await f.open(async plugin => { assert.ok(plugin.bot); });
  assert.deepEqual(ids(f.state.data.engine), ['ordinary']);
});

test('a newer history version lets the plugin load and stays untouched through unload', async t => {
  quiet(t);
  const f = device({ ...mixed(entry('own', 'here')), version: 2 as never });
  const before = structuredClone(f.state.data.engine);
  await f.open(async () => { assert.deepEqual(f.state.data.engine, before); });
  assert.deepEqual(f.state.data.engine, before);
});

test('a copy left by a previous device identity never replaces the records in plugin data', async t => {
  quiet(t);
  const proposals = [{ proposal: { source: 'bot', id: 'card', createdAt: new Date(now).toISOString() } }];
  const f = device({ ...emptyRuns(), proposals });
  const original = structuredClone(f.state.data);
  const mock = t.mock.method(TangrowPlugin.prototype, 'saveData', async () => {
    mock.mock.restore();
    throw new Error('disk');
  });
  await f.open(async plugin => { assert.equal(plugin.bot, null); });
  f.state.data = original;
  f.rename('renewed');
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    await plugin.setLanguage('zh-CN');
  });
  assert.deepEqual(f.state.data.engine.proposals, proposals);
});

const identity = 'tangrow:engine-device:v1';
const candyWork = async (plugin: Plugin, device: string, ...records: StoredChangeSet[]) => {
  plugin.engine.load(mixed(...records));
  await plugin.persistEngine('bot');
  assert.ok(records.every(item => item.device === device));
};
// A device that never needed an identity makes one for its first Candy change.
function newDevice(engine: StoredRuns = emptyRuns()) {
  const f = device(engine);
  f.values.removeItem(identity);
  return f;
}

test('Candy still starts and can undo when the app was killed right after its first change', async t => {
  quiet(t);
  const f = newDevice();
  let id = '';
  for (let kills = 0; kills < 2; kills++) {
    await f.kill(async plugin => {
      if (kills) assert.ok(plugin.bot);
      id ||= plugin.engineDevice();
      assert.equal(f.values.getItem(identity), id);
      await candyWork(plugin, id, entry('first', id));
    });
    assert.equal(f.values.getItem(identity), null);
  }
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(notices, []);
    assert.equal(plugin.engineDevice(), id);
    assert.equal(f.values.getItem(identity), id);
    assert.deepEqual(plugin.engine.changeSets().map(item => [item.record.id, plugin.engine.undoable(item)]), [['first', true]]);
  });
});

test('a kill in the middle of the first Candy change only checks it on the next start', async t => {
  quiet(t);
  const f = newDevice();
  const file = f.app.vault.seedFile('A.md', 'Untouched');
  await f.kill(async plugin => {
    const id = plugin.engineDevice();
    const work = entry('first', id, true, 'applying');
    work.record.taskId = 'daily-review';
    work.record.changes = [{ id: 'first', kind: 'append-section', target: 'A.md', heading: 'Added', text: 'By Candy', sources: [], reason: '', confidence: 'high' }];
    work.record.chain = { 'A.md': revisionOfParts(null, '', 'Untouched') };
    await candyWork(plugin, id, work);
  });
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    await plugin.engine.recover();
    assert.equal(plugin.engine.changeSets()[0]?.record.state, 'applied');
  });
  assert.equal(file.content, 'Untouched');
});

test('another vault opened first after the kill does not take a new identity', async t => {
  quiet(t);
  const f = newDevice();
  let id = '';
  await f.kill(async plugin => { id = plugin.engineDevice(); await candyWork(plugin, id, entry('first', id)); });
  const first = f.state.data;
  f.app.appId = 'second-vault';
  f.state.data = { ...structuredClone(first), engine: emptyRuns() };
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.equal(plugin.engineDevice(), id);
    assert.deepEqual(plugin.engine.changeSets(), []);
  });
  f.app.appId = 'synthetic-vault';
  f.state.data = first;
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(plugin.engine.changeSets().map(item => item.record.id), ['first']);
  });
});

test('a lost identity is taken from this vault first and never guessed between other vaults', async t => {
  quiet(t);
  const f = newDevice();
  const engine = f.state.data.engine;
  for (const [vault, id] of [['one', 'device-one'], ['two', 'device-two']] as const) {
    f.app.appId = vault;
    f.state.data = { ...f.state.data, engine: structuredClone(engine), isolatedHistory: undefined };
    f.rename(id);
    await f.kill(async plugin => { assert.ok(plugin.bot); await candyWork(plugin, id, entry(vault, id)); });
  }
  f.app.appId = 'three';
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.equal(f.values.getItem(identity), null);
    assert.doesNotMatch(plugin.engineDevice(), /^device-/);
  });
  f.values.removeItem(identity);
  f.app.appId = 'one';
  await f.open(async plugin => { assert.ok(plugin.bot); assert.equal(plugin.engineDevice(), 'device-one'); });
  f.app.appId = 'two'; // The identity is known again, so a different one still pauses Candy.
  await f.open(async plugin => { assert.equal(plugin.bot, null); assert.equal(notices.length, 1); });
  assert.equal(f.values.getItem(identity), 'device-one');
});

test('a lost identity never makes synced records of another device ours', async t => {
  quiet(t);
  const foreign = entry('foreign', 'elsewhere');
  const f = newDevice(mixed(foreign));
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    assert.notEqual(plugin.engineDevice(), 'elsewhere');
    await plugin.setLanguage('zh-CN');
  });
  assert.deepEqual(f.state.data.engine.changeSets, [foreign]);
  // The same next to records that are ours.
  const g = newDevice();
  let id = '';
  await g.kill(async plugin => { id = plugin.engineDevice(); await candyWork(plugin, id, entry('first', id)); });
  g.state.data.engine.changeSets.push(foreign);
  await g.open(async plugin => { assert.equal(plugin.bot, null); await plugin.setLanguage('zh-CN'); });
  assert.deepEqual(g.state.data.engine.changeSets, [foreign]);
  assert.equal(g.values.getItem(identity), id);
});

test('a cleanup cut short together with the identity is finished on the next start', async t => {
  quiet(t);
  const f = device(mixed(entry('ordinary', 'here', false), entry('own', 'here')));
  const mock = t.mock.method(TangrowPlugin.prototype, 'saveData', async () => { mock.mock.restore(); throw new Error('disk'); });
  const before = structuredClone(f.state.data);
  await f.kill(async plugin => { assert.equal(plugin.bot, null); });
  f.state.data = before; // Killed after the local copy was made and before plugin data was cleaned.
  await f.open(async plugin => {
    assert.ok(plugin.bot);
    assert.deepEqual(ids({ changeSets: plugin.engine.changeSets() }), ['ordinary', 'own']);
  });
  assert.deepEqual(ids(f.state.data.engine), ['ordinary']);
});

test('an empty copy of a third vault does not hide the identity the others recorded', async t => {
  quiet(t);
  const f = newDevice();
  let id = '';
  await f.kill(async plugin => { id = plugin.engineDevice(); await candyWork(plugin, id, entry('first', id)); });
  await new Promise<void>((resolve, reject) => {
    const request = f.state.factory!.open('tangrow:history:v1:empty', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore('local'); };
    request.onsuccess = () => { request.result.close(); resolve(); };
    request.onerror = () => reject(request.error);
  });
  f.app.appId = 'second-vault';
  await f.open(async plugin => { assert.equal(plugin.engineDevice(), id); });
});

test('an identity another window makes meanwhile is not replaced', async t => {
  quiet(t);
  const f = newDevice();
  await f.kill(async plugin => { const id = plugin.engineDevice(); await candyWork(plugin, id, entry('first', id)); });
  const { databases } = IDBFactory.prototype;
  let renamed = false;
  t.mock.method(f.state.factory!, 'databases', async () => {
    if (!renamed) { renamed = true; f.rename('meanwhile'); }
    return databases.call(f.state.factory);
  });
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    assert.equal(plugin.engineDevice(), 'meanwhile');
  });
});

test('a device that knows its identity opens only its own history', async t => {
  const f = device(mixed(entry('own', 'here')));
  await f.open(async plugin => { assert.ok(plugin.bot); });
  f.app.appId = 'second-vault';
  f.state.data = { ...f.state.data, engine: mixed(entry('other', 'here')), isolatedHistory: undefined };
  const opened = t.mock.method(f.state.factory!, 'open');
  await f.open(async plugin => { assert.ok(plugin.bot); });
  const names = opened.mock.calls.map(call => call.arguments[0]).filter(name => name.startsWith('tangrow:history:'));
  assert.equal(new Set(names).size, 1);
});

for (const broken of ['getItem', 'setItem'] as const) test('Candy stays paused while the identity cannot be kept: ' + broken, async t => {
  quiet(t);
  const f = newDevice();
  await f.kill(async plugin => { const id = plugin.engineDevice(); await candyWork(plugin, id, entry('first', id)); });
  const mock = t.mock.method(f.values, broken, () => { throw new Error('blocked'); });
  await f.open(async plugin => {
    assert.equal(plugin.bot, null);
    assert.equal(plugin.engineDevice(), 'local');
  });
  mock.mock.restore();
  await f.open(async plugin => { assert.ok(plugin.bot); });
});
