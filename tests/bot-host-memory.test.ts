import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectIdUndo } from '../src/engine/project-note';
import { setup } from './bot-host-fixture';

const key = 'tangrow-bot-memory-generation-v1';
const day = '2026-12-30';

test('fact versions capture the installed function but read the current file, stat and generation each time', async t => {
  const { plugin, app, host } = await setup(t, (plugin, host, app) => {
    const path = host.memory!.path();
    app.vault.seedFile(path, 'same');
    plugin.memoryEdited!(path);
    assert.equal(plugin.engineHost.factGeneration!(), null);
    assert.equal(host.memory!.fileVersion, plugin.engineHost.factVersion);
    assert.ok(host.memory!.fileVersion!(path));
  });
  const engine = plugin.engineHost;
  const path = host.memory!.path();
  const version = host.memory!.fileVersion!;
  const read = t.mock.method(app, 'loadLocalStorage');
  assert.equal(version('missing'), undefined);
  assert.equal(version(app.vault.seedFolder('folder').path), undefined);
  const file = app.vault.getMarkdownFiles().find(f => f.path === path)!;
  file.path = 'moved';
  assert.equal(version(path), undefined);
  assert.equal(read.mock.callCount(), 0);
  file.path = path;
  file.stat = { ctime: 4, mtime: 6, size: 8 };
  assert.equal(version(path), '[4,6,8,null]');
  assert.deepEqual(read.mock.calls.map(c => c.arguments), [[key]]);
  for (const value of [0, false, {}, ['legacy']]) {
    app.saveLocalStorage(key, value);
    assert.equal(version(path), undefined);
  }
  app.saveLocalStorage(key, '');
  assert.equal(version(path), '[4,6,8,""]');
  read.mock.mockImplementationOnce(() => { throw Error('storage'); });
  assert.throws(() => version(path), /storage/);
  app.vault.entries.delete(path);
  app.vault.seedFile(path, 'new').stat = { ctime: 9, mtime: 10, size: 3 };
  engine.factVersion = () => 'different';
  engine.factGeneration = () => 'next';
  assert.equal(host.memory!.fileVersion!(path), '[9,10,3,"next"]');
  engine.factGeneration = undefined;
  assert.equal(version(path), '[9,10,3,null]');
});

test('only established memory edits advance the vault generation, before question invalidation even for identical bytes', async t => {
  const { host, app, bot, workspace, plugin } = await setup(t);
  const memory = host.memory!;
  const file = app.vault.seedFile(memory.path(), 'same');
  const before = memory.fileVersion!(file.path);
  const changes: string[] = [];
  const save = app.saveLocalStorage;
  const write = t.mock.method(app, 'saveLocalStorage', (k: string, value: unknown) => {
    changes.push(k);
    save(k, value);
  });
  const invalidate = t.mock.method(bot.questions, 'invalidate', () => { changes.push('invalidate'); });
  const fire = () => workspace.trigger('editor-change', null, { file });
  plugin.memoryEdited!(memory.path(day));
  const established = t.mock.getter(bot, 'established', () => false);
  plugin.memoryEdited!(file.path);
  established.mock.restore();
  assert.equal(write.mock.callCount(), 0);
  fire();
  const first = app.loadLocalStorage(key);
  assert.match(String(first), /^[a-f0-9-]{36}$/);
  assert.notEqual(memory.fileVersion!(file.path), before);
  fire();
  assert.notEqual(app.loadLocalStorage(key), first);
  assert.deepEqual(changes, [key, 'invalidate', key, 'invalidate']);
  assert.deepEqual(invalidate.mock.calls.map(c => c.arguments), [[file.path], [file.path]]);
  assert.equal(file.content, 'same');
  plugin.settings = { ...plugin.settings, supportFolder: 'New' };
  fire();
  assert.equal(write.mock.callCount(), 2);
});

test('a failed generation write disables versions for this load even after a successful edit', async t => {
  const { app, host, plugin, workspace } = await setup(t);
  const file = app.vault.seedFile(host.memory!.path(), 'same');
  const fire = () => workspace.trigger('editor-change', null, { file });
  const write = t.mock.method(app, 'saveLocalStorage');
  write.mock.mockImplementationOnce(() => { throw Error('full'); });
  fire();
  assert.equal(host.memory!.fileVersion!(file.path), undefined);
  fire();
  assert.equal(write.mock.callCount(), 2);
  assert.ok(app.loadLocalStorage(key));
  const lookup = t.mock.method(app.vault, 'getAbstractFileByPath');
  const generation = t.mock.fn(plugin.engineHost.factGeneration!);
  plugin.engineHost.factGeneration = generation;
  assert.equal(plugin.engineHost.factVersion!(file.path), undefined);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(generation.mock.callCount(), 0);
});

test('memory and log paths prefer existing names and break ties using current language and support folder', async t => {
  const { plugin, app: { vault }, host } = await setup(t);
  const { path } = host.memory!;
  plugin.settings = { ...plugin.settings, supportFolder: 'Moved' };
  const chinese = ['Moved/Bot 记忆.md', 'Moved/Bot 日志/' + day + '.md'];
  const english = ['Moved/Bot memory.md', 'Moved/Bot log/' + day + '.md'];
  const paths = () => [path(), path(day)];
  assert.deepEqual(paths(), english);
  for (const file of chinese) vault.seedFile(file, '');
  assert.deepEqual(paths(), chinese);
  for (const file of english) vault.seedFile(file, '');
  assert.deepEqual(paths(), english);
  plugin.settings = { ...plugin.settings, language: 'zh-CN' };
  assert.deepEqual(paths(), chinese);
});

