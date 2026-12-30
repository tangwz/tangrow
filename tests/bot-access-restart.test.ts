import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { accessRecord, settleAccess, type createBot } from '../src/bot/entry';
import type { BotHost, Connection } from '../src/bot/host';
import { changeSchedule, schedule } from '../src/bot/scheduler';
import { BotPanel } from '../src/bot/view/panel';
import { clear, save, saveLookup, type Authorization } from '../src/bot/store';
import type TangrowPlugin from '../src/main';
import { emptyRuns } from '../src/engine/runs';
import { ViewElement } from './fixtures/bot-view';

// Changing what Candy may do has to survive a kill, although the browser writes localStorage out seconds later.
const root = fileURLToPath(new URL('../', import.meta.url));
type Bundle = typeof import('./obsidian-mock') & { Tangrow: new (app: unknown) => TangrowPlugin & { savedData: unknown } };
const built = await build({
  stdin: { contents: "export { default as Tangrow } from './src/main'; export * from './tests/obsidian-mock';", resolveDir: root },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  define: { __TANGROW_OWNER_BUILD__: 'true', __TANGROW_SYNTHETIC_VAULT__: 'null' },
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(root, 'tests/obsidian-mock.ts') }));
  } }]
});
const module = { exports: {} as Bundle };
new Function('module', 'exports', 'require', built.outputFiles[0]!.text)(module, module.exports, createRequire(import.meta.url));
const mock = module.exports;

const GRANT = 'tangrow-bot-v1', SCHEDULE = 'tangrow-bot-schedule-v1';
type Bot = NonNullable<ReturnType<typeof createBot>>;
interface Run { plugin: TangrowPlugin; bot: Bot; host: BotHost }

