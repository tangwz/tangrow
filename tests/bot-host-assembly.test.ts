import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { launch, setup } from './bot-host-fixture';

test('the memory listener and task review are in place before the controller, which is built once from one host', async t => {
  const { plugin, host, calls } = await setup(t, (plugin, host) => {
    assert.equal(typeof plugin.memoryEdited, 'function');
    assert.equal(plugin.engine.taskScope!.revision, host.tasks!.revision);
    assert.equal(host.index().ready, true);
    assert.equal(host.checkedChild!('Work/A.md', 0), undefined);
  });
  assert.equal(calls.hosts.length, 1);
  assert.equal(host.ownerTrial, true);
  assert.equal(host.memory!.fileVersion, plugin.engineHost.factVersion);
  assert.equal(host.tasks, host.ui!.tasks);
});

test('without a verified history nothing is assembled', async t => {
  t.mock.method(console, 'error', () => {});
  const { plugin, calls } = await launch(t, undefined, true);
  assert.deepEqual(calls, { hosts: [null], bots: [null] });
  assert.equal(plugin.memoryEdited, undefined);
  assert.equal(plugin.engine.taskScope, undefined);
  assert.equal(plugin.assistantEntry(), undefined);
});

test('device storage, the vault name and the local databases are looked up when they are needed', async t => {
  const { host, app } = await setup(t);
  host.saveLocal('key', { a: 1 });
  assert.deepEqual(app.loadLocalStorage('key'), { a: 1 });
  assert.deepEqual(host.loadLocal('key'), { a: 1 });
  const vault = host.vaultId();
  assert.ok(vault);
  app.appId = 'another-vault';
  assert.notEqual(host.vaultId(), vault);
  app.appId = 'test-vault';
  assert.equal(host.vaultId(), vault);
  assert.equal(host.databases!(), globalThis.indexedDB);
  const next = new IDBFactory();
  Object.defineProperty(globalThis, 'indexedDB', { value: next, configurable: true });
  assert.equal(host.databases!(), next);
});

test('background organizing sees only the three folders it files into', async t => {
  const { plugin, host } = await setup(t);
  const { cardFolder, inboxFolder, taskOverviewPath } = plugin.settings;
  assert.deepEqual(host.pile!.settings!(), { cardFolder, inboxFolder, taskOverviewPath });
  plugin.settings = { ...plugin.settings, cardFolder: 'Cards 2' };
  assert.equal(host.pile!.settings!().cardFolder, 'Cards 2');
});
