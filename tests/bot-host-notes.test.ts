import assert from 'node:assert/strict';
import test from 'node:test';
import { launch, setup } from './bot-host-fixture';

test('foreign undo history supplies a null host and leaves the owner hooks uninstalled', async t => {
  t.mock.method(console, 'error', () => {});
  const { calls, plugin, mock } = await launch(t, undefined, true);
  assert.deepEqual(calls, { hosts: [null], bots: [null] });
  assert.equal(plugin.engineHost.allowMemory, undefined);
  assert.equal(plugin.engineHost.allowTaskEdit, undefined);
  assert.equal(plugin.engineHost.factVersion, undefined);
  assert.equal(plugin.engine.taskScope, undefined);
  assert.match(mock.notices.join(' '), /undo history/);
});

test('host callbacks work before controller assignment and see subsequent settings and revisions', async t => {
  const path = 'Work/A.md';
  const { plugin, bot, host, app } = await setup(t, (plugin, host, app) => {
    const file = app.vault.seedFile(path, 'body');
    assert.equal(plugin.engineHost.memoryUndoGrant!(), undefined);
    assert.equal(plugin.engineHost.allowMemory!(host.memory!.path(), null, 'grant', false), false);
    assert.equal(plugin.engineHost.allowTaskEdit!(path, 'body'), false);
    assert.equal(host.note(path)?.revision, file.stat.mtime + '/4/undefined');
    assert.equal(host.index().ready, true);
    assert.deepEqual(host.ui!.tasks!.manualRows(), []);
    assert.deepEqual(host.ui!.tasks!.taskLines!(), []);
  });
  assert.ok(bot.taskAccess());
  assert.match(host.note(path)!.revision!, /\/4\/0$/);
  assert.ok(plugin.engineHost.memoryUndoGrant!());
  assert.equal(host.ui!.language(), 'en');
  assert.match(host.memory!.path(), /Bot memory.md$/);
  await plugin.setLanguage('zh-CN', { localizeManagedFiles: false });
  assert.equal(host.ui!.language(), 'zh-CN');
  assert.match(host.memory!.path(), /Bot 记忆.md$/);
  await plugin.updateLaterTag('fresh');
  assert.equal(plugin.engineHost.laterTag!(), 'fresh');
  assert.equal(host.index().laterTag, 'fresh');
  const before = host.indexRevision!();
  plugin.settings = { ...plugin.settings, projectFolder: 'Updated' };
  assert.notEqual(host.indexRevision!(), before);
  assert.equal(host.index().projectFolder, 'Updated');
  const revision = host.indexRevision!();
  app.vault.trigger('modify', app.vault.getAbstractFileByPath(path));
  assert.notEqual(host.indexRevision!(), revision);
  assert.match(host.note(path)!.revision!, /\/4\/1$/);
});

test('layout, resolution, work count and the resolved event gate note and index, but not inspect', async t => {
  const { app, host, workspace, cache } = await setup(t);
  const file = app.vault.seedFile('A.md', 'x');
  const lookup = t.mock.method(app.vault, 'getAbstractFileByPath');
  function ready(expected: boolean) {
    lookup.mock.resetCalls();
    assert.equal(!!host.note(file.path), expected);
    assert.equal(lookup.mock.callCount(), expected ? 1 : 0);
    assert.equal(host.memory!.inspect!(file.path)?.file, file);
    assert.equal(host.index().ready, expected);
    assert.equal(host.automatic!.desktop(), expected);
  }
  ready(true);
  workspace.layoutReady = false;
  ready(false);
  workspace.layoutReady = true;
  cache.inProgressTaskCount = 1;
  ready(false);
  cache.inProgressTaskCount = 0;
  cache.resolved = false;
  ready(false);
  cache.resolved = undefined;
  ready(true);
  cache.inProgressTaskCount = undefined;
  ready(false);
  cache.trigger('resolved');
  ready(true);
  cache.resolved = false;
  ready(false);
  cache.resolved = true;
  cache.inProgressTaskCount = 2;
  ready(false);
});

test('inspect distinguishes missing, stale, non-Markdown and uncached files', async t => {
  const { app: { vault }, host, cache } = await setup(t);
  const inspect = host.memory!.inspect!;
  assert.deepEqual(inspect('gone.md'), { file: null, note: null });
  assert.equal(host.note('gone.md'), null);
  const folder = Object.assign(vault.seedFolder('folder'), { extension: 'md' });
  const other = vault.seedFile('A.txt', 'x');
  const file = vault.seedFile('B.md', 'x');
  file.stat.mtime = file.stat.ctime + 10;
  const cached = t.mock.method(cache, 'getFileCache');
  assert.equal(inspect(folder.path), undefined);
  assert.equal(inspect(other.path), undefined);
  file.path = 'Renamed.md';
  assert.equal(inspect('B.md'), undefined);
  assert.equal(cached.mock.callCount(), 0);
  file.path = 'B.md';
  cached.mock.mockImplementation(() => null);
  assert.equal(inspect(file.path), undefined);
  assert.equal(host.note(file.path), null);
  const index = host.index();
  assert.equal(index.ready, false);
  assert.deepEqual(index.notes, [{ path: 'B.md', modified: file.stat.mtime, created: file.stat.ctime,
    fields: undefined, referenceLinks: undefined }]);
  cached.mock.restore();
  const refs = [{ id: '1', link: 'A' }];
  t.mock.method(cache, 'getFileCache', () => ({ referenceLinks: refs }));
  assert.deepEqual(host.index().notes[0]?.referenceLinks, refs);
  assert.equal(host.index().ready, true);
});