function device(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  let live = new Map<string, string>();
  const app = Object.assign(mock.createMockApp(), {
    appId: 'access-vault',
    loadLocalStorage: (key: string) => { const value = live.get(key); return value === undefined ? null : JSON.parse(value); },
    saveLocalStorage: (key: string, value: unknown) => { if (value == null) live.delete(key); else live.set(key, JSON.stringify(value)); }
  });
  const values = mock.memoryStorage();
  const state = { factory: new IDBFactory() as IDBFactory | undefined, data: { version: 5, onboardingCompleted: true,
    settings: { language: 'en', autoOpen: false, aiEnabled: true, aiProvider: 'anthropic', aiApiKey: 'fake' }, engine: emptyRuns() } as unknown };
  async function open(run: (r: Run) => Promise<void> | void) {
    const window = Object.assign(new EventTarget(), { localStorage: values, navigator: { locks: mock.testWebLocks() },
      setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} });
    const globals = { window, indexedDB: state.factory, IDBKeyRange };
    const before = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    const plugin = new mock.Tangrow(app);
    plugin.agentHostFactory = () => null;
    plugin.providerFactory = () => { throw Error('Unexpected request'); };
    Object.defineProperty(plugin, 'savedData', { get: () => state.data, set: value => { state.data = value; }, configurable: true });
    mock.notices.length = 0;
    try {
      await plugin.onload();
      const { bot } = plugin as unknown as { bot: Bot };
      await run({ plugin, bot, host: bot && (bot.briefs as unknown as { host: BotHost }).host });
      plugin.onunload();
      await (plugin as unknown as { writes: Promise<void> }).writes;
    } finally {
      for (const [key, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
  return {
    state, app, open,
    get: (key: string) => app.loadLocalStorage(key) as Record<string, unknown> | null, set: app.saveLocalStorage,
    /** What the browser has written out so far. */
    written: () => new Map(live),
    /** The app is killed: only what was written out is left of localStorage. */
    kill: (written: Map<string, string>) => { live = new Map(written); },
    /** Candy is set up and that has long been written out. */
    async approved(extra: Record<string, unknown> = {}) {
      await open(({ host }) => {
        const connection = host.connections().find(item => item.id === 'anthropic')!;
        host.saveLocal(GRANT, { version: 1, connection: connection.id, model: connection.model, recipient: connection.recipient,
          folders: ['Work', 'Home'], questions: true, memory: false, log: false, briefConsent: 'first', trialConsent: 'owner-v2:first',
          automaticBrief: true, proactive: true, ...extra });
      });
      await open(({ bot }) => { assert.ok(bot.established && bot.authorized() && bot.briefs.active); });
      return new Map(live);
    }
  };
}
/** The commit is not awaited by the interface. It takes milliseconds, the browser seconds. */
const settled = ({ host }: Run) => (host as { accessRecord?: { kept(): Promise<void> } }).accessRecord?.kept();

test('Candy stays removed when the app is killed right after the removal', async t => {
  const f = device(t);
  const written = await f.approved();
  await f.open(async run => { await run.bot.remove(); assert.equal(run.bot.established, false); });
  f.kill(written);
  assert.ok(f.get(GRANT));
  for (let i = 0; i < 2; i++) await f.open(({ bot }) => {
    assert.equal(bot.established, false);
    assert.equal(bot.authorized(), false);
    assert.equal(bot.removal, null);
    assert.equal(f.get(GRANT), null);
  });
});

test('Candy stays paused when the app is killed right after pausing', async t => {
  const f = device(t);
  const written = await f.approved();
  assert.equal(written.has(SCHEDULE), false); // Never changed: the defaults are on.
  await f.open(async run => { run.bot.briefs.setActive(false); assert.equal(run.bot.briefs.active, false); await settled(run); });
  f.kill(written);
  for (let i = 0; i < 2; i++) await f.open(({ bot }) => { assert.ok(bot.established); assert.equal(bot.briefs.active, false); });
});

test('a removal cut short is offered again, and its records stay out of reach', async t => {
  const f = device(t);
  const written = await f.approved();
  await f.open(async ({ bot }) => {
    const { deleteDatabase } = f.state.factory!;
    t.mock.method(f.state.factory!, 'deleteDatabase', (name: string) => {
      if (name.startsWith('tangrow:bot:')) throw new Error('killed');
      return deleteDatabase.call(f.state.factory, name);
    }, { times: 1 });
    await assert.rejects(bot.remove());
  });
  f.kill(written);
  await f.open(async ({ bot }) => {
    assert.equal(bot.established, false);
    assert.equal(bot.removal, 'retry');
    await bot.remove();
    assert.equal(bot.removal, null);
  });
  await f.open(({ bot }) => { assert.equal(bot.removal, null); assert.equal(bot.established, false); });
});

test('resuming after a pause is not undone by the older record', async t => {
  const f = device(t);
  const written = await f.approved();
  let paused = written;
  await f.open(async run => {
    run.bot.briefs.setActive(false);
    paused = f.written();
    run.bot.briefs.setActive(true);
    await settled(run);
  });
  f.kill(written); // Neither change was written out.
  await f.open(({ bot }) => { assert.equal(bot.briefs.active, true); });
  f.kill(paused); // Only the pause was: the user can resume again, nothing starts on its own.
  await f.open(async run => {
    assert.equal(run.bot.briefs.active, false);
    run.bot.briefs.setActive(true);
    await settled(run);
  });
  await f.open(({ bot }) => { assert.equal(bot.briefs.active, true); });
});

test('a permission given again after a removal holds, and is never made up from the record', async t => {
  const f = device(t);
  const written = await f.approved();
  await f.open(({ bot }) => bot.remove());
  const removed = f.written();
  await f.approved({ briefConsent: 'second', trialConsent: 'owner-v2:second', folders: ['Work'] });
  await f.open(({ bot }) => { assert.deepEqual(bot.grants?.folders, ['Work']); });
  f.kill(removed);
  await f.open(({ bot }) => { assert.equal(bot.established, false); });
  f.kill(written);
  await f.open(({ bot }) => { assert.equal(bot.established, false); });
});

for (const cause of ['damaged', 'newer'] as const) test('Candy neither reads nor asks while the record cannot be read: ' + cause, async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  const { factory } = f.state;
  const name = (await factory!.databases()).find(db => db.name!.startsWith('tangrow:bot-access:'))!.name!;
  const before = f.written();
  await new Promise<void>((resolve, reject) => {
    const request = factory!.open(name, cause === 'newer' ? 2 : 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('local', 'readwrite');
      if (cause === 'damaged') tx.objectStore('local').put({ gone: 'x' }, GRANT);
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  });
  await f.open(async ({ plugin, bot }) => {
    if (cause === 'newer') assert.equal(bot, null);
    else assert.ok(!bot.established && !bot.authorized() && !bot.briefs.approved && !bot.taskAccess()); // Only there to be removed.
    assert.equal(mock.notices.length, 1);
    await plugin.setLanguage('zh-CN'); // Everything else works.
  });
  assert.deepEqual(f.written(), before); // The permission itself is kept.
  // With nothing approved there is nothing to protect, and setting Candy up stays possible.
  f.set(GRANT, null);
  await f.open(({ bot }) => { assert.ok(bot); assert.equal(bot.established, false); });
});

test('without a database Candy uses no stored permission, and has it back next time', async t => {
  const f = device(t);
  await f.approved();
  const before = f.written();
  const { factory } = f.state;
  f.state.factory = undefined;
  await f.open(({ bot }) => {
    assert.equal(bot.established, false);
    assert.equal(bot.authorized(), false);
    assert.equal(bot.briefs.approved, false);
  });
  assert.deepEqual(f.written(), before);
  f.state.factory = factory;
  await f.open(({ bot }) => { assert.ok(bot.authorized()); });
});

test('automatic work an old approval never covered stays off after a kill', async t => {
  const f = device(t);
  await f.approved();
  f.set(GRANT, { ...f.get(GRANT), trialConsent: 'owner-v1:first' });
  const written = f.written();
  await f.open(async run => { assert.equal(f.get(GRANT)?.automaticBrief, undefined); await settled(run); });
  // Removed later, with even the correction above not written out yet.
  await f.open(({ bot }) => bot.remove());
  f.kill(written);
  await f.open(({ bot }) => { assert.equal(bot.established, false); });
});

test('an existing installation keeps its permission, and gets no record before its first change', async t => {
  const f = device(t);
  await f.approved({ folders: ['Work'] });
  f.set(SCHEDULE, { active: false, brief: true, time: '09:00', weekends: true, limit: 20 });
  const before = f.written();
  await f.open(({ bot }) => { assert.ok(bot.authorized()); assert.equal(bot.briefs.active, false); });
  assert.deepEqual(f.written(), before);
  // The setup above writes the first permission through the host, not through Candy, so nothing is recorded yet.
  assert.deepEqual((await f.state.factory!.databases()).filter(db => db.name!.includes('access')), []);
});

/** Replaces a row with something no release has written. */
async function damage(factory: IDBFactory, key = GRANT, row: unknown = { gone: 'x' }) {
  const { name } = (await factory.databases()).find(db => db.name!.startsWith('tangrow:bot-access:'))!;
  await new Promise<void>((resolve, reject) => {
    const request = factory.open(name!, 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('local', 'readwrite');
      tx.objectStore('local').put(row, key);
      tx.oncomplete = () => { db.close(); resolve(); };
    };
  });
}

for (const key of [GRANT, SCHEDULE]) test('Candy can be removed and set up again although its record is damaged: ' + key, async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  await damage(f.state.factory!, key);
  const written = f.written();
  await f.open(async ({ bot, host }) => {
    assert.equal(bot.held, true);
    const index = t.mock.method(host, 'index');
    assert.equal((await bot.review()).loading, true); // Not a way around the pause.
    assert.equal(index.mock.callCount(), 0);
    bot.start();
    assert.equal(bot.briefs.started, false);
    assert.deepEqual(f.written(), written);
    await bot.remove();
    assert.equal(bot.held, false);
    assert.equal(bot.removal, null);
    assert.equal(bot.established, false);
    assert.equal(bot.briefs.started, true); // Setting it up again needs no restart.
    assert.deepEqual((await f.state.factory!.databases()).filter(db => db.name!.startsWith('tangrow:bot:')), []);
  });
  assert.equal(f.get(GRANT), null);
  assert.equal(f.get(SCHEDULE), null);
  f.kill(written); // The old permission does not come back either.
  await f.open(({ bot }) => { assert.equal(bot.established, false); assert.equal(bot.held, false); });
  await f.approved({ briefConsent: 'second', trialConsent: 'owner-v2:second', folders: ['Work'] });
  await f.open(({ bot }) => { assert.deepEqual(bot.grants?.folders, ['Work']); });
});

test('a held Candy says why and is removed from its settings, with nothing else to press', async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  await damage(f.state.factory!);
  await f.open(async ({ bot }) => {
    const root: ViewElement = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null }, contains: () => false, removeClass() {},
      querySelector: (selector: string) => root.querySelectorAll(selector)[0] ?? null });
    const ui = { language: () => 'en', subscribe: () => () => {}, observeStatusBar: () => undefined, setIcon() {}, openSettings() {},
      chat: (_: unknown, actions: { sessions(box: ViewElement): void }) => ({ mount(body: ViewElement) { body.createEl('p', { text: 'Ordinary chat' }); actions.sessions(body); }, destroy() {}, refresh() {}, showConversations() {} }) };
    const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
      ui as unknown as ConstructorParameters<typeof BotPanel>[1], bot, new EventTarget());
    const label = (el: ViewElement) => el.attributes['aria-label'] ?? el.textContent;
    const buttons = () => root.querySelectorAll('button').filter(el => !(el as { hidden?: boolean }).hidden).map(label);
    const press = async (name: string) => {
      const found = root.querySelectorAll('button').filter(el => label(el) === name);
      assert.ok(found.length, name + ' in ' + buttons());
      found.at(-1)!.click();
      for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 1));
    };
    panel.mount();
    assert.match(root.text, /Bot is paused/);
    assert.match(root.text, /Ordinary chat/);
    assert.deepEqual(buttons(), ['Conversations', 'Bot settings']); // Neither set up again nor used.
    await press('Bot settings');
    assert.match(root.text, /Bot is paused/);
    assert.deepEqual(buttons(), ['Back', 'Close', 'Remove Bot']);
    await press('Remove Bot');
    await press('Cancel');
    assert.equal(bot.held, true);
    await press('Remove Bot');
    await press('Remove Bot');
    assert.equal(f.get(GRANT), null);
    assert.doesNotMatch(root.text, /Bot is paused/);
    assert.ok(buttons().includes('Set up Bot'));
    panel.destroy();
  });
});

