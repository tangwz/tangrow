import { memoryStorage } from './obsidian-mock';
import type { Access } from '../src/access';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { EditingActivityState } from '../src/activity';
import type { CardFilter } from '../src/card-report-data';
import type { CardReviewQueue } from '../src/card-review';
import { dayKey } from '../src/model';
import type { ReportDestination, ReportPreferences, ReportRange, ReportSnapshot } from '../src/report-contract';
import type { CardSource, Settings, Snapshot } from '../src/types';
import type { MarkdownView, MockApp, Plugin as MockPlugin, createMockApp as AppFactory } from './obsidian-mock';

interface ReportPlugin extends MockPlugin {
  access: Access;
  settings: Settings;
  writes: Promise<void>;
  onload(): Promise<void>;
  onunload(): void;
  action(id: 'refresh'): Promise<void>;
  snapshot(): Snapshot;
  loadReport(range: ReportRange, forceRead?: boolean): Promise<ReportSnapshot>;
  updateReportSettings(patch: Partial<ReportPreferences>): Promise<void>;
  loadCardReview(day: string): CardReviewQueue | null;
  saveCardReview(queue: CardReviewQueue, rebuild?: boolean): Promise<CardReviewQueue>;
  markCardReviewed(path: string, day: string, entryPath: string): Promise<void>;
  addWritingMaterial(draftPath: string, sourcePath: string): Promise<void>;
  openReport(): Promise<void>;
  openCardReport(filter?: CardFilter): Promise<void>;
  updateKnowledgeEnabled(enabled: boolean): Promise<void>;
  createCard(title: string, body: string, source?: CardSource): Promise<void>;
  openQuickAdd(kind?: string, text?: string, source?: CardSource): void;
}

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundled = await build({
  absWorkingDir: repository,
  stdin: { contents: "export {default as TangrowPlugin} from './src/main'; export { TangrowReport } from './src/report'; export * from './tests/obsidian-mock';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'cjs', target: 'node22',
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundled.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const harness = moduleObject.exports as {
  TangrowPlugin: new (app: MockApp) => ReportPlugin;
  TangrowReport: new (leaf: unknown, host: ReportPlugin) => { navigate(destination: ReportDestination): void };
  createMockApp: typeof AppFactory;
  MarkdownView: new () => MarkdownView;
};

async function withEnvironment(run: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
  const originalWindow = globalThis.window;
  const originalNow = Date.now;
  let now = new Date(2026, 10, 9, 12).getTime();
  let timerId = 0;
  const timers = new Map<number, () => void>();
  Date.now = () => now;
  globalThis.window = {
    localStorage: memoryStorage(),
    setTimeout: (callback: () => void) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id: number) => { timers.delete(id); },
    setInterval: () => ++timerId,
    clearInterval: () => undefined
  } as unknown as Window & typeof globalThis;
  try { await run((ms) => { now += ms; }); }
  finally {
    Date.now = originalNow;
    if (originalWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else globalThis.window = originalWindow;
  }
}

test('report preference validation and failed persistence never change notes or folder settings', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const note = app.vault.seedFile('20-Project/Existing/Existing.md', '# Existing project\n');
    const plugin = new harness.TangrowPlugin(app);
    await plugin.onload();
    const original = structuredClone(plugin.settings);
    for (const patch of [
      { activityGoalMinutes: 0 }, { activityGoalMinutes: 1441 }, { activityGoalMinutes: 3.5 },
      { reportExcludedFolders: ['../Outside'] }, { reportExcludedFolders: ['/absolute'] }
    ]) await assert.rejects(plugin.updateReportSettings(patch));
    assert.deepEqual(plugin.settings, original);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.updateReportSettings({ reportExcludedFolders: ['20-Project'], activityGoalMinutes: 45, trackEditingActivity: false }));
    assert.deepEqual(plugin.settings, original);
    await plugin.updateReportSettings({ reportExcludedFolders: ['20-Project', '20-Project'], activityGoalMinutes: 45 });
    assert.deepEqual(plugin.settings.reportExcludedFolders, ['20-Project']);
    assert.equal(plugin.settings.activityGoalMinutes, 45);
    assert.equal(plugin.settings.projectFolder, original.projectFolder);
    assert.equal(note.content, '# Existing project\n');
    assert.deepEqual(app.vault.createdPaths, []);
    assert.deepEqual(app.vault.processedPaths, []);
    plugin.onunload();
    await plugin.writes;
  });
});