test('only an inconsistent child under a project subfolder makes a cached index unready', async t => {
  const { app: { vault }, host, plugin } = await setup(t);
  const file = vault.seedFile(plugin.settings.projectFolder + '/Alpha/A.md', 'body');
  assert.equal(host.index().ready, true);
  assert.deepEqual(host.index().projects.map(p => p.name), ['Alpha']);
  file.parent = vault.seedFolder('Other/Folder');
  assert.equal(host.index().ready, true);
  file.parent = vault.seedFolder(plugin.settings.projectFolder + '/Beta');
  assert.equal(host.index().ready, false);
  file.parent = null;
  assert.equal(host.index().ready, true);
});

test('followFile checks current label identity while original, duplicates and projectObject stay live', async t => {
  const { app: { vault }, host, plugin } = await setup(t);
  const path = 'Work/A.md';
  const file = vault.seedFile(path, '- [ ] same\n- [ ] same\n- [ ] other');
  const index = host.index();
  const task = index.tasks[0]!;
  assert.equal(index.original(task), undefined);
  assert.equal(host.followFile!(path), undefined);
  await Promise.resolve();
  const match = host.followFile!(path)!;
  assert.equal(match.file, file);
  assert.ok(match.revision);
  assert.equal(index.duplicateRevision!(task), match.revision);
  assert.equal(index.duplicateRevision!({ path, line: 2 }), undefined);
  assert.equal(index.original(task), '- [ ] same');
  assert.equal(index.projectObject!(path), file);
  const reads = t.mock.method(vault, 'read');
  file.stat.size++;
  assert.equal(host.followFile!(path), undefined);
  file.stat.size--;
  file.stat.mtime++;
  assert.equal(host.followFile!(path), undefined);
  file.stat.mtime--;
  vault.entries.delete(path);
  assert.equal(host.followFile!(path), undefined);
  const replacement = vault.seedFile(path, file.content);
  replacement.stat = { ...file.stat };
  assert.equal(host.followFile!(path), undefined);
  assert.equal(index.projectObject!(path), replacement);
  assert.equal(reads.mock.callCount(), 0);
  reads.mock.mockImplementation(async () => { throw Error('disk'); });
  vault.trigger('modify', replacement);
  assert.equal(index.original(task), undefined);
  assert.equal(index.duplicateRevision!(task), undefined);
  plugin.snapshot();
  await Promise.resolve();
  assert.ok(reads.mock.callCount());
  assert.equal(host.followFile!(path), undefined);
});

test('the index keeps raw exclusion metadata and hides only labelled tasks with unreadable open views', async t => {
  const { plugin, app: { vault }, edit, host, mock, workspace, bot } = await setup(t);
  const folder = vault.seedFile('Secret/A.md', '- [ ] Folder');
  const opted = vault.seedFile('Work/B.md', '---\ntangrow_ai: false\n---\n- [ ] Property');
  const open = vault.seedFile('Work/C.md', '- [ ] Draft');
  const allowed = vault.seedFile('Work/D.md', '- [ ] OK');
  const before = host.indexRevision!();
  plugin.settings = { ...plugin.settings, aiExcludedFolders: ['Secret'] };
  assert.notEqual(host.indexRevision!(), before);
  assert.deepEqual(host.note(folder.path)?.exclusions.aiExcludedFolders, ['Secret']);
  assert.equal(host.note(opted.path)?.fields?.tangrow_ai, false);
  assert.equal((await host.read(folder.path))?.body, folder.content);
  assert.deepEqual((await host.currentFields!(opted.path))?.fields, { tangrow_ai: false });
  const paths = () => host.index().tasks.map(row => row.path).sort();
  const all = [folder.path, opted.path, open.path, allowed.path].sort();
  edit(folder, folder.content);
  edit(opted, opted.content);
  const draft = edit(open, '---\ntangrow_ai: " False "\n---\nunsaved');
  edit(allowed, allowed.content);
  workspace.rootLeaves.push({ view: new mock.MarkdownView() }, { view: Object.assign(new mock.FileView(), { file: allowed }) });
  const check = t.mock.method(bot, 'taskAccess');
  assert.deepEqual(paths(), all);
  assert.equal(check.mock.callCount(), 0);
  await Promise.resolve();
  check.mock.resetCalls();
  const permit = t.mock.fn(plugin.engineHost.allowTaskEdit!);
  plugin.engineHost.allowTaskEdit = permit;
  assert.deepEqual(paths(), [allowed.path]);
  assert.equal(check.mock.callCount(), 6);
  assert.deepEqual(permit.mock.calls.map(c => c.arguments), [[open.path, draft.getViewData()], [allowed.path, allowed.content]]);
  draft.editor.setValue('new text');
  assert.deepEqual(paths(), [open.path, allowed.path]);
  edit(open, '---\nbroken');
  assert.deepEqual(paths(), [allowed.path]);
  check.mock.mockImplementation(() => false);
  assert.deepEqual(paths(), []);
  host.saveLocal('tangrow-bot-v1', null);
  check.mock.resetCalls();
  const index = host.index();
  assert.equal(index.tasks, plugin.snapshot().tasks);
  assert.equal(check.mock.callCount(), 0);
  assert.deepEqual(index.exclusions.aiExcludedFolders, ['Secret']);
  assert.deepEqual(index.notes.find(n => n.path === opted.path)?.fields, { tangrow_ai: false });
});