test('a removal of a held Candy that failed can be retried in the same session', async t => {
  const f = device(t);
  let cut = new Map<string, string>();
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  await damage(f.state.factory!);
  const written = f.written();
  await f.open(async ({ bot }) => {
    const { deleteDatabase } = f.state.factory!;
    t.mock.method(f.state.factory!, 'deleteDatabase', (name: string) => {
      if (name.startsWith('tangrow:bot:')) throw new Error('killed');
      return deleteDatabase.call(f.state.factory, name);
    }, { times: 1 });
    bot.start();
    await assert.rejects(bot.remove(), /killed/);
    assert.equal(bot.removal, 'retry');
    assert.equal(bot.briefs.started, false);
    cut = f.written();
    await bot.remove(); // Retried without a restart.
    assert.equal(bot.removal, null);
    assert.equal(bot.briefs.started, true);
  });
  for (const state of [written, cut]) {
    f.kill(state);
    await f.open(({ bot }) => { assert.equal(bot.established, false); assert.equal(bot.held, false); });
  }
});

test('a removal of a held Candy that is cut short is offered again', async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  await damage(f.state.factory!);
  const written = f.written();
  await f.open(async ({ bot }) => {
    const { deleteDatabase } = f.state.factory!;
    t.mock.method(f.state.factory!, 'deleteDatabase', (name: string) => {
      if (name.startsWith('tangrow:bot:')) throw new Error('killed');
      return deleteDatabase.call(f.state.factory, name);
    }, { times: 1 });
    await assert.rejects(bot.remove(), /killed/);
  });
  f.kill(written);
  await f.open(async ({ bot }) => {
    assert.equal(bot.removal, 'retry');
    await bot.remove();
    assert.equal(bot.removal, null);
  });
});

