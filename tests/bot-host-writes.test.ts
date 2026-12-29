import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { ProjectIdUndo } from '../src/engine/project-note';
import { setup } from './bot-host-fixture';

const day = '2026-12-29';
const body = 'record';
const log = `---\ntangrow_bot_log: "${day}"\n---\n${body}`;
const excluded = '---\ntangrow_ai: false\n---\n';
const broken = '--- \t\r\nbroken';

test('memory and log grants are distinct, local to a valid companion folder and checked before parsing', async t => {
  const { plugin, host, bot, unload } = await setup(t);
  const root = plugin.settings.supportFolder;
  const path = host.memory!.path();
  const journal = host.memory!.path(day);
  const allow = plugin.engineHost.allowMemory!;
  const split = t.mock.method(plugin.engineHost, 'split');
  const access = t.mock.method(bot, 'access', (log: boolean) => log ? 'log' : 'memory');
  assert.equal(allow(path, null, '', false), false);
  assert.equal(access.mock.callCount(), 0);
  for (const [file, grant, isLog] of [
    [path, 'log', false], [journal, 'memory', true], [path, 'memory', true], [journal, 'log', false],
    [path, 'log', true], [journal, 'memory', false],
    ['X'.repeat(root.length) + '/Bot memory.md', 'memory', false], [root + 'XBot memory.md', 'memory', false],
    ['Bot memory.md', 'memory', false], [root + '2/Bot memory.md', 'memory', false],
    [root + '/Sub/Bot memory.md', 'memory', false], [root + '/Bot memory.md.bak', 'memory', false],
    [root + '/Bot log/2026-1-01.md', 'log', true], [root + '/Bot log/2026-01-01xmd', 'log', true]
  ] as const) assert.equal(allow(file, body, grant, isLog), false, file);
  const settings = plugin.settings;
  plugin.settings = { ...settings, inboxFolder: root + '/Nested' };
  assert.equal(allow(path, body, 'memory', false), false);
  plugin.settings = { ...settings, supportFolder: '' };
  assert.equal(allow('/Bot memory.md', body, 'memory', false), false);
  // The second lookup can lose the root after folder validation.
  let calls = 0;
  plugin.settings = { ...settings, get supportFolder() { return ++calls === 1 ? root : ''; } };
  assert.equal(allow('/Bot memory.md', body, 'memory', false), false);
  plugin.settings = settings;
  assert.equal(split.mock.callCount(), 0);
  for (const content of [null, '', body]) {
    assert.ok(allow(path, content, 'memory', false));
    assert.ok(allow(root + '/Bot 记忆.md', content, 'memory', false));
  }
  assert.ok(allow(journal, log, 'log', true));
  assert.ok(allow(root + '/Bot 日志/' + day + '.md', log, 'log', true));
  assert.equal(allow(path, log, 'memory', false), false);
  assert.equal(allow(path, broken, 'memory', false), false);
  assert.equal(allow(journal, broken, 'log', true), false);
  assert.equal(allow(journal, excluded, 'log', true), false);
  for (const patch of [{ archiveFolder: root }, { reportExcludedFolders: [root] }, { aiExcludedFolders: [root] }]) {
    plugin.settings = { ...settings, ...patch };
    assert.equal(allow(path, body, 'memory', false), false);
    assert.equal(allow(journal, log, 'log', true), false);
  }
  plugin.settings = settings;
  unload();
  assert.equal(allow(path, body, 'memory', false), false);
  assert.equal(allow(journal, log, 'log', true), false);
});

test('memory.read checks before any I/O and again on the exact returned buffer or null', async t => {
  const { plugin, host, bot, app, edit } = await setup(t);
  const memory = host.memory!;
  const path = memory.path();
  const grant = bot.access(false)!;
  const engine = plugin.engineHost;
  const calls: (string | null)[] = [];
  const allow = engine.allowMemory!;
  engine.allowMemory = (...args) => { calls.push(args[1]); return allow(...args); };
  const read = t.mock.method(engine, 'read');
  await assert.rejects(memory.read(path, 'revoked'), /Access changed/);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(await memory.read(path, grant), null);
  assert.deepEqual(calls, [null, null, null]);
  const file = app.vault.seedFile(path, body);
  const view = edit(file, excluded);
  await assert.rejects(memory.read(path, grant), /Access changed/);
  assert.deepEqual(calls.slice(-2), [null, excluded]);
  view.editor.setValue(body);
  const pending = memory.read(path, grant);
  assert.equal(read.mock.callCount(), 3);
  host.saveLocal('tangrow-bot-v1', null);
  await assert.rejects(pending, /Access changed/);
  assert.deepEqual(calls.slice(-2), [null, body]);
});