test('general report entry always restores overview while an explicit card entry carries its filter', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const plugin = new harness.TangrowPlugin(app);
    const destinations: ReportDestination[] = [];
    const view = new harness.TangrowReport({}, plugin);
    view.navigate = (destination) => destinations.push(destination);
    const leaf = { view };
    const reveals: unknown[] = [];
    Object.assign(app.workspace, { getLeavesOfType: () => [leaf], revealLeaf: async (target: unknown) => { reveals.push(target); } });
    await plugin.openCardReport('candidate');
    await plugin.openReport();
    await plugin.updateKnowledgeEnabled(false);
    await plugin.openCardReport('isolated');
    assert.deepEqual(destinations, [{ page: 'cards', filter: 'candidate' }, { page: 'overview' }, { page: 'overview' }]);
    assert.deepEqual(reveals, [leaf, leaf, leaf]);
  });
});

test('card review retries persist progress without changing the first explicit review timestamp', async () => {
  await withEnvironment(async (advance) => {
    const app = harness.createMockApp();
    const file = app.vault.seedFile('50-Zettel/Viewpoint.md', '---\ntangrow_kind: card\ntangrow_id: stable\n---\n\n# Viewpoint\n');
    const plugin = new harness.TangrowPlugin(app);
    const day = dayKey();
    const established = { day, entries: [{ path: file.path, id: 'stable', reason: 'sample' as const }], completed: [] };
    await plugin.saveCardReview(established);
    assert.deepEqual(await plugin.saveCardReview({ ...established, entries: [] }), established);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.markCardReviewed(file.path, day, file.path));
    assert.deepEqual(plugin.loadCardReview(day)?.completed, []);
    const firstReview = app.metadataCache.getFileCache(file).frontmatter?.tangrow_reviewed_at;
    assert.equal(firstReview, new Date(Date.now()).toISOString());
    advance(5000);
    await plugin.markCardReviewed(file.path, day, file.path);
    assert.equal(app.metadataCache.getFileCache(file).frontmatter?.tangrow_reviewed_at, firstReview);
    assert.deepEqual(plugin.loadCardReview(day)?.completed, [file.path]);
    assert.ok(file.content.endsWith('\n# Viewpoint\n'));
  });
});

test('rebuilding a card review preserves a renamed card’s progress and excludes its replacement', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const originalPath = '50-Zettel/Viewpoint.md';
    const renamedPath = '50-Zettel/Renamed.md';
    const card = app.vault.seedFile(originalPath, '---\ntangrow_kind: card\ntangrow_id: original\n---\n\n# Viewpoint\n');
    const plugin = new harness.TangrowPlugin(app);
    const day = dayKey();
    await plugin.saveCardReview({ day, entries: [{ path: originalPath, id: 'original', reason: 'sample' }], completed: [] });
    await plugin.markCardReviewed(originalPath, day, originalPath);
    await app.vault.rename(card, renamedPath);
    const replacement = app.vault.seedFile(originalPath, '---\ntangrow_kind: card\ntangrow_id: replacement\n---\n\n# Replacement\n');

    const rebuilt = await plugin.saveCardReview({ day, entries: [
      { path: originalPath, id: 'replacement', reason: 'sample' },
      { path: renamedPath, id: 'original', reason: 'sample' }
    ], completed: [] }, true);

    assert.deepEqual(rebuilt.completed, [renamedPath]);
    assert.deepEqual(plugin.loadCardReview(day), rebuilt);
    await plugin.markCardReviewed(originalPath, day, originalPath);
    assert.equal(app.metadataCache.getFileCache(replacement).frontmatter?.tangrow_reviewed_at, new Date(Date.now()).toISOString());
  });
});