test('retrying a removal also replaces a damaged record, so the next setup is not paused by it', async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  for (const key of [GRANT, SCHEDULE]) await damage(f.state.factory!, key);
  f.set(GRANT, { version: 1, removing: true });
  await f.open(async ({ bot }) => {
    assert.equal(bot.held, false);
    assert.equal(bot.removal, 'retry');
    await bot.remove();
  });
  await f.approved({ briefConsent: 'second', trialConsent: 'owner-v2:second' });
});

test('a held Candy keeps its undo history out of use but intact, until it is removed', async t => {
  const f = device(t);
  await f.approved();
  await f.open(async run => { run.bot.briefs.configure({ brief: false }); await settled(run); });
  let deviceId = '';
  const change = (id: string, bot: boolean) => ({ ...(bot ? { source: 'bot' } : {}), device: deviceId, proposalId: 'p-' + id,
    record: { version: 1, id, taskId: 'distill-cards', taskVersion: 1, state: 'applied', appliedAt: new Date().toISOString(),
      changes: [{ id, kind: 'add-task', text: 'Test', target: 'A.md', sources: [], reason: '', confidence: 'high' }],
      items: { [id]: { status: 'done' } }, chain: { 'A.md': 'revision' }, broken: [], sources: {} } });
  await f.open(({ plugin }) => { deviceId = (plugin as unknown as { engineDevice(): string }).engineDevice(); });
  Object.assign(f.state.data as object, { engine: { ...emptyRuns(), changeSets: [change('ordinary', false), change('private', true)] } });
  await f.open(() => {}); // Moved to this device's own history.
  const history = async () => {
    const { name } = (await f.state.factory!.databases()).find(db => db.name!.startsWith('tangrow:history:'))!;
    const db = await new Promise<IDBDatabase>(resolve => { const r = f.state.factory!.open(name!); r.onsuccess = () => resolve(r.result); });
    const value = await new Promise<{ history: { changeSets: { record: { id: string } }[] } }>(resolve => {
      const r = db.transaction('local').objectStore('local').get('current'); r.onsuccess = () => resolve(r.result); });
    db.close();
    return value.history;
  };
  const kept = await history();
  assert.deepEqual(kept.changeSets.map(entry => entry.record.id), ['private']);
  await damage(f.state.factory!);
  const written = f.written();
  for (let i = 0; i < 2; i++) await f.open(async ({ plugin, bot }) => {
    assert.equal(bot.held, true);
    await plugin.setLanguage(i ? 'en' : 'zh-CN'); // An ordinary save.
  });
  assert.deepEqual(await history(), kept);
  assert.deepEqual(f.written(), written);
  await f.open(({ bot }) => bot.remove());
  assert.deepEqual((await history()).changeSets, []);
  assert.deepEqual((f.state.data as { engine: { changeSets: { record: { id: string } }[] } }).engine.changeSets.map(entry => entry.record.id), ['ordinary']);
});