test('task edits check the live grant before parsing, then reject malformed headers and every exclusion', async t => {
  const { plugin, bot, unload } = await setup(t);
  const { archiveFolder, supportFolder } = plugin.settings;
  const allow = plugin.engineHost.allowTaskEdit!;
  const split = t.mock.method(plugin.engineHost, 'split');
  const task = t.mock.method(bot, 'taskAccess', () => false);
  assert.equal(allow('A.md', body), false);
  assert.equal(split.mock.callCount(), 0);
  task.mock.restore();
  plugin.settings = { ...plugin.settings, aiExcludedFolders: ['AI'], reportExcludedFolders: ['Reports'] };
  for (const folder of [supportFolder, archiveFolder, 'AI', 'Reports']) assert.equal(allow(folder + '/A.md', body), false);
  for (const text of [broken, excluded, '---\ntangrow_ai: " FaLSe "\n---\n']) assert.equal(allow('A.md', text), false);
  for (const text of ['', body, log]) assert.ok(allow('A.md', text));
  unload();
  assert.equal(allow('A.md', body), false);
});

test('overview checks the destination before reading and task permission only after reading', async t => {
  const { plugin, host, app, edit } = await setup(t);
  const { overview } = host.assignment!;
  const path = plugin.settings.taskOverviewPath;
  const file = app.vault.seedFile(path, body);
  const read = t.mock.method(plugin.engineHost, 'read');
  const allowed = t.mock.fn(plugin.engineHost.allowTaskEdit!);
  plugin.engineHost.allowTaskEdit = allowed;
  await assert.rejects(overview('Other.md'), /Task overview changed/);
  assert.equal(read.mock.callCount(), 0);
  const pending = overview(path);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(allowed.mock.callCount(), 0);
  plugin.settings.taskOverviewPath = 'New.md';
  assert.equal(await pending, body);
  plugin.settings.taskOverviewPath = path;
  const view = edit(file, excluded);
  await assert.rejects(overview(path), /Access changed/);
  view.editor.setValue(body);
  const revoked = overview(path);
  host.saveLocal('tangrow-bot-v1', null);
  await assert.rejects(revoked, /Access changed/);
  await assert.rejects(overview(path), /Access changed/);
  assert.equal(read.mock.callCount(), 4);
  assert.deepEqual(allowed.mock.calls.map(c => c.arguments), [[path, body], [path, excluded], [path, body], [path, body]]);
});

async function journal(t: TestContext) {
  const { plugin, bot, host, app, edit } = await setup(t);
  const row = { id: 'event', path: host.memory!.path(day), day, time: '12:00', grant: 'log', event: 'added' } as const;
  const access = t.mock.method(bot, 'access', (journal: boolean) => journal ? 'log' : undefined);
  return { row, vault: app.vault, engine: plugin.engineHost, edit, access, persist: host.memory!.persistSource!, source: host.memory!.source! };
}

test('persistSource rejects invalid or mismatched input before attempting a save', async t => {
  const { row, vault, engine, persist, source } = await journal(t);
  const read = t.mock.method(engine, 'read');
  const save = t.mock.fn(engine.saveTask!);
  engine.saveTask = save;
  assert.equal(await persist(row, body, () => false), false);
  const revoked = { ...row, grant: 'old' };
  assert.equal(await persist(revoked, body, () => true), false);
  assert.equal(await source(revoked), undefined);
  assert.equal(read.mock.callCount(), 0);
  const split = t.mock.method(engine, 'split');
  assert.equal(await persist(row, body, () => true), false);
  const file = vault.seedFile(row.path, '');
  assert.equal(await persist(row, body, () => true), false);
  assert.deepEqual(split.mock.calls.map(c => c.arguments), [[''], ['']]);
  for (const raw of [broken, body, log + '!', log.replace(day, '2026-12-28')]) {
    file.content = raw;
    assert.equal(await persist(row, body, () => true), false);
  }
  assert.equal(save.mock.callCount(), 0);
  file.content = log;
  engine.saveTask = undefined;
  assert.equal(await persist(row, body, () => true), false);
});

test('persistSource rechecks validity, grant and raw fields before flushing and verifies the saved bytes', async t => {
  const { row, vault, engine, edit, persist, access, source } = await journal(t);
  const file = vault.seedFile(row.path, 'disk');
  const view = edit(file, log);
  let valid = true;
  const invalidated = persist(row, body, () => valid);
  valid = false;
  assert.equal(await invalidated, false);
  const pending = persist(row, body, () => true);
  const reading = source(row);
  access.mock.mockImplementation(() => undefined);
  assert.equal(await pending, false);
  assert.equal(await reading, undefined);
  access.mock.mockImplementation(() => 'log');
  view.editor.setValue(log.replace('---\n', excluded.slice(0, -4)));
  assert.equal(await persist(row, body, () => true), false);
  assert.equal(await source(row), undefined);
  assert.equal(view.saves, 0);
  view.editor.setValue(log);
  view.failSave = true;
  assert.equal(await persist(row, body, () => true), false);
  assert.equal(file.content, 'disk');
  view.failSave = false;
  const allow = t.mock.fn(engine.allowMemory!);
  engine.allowMemory = allow;
  assert.ok(await persist(row, body, () => true));
  assert.deepEqual(allow.mock.calls.map(c => c.arguments[1]), [null, null, log, null, log, null, log]);
  assert.equal(file.content, log);
  assert.equal(await source(row), body);
  assert.equal(view.saves, 2);
});