test('rebuilding a card review keeps legacy path matches and requires an unambiguous ID for moves', async () => {
  await withEnvironment(async () => {
    const plugin = new harness.TangrowPlugin(harness.createMockApp());
    const day = dayKey();
    const legacy = { path: '50-Zettel/Legacy.md', reason: 'sample' as const };
    const original = { path: '50-Zettel/Original.md', id: 'original', reason: 'sample' as const };
    const renamed = { ...original, path: '50-Zettel/Renamed.md' };
    const duplicate = { ...original, path: '50-Zettel/Duplicate.md' };
    await plugin.saveCardReview({ day, entries: [legacy, original], completed: [legacy.path, original.path] });

    const rebuilt = await plugin.saveCardReview({ day, entries: [legacy, renamed, duplicate], completed: [] }, true);

    assert.deepEqual(rebuilt.completed, [legacy.path]);
  });
});

test('using a card in a manuscript updates only candidate material and deduplicates retries', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const card = app.vault.seedFile('50-Zettel/Viewpoint.md', '---\ntangrow_kind: card\n---\n\n# Viewpoint\n');
    const draft = app.vault.seedFile('00-Inbox/Manuscript.md', '---\ntangrow_kind: draft\ntangrow_materials: "[[Other]]"\n---\n\n# Existing draft\n');
    const plugin = new harness.TangrowPlugin(app);
    const original = card.content;
    // Properties only track wikilinks, even when the vault prefers Markdown links.
    app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
    await plugin.addWritingMaterial(draft.path, card.path);
    await plugin.addWritingMaterial(draft.path, card.path);
    assert.deepEqual(app.metadataCache.getFileCache(draft).frontmatter?.tangrow_materials, ['[[Other]]', '[[50-Zettel/Viewpoint]]']);
    assert.ok(draft.content.endsWith('\n# Existing draft\n'));
    assert.equal(card.content, original);
  });
});

test('creating a card uses a stable identity and only records an explicitly selected source', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const source = app.vault.seedFile('40-Resources/Reference.md', '# Reference\n\n## Details\n');
    const plugin = new harness.TangrowPlugin(app);
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content, options) => {
      const saved = await create(path, content, options);
      if (path === '50-Zettel/First idea.md') throw new Error('Failed after write');
      return saved;
    };
    await plugin.createCard('First idea', 'A specific argument.', { path: source.path, anchor: '#Details' });
    await plugin.createCard('Second idea', 'Another argument.');
    const first = app.vault.getMarkdownFiles().find((file) => file.path === '50-Zettel/First idea.md')!;
    const second = app.vault.getMarkdownFiles().find((file) => file.path === '50-Zettel/Second idea.md')!;
    const firstFields = app.metadataCache.getFileCache(first).frontmatter!;
    const secondFields = app.metadataCache.getFileCache(second).frontmatter!;
    assert.equal(firstFields.tangrow_kind, 'card');
    assert.equal(firstFields.tangrow_stage, 'seed');
    assert.ok(typeof firstFields.tangrow_id === 'string' && typeof secondFields.tangrow_id === 'string');
    assert.notEqual(firstFields.tangrow_id, secondFields.tangrow_id);
    assert.deepEqual(firstFields.tangrow_sources, ['[[40-Resources/Reference#Details]]']);
    assert.equal(secondFields.tangrow_sources, undefined);
    assert.equal(source.content, '# Reference\n\n## Details\n');
    await plugin.updateKnowledgeEnabled(false);
    const report = await plugin.loadReport(30);
    assert.equal(report.cards, undefined);
    assert.equal(report.data.counts.notes, 3);
    await assert.rejects(plugin.createCard('Disabled', ''));
    assert.equal(app.vault.getMarkdownFiles().length, 3);
  });
});