// The rest of the rules do not need the plugin.
const vault = 'one';
function rules(factory = new IDBFactory()) {
  let live = new Map<string, string>();
  const app = { loadLocalStorage: (key: string): unknown => JSON.parse(live.get(key) ?? 'null'),
    saveLocalStorage: (key: string, value: unknown) => { if (value == null) live.delete(key); else live.set(key, JSON.stringify(value)); } };
  const state: { factory: IDBFactory | undefined } = { factory };
  const window = () => ({ loadLocal: app.loadLocalStorage, saveLocal: app.saveLocalStorage, vaultId: () => vault, databases: () => state.factory,
    today: () => '2026-12-30', accessRecord: accessRecord(() => state.factory, () => vault) }) as unknown as BotHost;
  return { app, state, window, written: () => new Map(live), kill: (at: Map<string, string>) => { live = new Map(at); },
    settle: () => settleAccess(app, state.factory, vault), grant: () => app.loadLocalStorage(GRANT) as Authorization | null };
}
const connection = { id: 'c', recipient: 'r', model: 'm' } as Connection;
const review = (host: BotHost, folders: string[]) => save(host, connection, { connection: 'c', folders, memory: false, log: false }, true);

test('a narrower choice survives a kill at any earlier state the browser had written out', async () => {
  const f = rules(), host = f.window();
  const states = [];
  for (const folders of [['A', 'B'], ['A', 'B', 'C'], ['A']]) { review(host, folders); states.push(f.written()); }
  const last = f.grant();
  await host.accessRecord!.kept();
  for (const state of states) {
    f.kill(state);
    await f.settle();
    assert.deepEqual(f.grant(), last);
  }
  assert.deepEqual(last?.folders, ['A']);
});