test('read and currentFields each await one current read before splitting, even when the index is down', async t => {
  const { app: { vault }, host, edit, plugin, workspace, mock } = await setup(t);
  workspace.layoutReady = false;
  const read = t.mock.method(plugin.engineHost, 'read');
  const split = t.mock.method(plugin.engineHost, 'split');
  const path = 'A.md';
  const check = async (text: string | null, expected: Awaited<ReturnType<typeof host.read>>) => {
    for (const [operation, result] of [[host.read, expected], [host.currentFields!, expected && { fields: expected.fields }]] as const) {
      read.mock.resetCalls();
      split.mock.resetCalls();
      const pending = operation(path);
      assert.deepEqual(read.mock.calls.map(call => call.arguments), [[path]]);
      assert.equal(split.mock.callCount(), 0);
      assert.deepEqual(await pending, result);
      assert.equal(read.mock.callCount(), 1);
      assert.deepEqual(split.mock.calls.map(call => call.arguments), text === null ? [] : [[text]]);
    }
  };
  await check(null, null);
  const file = vault.seedFile(path, '');
  await check('', { fields: null, body: '', lineOffset: 0 });
  const view = edit(file, 'plain\n---\nx');
  await check(view.getViewData(), { fields: null, body: view.getViewData(), lineOffset: 0 });
  view.editor.setValue('---\r\nx: 1\r\ny: 2\r\n---\r\nbody\nend');
  await check(view.getViewData(), { fields: { x: 1, y: 2 }, body: 'body\nend', lineOffset: 4 });
  view.editor.setValue('--- \t\r\nbroken');
  await check(view.getViewData(), null);
  view.editor.setValue('---\nx: [\n---\nbody');
  t.mock.method(mock.yamlBehavior, 'parse', () => { throw Error('invalid YAML'); });
  await check(view.getViewData(), null);
  assert.equal(file.content, '');
  assert.equal(view.saves, 0);
  read.mock.mockImplementation(async () => { throw Error('disk'); });
  await assert.rejects(host.read(path), /disk/);
  await assert.rejects(host.currentFields!(path), /disk/);
});

test('index reads the cache before the task snapshot, then projects, and keeps ready distinct from the workspace gate', async t => {
  const { app: { vault }, cache, host, plugin, bot } = await setup(t);
  const file = vault.seedFile('Work/A.md', '---\nflag: true\n---\nbody');
  const events: string[] = [];
  const original = cache.getFileCache;
  const snapshot = plugin.snapshot();
  const projects = plugin.workbenchProjects();
  t.mock.method(cache, 'getFileCache', () => { events.push('cache'); return original(file); });
  t.mock.method(plugin, 'snapshot', () => { events.push('snapshot'); return snapshot; });
  t.mock.getter(bot, 'established', () => { events.push('established'); return true; });
  t.mock.method(plugin, 'workbenchProjects', () => { events.push('projects'); return projects; });
  const index = host.index();
  assert.deepEqual(events, ['cache', 'snapshot', 'established', 'projects']);
  assert.equal(index.projects, projects);
  assert.equal(index.tasks, snapshot.tasks);
  assert.equal(index.ready, true);
  events.length = 0;
  t.mock.method(bot.questions, 'revision', () => { events.push('revision'); return 7; });
  assert.deepEqual(host.note(file.path), { revision: file.stat.mtime + '/' + file.stat.size + '/7',
    fields: { flag: true }, exclusions: index.exclusions });
  assert.deepEqual(events, ['cache', 'revision']);
});

test('taskLines currently enumerates completed lines only in files represented in the open task snapshot', async t => {
  const { app: { vault }, host } = await setup(t);
  vault.seedFile('Work/A.md', '- [x] finished');
  vault.seedFile('Work/B.md', '- [x] done\n- [ ] open');
  host.index();
  await Promise.resolve();
  assert.deepEqual(host.ui!.tasks!.taskLines!(), [
    { path: 'Work/B.md', line: 0, original: '- [x] done' },
    { path: 'Work/B.md', line: 1, original: '- [ ] open' }
  ]);
});