test('editing activity counts focused eligible edits and stores only aggregate hour durations', async () => {
  await withEnvironment(async (advance) => {
    const app = harness.createMockApp();
    const file = app.vault.seedFile('00-Inbox/Unmodified.md', '# Private text never stored in activity\n');
    const view = new harness.MarkdownView();
    view.file = file;
    const doc = { hidden: false, hasFocus: () => true, defaultView: window };
    Object.assign(view.containerEl, { ownerDocument: doc });
    app.workspace.setActiveView(view);
    const plugin = new harness.TangrowPlugin(app);
    await plugin.onload();
    const edit = () => app.workspace.trigger('editor-change', view.editor, view);
    edit();
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 0);
    assert.ok(plugin.access.startTrial().ok);
    edit();
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 2000);
    doc.hidden = true;
    advance(5000);
    edit();
    doc.hidden = false;
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 2000);
    advance(3000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 5000);
    await plugin.updateReportSettings({ reportExcludedFolders: [file.path] });
    edit();
    advance(3000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 5000);
    await plugin.updateReportSettings({ reportExcludedFolders: [file.path + '-copy'] });
    edit();
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 7000);
    await plugin.updateReportSettings({ reportExcludedFolders: ['00-Inbox'] });
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 7000);
    await plugin.updateReportSettings({ trackEditingActivity: false });
    advance(2000);
    edit();
    assert.equal((await plugin.loadReport(1)).activity.totalMs, 7000);
    plugin.onunload();
    await plugin.writes;
    const stored = plugin.savedData as { version: number; activity: EditingActivityState };
    assert.equal(stored.version, 5);
    assert.deepEqual(Object.keys(stored.activity).sort(), ['buckets', 'startedAt', 'version']);
    assert.ok(stored.activity.buckets.every((bucket) => Object.keys(bucket).sort().join(',') === 'ms,start'));
    assert.ok(!JSON.stringify(stored.activity).includes(file.path));
    const reloaded = new harness.TangrowPlugin(app);
    reloaded.savedData = structuredClone(plugin.savedData);
    await reloaded.onload();
    assert.equal((await reloaded.loadReport(1)).activity.totalMs, 7000);
    assert.equal(file.content, '# Private text never stored in activity\n');
    assert.deepEqual(app.vault.createdPaths, []);
    assert.deepEqual(app.vault.processedPaths, []);
    reloaded.onunload();
    await reloaded.writes;
  });
});