test('an added folder alone is not kept over an older state, and taking it back is', async () => {
  const f = rules(), host = f.window();
  const first = review(host, ['A']);
  const before = f.written();
  const more = saveLookup(host, first, ['B'], 'change');
  const added = f.written();
  await host.accessRecord!.kept();
  f.kill(before);
  await f.settle();
  assert.deepEqual(f.grant(), first); // Fewer folders than chosen, never more.
  f.kill(added);
  const undone = saveLookup(host, more, []);
  assert.deepEqual(undone, first); // Byte for byte the state from before, so it must not count as outdated.
  await host.accessRecord!.kept();
  await f.settle();
  assert.deepEqual(f.grant(), first);
  f.kill(added);
  await f.settle();
  assert.deepEqual(f.grant(), first);
  // Added once more: the state in between is valid again, so it is not replaced by the wider one either.
  saveLookup(host, first, ['C'], 'again');
  await host.accessRecord!.kept();
  f.kill(before);
  await f.settle();
  assert.deepEqual(f.grant(), first);
});

test('settings an older release saved meanwhile stand', async () => {
  const f = rules(), host = f.window();
  review(host, ['A', 'B']);
  review(host, ['A']);
  await host.accessRecord!.kept();
  const other = { ...f.grant()!, briefConsent: 'older-release', folders: ['Z'] };
  f.app.saveLocalStorage(GRANT, other);
  await f.settle();
  assert.deepEqual(f.grant(), other);
  for (const strict of [null, { version: 1, removing: true }]) {
    f.app.saveLocalStorage(GRANT, strict);
    await f.settle();
    assert.deepEqual(f.app.loadLocalStorage(GRANT), strict);
  }
});

test('turning any background work off is kept, a new time alone is not', async () => {
  for (const [off, start] of [['active', {}], ['brief', {}], ['questions', { questions: true }]] as const) {
    const f = rules(), host = f.window();
    changeSchedule(host, { limit: 60, ...start });
    const before = f.written();
    changeSchedule(host, { time: '10:00' });
    await host.accessRecord!.kept();
    f.kill(before);
    await f.settle();
    assert.equal(schedule(host).time, '08:30');
    changeSchedule(host, { [off]: false });
    await host.accessRecord!.kept();
    f.kill(before);
    await f.settle();
    assert.equal(schedule(host)[off], false);
  }
});