const id = '12345678-abcd-4321-abcd-123456789abc';
const path = 'Work/Project.md';
const never = () => assert.fail('unexpected undo');

test('identify checks file and validity before read, then validates source, exclusion and reconstructed note', async t => {
  const { app: { vault }, plugin, host, mock, edit } = await setup(t);
  const engine = plugin.engineHost;
  const read = t.mock.method(engine, 'readForWrite');
  const identify = host.memory!.identify!;
  const run = (valid = () => true) => identify(path, id, valid, never);
  assert.equal(await run(never), false);
  const file = vault.seedFile(path, body);
  assert.equal(await run(() => false), false);
  assert.equal(read.mock.callCount(), 0);
  let valid = true;
  const pending = run(() => valid);
  assert.equal(read.mock.callCount(), 1);
  valid = false;
  assert.equal(await pending, false);
  read.mock.mockImplementationOnce(async () => ({ fromEditor: false, content: null }));
  assert.equal(await run(), false);
  assert.equal(await identify(path, 'bad-id', () => true, never), false);
  for (const text of [excluded, broken, '---\ntangrow_id: old\n---\n', '\uFEFFtext']) {
    file.content = text;
    assert.equal(await run(), false);
  }
  const yaml = t.mock.method(mock.yamlBehavior, 'parse', () => { throw Error('bad'); });
  file.content = '---\nx: [\n---\ntext';
  assert.equal(await run(), false);
  yaml.mock.restore();
  file.content = body;
  const split = engine.split.bind(engine);
  for (const wrong of [{ fields: { tangrow_id: 'wrong' } }, { body: 'different' }]) {
    const parse = t.mock.method(engine, 'split', (text: string) => text === body ? split(text) : { ...split(text), ...wrong });
    assert.equal(await run(), false);
    parse.mock.restore();
  }
  edit(file, 'unsaved');
  assert.equal(await run(), false);
  assert.deepEqual(vault.processedPaths, []);
});

test('identify guards the atomic replace against revoked access and same-path replacements', async t => {
  const { app: { vault }, host, mock } = await setup(t);
  const file = vault.seedFile(path, body);
  let calls = 0;
  assert.equal(await host.memory!.identify!(path, id, () => ++calls < 3, never), false);
  assert.equal(calls, 3);
  assert.equal(file.content, body);
  calls = 0;
  assert.equal(await host.memory!.identify!(path, id, () => {
    if (++calls === 2) vault.entries.set(path, new mock.TFile(path, body));
    return true;
  }, never), false);
  assert.equal(calls, 3);
  assert.equal(vault.getAbstractFileByPath(path)?.path, path);
  assert.equal(file.content, body);
});

test('identify verifies bytes before remembering, then checks identity, timestamps and the cache', async t => {
  const { app: { vault }, host, unload, cache, win } = await setup(t);
  const file = vault.seedFile(path, body);
  const read = t.mock.method(vault, 'read', async () => file.content.startsWith('---') ? 'changed' : body);
  const identify = host.memory!.identify!;
  assert.equal(await identify(path, id, () => true, never), 'check');
  read.mock.restore();
  file.content = body;
  const undos: ProjectIdUndo[] = [];
  const sleep = t.mock.method(win, 'setTimeout');
  t.mock.method(cache, 'getFileCache').mock.mockImplementationOnce(() => ({ frontmatter: { tangrow_id: 'old' }, listItems: [] }));
  assert.equal(await identify(path, id, () => true, undo => undos.push(undo)), true);
  assert.deepEqual(sleep.mock.calls.map(c => c.arguments[1]), [50]);
  const undo = undos[0]!;
  assert.equal(undo.current(), true);
  for (const key of ['ctime', 'mtime', 'size'] as const) {
    file.stat[key]++;
    assert.equal(undo.current(), false);
    file.stat[key]--;
  }
  file.path += '.moved';
  assert.equal(undo.current(), false);
  file.path = path;
  vault.entries.delete(path);
  vault.seedFile(path, file.content);
  assert.equal(undo.current(), false);
  vault.entries.set(path, file);
  assert.equal(undo.current(), true);
  unload();
  assert.equal(undo.current(), false);
});

for (const reason of ['rename', 'replacement', 'timeout', 'unload']) test('identify returns check during cache wait on ' + reason, async t => {
  const { app: { vault }, host, cache, win, unload } = await setup(t);
  const file = vault.seedFile(path, body);
  const sleep = t.mock.method(win, 'setTimeout');
  const cached = t.mock.method(cache, 'getFileCache', () => null);
  const remember = t.mock.fn(() => {
    if (reason === 'rename') file.path = 'Renamed.md';
    if (reason === 'replacement') {
      vault.entries.delete(path);
      vault.seedFile(path, file.content);
    }
    if (reason === 'unload') unload();
  });
  assert.equal(await host.memory!.identify!(path, id, () => true, remember), 'check');
  assert.equal(remember.mock.callCount(), 1);
  assert.equal(cached.mock.callCount(), reason === 'timeout' ? 60 : 0);
  assert.deepEqual(sleep.mock.calls.map(c => c.arguments[1]), Array(reason === 'timeout' ? 60 : 0).fill(50));
});