test('each device keeps its editing time in its own note, and reports add the devices up once', async () => {
  await withEnvironment(async (advance) => {
    const start = (plugin: ReportPlugin) => {
      const view = new harness.MarkdownView();
      view.file = plugin.app.vault.getAbstractFileByPath('00-Inbox/Note.md') as never;
      Object.assign(view.containerEl, { ownerDocument: { hidden: false, hasFocus: () => true, defaultView: window } });
      plugin.app.workspace.setActiveView(view);
      const edit = (ms: number) => { plugin.app.workspace.trigger('editor-change', view.editor, view); advance(ms); plugin.app.workspace.trigger('editor-change', view.editor, view); };
      const flush = async () => { const host = plugin as unknown as { flushActivity(): void; operations: Promise<unknown> }; host.flushActivity(); await host.operations.catch(() => undefined); };
      return { edit, flush };
    };
    const open = async (saved: unknown, app = harness.createMockApp()) => {
      if (!app.vault.getAbstractFileByPath('00-Inbox/Note.md')) app.vault.seedFile('00-Inbox/Note.md', '# Note\n');
      const plugin = new harness.TangrowPlugin(app);
      plugin.savedData = structuredClone(saved);
      await plugin.onload();
      plugin.access.startTrial();
      return { app, plugin, ...start(plugin) };
    };
    const total = async (plugin: ReportPlugin) => (await plugin.loadReport(1)).activity.totalMs;
    const records = (app: MockApp) => app.vault.getMarkdownFiles().filter((file) => file.path.includes('/Records/Activity/'));
    const now = Date.now();
    const shared = { version: 1, startedAt: now - 3_600_000, buckets: [{ start: Math.floor((now - 1_800_000) / 900_000) * 900_000, ms: 60_000 }] };
    const saved = { version: 5, activity: shared, settings: {}, recentOpened: [] };

    const first = await open(saved);
    first.edit(2000);
    await first.flush();
    assert.deepEqual(records(first.app), [], 'no companion folder yet: the time stays on this device');
    assert.equal(await total(first.plugin), 62_000);
    first.app.vault.seedFolder('99-Tangrow');
    first.plugin.settings.supportFolder = '99-Tangrow';
    await first.flush();
    await first.flush();
    assert.equal(records(first.app).length, 1);
    assert.equal(await total(first.plugin), 62_000, 'the note and the local copy are the same time');
    const processed = first.app.vault.processedPaths.length;
    first.edit(3000);
    await first.flush();
    assert.equal(await total(first.plugin), 65_000);
    assert.ok(first.app.vault.processedPaths.length >= processed);
    assert.deepEqual((first.plugin.savedData as { activity: unknown } | null)?.activity ?? shared, shared, 'data.json keeps the earlier time unchanged');

    // Another device with the same data.json and its own storage.
    Object.assign(window, { localStorage: memoryStorage() });
    const second = await open(saved);
    second.app.vault.seedFolder('99-Tangrow');
    second.plugin.settings.supportFolder = '99-Tangrow';
    second.edit(10_000);
    await second.flush();
    const [own] = records(second.app);
    const [other] = records(first.app);
    assert.notEqual(own!.path, other!.path);
    second.app.vault.seedFile(other!.path, other!.content);
    second.app.vault.seedFile(other!.path.replace('.md', ' (conflict).md'), other!.content);
    const report = await second.plugin.loadReport(1);
    assert.equal(report.activity.totalMs, 75_000);
    assert.equal(report.activityDevices, 2);
    assert.ok(!own!.content.includes('Note.md'));

    // An unrelated file at the record path is kept, and nothing is lost.
    own!.content = '# Mine\n';
    second.edit(1000);
    const error = console.error;
    console.error = () => undefined;
    try { await second.flush(); } finally { console.error = error; }
    assert.equal(own!.content, '# Mine\n');
    const kept = second.app.loadLocalStorage('tangrow:editing-activity:v1') as EditingActivityState;
    assert.ok(kept.buckets.reduce((sum, { ms }) => sum + ms, 0) >= 10_000, 'the time stays in the local copy');
    first.plugin.onunload();
    second.plugin.onunload();
  });
});

test('habits changed on another device are adopted instead of being written over', async () => {
  await withEnvironment(async () => {
    const plugin = new harness.TangrowPlugin(harness.createMockApp()) as ReportPlugin & { onExternalSettingsChange(): Promise<void> };
    plugin.savedData = { version: 5, settings: { habits: [{ id: 'read', name: 'Read' }] }, recentOpened: [] };
    await plugin.onload();
    const arrive = async (habits: unknown) => {
      plugin.savedData = { ...plugin.savedData as object, settings: { habits } };
      await plugin.onExternalSettingsChange();
      return plugin.settings.habits;
    };
    const both = [{ id: 'read', name: 'Read' }, { id: 'run', name: 'Run' }];
    assert.deepEqual(await arrive(both), both);
    await plugin.updateReportSettings({ activityGoalMinutes: 45 });
    assert.deepEqual((plugin.savedData as { settings: Settings }).settings.habits, both);
    assert.deepEqual(await arrive([both[1]]), [both[1]], 'archiving travels too');
    assert.deepEqual(await arrive([]), [both[1]], 'a fresh install does not clear the list');
    assert.equal(plugin.settings.activityGoalMinutes, 45, 'other settings are left as they are');
    plugin.onunload();
  });
});