test('a pause outlives a kill at any state before it, also one with only another time', async () => {
  const f = rules(), host = f.window(), states = [];
  for (const patch of [{ limit: 60 }, { time: '10:00' }, { time: '11:00' }, { active: false }] as const) {
    states.push(f.written());
    changeSchedule(host, patch);
    await host.accessRecord!.kept();
  }
  const paused = schedule(host);
  for (const state of states) {
    f.kill(state);
    await f.settle();
    assert.deepEqual(schedule(host), paused);
  }
  // Resumed, then only the time changes: the pause itself is not what a kill brings back.
  changeSchedule(host, { active: true });
  const resumed = f.written();
  changeSchedule(host, { time: '12:00' });
  changeSchedule(host, { time: '11:00' });
  await host.accessRecord!.kept();
  f.kill(resumed);
  await f.settle();
  assert.equal(schedule(host).active, true);
});

test('changing a limit back and forth never makes the current state outdated', async () => {
  const f = rules(), host = f.window();
  changeSchedule(host, { limit: 60 });
  changeSchedule(host, { active: false });
  for (const limit of [20, 60, 20, 60] as const) changeSchedule(host, { limit });
  changeSchedule(host, { active: true });
  changeSchedule(host, { active: true }); // Nothing changes.
  await host.accessRecord!.kept();
  const now = f.written();
  await f.settle();
  assert.deepEqual(f.written(), now);
});

test('changes made while another is being recorded are recorded too', async t => {
  const f = rules(), host = f.window();
  review(host, ['A', 'B', 'C']);
  await host.accessRecord!.kept();
  const before = f.written();
  const { open } = f.state.factory!;
  let more = () => { more = () => {}; review(host, ['A']); };
  t.mock.method(f.state.factory!, 'open', (...args: Parameters<typeof open>) => { more(); return open.apply(f.state.factory, args); });
  review(host, ['A', 'B']);
  await host.accessRecord!.kept();
  f.kill(before);
  await f.settle();
  assert.deepEqual(f.grant()?.folders, ['A']);
});

test('a removal deletes nothing before it is recorded', async t => {
  t.mock.method(console, 'error', () => {});
  const f = rules(), host = f.window();
  review(host, ['A']);
  await host.accessRecord!.kept();
  const { open } = f.state.factory!;
  const deleted = t.mock.method(f.state.factory!, 'deleteDatabase');
  const broken = t.mock.method(f.state.factory!, 'open', () => { throw new Error('disk'); });
  await assert.rejects(clear(host, () => {}), /disk/);
  assert.equal(deleted.mock.callCount(), 0);
  assert.deepEqual(f.app.loadLocalStorage(GRANT), { version: 1, removing: true });
  broken.mock.restore();
  assert.equal(f.state.factory!.open, open);
  await clear(host, () => {});
  assert.equal(f.grant(), null);
});

test('a device that cannot list its databases still settles', async () => {
  const f = rules(), host = f.window();
  review(host, ['A', 'B']);
  const before = f.written();
  review(host, ['A']);
  await host.accessRecord!.kept();
  Object.defineProperty(f.state.factory!, 'databases', { value: undefined });
  f.kill(before);
  await f.settle();
  assert.deepEqual(f.grant()?.folders, ['A']);
});

test('two windows add to one record', async () => {
  const f = rules(), one = f.window(), two = f.window();
  review(one, ['A', 'B']);
  const before = f.written();
  changeSchedule(two, { active: false });
  review(one, ['A']);
  const middle = f.written();
  review(two, ['B']);
  await Promise.all([one, two].map(host => host.accessRecord!.kept()));
  for (const state of [before, middle]) {
    f.kill(state);
    await f.settle();
    assert.deepEqual(f.grant()?.folders, ['B']);
    assert.equal(schedule(one).active, false);
  }
});

test('a change that could not be recorded takes effect, and is recorded with the next one', async t => {
  t.mock.method(console, 'error', () => {});
  const f = rules(), host = f.window();
  review(host, ['A', 'B']);
  await host.accessRecord!.kept();
  const before = f.written();
  const { factory } = f.state;
  f.state.factory = undefined;
  review(host, ['A']);
  assert.deepEqual(f.grant()?.folders, ['A']);
  await assert.rejects(host.accessRecord!.kept());
  f.state.factory = factory;
  changeSchedule(host, { active: false });
  await host.accessRecord!.kept();
  f.kill(before);
  await f.settle();
  assert.deepEqual(f.grant()?.folders, ['A']);
});