test('source stamps include live revisions, metadata and exclusions but reject folders and stale paths', async t => {
  const path = 'Work/Log.md';
  const { app: { vault }, plugin, cache, host, bot } = await setup(t, (_, host, app) => {
    app.vault.seedFile(path, 'log').stat = { ctime: 1, mtime: 2, size: 3 };
    assert.equal(host.memory!.sourceStamp!(path), JSON.stringify([2, 3, null, host.index().exclusions, null]));
  });
  const stamp = host.memory!.sourceStamp!;
  const revisions = t.mock.method(bot.questions, 'revision', (p: string) => p === path ? 17 : 0);
  const file = vault.getMarkdownFiles().find(file => file.path === path)!;
  file.path = 'moved';
  assert.equal(stamp(path), undefined);
  assert.equal(stamp(vault.seedFolder('logs').path), undefined);
  assert.equal(revisions.mock.callCount(), 0);
  file.path = path;
  file.content = '---\ntangrow_ai: false\n---\nlog';
  plugin.settings = { ...plugin.settings, aiExcludedFolders: ['Work'] };
  const rules = host.index().exclusions;
  assert.equal(stamp(path), JSON.stringify([2, 3, 17, rules, false]));
  t.mock.method(cache, 'getFileCache', () => null);
  assert.equal(stamp(path), JSON.stringify([2, 3, 17, rules, null]));
});

test('journal reads short-circuit on missing guards, empty sources, missing dates and renewed denial', async t => {
  const { plugin, app: { vault }, host } = await setup(t);
  const { path, read, source, persistSource } = host.memory!;
  const row = { id: 'id', path: path(day), grant: 'log', event: 'added', day, time: '10:00' } as const;
  const engine = plugin.engineHost;
  engine.allowMemory = undefined;
  const disk = t.mock.method(engine, 'read');
  await assert.rejects(read(path(), 'memory'), /Access changed/);
  assert.equal(await source!(row), undefined);
  assert.equal(await persistSource!(row, 'body', () => true), false);
  assert.equal(disk.mock.callCount(), 0);
  const allow = t.mock.fn(() => true);
  engine.allowMemory = allow;
  const file = vault.seedFile(row.path, '');
  assert.equal(await source!(row), undefined);
  assert.equal(allow.mock.callCount(), 1);
  file.content = 'body';
  assert.equal(await source!(row), undefined);
  assert.equal(await persistSource!(row, 'body', () => true), false);
  file.content = '---\ntangrow_bot_log: yesterday\n---\nbody';
  assert.equal(await source!(row), undefined);
  file.content = file.content.replace('yesterday', day);
  engine.saveTask = async (_, __, valid) => valid();
  engine.allowMemory = (_, text) => text === null;
  assert.equal(await persistSource!(row, 'body', () => true), false);
  assert.equal(await source!(row), undefined);
  let count = 0;
  engine.allowMemory = () => { if (++count === 2) engine.allowMemory = undefined; return true; };
  assert.equal(await persistSource!(row, 'body', () => true), false);
  assert.equal(count, 2);
});

test('project identity preserves the existing header and supplies a usable undo only after byte verification', async t => {
  const { app: { vault }, host, plugin, cache } = await setup(t);
  const id = '12345678-abcd-4321-abcd-123456789abc';
  const text = '---\nname: Work\n---\nbody';
  const file = vault.seedFile('Work/A.md', text);
  const identify = host.memory!.identify!;
  const undos: ProjectIdUndo[] = [];
  const run = () => identify(file.path, id, () => true, undo => undos.push(undo));
  const parse = plugin.engineHost.split.bind(plugin.engineHost);
  const split = t.mock.method(plugin.engineHost, 'split', (raw: string) =>
    raw === text ? parse(raw) : { fields: null, body: 'body' });
  assert.equal(await run(), false);
  assert.equal(split.mock.callCount(), 2);
  split.mock.restore();
  assert.equal(undos.length, 0);
  plugin.settings = { ...plugin.settings, aiExcludedFolders: ['Work'] };
  assert.equal(await run(), false);
  plugin.settings = { ...plugin.settings, aiExcludedFolders: [] };
  t.mock.method(cache, 'getFileCache').mock.mockImplementationOnce(() => ({ frontmatter: undefined, listItems: [] }));
  assert.equal(await run(), true);
  assert.equal(file.content, '---\ntangrow_id: ' + id + '\nname: Work\n---\nbody');
  assert.equal(await undos[0]!.restore(() => true), true);
  assert.equal(file.content, text);
});

test('identify never parses a null read or a missing proposed replacement', async t => {
  const { host, plugin, app } = await setup(t);
  const file = app.vault.seedFile('Work/Project.md', 'text');
  const split = t.mock.method(plugin.engineHost, 'split');
  const run = () => host.memory!.identify!(file.path, 'invalid', () => true, () => assert.fail('unexpected undo'));
  t.mock.method(plugin.engineHost, 'readForWrite').mock.mockImplementationOnce(async () => ({ content: null, fromEditor: false }));
  assert.equal(await run(), false);
  assert.equal(split.mock.callCount(), 0);
  assert.equal(await run(), false);
  assert.deepEqual(split.mock.calls.map(call => call.arguments), [['text']]);
});

test('removing the permission hook during a read rejects both nonempty results', async t => {
  const { plugin, host, app } = await setup(t);
  const { path, read, source } = host.memory!;
  const row = { id: 'id', path: path(day), grant: 'log', event: 'added', day, time: '10:00' } as const;
  app.vault.seedFile(row.path, 'body');
  app.vault.seedFile(path(), 'memory');
  plugin.engineHost.allowMemory = () => true;
  const memory = read(path(), 'grant');
  const journal = source!(row);
  plugin.engineHost.allowMemory = undefined;
  await Promise.all([assert.rejects(memory, TypeError), assert.rejects(journal, TypeError)]);
});
