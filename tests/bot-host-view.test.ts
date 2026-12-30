import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from './bot-host-fixture';

type Calls = unknown[][];
/** Replace a plugin or workspace method and keep what each call passed. */
function record(target: object, name: string, calls: Calls, result?: unknown) {
  Object.assign(target, { [name]: (...args: unknown[]) => { calls.push([name, ...args]); return result; } });
}

test('the view opens notes, quotes, settings and the sidebar through the plugin', async t => {
  const { host, plugin } = await setup(t);
  const ui = host.ui!, calls: Calls = [];
  for (const name of ['openNote', 'revealChatQuote', 'action', 'openSidebar']) record(plugin, name, calls, Promise.resolve());
  await ui.revealSource('Work/Plan.md');
  await ui.revealSource('Work/Plan.md', '', 4);
  await ui.revealSource('Work/Plan.md', 'the quote', 4);
  await ui.revealSource('Work/Plan.md', 'the quote');
  await ui.openSettings();
  await ui.back();
  assert.deepEqual(calls, [
    ['openNote', 'Work/Plan.md'], ['openNote', 'Work/Plan.md'],
    ['revealChatQuote', 'Work/Plan.md', 'the quote', null, 4], ['revealChatQuote', 'Work/Plan.md', 'the quote', null, undefined],
    ['action', 'settings'], ['openSidebar', { reveal: true }]
  ]);
  Object.assign(plugin, { openNote: async () => { throw new Error('gone'); }, revealChatQuote: async () => { throw new Error('moved'); } });
  await assert.rejects(ui.revealSource('Work/Plan.md'), /gone/);
  await assert.rejects(ui.revealSource('Work/Plan.md', 'the quote'), /moved/);
});

test('the view finds, creates and shows its tab in the current workspace', async t => {
  const { host, plugin, app } = await setup(t);
  const ui = host.ui!, calls: Calls = [], leaf = { detach() {} } as unknown as Parameters<typeof ui.reveal>[0];
  record(app.workspace, 'getLeavesOfType', calls, [leaf]);
  record(app.workspace, 'ensureSideLeaf', calls, Promise.resolve(leaf));
  record(app.workspace, 'revealLeaf', calls, Promise.resolve());
  record(plugin, 'registerView', calls);
  const make = () => assert.fail('only Obsidian makes the view');
  assert.deepEqual(ui.leaves('tangrow-bot'), [leaf]);
  assert.equal(await ui.createLeaf('tangrow-bot'), leaf);
  await ui.reveal(leaf);
  ui.registerView('tangrow-bot', make);
  assert.deepEqual(calls.slice(0, 3), [['getLeavesOfType', 'tangrow-bot'],
    ['ensureSideLeaf', 'tangrow-bot', 'right', { active: true, reveal: false }], ['revealLeaf', leaf]]);
  assert.equal(calls[2]![1], leaf);
  assert.deepEqual(calls[3]!.slice(0, 2), ['registerView', 'tangrow-bot']);
});

test('language, change notices and the task list stay live and shared', async t => {
  const { host, plugin } = await setup(t);
  const ui = host.ui!;
  let seen = 0;
  const stop = ui.subscribe(() => { seen++; });
  ui.refresh!();
  assert.equal(seen, 1);
  stop();
  ui.refresh!();
  assert.equal(seen, 1);
  assert.equal(ui.language(), 'en');
  plugin.settings.language = 'zh-CN';
  assert.equal(ui.language(), 'zh-CN');
  // The core uses the same objects without going through the view.
  assert.equal(host.tasks, ui.tasks);
  assert.equal(host.language, ui.language);
  assert.equal(host.refresh, ui.refresh);
  assert.equal(host.revealSource, ui.revealSource);
  assert.equal(ui.tasks!.planTomorrow, plugin.engine.planTomorrow);
});

test('the icon is removed with the plugin and the menu runs the chosen item', async t => {
  const { host, plugin, mock } = await setup(t);
  const ui = host.ui!, cleanups: Calls = [], ran: string[] = [];
  record(plugin, 'register', cleanups);
  ui.registerIcon('tangrow-bot', '<path/>');
  assert.equal(cleanups.length, 1);
  assert.equal(typeof cleanups[0]![1], 'function');
  const event = {} as MouseEvent, shown: unknown[] = [];
  const { showAtMouseEvent } = mock.Menu.prototype;
  mock.Menu.prototype.showAtMouseEvent = (...args: unknown[]) => { shown.push(...args); };
  t.after(() => { mock.Menu.prototype.showAtMouseEvent = showAtMouseEvent; });
  ui.menu!(event, [{ label: 'Open Bot', run: () => { ran.push('open'); } }, { label: 'Results', run: () => { ran.push('results'); } }]);
  assert.equal(shown[0], event);
  const items = mock.Menu.last!.items;
  assert.deepEqual(items.map(item => item.title), ['Open Bot', 'Results']);
  items[1]!.click!();
  assert.deepEqual(ran, ['results']);
});

test('legacy history names the data file only when old records remain', async t => {
  const { host, plugin } = await setup(t);
  assert.equal(host.ui!.legacyHistory!(), undefined);
  Object.assign(plugin.engine, { legacyCounts: () => ({ pending: 2, changes: 3 }) });
  plugin.manifest = { ...plugin.manifest, dir: 'custom/place' };
  assert.deepEqual(host.ui!.legacyHistory!(), { pending: 2, changes: 3, file: 'custom/place/data.json' });
  plugin.manifest = { ...plugin.manifest, id: 'tangrow', dir: undefined };
  Object.assign(plugin.app.vault, { configDir: '.config' });
  assert.deepEqual(host.ui!.legacyHistory!(), { pending: 2, changes: 3, file: '.config/plugins/tangrow/data.json' });
});

test('desktop gets a status item, a phone does not, and Android keeps its own composing text', async t => {
  const { host, plugin, calls: { hosts }, app, mock, unload } = await setup(t);
  const item = {}, calls: Calls = [];
  record(plugin, 'addStatusBarItem', calls, item);
  assert.equal(host.ui!.status!(), item);
  assert.equal(calls.length, 1);
  assert.equal(typeof host.ui!.composition, 'function');
  unload();
  Object.assign(mock.Platform, { isDesktopApp: false, isAndroidApp: true });
  const phone = new mock.Tangrow(app);
  phone.agentHostFactory = () => null;
  phone.savedData = plugin.savedData;
  try {
    await phone.onload();
    const ui = hosts[1]!.ui!;
    assert.notEqual(ui, host.ui);
    assert.equal(ui.status, undefined);
    assert.equal(ui.composition, undefined);
    assert.equal(typeof ui.menu, 'function');
  } finally { phone.onunload(); }
});