test('after a removal the record holds digests only', async () => {
  const f = rules(), host = f.window();
  review(host, ['Private folder']);
  const before = f.written();
  changeSchedule(host, { active: false });
  await clear(host, () => assert.fail());
  assert.equal(f.written().size, 0);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = f.state.factory!.open('tangrow:bot-access:v1:' + vault);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rows = await new Promise<{ gone: string[]; past: string[]; now: unknown }[]>(resolve => {
    const request = db.transaction('local').objectStore('local').getAll();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  assert.equal(rows.length, 2);
  for (const { now, gone, past, ...rest } of rows) {
    assert.equal(now, null);
    assert.deepEqual(rest, {});
    for (const item of [...gone, ...past]) assert.match(item, /^r:[\da-f]{64}$/);
  }
  f.kill(before);
  await f.settle();
  assert.equal(f.grant(), null);
});

for (const row of [{ gone: 'x' }, { gone: [], past: 1 }, 'text', null, { gone: [7], past: [] }]) {
  test('a removal replaces a damaged row, no other change does: ' + JSON.stringify(row), async t => {
    t.mock.method(console, 'error', () => {});
    const f = rules(), host = f.window();
    review(host, ['A', 'B']);
    const first = f.written();
    review(host, ['A']);
    await host.accessRecord!.kept();
    const second = f.written();
    await damage(f.state.factory!, GRANT, row);
    assert.equal(await f.settle(), true);
    changeSchedule(host, { active: false });
    review(host, ['B']);
    await assert.rejects(host.accessRecord!.kept());
    assert.equal(await f.settle(), true);
    const third = f.written();
    await clear(host, () => assert.fail());
    for (const state of [first, second, third]) {
      f.kill(state);
      assert.equal(await f.settle(), false);
      assert.equal(f.grant(), null);
    }
    review(host, ['C']);
    await host.accessRecord!.kept();
    assert.equal(await f.settle(), false);
    assert.deepEqual(f.grant()?.folders, ['C']);
  });
}

test('what a damaged row still says stays outdated after a removal', async () => {
  const f = rules();
  const before = f.window();
  review(before, ['A', 'B']);
  const wide = f.written();
  review(before, ['A']);
  await before.accessRecord!.kept();
  const factory = f.state.factory!;
  const db = await new Promise<IDBDatabase>(resolve => { const r = factory.open('tangrow:bot-access:v1:' + vault); r.onsuccess = () => resolve(r.result); });
  const row = await new Promise<{ gone: string[] }>(resolve => { const r = db.transaction('local').objectStore('local').get(GRANT); r.onsuccess = () => resolve(r.result); });
  db.close();
  await damage(factory, GRANT, { gone: [...row.gone, 5] });
  await clear(f.window(), () => assert.fail()); // Another session: it has not seen the wider state itself.
  f.kill(wide);
  assert.equal(await f.settle(), false);
  assert.equal(f.grant(), null);
});

test('a removal still stops when the damaged row cannot be replaced', async t => {
  t.mock.method(console, 'error', () => {});
  const f = rules(), host = f.window();
  review(host, ['A']);
  await host.accessRecord!.kept();
  await damage(f.state.factory!);
  const deleted = t.mock.method(f.state.factory!, 'deleteDatabase');
  const newer = await new Promise<IDBDatabase>(resolve => { const r = f.state.factory!.open('tangrow:bot-access:v1:' + vault, 2); r.onsuccess = () => resolve(r.result); });
  newer.close();
  await assert.rejects(clear(host, () => {}));
  assert.equal(deleted.mock.callCount(), 0);
  assert.deepEqual(f.app.loadLocalStorage(GRANT), { version: 1, removing: true });
});