test('extracting a selection links its heading with a sanitized wikilink even when Markdown links are preferred', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const source = app.vault.seedFile('40-Resources/Reference.md', '# Reference\n\n## Pros | Cons [[x]]\n\nSelected idea\n');
    const readCache = app.metadataCache.getFileCache;
    app.metadataCache.getFileCache = (file) => Object.assign(readCache(file), file.path === source.path
      ? { headings: [{ heading: 'Reference', level: 1, position: { start: { line: 0 } } }, { heading: 'Pros | Cons [[x]]', level: 2, position: { start: { line: 2 } } }] }
      : {});
    app.fileManager.generateMarkdownLink = (file) => `[${file.basename}](${file.path})`;
    const plugin = new harness.TangrowPlugin(app);
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    let extracted: CardSource | undefined;
    plugin.openQuickAdd = (_kind, _text, cardSource) => { extracted = cardSource; };
    const items: Array<() => void> = [];
    const item = { setTitle: () => item, setIcon: () => item, onClick: (run: () => void) => { items.push(run); return item; } };
    const menu = { addItem: (build: (entry: typeof item) => void) => { build(item); return menu; } };
    const editor = { getSelection: () => 'Selected idea', getCursor: () => ({ line: 4, ch: 0 }) };
    app.workspace.trigger('editor-menu', menu, editor, { file: source });
    items.at(-1)!();
    assert.deepEqual(extracted, { path: source.path, anchor: '#Pros Cons x' });

    await plugin.createCard('Pros and cons', 'Selected idea', extracted);
    const card = app.vault.getMarkdownFiles().find((file) => file.path === '50-Zettel/Pros and cons.md')!;
    assert.deepEqual(app.metadataCache.getFileCache(card).frontmatter?.tangrow_sources, ['[[40-Resources/Reference#Pros Cons x]]']);
    plugin.onunload();
    await plugin.writes;
  });
});

test('vault events and manual refresh replace report bodies and task labels even with identical file stats', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const path = 'Folder/Checklist.md';
    let file = app.vault.seedFile(path, '- [ ] Alpha\n');
    const plugin = new harness.TangrowPlugin(app);
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const check = async (expected: string, forceRead = false): Promise<void> => {
      assert.equal((await plugin.loadReport(30, forceRead)).data.taskItems[0]?.text, expected);
      plugin.snapshot();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(plugin.snapshot().tasks[0]?.text, expected);
    };
    await check('Alpha');
    file.content = '- [ ] Bravo\n';
    app.vault.trigger('modify', file);
    await check('Bravo');
    file.content = '- [ ] Delta\n';
    app.metadataCache.trigger('changed', file);
    await check('Delta');
    file.content = '- [ ] Omega\n';
    await plugin.action('refresh');
    await check('Omega');
    file.content = '- [ ] Theta\n';
    await check('Theta', true);
    const oldFolder = file.parent!;
    await app.vault.rename(oldFolder, 'Moved');
    const stat = { ...file.stat };
    await app.vault.delete(oldFolder);
    file = app.vault.seedFile(path, '- [ ] Sigma\n');
    Object.assign(file.stat, stat);
    await check('Sigma');
    plugin.onunload();
    await plugin.writes;
  });
});

test('replaced files retire pending report and sidebar reads without publishing old labels', async () => {
  await withEnvironment(async () => {
    const app = harness.createMockApp();
    const path = 'Checklist.md';
    const old = app.vault.seedFile(path, '- [ ] Alpha\n');
    const plugin = new harness.TangrowPlugin(app);
    await plugin.onload();
    const read = app.vault.read.bind(app.vault);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let delayed = 0;
    app.vault.read = async file => {
      const text = await read(file);
      if (file === old) { delayed++; await gate; }
      return text;
    };
    const pending = plugin.loadReport(30);
    plugin.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(delayed, 2);
    await app.vault.delete(old);
    const replacement = app.vault.seedFile(path, '- [ ] Bravo\n');
    Object.assign(replacement.stat, old.stat);
    app.vault.trigger('create', replacement);
    assert.equal((await plugin.loadReport(30)).data.taskItems[0]?.text, 'Bravo');
    plugin.snapshot();
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    assert.equal((await pending).data.taskItems[0]?.text, 'Bravo');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(plugin.snapshot().tasks[0]?.text, 'Bravo');
    plugin.onunload();
    await plugin.writes;
  });
});
