import type { Command, WorkspaceLeaf } from 'obsidian';
import { memoryStorage, testWebLocks } from './obsidian-mock';
import { Access } from '../src/access';
import { signLease, type Lease } from '../src/license/format';
import vector from './fixtures/license-vectors.json';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { QuickKind } from '../src/ai';
import type { RecoveryDraft, StoredRecoveryDraft } from '../src/draft-submissions';
import { baseDefinitions, legacySetupReadmes, setupReadme } from '../src/bases';
import { aggregateReport } from '../src/report-data';
import { prepareChangeSet } from '../src/engine/apply';
import { revisionOf } from '../src/engine/revision';
import type { EngineRuntime } from '../src/engine/runtime';
import type { WorkbenchArea, WorkbenchProject, WorkbenchProjectType } from '../src/project-workbench-data';
import type { ProjectWorkbench } from '../src/project-workbench';
import type { ActionId, CardSource, ComposerState, FocusSession, Locale, NoteKind, Settings, Snapshot, WritingDraft, WritingSaveOrigin } from '../src/types';
import { JOURNAL_PERIODS, type JournalPeriod, type PeriodicSettingsPatch } from '../src/periodic-notes';
import type { FileView as MockFileView, ItemView as MockItemView, MarkdownView as MockMarkdownView, MockApp, Plugin as MockPlugin, TFile as MockFile, TFolder as MockFolder, createMockApp as MockAppFactory } from './obsidian-mock';

type FolderSettingKey = keyof Pick<Settings, 'supportFolder' | 'inboxFolder' | 'projectFolder' | 'areaFolder' | 'resourcesFolder' | 'archiveFolder' | 'journalFolder'>;

interface TestPlugin extends MockPlugin {
  access: Access;
  engine: EngineRuntime;
  quickAdds: Set<InstanceType<Harness['QuickAddModal']>>;
  settings: Settings;
  focus: FocusSession | null;
  scratch: string;
  writes: Promise<unknown>;
  onload(): Promise<void>;
  onunload(): void;
  openOnboarding(onStartup?: boolean): void;
  finishOnboarding(): Promise<void>;
  setup(): Promise<void>;
  openNote(path: string, line?: number): Promise<void>;
  openBase(id: 'captures' | 'inbox'): Promise<void>;
  snapshot(origin?: WorkspaceLeaf): Snapshot;
  workbenchProjects(): WorkbenchProject[];
  workbenchProjectTypes(): WorkbenchProjectType[];
  setWorkbenchProjectType(projectPath: string, type: string | null): Promise<void>;
  workbenchDrafts(): Snapshot['drafts'];
  workbenchAreas(): WorkbenchArea[];
  setWorkbenchProjectArea(projectPath: string, areaPath: string | null): Promise<void>;
  setWorkbenchProjectStatus(projectPath: string, status: 'open' | 'done'): Promise<void>;
  linkWorkbenchNote(notePath: string, projectPath: string): Promise<void>;
  addAreaTask(areaPath: string, title: string): Promise<void>;
  createAreaNote(areaPath: string, title: string): Promise<void>;
  revealWorkbenchPath(path: string): Promise<void>;
  addProjectTask(projectNotePath: string, title: string): Promise<void>;
  completeTask(path: string, line: number, expectedLabel?: string): Promise<void>;
  action(id: ActionId, origin?: WorkspaceLeaf): Promise<void>;
  createNote(kind: NoteKind, title: string, projectFolder?: string, body?: string, projectType?: string): Promise<void>;
  createCard(title: string, body: string, source?: CardSource): Promise<void>;
  createHub(title: string): Promise<void>;
  openCardFromCapture(path: string, beforeOpen?: () => boolean): Promise<boolean>;
  updateFolderSetting(key: FolderSettingKey, path: string): Promise<void>;
  migrateCompanionFolder(): Promise<void>;
  setLanguage(language: Locale, options?: { localizeManagedFiles?: boolean }): Promise<void>;
  updateOrganizingPreferences(patch: { showComingSoon?: boolean; prepareDailyReview?: boolean }): Promise<void>;
  setFlomoToken(value: string): Promise<void>;
  hasFlomoToken(): boolean;
  updateFlomoSettings(patch: { flomoStartDate?: string; flomoAutoSync?: boolean }): Promise<void>;
  loadScratch(): string;
  saveScratch(value: string): void;
  loadWritingDraft(): WritingDraft;
  updateWritingDraft(patch: Partial<Pick<WritingDraft, 'text' | 'title'>>, expectedRevision: number, viewId?: string): boolean;
  beginWritingDraftComposition(viewId: string, expectedRevision: number): boolean;
  endWritingDraftComposition(viewId: string): void;
  submitWritingDraft(expectedRevision: number, origin?: WritingSaveOrigin, rescue?: boolean, projectPath?: string): Promise<void>;
  loadComposer(): ComposerState;
  saveComposer(patch: Partial<ComposerState>): void;
  subscribe(listener: () => void): () => void;
  subscribeComposer(listener: () => void): () => void;
  submitCaptureDraft(rescue?: boolean): Promise<void>;
  loadRecoveryDrafts(): (RecoveryDraft & { saving: boolean })[];
  submitRecoveryDraft(id: string): Promise<void>;
  captureFromUri(params: Record<string, unknown>, now?: number): Promise<void>;
  discardRecoveryDraft(id: string): void;
  openSidebar(options?: { reveal?: boolean }): Promise<void>;
  readCapture(path: string): Promise<string>;
  openPeriodicNote(period: JournalPeriod, date?: string, immersive?: boolean): Promise<void>;
  updateJournalSettings(period: JournalPeriod, format: string, template: string): Promise<void>;
  updatePeriodicSettings(patch: PeriodicSettingsPatch): Promise<void>;
  bindNoteImmersionAction(): void;
  toggleNoteImmersion(view?: MockMarkdownView | null): void;
  startFocus(minutes: number, origin?: WorkspaceLeaf): Promise<void>;
  pauseFocus(): Promise<void>;
  resumeFocus(): Promise<void>;
  cancelFocus(): Promise<void>;
  finishFocus(): Promise<void>;
  addHabit(name: string): Promise<void>;
  archiveHabit(id: string): Promise<void>;
  checkHabit(id: string): Promise<void>;
}
interface Harness {
  TangrowPlugin: new (app: MockApp) => TestPlugin;
  CapturePanel: new (host: TestPlugin, surface: 'immersive' | 'window' | 'sidebar' | 'today') => {
    mount(container: GateElement): void; destroy(): void; refresh(): void; editor: GateElement;
  };
  TangrowSidebar: new (leaf: unknown, host: TestPlugin) => TestSidebar;
  QuickAddModal: new (host: TestPlugin, kind: QuickKind, text: string, source?: CardSource, onDismiss?: () => void) => {
    onOpen(): void; onClose(): void; save(): Promise<void>; suggest(): Promise<void>; setKind(kind: QuickKind): void;
  };
  createMockApp: typeof MockAppFactory;
  TFile: typeof MockFile;
  TFolder: typeof MockFolder;
  MarkdownView: typeof MockMarkdownView;
  FileView: typeof MockFileView;
  ItemView: typeof MockItemView;
  notices: string[];
  yamlBehavior: { parse(content: string): Record<string, unknown> };
  parseBlockYaml(content: string): Record<string, unknown>;
  tooltipBehavior: { set(element: GateElement, text: string): void };
  Platform: { isDesktopApp: boolean; isMacOS: boolean; isMobile?: boolean; isMobileApp?: boolean; isAndroidApp?: boolean; isIosApp?: boolean };
  compositionTiming: { later(callback: () => void, owner: Window): void };
  openCaptureWindow(app: unknown, host: unknown): Promise<void>;
}

interface DraftControl {
  value: string;
  isConnected: boolean;
  readOnly: boolean;
  ownerDocument: { activeElement: DraftControl | null };
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: 'none';
  scrollTop: number;
  setSelectionRange(start: number, end: number): void;
}

interface TestSidebar {
  projectWorkbench: Pick<ProjectWorkbench, 'showProject' | 'showArea' | 'render' | 'renderAreas'>;
  viewId: string;
  scratch: string;
  scratchTitle: string;
  scratchRevision: number;
  scratchEditor?: DraftControl;
  scratchTitleInput?: DraftControl;
  scratchComposition?: { control: DraftControl; dispose(): void; flush(): boolean | undefined };
  contentEl: { empty(): void };
  onOpen(): Promise<void>;
  onClose(): Promise<void>;
  showSection(entry: 'studio' | 'more' | 'more/assistant'): void;
  renderShell(): void;
  observeStatusBar(): void;
  refresh(): void;
  registerInterval(): void;
  clearStudioControls(): void;
  mountStudio(): void;
  mountFocus(): void;
  refreshSection(state: Snapshot): void;
  refreshLanguage(): void;
  renderTaskPreview(pane: GateElement, state: Snapshot, projects: WorkbenchProject[], today: Date): void;
  flushWritingDraft(): void;
}

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundled = await build({
  absWorkingDir: repository,
  stdin: {
    contents: "export { default as TangrowPlugin } from './src/main'; export { TangrowSidebar } from './src/sidebar'; export { CapturePanel } from './src/capture-panel'; export { QuickAddModal } from './src/quick-add'; export { openCaptureWindow } from './src/capture-window'; export { compositionTiming } from './src/draft-composition'; export * from './tests/obsidian-mock';",
    resolveDir: repository,
    sourcefile: 'integration-entry.ts',
    loader: 'ts'
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  // Development tasks are registered so the command classification test covers them too.
  define: { __TANGROW_DEV_TASKS__: 'true' },
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundled.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const harness = moduleObject.exports as Harness;
// Settle each composition at once; tests that check the deferred verdict install their own queue.
const nativeCompositionTiming = harness.compositionTiming.later;
harness.compositionTiming.later = callback => callback();

function createPlugin(): { plugin: TestPlugin; app: MockApp } {
  const app = harness.createMockApp();
  const plugin = new harness.TangrowPlugin(app);
  Object.assign(plugin, { access: { canUse: () => true, subscribe: () => () => {}, snapshot: () => ({ state: 'active' }) } });
  return { plugin, app };
}

function readFocus(plugin: TestPlugin): FocusSession | null {
  return structuredClone(plugin.focus);
}

function focusFiles(app: MockApp): MockFile[] {
  return app.vault.getMarkdownFiles().filter((file) => file.path.includes('/Records/Focus/'));
}

async function withClock(run: (advance: (minutes: number) => void) => Promise<void>): Promise<void> {
  const originalNow = Date.now;
  let now = Date.UTC(2026, 10, 8, 10, 0);
  Date.now = () => now;
  try { await run((minutes) => { now += minutes * 60_000; }); }
  finally { Date.now = originalNow; }
}

function mockFrontmatterWrites(app: MockApp): void {
  Object.assign(app.fileManager, {
    processFrontMatter: async (file: MockFile, update: (fields: Record<string, unknown>) => void): Promise<void> => {
      await app.vault.process(file, (content) => {
        const fields = { ...app.metadataCache.getFileCache(file).frontmatter };
        update(fields);
        const body = content.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '');
        const frontmatter = Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
        return `---\n${frontmatter}\n---\n${body}`;
      });
    }
  });
}

test('pinning records the action time and repinning replaces it without changing other note data', async () => {
  await withClock(async (advance) => {
    const { plugin, app } = createPlugin();
    const body = '\n# Original heading\n\nOriginal body with [[Internal link]].\n';
    const properties = { title: 'Original title', tags: ['reading', 'reference'], source: 'https://example.com/article' };
    const frontmatter = Object.entries(properties).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
    const note = app.vault.seedFile('00-Inbox/Pinned note.md', `---\n${frontmatter}\n---\n${body}`);
    const originalPath = note.path;
    const originalCreated = note.stat.ctime;
    app.workspace.setActiveFile(note);
    mockFrontmatterWrites(app);

    const firstPinnedAt = new Date(Date.now()).toISOString();
    await plugin.action('toggle-pin');
    assert.deepEqual(app.metadataCache.getFileCache(note).frontmatter, { ...properties, tangrow_pin: true, tangrow_pinned_at: firstPinnedAt });
    assert.equal(plugin.snapshot().activePinned, true);

    advance(60);
    await plugin.action('toggle-pin');
    assert.deepEqual(app.metadataCache.getFileCache(note).frontmatter, properties);
    assert.equal(plugin.snapshot().activePinned, false);

    advance(60);
    const secondPinnedAt = new Date(Date.now()).toISOString();
    await plugin.action('toggle-pin');
    assert.notEqual(secondPinnedAt, firstPinnedAt);
    assert.deepEqual(app.metadataCache.getFileCache(note).frontmatter, { ...properties, tangrow_pin: true, tangrow_pinned_at: secondPinnedAt });
    assert.equal(note.content.replace(/^---\n[\s\S]*?\n---\n/, ''), body);
    assert.equal(note.path, originalPath);
    assert.equal(note.stat.ctime, originalCreated);
    assert.deepEqual(app.vault.createdPaths, []);
  });
});

test('reading reports leaves legacy pins untouched and unpinning removes stale pin dates', async () => {
  await withClock(async () => {
    const { plugin, app } = createPlugin();
    const legacy = app.vault.seedFile('00-Inbox/Legacy pin.md', '---\ntangrow_pin: true\ntitle: "Legacy title"\n---\n\n# Legacy pin\n');
    const dated = app.vault.seedFile('00-Inbox/Dated pin.md', '---\ntangrow_pin: true\ntangrow_pinned_at: "invalid legacy date"\nsource: "https://example.com"\n---\n\n# Dated pin\n');
    const before = currentContents(app);
    const report = aggregateReport(app.vault.getMarkdownFiles().map((file) => ({
      path: file.path,
      name: file.basename,
      created: file.stat.ctime,
      modified: file.stat.mtime,
      frontmatter: app.metadataCache.getFileCache(file).frontmatter
    })), plugin.settings);
    assert.equal(report.counts.pins, 2);
    assert.deepEqual(currentContents(app), before);
    assert.deepEqual(app.vault.processedPaths, []);

    mockFrontmatterWrites(app);
    app.workspace.setActiveFile(legacy);
    await plugin.action('toggle-pin');
    assert.deepEqual(app.metadataCache.getFileCache(legacy).frontmatter, { title: 'Legacy title' });
    assert.equal(legacy.content.endsWith('\n\n# Legacy pin\n'), true);

    app.workspace.setActiveFile(dated);
    await plugin.action('toggle-pin');
    assert.deepEqual(app.metadataCache.getFileCache(dated).frontmatter, { source: 'https://example.com' });
    assert.equal(dated.content.endsWith('\n\n# Dated pin\n'), true);
  });
});

test('setup creates only missing companion files and is repeatable', async () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('20-Project/Existing project/Existing note.md', '# Existing note\n\nOriginal content.\n');
  const basePath = `${plugin.settings.supportFolder}/Tangrow Notes.base`;
  const customizedBase = app.vault.seedFile(basePath, 'views:\n  - type: table\n    name: My custom view\n');
  const originalNote = note.content;
  const originalBase = customizedBase.content;
  await plugin.setup();
  const created = [...app.vault.createdPaths];
  await plugin.setup();
  assert.deepEqual(app.vault.createdPaths, created);
  assert.equal(note.content, originalNote);
  assert.equal(customizedBase.content, originalBase);
  assert.equal(app.vault.getFiles().filter((file) => file.extension === 'base').length, 13);
  assert.ok(app.vault.getAbstractFileByPath(`${plugin.settings.supportFolder}/README.md`) instanceof harness.TFile);
  assert.equal(app.vault.getAbstractFileByPath(note.path), note);
});

test('failed focus state saves roll back start, pause, resume and discard', async () => {
  await withClock(async (advance) => {
    const { plugin } = createPlugin();
    plugin.saveFailures = 1;
    await assert.rejects(plugin.startFocus(25), /Simulated settings write failure/);
    assert.equal(plugin.focus, null);
    await plugin.startFocus(25);
    const running = readFocus(plugin);
    assert.ok(running);
    advance(5);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.pauseFocus(), /Simulated settings write failure/);
    assert.deepEqual(plugin.focus, running);
    await plugin.pauseFocus();
    const paused = readFocus(plugin);
    assert.equal(paused?.endsAt, null);
    advance(10);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.resumeFocus(), /Simulated settings write failure/);
    assert.deepEqual(plugin.focus, paused);
    await plugin.resumeFocus();
    const resumed = readFocus(plugin);
    assert.ok(resumed?.endsAt);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.cancelFocus(), /Simulated settings write failure/);
    assert.deepEqual(plugin.focus, resumed);
    await plugin.cancelFocus();
    assert.equal(plugin.focus, null);
  });
});

test('concurrent and repeated focus finishes create exactly one completed record', async () => {
  await withClock(async (advance) => {
    const { plugin, app } = createPlugin();
    await plugin.startFocus(25);
    const sessionId = plugin.focus!.id;
    advance(5);
    await Promise.all([plugin.finishFocus(), plugin.finishFocus(), plugin.finishFocus()]);
    await plugin.finishFocus();
    assert.equal(focusFiles(app).length, 1);
    assert.equal(plugin.focus, null);
    const record = focusFiles(app)[0]!;
    assert.ok(record.path.endsWith(`/${sessionId}.md`));
    assert.equal(app.metadataCache.getFileCache(record).frontmatter?.tangrow_session_id, sessionId);
    assert.equal(app.metadataCache.getFileCache(record).frontmatter?.tangrow_minutes, 5);
  });
});

test('a saved focus record survives a failed session-clear save and retry does not duplicate it', async () => {
  await withClock(async (advance) => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    await plugin.startFocus(25);
    const session = readFocus(plugin);
    advance(3);
    plugin.saveFailures = 1;
    await assert.rejects(plugin.finishFocus(), /Simulated settings write failure/);
    assert.equal(plugin.focus?.id, session?.id);
    assert.equal(plugin.focus?.endsAt, null);
    assert.equal(plugin.focus?.remainingMs, 22 * 60_000);
    assert.equal(focusFiles(app).length, 1);
    const originalContent = focusFiles(app)[0]!.content;
    advance(2);
    await plugin.finishFocus();
    assert.equal(plugin.focus, null);
    assert.equal(focusFiles(app).length, 1);
    assert.equal(focusFiles(app)[0]!.content, originalContent);
    assert.equal(harness.notices.at(-1), 'Focus saved: 3 minutes.');
  });
});

test('occupied focus record paths are rejected without losing the active session', async () => {
  for (const occupiedBy of ['file', 'folder'] as const) {
    const { plugin, app } = createPlugin();
    await plugin.startFocus(25);
    const session = readFocus(plugin);
    const recordPath = `${plugin.settings.supportFolder}/Records/Focus/${session!.id}.md`;
    if (occupiedBy === 'file') app.vault.seedFile(recordPath, '# This file belongs to the user\n');
    else app.vault.seedFolder(recordPath);
    await assert.rejects(plugin.finishFocus(), /occupied|different|conflict|existing|record/i);
    assert.deepEqual(plugin.focus, session);
    if (occupiedBy === 'file') assert.equal((app.vault.getAbstractFileByPath(recordPath) as MockFile).content, '# This file belongs to the user\n');
    else assert.ok(app.vault.getAbstractFileByPath(recordPath) instanceof harness.TFolder);
  }
});

test('concurrent same-day habit check-ins create a single record', async () => {
  const { plugin, app } = createPlugin();
  const id = '123e4567-e89b-42d3-a456-426614174000';
  plugin.settings.habits = [{ id, name: 'Read a page' }];
  await Promise.all(Array.from({ length: 8 }, () => plugin.checkHabit(id)));
  await plugin.checkHabit(id);
  const records = app.vault.getMarkdownFiles().filter((file) => file.path.includes('/Records/Habits/'));
  assert.equal(records.length, 1);
  const properties = app.metadataCache.getFileCache(records[0]!).frontmatter;
  assert.equal(properties?.tangrow_habit_id, id);
  assert.equal(properties?.tangrow_kind, 'habit');
  assert.equal(properties?.tangrow_habit, 'Read a page');
});

function generatedFiles(settings: Settings): Map<string, string> {
  return new Map([
    ...baseDefinitions(settings).map((base) => [`${settings.supportFolder}/${base.filename}`, base.content] as const),
    [`${settings.supportFolder}/README.md`, setupReadme(settings)]
  ]);
}

function currentContents(app: MockApp): Map<string, string> {
  return new Map(app.vault.getFiles().map((file) => [file.path, file.content]));
}

test('language switches update exact generated presentation reversibly without changing file paths', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  await plugin.setup();
  const original = currentContents(app);
  const paths = [...app.vault.entries.keys()].sort();
  const created = [...app.vault.createdPaths];
  await plugin.setLanguage('zh-CN');
  assert.equal(plugin.settings.language, 'zh-CN');
  assert.deepEqual(currentContents(app), generatedFiles(plugin.settings));
  assert.notDeepEqual(currentContents(app), original);
  assert.equal(app.vault.processedPaths.length, 14);
  assert.deepEqual([...app.vault.entries.keys()].sort(), paths);
  assert.deepEqual(app.vault.createdPaths, created);
  const processed = [...app.vault.processedPaths];
  await plugin.setLanguage('zh-CN');
  assert.deepEqual(app.vault.processedPaths, processed);
  await plugin.setLanguage('en');
  assert.deepEqual(currentContents(app), original);
  assert.deepEqual([...app.vault.entries.keys()].sort(), paths);
  assert.deepEqual(app.vault.createdPaths, created);
});

for (const [from, to] of [['en', 'zh-CN'], ['zh-CN', 'en']] as const) {
  for (const move of [false, true]) {
    test(`language switches translate qualified ${from} guides ${move ? 'after moving' : 'in place'} without shortening links`, async () => {
      for (const version of [0, 1, 2]) {
        const { plugin, app } = createPlugin();
        plugin.settings.language = from;
        if (move) plugin.settings.supportFolder = 'Companion/Nested';
        const settings = plugin.settings;
        const guide = [setupReadme(settings), ...legacySetupReadmes(settings)][version]!;
        await plugin.setup();
        const file = app.vault.getAbstractFileByPath(`${settings.supportFolder}/README.md`);
        assert.ok(file instanceof harness.TFile);
        file.content = guide;
        const qualify = (text: string, folder: string) => text.replaceAll('[[Tangrow ', `[[${folder}/Tangrow `);
        if (move) {
          const rename = app.fileManager.renameFile;
          app.fileManager.renameFile = async (entry, destination) => {
            await rename(entry, destination);
            file.content = qualify(file.content, destination);
          };
          await plugin.migrateCompanionFolder();
          assert.equal(file.path, '99-Tangrow/README.md');
          assert.equal(file.content, qualify(setupReadme(plugin.settings), plugin.settings.supportFolder));
        } else {
          file.content = qualify(guide, settings.supportFolder);
        }
        for (const language of [to, from]) {
          await plugin.setLanguage(language);
          assert.equal(file.content, qualify(setupReadme(plugin.settings), plugin.settings.supportFolder));
        }
      }
    });
  }
}

test('language switches skip edited, foreign, and opted-out qualified guides', async () => {
  for (const variant of ['edited', 'foreign', 'alias', 'opt-out']) {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const folder = plugin.settings.supportFolder;
    const target = variant === 'foreign' ? 'Elsewhere' : folder;
    let guide = legacySetupReadmes(plugin.settings)[0]!.replace('[[Tangrow Notes.base|', `[[${target}/Tangrow Notes.base|`);
    if (variant === 'edited') guide += 'Personal notes';
    if (variant === 'alias') guide = guide.replace('Notes.base|', 'Notes.base|Custom ');
    const file = app.vault.seedFile(`${folder}/README.md`, guide);
    await plugin.setLanguage('zh-CN', { localizeManagedFiles: variant !== 'opt-out' });
    assert.equal(file.content, guide);
    assert.ok(!app.vault.processedPaths.includes(file.path));
  }
});

test('the welcome guide can change language without rewriting existing generated files', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  await plugin.setup();
  const original = currentContents(app);
  await plugin.setLanguage('zh-CN', { localizeManagedFiles: false });
  assert.equal(plugin.settings.language, 'zh-CN');
  assert.deepEqual(currentContents(app), original);
  assert.deepEqual(app.vault.processedPaths, []);
});

test('first load leaves generated files untouched while selecting the default language', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    for (const [path, content] of generatedFiles({ ...plugin.settings, language: 'en' })) app.vault.seedFile(path, content);
    const original = currentContents(app);
    await plugin.onload();
    assert.equal(plugin.settings.language, 'zh-CN');
    assert.deepEqual(currentContents(app), original);
    assert.deepEqual(app.vault.processedPaths, []);
  });
});

test('language switches never process customized Bases, customized support instructions or user notes', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  const customBasePath = `${plugin.settings.supportFolder}/Tangrow Notes.base`;
  const customReadmePath = `${plugin.settings.supportFolder}/README.md`;
  const customBase = app.vault.seedFile(customBasePath, 'views:\n  - type: table\n    name: My handwritten view\n');
  const customReadme = app.vault.seedFile(customReadmePath, '# My companion instructions\n\nKeep my text exactly.\n');
  const note = app.vault.seedFile('20-Project/Existing project/User note.md', '# My own note\n\nKeep its wording and location.\n');
  await plugin.setup();
  const customContents = new Map([customBase, customReadme, note].map((file) => [file.path, file.content]));
  const customTimes = new Map([customBase, customReadme, note].map((file) => [file.path, file.stat.mtime]));
  const originalPaths = [...app.vault.entries.keys()].sort();
  await plugin.setLanguage('zh-CN');
  const expected = generatedFiles(plugin.settings);
  for (const file of app.vault.getFiles()) {
    assert.equal(file.content, customContents.get(file.path) ?? expected.get(file.path), file.path);
  }
  await plugin.setLanguage('en');
  for (const file of [customBase, customReadme, note]) {
    assert.equal(file.content, customContents.get(file.path), file.path);
    assert.equal(file.stat.mtime, customTimes.get(file.path), file.path);
    assert.ok(!app.vault.processedPaths.includes(file.path), file.path);
  }
  assert.equal(app.vault.processedPaths.length, 24);
  assert.deepEqual([...app.vault.entries.keys()].sort(), originalPaths);
});

test('failed language saves restore the locale before any generated file is processed', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  await plugin.setup();
  const original = currentContents(app);
  const modified = new Map(app.vault.getFiles().map((file) => [file.path, file.stat.mtime]));
  plugin.saveFailures = 1;
  await assert.rejects(plugin.setLanguage('zh-CN'), /Simulated settings write failure/);
  assert.equal(plugin.settings.language, 'en');
  assert.deepEqual(currentContents(app), original);
  assert.deepEqual(app.vault.processedPaths, []);
  assert.deepEqual(new Map(app.vault.getFiles().map((file) => [file.path, file.stat.mtime])), modified);
  await plugin.setLanguage('zh-CN');
  assert.deepEqual(currentContents(app), generatedFiles(plugin.settings));
});

// Earlier releases differ from the current Base only below the top level, which the flat mock reader cannot see.
async function withBlockYaml(run: () => Promise<void>): Promise<void> {
  const flat = harness.yamlBehavior.parse;
  harness.yamlBehavior.parse = harness.parseBlockYaml;
  try { await run(); } finally { harness.yamlBehavior.parse = flat; }
}

function inboxBase(settings: Settings): { path: string; current: string; legacy: string } {
  const definition = baseDefinitions(settings).find((base) => base.id === 'inbox')!;
  return { path: `${settings.supportFolder}/${definition.filename}`, current: definition.content, legacy: definition.legacyContents[0]! };
}

/** Seeds every generated file at its current version except the Inbox Base, which gets `inbox`. */
function seedWithInbox(app: MockApp, settings: Settings, inbox: string): void {
  const { path } = inboxBase(settings);
  for (const [file, content] of generatedFiles(settings)) app.vault.seedFile(file, file === path ? inbox : content);
}

test('opening the Inbox Base upgrades an untouched earlier version once and touches nothing else', async () => {
  await withBlockYaml(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const inbox = inboxBase(plugin.settings);
    seedWithInbox(app, plugin.settings, inbox.legacy);
    app.vault.seedFile('00-Inbox/Capture.md', '---\ntangrow_kind: capture\n---\nKeep this capture.\n');
    const before = currentContents(app);
    await plugin.openBase('inbox');
    assert.equal(app.workspace.rootOpenedFiles.at(-1), inbox.path);
    assert.deepEqual(app.vault.processedPaths, [inbox.path]);
    const after = currentContents(app);
    assert.equal(after.get(inbox.path), inbox.current);
    for (const [path, content] of before) if (path !== inbox.path) assert.equal(after.get(path), content, path);
    await plugin.openBase('inbox');
    await plugin.setup();
    await plugin.setLanguage('en');
    assert.deepEqual(app.vault.processedPaths, [inbox.path]);
    assert.deepEqual(app.vault.createdPaths, []);
    assert.equal(harness.notices.at(-1), 'Tangrow: created 0 Bases. Existing files were preserved.');
  });
});

test('setup creates missing Bases and upgrades an untouched earlier Inbox Base', async () => {
  await withBlockYaml(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const inbox = inboxBase(plugin.settings);
    app.vault.seedFile(inbox.path, inbox.legacy);
    await plugin.setup();
    assert.deepEqual(currentContents(app), generatedFiles(plugin.settings));
    assert.deepEqual(app.vault.processedPaths, [inbox.path]);
    assert.equal(harness.notices.at(-1), 'Tangrow: created 12 Bases and updated 1 unmodified Bases to the current version. Customized Bases were left unchanged.');
    assert.equal(plugin.snapshot().supportReady, true);
  });
});

test('customized Inbox Bases survive setup, opening and language switches', async () => {
  await withBlockYaml(async () => {
    const customizations: ((legacy: string) => string)[] = [
      (legacy) => legacy.replace('file.inFolder(\\"00-Inbox\\")', 'file.inFolder(\\"00-Inbox/Today\\")'),
      (legacy) => legacy.replace('    name: "Inbox"', '    name: "Morning inbox"'),
      (legacy) => `${legacy}  - type: cards\n    name: "Gallery"\n`,
      (legacy) => `# Keep my comment\n${legacy}`
    ];
    for (const customize of customizations) {
      const { plugin, app } = createPlugin();
      plugin.settings.language = 'en';
      const inbox = inboxBase(plugin.settings);
      const custom = customize(inbox.legacy);
      assert.notEqual(custom, inbox.legacy);
      seedWithInbox(app, plugin.settings, custom);
      const file = app.vault.getAbstractFileByPath(inbox.path) as MockFile;
      const modified = file.stat.mtime;
      await plugin.openBase('inbox');
      await plugin.setup();
      await plugin.setLanguage('zh-CN');
      await plugin.openBase('inbox');
      await plugin.setLanguage('en');
      assert.equal(file.content, custom);
      assert.equal(file.stat.mtime, modified);
      assert.ok(!app.vault.processedPaths.includes(inbox.path), custom);
      assert.equal(app.vault.processedPaths.length, 26);
      assert.equal(app.workspace.rootOpenedFiles.at(-1), inbox.path);
    }
  });
});

test('language switches move an untouched earlier Inbox Base to the current version in the new language', async () => {
  await withBlockYaml(async () => {
    for (const [from, to] of [['en', 'zh-CN'], ['zh-CN', 'en']] as const) {
      const { plugin, app } = createPlugin();
      plugin.settings.language = from;
      seedWithInbox(app, plugin.settings, inboxBase(plugin.settings).legacy);
      await plugin.setLanguage(to);
      assert.deepEqual(currentContents(app), generatedFiles(plugin.settings));
      assert.equal(app.vault.processedPaths.length, 14);
      await plugin.setLanguage(from);
      assert.deepEqual(currentContents(app), generatedFiles(plugin.settings));
    }
  });
});

test('loading the plugin never upgrades an earlier Inbox Base', async () => {
  await withBlockYaml(() => withWindow(async () => {
    const { plugin, app } = createPlugin();
    seedWithInbox(app, plugin.settings, inboxBase(plugin.settings).legacy);
    const original = currentContents(app);
    await plugin.onload();
    assert.equal(plugin.settings.language, 'zh-CN');
    assert.deepEqual(currentContents(app), original);
    assert.deepEqual(app.vault.processedPaths, []);
    plugin.onunload();
  }));
});

test('an invalid companion folder opens an earlier Inbox Base without upgrading it', async () => {
  await withBlockYaml(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    plugin.settings.supportFolder = plugin.settings.projectFolder;
    const inbox = inboxBase(plugin.settings);
    app.vault.seedFile(inbox.path, inbox.legacy);
    await plugin.openBase('inbox');
    assert.equal(app.workspace.rootOpenedFiles.at(-1), inbox.path);
    assert.equal((app.vault.getAbstractFileByPath(inbox.path) as MockFile).content, inbox.legacy);
    assert.deepEqual(app.vault.processedPaths, []);
  });
});

test('organizing preferences serialize edits, roll back a failed save and reject locked edits', async () => {
  const { plugin, app } = createPlugin();
  const preferences = ({ showComingSoon, prepareDailyReview }: Settings) => ({ showComingSoon, prepareDailyReview });
  const updates: ReturnType<typeof preferences>[] = [];
  const unsubscribe = plugin.subscribe(() => updates.push(preferences(plugin.settings)));
  await Promise.all([
    plugin.updateOrganizingPreferences({ showComingSoon: false }),
    plugin.updateOrganizingPreferences({ prepareDailyReview: true })
  ]);
  assert.deepEqual(updates, [
    { showComingSoon: false, prepareDailyReview: false },
    { showComingSoon: false, prepareDailyReview: true }
  ]);
  const saved = preferences((plugin.savedData as { settings: Settings }).settings);
  assert.deepEqual(saved, { showComingSoon: false, prepareDailyReview: true });
  plugin.saveFailures = 1;
  await assert.rejects(plugin.updateOrganizingPreferences({ showComingSoon: true, prepareDailyReview: false }), /Simulated settings write failure/);
  assert.deepEqual(preferences(plugin.settings), saved);
  assert.deepEqual(updates.at(-1), saved);

  const writes = plugin.saveCalls;
  Object.assign(plugin.access, { canUse: () => false });
  await assert.rejects(plugin.updateOrganizingPreferences({ showComingSoon: true }), /Activate Tangrow/);
  assert.equal(plugin.saveCalls, writes);
  assert.deepEqual(preferences((plugin.savedData as { settings: Settings }).settings), saved);
  assert.deepEqual(app.vault.createdPaths, []);
  assert.deepEqual(app.vault.processedPaths, []);
  unsubscribe();
});

test('language switches retain scratch text and a paused focus session in memory and persisted data', async () => {
  await withClock(async (advance) => {
    const { plugin } = createPlugin();
    plugin.settings.language = 'en';
    plugin.scratch = 'An unfinished thought with {literal} text.\nA second paragraph.';
    const scratch = plugin.loadScratch();
    await plugin.startFocus(25);
    advance(4);
    await plugin.pauseFocus();
    const paused = readFocus(plugin);
    assert.equal(paused?.remainingMs, 21 * 60_000);
    for (const language of ['zh-CN', 'en'] as const) {
      advance(2);
      await plugin.setLanguage(language);
      assert.equal(plugin.loadScratch(), scratch);
      assert.deepEqual(plugin.focus, paused);
      const saved = plugin.savedData as { settings: Settings; focus: FocusSession; scratch: string };
      assert.equal(saved.settings.language, language);
      assert.equal(saved.scratch, scratch);
      assert.deepEqual(saved.focus, paused);
    }
  });
});

interface TestTimers {
  flush(): void;
  /** Runs only the pending timers whose delay is at most `ms`. */
  elapse(ms: number): void;
}

async function withWindow(run: (timers: TestTimers) => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let nextId = 1;
  const timeouts = new Map<number, () => void>();
  const delays = new Map<number, number>();
  const fakeWindow = Object.assign(new EventTarget(), {
    localStorage: memoryStorage(),
    navigator: { locks: testWebLocks() },
    setTimeout(callback: () => void, delay = 0): number { const id = nextId++; timeouts.set(id, callback); delays.set(id, delay); return id; },
    clearTimeout(id: number | undefined): void { if (id !== undefined) timeouts.delete(id); },
    setInterval(): number { return nextId++; },
    clearInterval(): void {}
  });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });
  try {
    await run({
      flush: () => {
        const callbacks = [...timeouts.values()];
        timeouts.clear();
        callbacks.forEach((callback) => callback());
      },
      elapse: (ms) => {
        const due = [...timeouts].filter(([id]) => (delays.get(id) ?? 0) <= ms);
        for (const [id] of due) timeouts.delete(id);
        due.forEach(([, callback]) => callback());
      }
    });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'window', descriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

test('the vault checks access on reconnect and when a main or popout window returns to the foreground', async () => {
  await withWindow(async () => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    Object.assign(window, { document });
    const { app, plugin } = createPlugin();
    Object.assign(plugin, {
      registerDomEvent: (target: EventTarget, name: string, handler: EventListener) => target.addEventListener(name, handler)
    });
    await plugin.onload();
    const wakes: string[] = [];
    plugin.access.onResume = reason => { wakes.push(reason); };
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    document.visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    const popout = Object.assign(new EventTarget(), { document: new EventTarget() });
    app.workspace.trigger('window-open', {}, popout);
    popout.dispatchEvent(new Event('focus'));
    assert.deepEqual(wakes, ['online', 'foreground', 'foreground', 'foreground']);
    plugin.onunload();
  });
});

test('legacy composer defaults preserve scratch text and debounced patches recover after reload', async () => {
  await withWindow(async (timers) => {
    const { plugin } = createPlugin();
    plugin.savedData = { version: 1, settings: { ...plugin.settings, language: 'en' }, focus: null, scratch: 'The existing scratch body.' };
    await plugin.onload();
    assert.deepEqual(plugin.loadComposer(), { capture: '', scratchTitle: '' });
    assert.equal(plugin.loadScratch(), 'The existing scratch body.');
    const initialSaves = plugin.saveCalls;
    plugin.saveComposer({ capture: 'An unfinished capture.' });
    plugin.saveComposer({ scratchTitle: 'A working title' });
    plugin.saveComposer({ capture: 'The latest unfinished capture.' });
    plugin.saveScratch('A revised scratch body.');
    assert.equal(plugin.saveCalls, initialSaves);
    assert.deepEqual(plugin.loadComposer(), { capture: 'The latest unfinished capture.', scratchTitle: 'A working title' });
    const detached = plugin.loadComposer();
    detached.capture = 'An accidental caller mutation.';
    assert.equal(plugin.loadComposer().capture, 'The latest unfinished capture.');
    timers.flush();
    await plugin.writes;
    assert.equal(plugin.saveCalls, initialSaves + 1);
    const { plugin: reopened } = createPlugin();
    reopened.savedData = structuredClone(plugin.savedData);
    await reopened.onload();
    assert.deepEqual(reopened.loadComposer(), { capture: 'The latest unfinished capture.', scratchTitle: 'A working title' });
    assert.equal(reopened.loadScratch(), 'A revised scratch body.');
  });
});

test('failed habit creation and archival roll back so a retry can succeed', async () => {
  const { plugin } = createPlugin();
  plugin.saveFailures = 1;
  await assert.rejects(plugin.addHabit('Read a page'), /Simulated settings write failure/);
  assert.equal(plugin.settings.habits.length, 0);
  await plugin.addHabit('Read a page');
  assert.equal(plugin.settings.habits.length, 1);
  const habit = structuredClone(plugin.settings.habits[0]!);
  const saved = structuredClone(plugin.savedData);
  plugin.saveFailures = 1;
  await assert.rejects(plugin.archiveHabit(habit.id), /Simulated settings write failure/);
  assert.deepEqual(plugin.settings.habits, [habit]);
  assert.deepEqual(plugin.savedData, saved);
  await plugin.archiveHabit(habit.id);
  assert.deepEqual(plugin.settings.habits, []);
  assert.deepEqual((plugin.savedData as { settings: Settings }).settings.habits, []);
});

test('editor actions prefer the active split, then the recent editor, then the first matching editor', async () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('00-Inbox/Shared note.md', '# Shared note\n');
  const left = new harness.MarkdownView();
  const right = new harness.MarkdownView();
  left.file = note;
  right.file = note;
  app.workspace.rootLeaves.push({ view: left }, { view: right });
  app.workspace.setActiveView(left);
  app.workspace.setMostRecentLeaf({ view: right });
  await plugin.action('timestamp');
  assert.equal(left.inserted.length, 1);
  assert.equal(right.inserted.length, 0);
  app.workspace.setActiveView(null);
  app.workspace.setMostRecentLeaf({ view: right });
  await plugin.action('fold');
  assert.deepEqual(right.commands, ['foldAll']);
  assert.deepEqual(left.commands, []);
  const fileView = new harness.FileView();
  fileView.file = note;
  app.workspace.setMostRecentLeaf({ view: fileView });
  await plugin.action('unfold');
  assert.deepEqual(left.commands, ['unfoldAll']);
  assert.deepEqual(right.commands, ['foldAll']);
});

test('sidebar file tools display, copy and edit the note in the originating window', async () => {
  const { plugin, app } = createPlugin();
  const localWindow = {};
  const otherWindow = {};
  const localDocument = {};
  const otherDocument = {};
  const local = new harness.MarkdownView();
  local.file = app.vault.seedFile('00-Inbox/Sidebar window.md', '# Sidebar window\n');
  local.editor.setValue(local.file.content);
  const other = new harness.MarkdownView();
  other.file = app.vault.seedFile('00-Inbox/Other window.md', '---\ntangrow_pin: true\n---\n\n# Other window\n');
  other.editor.setValue(other.file.content);
  const sidebar = new harness.ItemView();
  Object.assign(local.containerEl, { ownerDocument: localDocument });
  Object.assign(sidebar.containerEl, { ownerDocument: localDocument });
  Object.assign(other.containerEl, { ownerDocument: otherDocument });
  const localLeaf = { view: local, getContainer: () => localWindow };
  const otherLeaf = { view: other, getContainer: () => otherWindow };
  const sidebarLeaf = { view: sidebar, getContainer: () => localWindow };
  const origin = sidebarLeaf as unknown as WorkspaceLeaf;
  app.workspace.rootLeaves.push(sidebarLeaf, localLeaf, otherLeaf);
  app.workspace.setActiveView(other);
  const requested: unknown[] = [];
  app.workspace.getMostRecentLeaf = (container) => {
    requested.push(container);
    return container === localWindow ? localLeaf : otherLeaf;
  };

  assert.equal(plugin.snapshot().active?.path, other.file.path);
  assert.equal(plugin.snapshot(origin).active?.path, local.file.path);
  assert.equal(plugin.snapshot(origin).activePinned, false);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const copied: string[] = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { clipboard: { writeText: async (text: string): Promise<void> => { copied.push(text); } } }
  });
  try {
    await plugin.action('copy-path', origin);
    await plugin.action('copy-path');
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
  assert.deepEqual(copied, [local.file.path, other.file.path]);
  await plugin.action('title-date', origin);
  assert.match(local.editor.getValue(), /^# Sidebar window · \d{4}-\d{2}-\d{2}\n/);
  await plugin.action('timestamp', origin);
  assert.equal(local.inserted.length, 1);
  assert.equal(other.inserted.length, 0);
  assert.equal(other.editor.getValue(), other.file.content);
  await plugin.action('toggle-pin', origin);
  assert.deepEqual(app.vault.processedPaths, [local.file.path]);
  assert.equal(plugin.snapshot(origin).activePinned, true);
  await plugin.startFocus(25, origin);
  assert.equal(plugin.focus?.filePath, local.file.path);
  assert.ok(requested.includes(localWindow));
});

test('scoped fallback ignores other windows and does not choose between multiple local notes', async () => {
  const { plugin, app } = createPlugin();
  const localWindow = {};
  const otherWindow = {};
  const localDocument = {};
  const otherDocument = {};
  const local = new harness.MarkdownView();
  local.file = app.vault.seedFile('00-Inbox/Local.md', '# Local\n');
  const other = new harness.MarkdownView();
  other.file = app.vault.seedFile('00-Inbox/Other.md', '# Other\n');
  const sidebarLeaf = { view: new harness.ItemView(), getContainer: () => localWindow };
  Object.assign(local.containerEl, { ownerDocument: localDocument });
  Object.assign(sidebarLeaf.view.containerEl, { ownerDocument: localDocument });
  Object.assign(other.containerEl, { ownerDocument: otherDocument });
  const localLeaf = { view: local, getContainer: () => localWindow };
  const otherLeaf = { view: other, getContainer: () => otherWindow };
  const origin = sidebarLeaf as unknown as WorkspaceLeaf;
  app.workspace.getMostRecentLeaf = () => otherLeaf;
  app.workspace.rootLeaves.push(sidebarLeaf, otherLeaf);
  assert.equal(plugin.snapshot(origin).active, null);
  await assert.rejects(plugin.action('timestamp', origin), /Open a Markdown note first/);
  await plugin.startFocus(25, origin);
  assert.equal(plugin.focus?.filePath, null);

  app.workspace.rootLeaves.push(localLeaf);
  assert.equal(plugin.snapshot(origin).active?.path, local.file.path);
  await plugin.action('fold', origin);
  assert.deepEqual(local.commands, ['foldAll']);

  const another = new harness.MarkdownView();
  another.file = app.vault.seedFile('00-Inbox/Another.md', '# Another\n');
  Object.assign(another.containerEl, { ownerDocument: localDocument });
  const anotherLeaf = { view: another, getContainer: () => localWindow };
  app.workspace.rootLeaves.push(anotherLeaf);
  assert.equal(plugin.snapshot(origin).active, null);
  await assert.rejects(plugin.action('toggle-pin', origin), /Open a Markdown note first/);
  assert.deepEqual(other.inserted, []);
  assert.deepEqual(other.commands, []);
  assert.deepEqual(app.vault.processedPaths, []);
});

test('Base files retain file tools while Markdown edits explicitly reject the active Base', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  const note = app.vault.seedFile('00-Inbox/Previously active note.md', '# Keep me unchanged\n');
  const editor = new harness.MarkdownView();
  editor.file = note;
  app.workspace.rootLeaves.push({ view: editor });
  app.workspace.setMostRecentLeaf({ view: editor });
  const base = app.vault.seedFile('10-Life(Meta)/Tangrow/Tangrow Notes.base', 'views: []\n');
  app.workspace.setActiveFile(base);
  assert.equal(plugin.snapshot().active?.path, base.path);
  assert.equal(plugin.snapshot().widePage, false);
  for (const action of ['timestamp', 'title-date', 'fold', 'unfold', 'toggle-pin', 'cover', 'page-width'] as const) {
    await assert.rejects(plugin.action(action), /Markdown note|editor/);
  }
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const copied: string[] = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (text: string): Promise<void> => { copied.push(text); } } } });
  try {
    await plugin.action('copy-path');
    await plugin.action('copy-link');
    await plugin.action('file-location');
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
  assert.deepEqual(copied, [base.path, `[[${base.path}]]`]);
  assert.deepEqual(app.workspace.locatedFiles, [base.path]);
  assert.deepEqual(editor.inserted, []);
  assert.deepEqual(editor.commands, []);
  assert.equal(note.content, '# Keep me unchanged\n');
  assert.equal(base.content, 'views: []\n');
});

test('support readiness requires every Base and the support instructions', async () => {
  const { plugin, app } = createPlugin();
  const definitions = baseDefinitions(plugin.settings);
  for (const base of definitions.slice(0, -1)) app.vault.seedFile(`${plugin.settings.supportFolder}/${base.filename}`, base.content);
  assert.equal(plugin.snapshot().supportReady, false);
  await plugin.setup();
  assert.equal(plugin.snapshot().supportReady, true);
  const readme = `${plugin.settings.supportFolder}/README.md`;
  app.vault.entries.delete(readme);
  await plugin.setLanguage('en');
  assert.equal(plugin.snapshot().supportReady, false);
  await plugin.setup();
  assert.equal(plugin.snapshot().supportReady, true);
});

test('new project notes use project subfolders and existing destinations stay within the project tree', async () => {
  const { plugin, app } = createPlugin();
  app.vault.seedFolder('20-Project/Existing project');
  app.vault.seedFolder('20-Project/Existing project/Research');
  app.vault.seedFolder('20-Project-Other/Unrelated');
  app.vault.seedFolder('40-Resources/Outside');
  const original = app.vault.seedFile('20-Project/Existing project/Overview.md', '# Keep this project\n');
  assert.deepEqual(plugin.snapshot().projectFolders, ['20-Project/Existing project', '20-Project/Existing project/Research']);
  const originalCreated = [...app.vault.createdPaths];
  await assert.rejects(plugin.createNote('project', 'Existing project'));
  assert.deepEqual(app.vault.createdPaths, originalCreated);
  await plugin.createNote('project', 'New project');
  assert.ok(app.vault.getAbstractFileByPath('20-Project/New project/New project.md') instanceof harness.TFile);
  assert.equal(app.vault.getAbstractFileByPath('20-Project/New project.md'), null);
  await plugin.createNote('project', 'Research note', '20-Project/Existing project');
  assert.ok(app.vault.getAbstractFileByPath('20-Project/Existing project/Research note.md') instanceof harness.TFile);
  const created = [...app.vault.createdPaths];
  for (const destination of ['20-Project', '20-Project/Missing project', '40-Resources/Outside', '20-Project-Other/Unrelated', '../Outside']) {
    await assert.rejects(plugin.createNote('project', 'Must not be created', destination));
  }
  assert.deepEqual(app.vault.createdPaths, created);
  assert.equal(original.content, '# Keep this project\n');
});

test('Quick Add omits archive and companion folders from projects and rejects writes to them', async () => {
  const { plugin, app } = createPlugin();
  const { projectFolder } = plugin.settings;
  plugin.settings.archiveFolder = `${projectFolder}/Archive`;
  plugin.settings.supportFolder = `${projectFolder}/Companion`;
  const archive = app.vault.seedFolder(`${plugin.settings.archiveFolder}/Prior Project`);
  const companion = app.vault.seedFolder(`${plugin.settings.supportFolder}/Records`);
  const active = app.vault.seedFolder(`${projectFolder}/Archive Index`);
  assert.deepEqual(plugin.snapshot().projectFolders, [active.path]);
  for (const folder of [archive.parent!, archive, companion.parent!, companion]) {
    await assert.rejects(plugin.createNote('project', 'Hidden note', folder.path), /outside the archive and companion folders/);
  }
  assert.deepEqual(app.vault.createdPaths, []);
  await plugin.createNote('project', 'Visible note', active.path);
  assert.deepEqual(app.vault.createdPaths, [`${active.path}/Visible note.md`]);
});

test('Quick Add does not create new project folders in reserved project locations', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.archiveFolder = `${plugin.settings.projectFolder}/Archive`;
  plugin.settings.supportFolder = `${plugin.settings.projectFolder}/Companion`;
  for (const title of ['Archive', 'Companion']) {
    await assert.rejects(plugin.createNote('project', title), /outside the archive and companion folders/);
  }
  assert.deepEqual(app.vault.createdPaths, []);
});

test('new projects reject preexisting, replaced and populated folders on retry', async () => {
  for (const state of ['preexisting', 'replaced', 'populated'] as const) {
    const { app, plugin } = createPlugin();
    const folderPath = `${plugin.settings.projectFolder}/Publish`;
    if (state !== 'preexisting') {
      app.vault.failCreates = 1;
      await assert.rejects(plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing'), /Simulated vault write failure/);
    }
    const original = app.vault.seedFolder(folderPath);
    if (state === 'replaced') {
      await app.vault.delete(original);
      app.vault.seedFolder(folderPath);
    }
    const userFile = state === 'populated' ? app.vault.seedFile(`${folderPath}/Research.txt`, 'Keep this') : null;
    const before = [...app.vault.createdPaths];

    await assert.rejects(plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing'), /project folder already exists/);
    assert.deepEqual(app.vault.createdPaths, before);
    assert.ok(app.vault.getAbstractFileByPath(folderPath) instanceof harness.TFolder);
    assert.equal(app.vault.getAbstractFileByPath(`${folderPath}/Publish.md`), null);
    if (userFile) assert.equal(userFile.content, 'Keep this');
  }
});

test('new projects recheck archive and companion exclusions when retrying in an empty folder', async () => {
  for (const key of ['archiveFolder', 'supportFolder'] as const) {
    const { app, plugin } = createPlugin();
    const previous = plugin.settings[key];
    const folderPath = `${plugin.settings.projectFolder}/Publish`;
    const path = `${folderPath}/Publish.md`;
    const create = () => plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing');

    app.vault.failCreates = 1;
    await assert.rejects(create(), /Simulated vault write failure/);
    const folder = app.vault.getAbstractFileByPath(folderPath);
    assert.ok(folder instanceof harness.TFolder);

    await plugin.updateFolderSetting(key, folderPath);
    const before = [...app.vault.createdPaths];
    await assert.rejects(create(), /outside the archive and companion folders/);
    assert.deepEqual(app.vault.createdPaths, before);
    assert.equal(app.vault.getAbstractFileByPath(folderPath), folder);
    assert.deepEqual(folder.children, []);

    await plugin.updateFolderSetting(key, previous);
    await create();
    const note = app.vault.getAbstractFileByPath(path);
    assert.ok(note instanceof harness.TFile);
    assert.equal(note.parent, folder);
    assert.equal(app.metadataCache.getFileCache(note).frontmatter?.tangrow_project_type, 'Writing');
    assert.ok(note.content.endsWith('# Publish\n\nPlan\n'));
    assert.deepEqual(app.vault.createdPaths, [...before, path]);
  }
});

test('a project note written before a create error is opened once without a duplicate', async () => {
  const { app, plugin } = createPlugin();
  const create = app.vault.create.bind(app.vault);
  app.vault.create = async (path, content) => {
    await create(path, content);
    throw new Error('Write completed before the error');
  };
  const folder = `${plugin.settings.projectFolder}/Publish`;
  const path = `${folder}/Publish.md`;
  await plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing');
  assert.equal(app.workspace.rootOpenedFiles.at(-1), path);
  assert.deepEqual(app.vault.getMarkdownFiles().map((file) => file.path), [path]);
  await assert.rejects(plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing'), /project folder already exists/);
});

test('a different note at the project path does not turn a create error into a success', async () => {
  const { app, plugin } = createPlugin();
  app.vault.create = async (path) => {
    app.vault.seedFile(path, '# Note from another editor\n');
    throw new Error('Project path became occupied');
  };
  const path = `${plugin.settings.projectFolder}/Publish/Publish.md`;
  await assert.rejects(plugin.createNote('project', 'Publish', undefined, 'Plan', 'Writing'), /Project path became occupied/);
  const note = app.vault.getAbstractFileByPath(path);
  assert.ok(note instanceof harness.TFile);
  assert.equal(note.content, '# Note from another editor\n');
  assert.deepEqual(app.workspace.rootOpenedFiles, []);
});

test('project type creation and edits change only the selected project type owner', async () => {
  const { plugin, app } = createPlugin();
  const root = '20-Project/Legacy';
  const named = app.vault.seedFile(`${root}/Legacy.md`, '# Keep this text\n');
  const owner = app.vault.seedFile(`${root}/README.md`, '---\ntangrow_project_type: "Writing"\ncustom: "keep"\n---\n\n# Old project summary\n');
  const fallbackOnly = app.vault.seedFile('20-Project/No canon/Chapter.md', '# Existing work\n');
  assert.deepEqual(plugin.workbenchProjectTypes(), [{ key: 'writing', name: 'Writing', count: 1 }]);
  await plugin.createNote('project', 'New production', undefined, 'A new article.', '  Writing  ');
  const created = app.vault.getAbstractFileByPath('20-Project/New production/New production.md');
  assert.ok(created instanceof harness.TFile);
  assert.equal(app.metadataCache.getFileCache(created).frontmatter?.tangrow_project_type, 'Writing');
  assert.ok(created.content.endsWith('# New production\n\nA new article.\n'));
  assert.deepEqual(plugin.workbenchProjectTypes(), [{ key: 'writing', name: 'Writing', count: 2 }]);
  await plugin.createNote('project', 'Additional note', root, '', 'Not its own project');
  const existingFolderNote = app.vault.getAbstractFileByPath(`${root}/Additional note.md`);
  assert.ok(existingFolderNote instanceof harness.TFile);
  assert.equal(app.metadataCache.getFileCache(existingFolderNote).frontmatter?.tangrow_project_type, undefined);

  await plugin.setWorkbenchProjectType(root, '  Code  ');
  assert.equal(app.metadataCache.getFileCache(owner).frontmatter?.tangrow_project_type, 'Code');
  assert.equal(plugin.workbenchProjects().find((project) => project.path === root)?.typeNotePath, owner.path);
  await plugin.setWorkbenchProjectType(root, null);
  assert.deepEqual(app.metadataCache.getFileCache(owner).frontmatter, { custom: 'keep' });
  assert.equal(plugin.workbenchProjects().find((project) => project.path === root)?.projectType, null);
  await assert.rejects(plugin.setWorkbenchProjectType('20-Project/No canon', 'Code'), /Choose an existing project note/);
  assert.equal(fallbackOnly.content, '# Existing work\n');
  assert.equal(named.content, '# Keep this text\n');
  assert.deepEqual(app.vault.processedPaths, [owner.path, owner.path]);
});

test('clearing a project type suppresses secondary canonical types without editing the secondary notes', async () => {
  const { plugin, app } = createPlugin();
  const path = '20-Project/Multiple';
  const owner = app.vault.seedFile(`${path}/Multiple.md`, '---\ntangrow_project_type: "Primary"\n---\n\n# Main\n');
  const secondary = app.vault.seedFile(`${path}/README.md`, '---\ntangrow_project_type: "Secondary"\n---\n\n# Keep\n');
  const original = secondary.content;
  assert.equal(plugin.workbenchProjects()[0]?.projectType, 'Primary');
  await plugin.setWorkbenchProjectType(path, null);
  const project = plugin.workbenchProjects()[0];
  assert.equal(project?.projectType, null);
  assert.equal(project?.typeNotePath, owner.path);
  assert.equal(app.metadataCache.getFileCache(owner).frontmatter?.tangrow_project_type, null);
  assert.deepEqual(plugin.workbenchProjectTypes(), []);
  assert.equal(secondary.content, original);
  assert.deepEqual(app.vault.processedPaths, [owner.path]);
  await plugin.setWorkbenchProjectType(path, 'Replacement');
  assert.deepEqual(plugin.workbenchProjectTypes(), [{ key: 'replacement', name: 'Replacement', count: 1 }]);
  assert.equal(secondary.content, original);
});

test('assigning an unclassified draft removes it from the Drafts view while retaining its original path', async () => {
  const { plugin, app } = createPlugin();
  const draft = app.vault.seedFile('00-Inbox/Article.md', '---\ntangrow_kind: "draft"\n---\n\nArticle body.\n');
  const project = app.vault.seedFile('20-Project/Production/Production.md', '# Production\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === '20-Project/Production/Production' ? project : null;
  assert.deepEqual(plugin.workbenchDrafts().map((entry) => entry.path), [draft.path]);
  await plugin.linkWorkbenchNote(draft.path, '20-Project/Production');
  assert.deepEqual(plugin.workbenchDrafts(), []);
  assert.deepEqual(plugin.workbenchProjects()[0]?.notes.map((entry) => entry.path), [draft.path]);
  assert.equal(app.vault.getAbstractFileByPath('00-Inbox/Article.md'), draft);
  assert.ok(draft.content.endsWith('Article body.\n'));
  assert.deepEqual(app.vault.createdPaths, []);
});

test('unfinished task summaries include in-progress checkboxes and exclude completed or cancelled ones', async () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('00-Inbox/Task sources.md', '# Task sources\n\n- [ ] Todo item\n- [/] Working item\n- [x] Completed item\n- [-] Cancelled item\n');
  const state = plugin.snapshot();
  assert.equal(state.counts.tasks, 2);
  assert.deepEqual(state.tasks.map(({ path, line, done }) => ({ path, line, done })), [
    { path: note.path, line: 2, done: false },
    { path: note.path, line: 3, done: false }
  ]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(plugin.snapshot().tasks.map((task) => task.text), ['Todo item', 'Working item']);
});

test('a cold sidebar batches task label refreshes and bounds simultaneous file reads', async () => {
  const { plugin, app } = createPlugin();
  for (let i = 0; i < 200; i++) app.vault.seedFile(`Inbox/Source ${i}.md`, `- [ ] Task ${i}\n`);
  const read = app.vault.read.bind(app.vault);
  let active = 0;
  let peak = 0;
  let reads = 0;
  app.vault.read = async file => {
    reads++;
    peak = Math.max(peak, ++active);
    try { return await read(file); }
    finally { active--; }
  };
  plugin.subscribe(() => { plugin.snapshot(); });
  assert.equal(plugin.snapshot().tasks.filter(task => task.labelPending).length, 200);
  await new Promise<void>(resolve => setImmediate(resolve));
  const tasks = plugin.snapshot().tasks;
  assert.equal(reads, 200);
  assert.ok(peak <= 4);
  assert.equal(app.vault.getMarkdownFilesCalls, 2);
  assert.equal(new Set(tasks.map(task => task.text)).size, 200);
  assert.ok(tasks.every(task => !task.labelPending && task.text.startsWith('Task ')));
});

test('invalid persisted focus minutes do not clear the active session or overwrite the conflicting record', async () => {
  for (const minutes of [-1, '3', null, 26]) {
    const { plugin, app } = createPlugin();
    await plugin.startFocus(25);
    const session = readFocus(plugin)!;
    const content = `---\ntangrow_kind: "focus"\ntangrow_session_id: "${session.id}"\ntangrow_day: "2026-11-08"\ntangrow_minutes: ${JSON.stringify(minutes)}\n---\n`;
    const existing = app.vault.seedFile(`${plugin.settings.supportFolder}/Records/Focus/${session.id}.md`, content);
    await assert.rejects(plugin.finishFocus());
    assert.deepEqual(plugin.focus, session);
    assert.equal(existing.content, content);
  }
});

test('task overview opens only the existing configured note and never creates a parallel task system', async () => {
  const { plugin, app } = createPlugin();
  const originalCreated = [...app.vault.createdPaths];
  await assert.rejects(plugin.action('task-overview'));
  assert.deepEqual(app.vault.createdPaths, originalCreated);
  const note = app.vault.seedFile(plugin.settings.taskOverviewPath, '# My existing task system\n');
  await plugin.action('task-overview');
  assert.equal(app.workspace.getActiveFile(), note);
  assert.equal(note.content, '# My existing task system\n');
  assert.deepEqual(app.vault.createdPaths, originalCreated);
});

test('heading dates use the live editor buffer, preserve selections and leave the backing path unchanged', async () => {
  await withClock(async () => {
    const { plugin, app } = createPlugin();
    const note = app.vault.seedFile('00-Inbox/Working draft.md', '# Previously saved title\n\nPreviously saved paragraph.\n');
    const view = new harness.MarkdownView();
    view.file = note;
    view.editor.setValue('# Working title\n\nAn unsaved paragraph.\n');
    const selections = [
      { anchor: { line: 2, ch: 3 }, head: { line: 2, ch: 10 } },
      { anchor: { line: 2, ch: 13 }, head: { line: 2, ch: 13 } }
    ];
    view.editor.setSelections(selections);
    app.workspace.rootLeaves.push({ view });
    app.workspace.setActiveView(view);
    await plugin.action('title-date');
    assert.equal(view.editor.getValue(), '# Working title · 2026-11-08\n\nAn unsaved paragraph.\n');
    assert.deepEqual(view.editor.listSelections(), selections);
    assert.equal(view.editor.replacements.length, 1);
    assert.ok(!view.editor.replacements[0]!.text.includes('An unsaved paragraph.'));
    assert.equal(note.path, '00-Inbox/Working draft.md');
    assert.equal(note.content, '# Previously saved title\n\nPreviously saved paragraph.\n');
    assert.deepEqual(app.vault.processedPaths, []);
    await plugin.action('title-date');
    assert.equal(view.editor.replacements.length, 1);
  });
});

test('heading dates fall back to atomic vault processing when no live Markdown editor exists', async () => {
  await withClock(async () => {
    const { plugin, app } = createPlugin();
    const note = app.vault.seedFile('00-Inbox/Reading note.md', '# Reading note\n\nKeep this paragraph.\n');
    app.workspace.setActiveFile(note);
    await plugin.action('title-date');
    assert.equal(note.content, '# Reading note · 2026-11-08\n\nKeep this paragraph.\n');
    assert.equal(note.path, '00-Inbox/Reading note.md');
    assert.deepEqual(app.vault.processedPaths, [note.path]);
  });
});

test('occupied habit check-in paths are rejected without rewriting unrelated data', async () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  for (const occupiedBy of ['file', 'folder', 'wrong-record'] as const) {
    const { plugin, app } = createPlugin();
    plugin.settings.habits = [{ id, name: 'Read a page' }];
    const date = new Date();
    const today = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const recordPath = `${plugin.settings.supportFolder}/Records/Habits/${today}-${id}.md`;
    const content = occupiedBy === 'wrong-record'
      ? `---\ntangrow_kind: "habit"\ntangrow_habit_id: "another-id"\ntangrow_day: "${today}"\n---\n`
      : '# This file belongs to the user\n';
    if (occupiedBy === 'folder') app.vault.seedFolder(recordPath);
    else app.vault.seedFile(recordPath, content);
    await assert.rejects(plugin.checkHabit(id));
    assert.deepEqual(plugin.settings.habits, [{ id, name: 'Read a page' }]);
    if (occupiedBy === 'folder') assert.ok(app.vault.getAbstractFileByPath(recordPath) instanceof harness.TFolder);
    else assert.equal((app.vault.getAbstractFileByPath(recordPath) as MockFile).content, content);
    assert.deepEqual(app.vault.createdPaths, []);
  }
});

test('a completed focus record blocks resume and reload recovers the stopped session without losing composers', async () => {
  await withWindow(async () => {
    await withClock(async (advance) => {
      const { plugin, app } = createPlugin();
      plugin.settings.language = 'en';
      plugin.scratch = 'Keep this unfinished body across recovery.';
      plugin.saveComposer({ capture: 'Keep this unfinished capture.', scratchTitle: 'Keep this working title' });
      await plugin.startFocus(25);
      const persistedRunning = structuredClone(plugin.savedData);
      const running = readFocus(plugin)!;
      assert.ok(running.endsAt);
      advance(3);
      plugin.saveFailures = 1;
      await assert.rejects(plugin.finishFocus(), /Simulated settings write failure/);
      const stopped = readFocus(plugin)!;
      assert.equal(stopped.id, running.id);
      assert.equal(stopped.endsAt, null);
      assert.equal(stopped.remainingMs, 22 * 60_000);
      const record = focusFiles(app)[0]!;
      const recordedContent = record.content;
      await assert.rejects(plugin.resumeFocus(), /already been recorded/);
      assert.deepEqual(plugin.focus, stopped);
      advance(10);
      const reloaded = new harness.TangrowPlugin(app);
      reloaded.savedData = persistedRunning;
      await reloaded.onload();
      assert.deepEqual(reloaded.focus, stopped);
      assert.equal(reloaded.loadScratch(), 'Keep this unfinished body across recovery.');
      assert.deepEqual(reloaded.loadComposer(), { capture: 'Keep this unfinished capture.', scratchTitle: 'Keep this working title' });
      const recoveredData = reloaded.savedData as { focus: FocusSession; scratch: string; composer: ComposerState };
      assert.deepEqual(recoveredData.focus, stopped);
      assert.equal(recoveredData.scratch, reloaded.loadScratch());
      assert.deepEqual(recoveredData.composer, reloaded.loadComposer());
      await assert.rejects(reloaded.resumeFocus(), /already been recorded/);
      assert.deepEqual(reloaded.focus, stopped);
      await reloaded.finishFocus();
      assert.equal(reloaded.focus, null);
      assert.equal((reloaded.savedData as { focus: FocusSession | null }).focus, null);
      assert.equal(focusFiles(app).length, 1);
      assert.equal(record.content, recordedContent);
      assert.equal(harness.notices.at(-1), 'Focus saved: 3 minutes.');
    });
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function captureFiles(app: MockApp): MockFile[] {
  return app.vault.getMarkdownFiles().filter((file) => app.metadataCache.getFileCache(file).frontmatter?.tangrow_kind === 'capture');
}

test('shared composers notify each subscriber synchronously without refreshing vault snapshots', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.snapshot();
    const scans = app.vault.getMarkdownFilesCalls;
    let fullUpdates = 0;
    const first: ComposerState[] = [];
    const second: ComposerState[] = [];
    const stopFull = plugin.subscribe(() => { fullUpdates++; });
    const stopFirst = plugin.subscribeComposer(() => first.push(plugin.loadComposer()));
    const stopSecond = plugin.subscribeComposer(() => second.push(plugin.loadComposer()));
    plugin.saveComposer({ capture: 'The shared capture.' });
    assert.deepEqual(first, [{ capture: 'The shared capture.', scratchTitle: '' }]);
    assert.deepEqual(second, first);
    plugin.saveComposer({ scratchTitle: 'The shared title' });
    assert.deepEqual(first.at(-1), { capture: 'The shared capture.', scratchTitle: 'The shared title' });
    assert.deepEqual(second, first);
    stopFirst();
    plugin.saveComposer({ capture: 'A newer shared capture.' });
    assert.equal(first.length, 2);
    assert.equal(second.length, 3);
    assert.equal(second.at(-1)?.capture, 'A newer shared capture.');
    assert.equal(fullUpdates, 0);
    assert.equal(app.vault.getMarkdownFilesCalls, scans);
    stopSecond();
    stopFull();
  });
});

function draftFiles(app: MockApp): MockFile[] {
  return app.vault.getMarkdownFiles().filter((file) => app.metadataCache.getFileCache(file).frontmatter?.tangrow_kind === 'draft');
}

test('writing draft updates reject stale body and title changes without rescanning the vault', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.snapshot();
    const scans = app.vault.getMarkdownFilesCalls;
    const first = plugin.loadWritingDraft();
    const stale = plugin.loadWritingDraft();
    const changes: WritingDraft[] = [];
    const stop = plugin.subscribeComposer(() => changes.push(plugin.loadWritingDraft()));
    assert.equal(plugin.updateWritingDraft({ text: 'The latest body.', title: 'The latest title' }, first.revision), true);
    const latest = plugin.loadWritingDraft();
    assert.equal(plugin.updateWritingDraft({ text: 'A stale body.' }, stale.revision), false);
    assert.equal(plugin.updateWritingDraft({ title: 'A stale title' }, stale.revision), false);
    await assert.rejects(plugin.submitWritingDraft(stale.revision), /changed in another view/);
    assert.deepEqual(plugin.loadWritingDraft(), latest);
    assert.deepEqual(changes, [latest]);
    assert.equal(plugin.updateWritingDraft({ ...latest }, latest.revision), true);
    assert.equal(changes.length, 1);
    assert.equal(app.vault.getMarkdownFilesCalls, scans);
    assert.equal(app.vault.createdPaths.length, 0);
    stop();
  });
});

test('open Studio instances share body and title changes and closing one removes its subscription', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    const createView = (): TestSidebar => {
      const view = new harness.TangrowSidebar({}, plugin);
      view.renderShell = () => undefined;
      view.refresh = () => undefined;
      view.registerInterval = () => undefined;
      view.contentEl = Object.assign(new EventTarget(), { empty: () => undefined, removeClass: () => undefined });
      return view;
    };
    const first = createView();
    const second = createView();
    await first.onOpen();
    await second.onOpen();
    const control: DraftControl = {
      value: '', isConnected: true, readOnly: false, ownerDocument: { activeElement: null }, selectionStart: 40, selectionEnd: 40,
      selectionDirection: 'none', scrollTop: 12,
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    };
    control.ownerDocument.activeElement = control;
    second.scratchEditor = control;
    plugin.updateWritingDraft({ text: 'Shared body.', title: 'Shared title' }, first.scratchRevision);
    assert.equal(first.scratch, 'Shared body.');
    assert.equal(second.scratch, 'Shared body.');
    assert.equal(first.scratchTitle, 'Shared title');
    assert.equal(second.scratchTitle, 'Shared title');
    assert.equal(control.value, 'Shared body.');
    assert.equal(control.selectionStart, control.value.length);
    assert.equal(control.scrollTop, 12);
    plugin.saveScratch('A body from another entry point.');
    plugin.saveComposer({ scratchTitle: 'A title from another entry point' });
    assert.equal(first.scratch, plugin.loadScratch());
    assert.equal(second.scratchRevision, plugin.loadWritingDraft().revision);
    assert.equal(second.scratchTitle, plugin.loadComposer().scratchTitle);
    await first.onClose();
    const closedText = first.scratch;
    plugin.updateWritingDraft({ text: 'Only the open instance follows this.' }, second.scratchRevision);
    assert.equal(first.scratch, closedText);
    assert.equal(second.scratch, plugin.loadScratch());
    await second.onClose();
  });
});

test('IME composition protects pending input from remote updates and cleanup releases the editor lease', async () => {
  await withWindow(async () => {
    for (const close of [false, true]) {
      const { plugin } = createPlugin();
      plugin.updateWritingDraft({ text: 'The current shared body.', title: 'The shared title' }, plugin.loadWritingDraft().revision);
      const createView = (): TestSidebar => {
        const view = new harness.TangrowSidebar({}, plugin);
        view.renderShell = () => undefined;
        view.refresh = () => undefined;
        view.registerInterval = () => undefined;
        view.contentEl = Object.assign(new EventTarget(), { empty: () => undefined, removeClass: () => undefined });
        return view;
      };
      const createControl = (): DraftControl => ({
        value: plugin.loadScratch(), isConnected: true, readOnly: false, ownerDocument: { activeElement: null },
        selectionStart: 0, selectionEnd: 0, selectionDirection: 'none', scrollTop: 0,
        setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
      });
      const first = createView();
      const second = createView();
      await first.onOpen();
      await second.onOpen();
      const firstControl = createControl();
      const secondControl = createControl();
      first.scratchEditor = firstControl;
      second.scratchEditor = secondControl;
      assert.equal(plugin.beginWritingDraftComposition(first.viewId, first.scratchRevision), true);
      first.scratchComposition = { control: firstControl, dispose() {}, flush() { return undefined; } };
      assert.equal(firstControl.readOnly, false);
      assert.equal(secondControl.readOnly, true);
      firstControl.value = 'The uncommitted composition text.';
      assert.equal(plugin.beginWritingDraftComposition(second.viewId, second.scratchRevision), false);
      assert.equal(plugin.updateWritingDraft({ text: 'A conflicting remote edit.' }, second.scratchRevision, second.viewId), false);
      plugin.saveScratch('A conflicting legacy body edit.');
      plugin.saveComposer({ capture: 'An independent capture update.', scratchTitle: 'A conflicting legacy title edit' });
      assert.equal(plugin.loadScratch(), 'The current shared body.');
      assert.equal(plugin.loadComposer().scratchTitle, 'The shared title');
      assert.equal(plugin.loadComposer().capture, 'An independent capture update.');
      assert.equal(firstControl.value, 'The uncommitted composition text.');
      assert.equal(secondControl.value, 'The current shared body.');
      await assert.rejects(plugin.submitWritingDraft(plugin.loadWritingDraft().revision), /Finish typing/);
      plugin.endWritingDraftComposition(second.viewId);
      assert.equal(plugin.loadWritingDraft().editingView, first.viewId);
      if (close) await first.onClose();
      else first.clearStudioControls();
      assert.equal(plugin.loadWritingDraft().editingView, undefined);
      assert.equal(plugin.loadScratch(), 'The current shared body.');
      assert.equal(secondControl.value, 'The current shared body.');
      assert.equal(secondControl.readOnly, false);
      assert.equal(plugin.updateWritingDraft({ text: 'Editing can continue in the other view.' }, second.scratchRevision, second.viewId), true);
      if (!close) await first.onClose();
      await second.onClose();
    }
  });
});

test('finishing IME composition publishes the final body and releases other Studio instances', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    const initial = plugin.loadWritingDraft();
    assert.equal(plugin.beginWritingDraftComposition('first-view', initial.revision), true);
    assert.equal(plugin.updateWritingDraft({ text: 'A composition in progress.' }, initial.revision, 'first-view'), true);
    const composing = plugin.loadWritingDraft();
    assert.equal(plugin.updateWritingDraft({ text: 'The finalized composition.' }, composing.revision, 'first-view'), true);
    plugin.endWritingDraftComposition('first-view');
    const finished = plugin.loadWritingDraft();
    assert.equal(finished.text, 'The finalized composition.');
    assert.equal(finished.editingView, undefined);
    assert.equal(plugin.updateWritingDraft({ title: 'A title from the other view' }, finished.revision, 'second-view'), true);
  });
});

test('sidebar measures its own window status bar and stops observing on close', async () => {
  const { plugin } = createPlugin();
  const view = new harness.TangrowSidebar({}, plugin);
  const properties = new Map<string, string>();
  let height = 28;
  let resize: () => void = () => undefined;
  let disconnected = false;
  const statusBar = { getBoundingClientRect: () => ({ height }) };
  class Observer {
    constructor(callback: () => void) { resize = callback; }
    observe(element: unknown): void { assert.equal(element, statusBar); }
    disconnect(): void { disconnected = true; }
  }
  view.contentEl = Object.assign(new EventTarget(), {
    empty: () => undefined,
    ownerDocument: {
      defaultView: { ResizeObserver: Observer },
      querySelector: (selector: string) => selector === '.status-bar' ? statusBar : null
    },
    style: { removeProperty: (name: string) => properties.delete(name), setProperty: properties.set.bind(properties) }
  });
  view.observeStatusBar();
  assert.equal(properties.get('--tangrow-status-bar-height'), '28px');
  height = 34;
  resize();
  assert.equal(properties.get('--tangrow-status-bar-height'), '34px');
  await view.onClose();
  assert.ok(disconnected);
});

test('moving the sidebar releases the old status bar and follows the new window until close', async () => {
  const { plugin } = createPlugin();
  const view = new harness.TangrowSidebar({}, plugin);
  const properties = new Map<string, string>();
  const migrations = new Set<() => void>();
  function owner(height?: number) {
    const bar = height === undefined ? null : { getBoundingClientRect: () => ({ height }) };
    const listeners = new Set<() => void>();
    class Observer {
      constructor(private readonly measure: () => void) {}
      observe(target: unknown) { assert.equal(target, bar); listeners.add(this.measure); }
      disconnect() { listeners.delete(this.measure); }
    }
    return {
      defaultView: { ResizeObserver: Observer },
      querySelector: (selector: string) => selector === '.status-bar' ? bar : null,
      resize(next: number) { height = next; listeners.forEach(measure => measure()); },
      listeners
    };
  }
  const main = owner(27);
  const content = Object.assign(new EventTarget(), {
    empty() {},
    ownerDocument: main,
    style: { removeProperty: (name: string) => properties.delete(name), setProperty: properties.set.bind(properties) },
    onWindowMigrated(listener: () => void) {
      migrations.add(listener);
      return () => migrations.delete(listener);
    }
  });
  function moveTo(doc: typeof main) {
    content.ownerDocument = doc;
    [...migrations].forEach(listener => listener());
  }
  const padding = () => properties.get('--tangrow-status-bar-height');
  view.contentEl = content;
  view.observeStatusBar();
  assert.equal(padding(), '27px');
  moveTo(owner());
  assert.equal(padding(), undefined);
  main.resize(51);
  assert.equal(padding(), undefined);
  assert.equal(main.listeners.size, 0);
  const second = owner(19);
  moveTo(second);
  assert.equal(padding(), '19px');
  second.resize(23);
  assert.equal(padding(), '23px');
  moveTo(main);
  assert.equal(second.listeners.size, 0);
  assert.equal(padding(), '51px');
  view.observeStatusBar();
  assert.equal(main.listeners.size, 1);
  assert.equal(migrations.size, 1);
  await view.onClose();
  assert.equal(main.listeners.size, 0);
  assert.equal(migrations.size, 0);
});

class StudioElement extends EventTarget {
  value = '';
  isConnected = true;
  readOnly = false;
  disabled = false;
  textContent = '';
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection = 'none' as const;
  scrollTop = 0;
  // A document that dispatches events, so a press outside a composing control can be simulated.
  ownerDocument = Object.assign(new EventTarget(), { activeElement: null as StudioElement | null, hasFocus: () => true });
  createDiv(): StudioElement { return new StudioElement(); }
  createEl(): StudioElement { return new StudioElement(); }
  createSpan(): StudioElement { return new StudioElement(); }
  empty(): void {}
  setAttribute(_key: string, _value: string): void {}
  querySelector(_selector: string): StudioElement | undefined { return undefined; }
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
}

async function mountedStudio(plugin: TestPlugin, root?: GateElement): Promise<TestSidebar> {
  const view = new harness.TangrowSidebar({}, plugin);
  view.renderShell = () => undefined;
  view.refresh = () => undefined;
  view.registerInterval = () => undefined;
  view.contentEl = root ?? Object.assign(new EventTarget(), { empty: () => undefined, removeClass: () => undefined });
  await view.onOpen();
  Object.assign(view, {
    pane: new StudioElement(),
    ui: { t: (value: string) => value, number: (value: number) => String(value), button: () => new StudioElement() }
  });
  view.mountStudio();
  return view;
}

test('IME preedit is not persisted when a writing view closes during composition', async () => {
  await withWindow(async (timers) => {
    for (const field of ['text', 'title'] as const) {
      const { plugin } = createPlugin();
      await plugin.onload();
      if (!plugin.access.canUse()) assert.ok(plugin.access.startTrial().ok);
      plugin.updateWritingDraft({ text: 'Committed body', title: 'Committed title' }, 0);
      const view = await mountedStudio(plugin);
      const control = (field === 'text' ? view.scratchEditor : view.scratchTitleInput) as unknown as StudioElement;
      control.dispatchEvent(new Event('compositionstart'));
      control.value += 'ni';
      control.dispatchEvent(new Event('input'));
      assert.equal(plugin.loadWritingDraft().text, 'Committed body');
      assert.equal(plugin.loadWritingDraft().title, 'Committed title');
      timers.flush();
      await plugin.writes;
      const saved = plugin.savedData as { scratch: string; composer: ComposerState };
      assert.equal(saved.scratch, 'Committed body');
      assert.equal(saved.composer.scratchTitle, 'Committed title');
      await view.onClose();
      assert.equal(plugin.loadWritingDraft().editingView, undefined);
      assert.equal(plugin.loadWritingDraft().text, 'Committed body');
      assert.equal(plugin.loadWritingDraft().title, 'Committed title');
      assert.equal(plugin.updateWritingDraft({ text: 'The other view can edit.' }, plugin.loadWritingDraft().revision, 'other'), true);
    }
  });
});

test('IME completion publishes the selected title or body and ordinary input still updates', async () => {
  await withWindow(async () => {
    for (const field of ['text', 'title'] as const) {
      const { plugin } = createPlugin();
      plugin.updateWritingDraft({ text: 'Committed body', title: 'Committed title' }, 0);
      const view = await mountedStudio(plugin);
      const control = (field === 'text' ? view.scratchEditor : view.scratchTitleInput) as unknown as StudioElement;
      control.dispatchEvent(new Event('compositionstart'));
      control.value = 'ni';
      control.dispatchEvent(new Event('input'));
      control.value = 'Selected candidate';
      control.dispatchEvent(new Event('compositionend'));
      assert.equal(plugin.loadWritingDraft()[field], 'Selected candidate');
      assert.equal(plugin.loadWritingDraft().editingView, undefined);
      control.value = 'Selected candidate with more input';
      control.dispatchEvent(new Event('input'));
      assert.equal(plugin.loadWritingDraft()[field], 'Selected candidate with more input');
      control.dispatchEvent(new Event('compositionstart'));
      control.value = 'Selected candidate with more inputni';
      control.dispatchEvent(new Event('input'));
      control.value = 'Selected candidate with more input';
      control.dispatchEvent(new Event('compositionend'));
      assert.equal(plugin.loadWritingDraft()[field], 'Selected candidate with more input');
      control.dispatchEvent(new Event('compositionstart'));
      control.value = 'ni';
      control.dispatchEvent(new Event('input'));
      control.dispatchEvent(new Event('compositionend'));
      assert.equal(plugin.loadWritingDraft()[field], 'ni');
      await view.onClose();
    }
  });
});

test('Android scratchpad saves the final replacement and ignores a duplicate input', async () => {
  await withWindow(async timers => {
    const previous = harness.Platform.isAndroidApp;
    harness.Platform.isAndroidApp = true;
    try {
      const { plugin } = createPlugin();
      const view = await mountedStudio(plugin);
      for (const field of ['title', 'text'] as const) {
        const control = (field === 'title' ? view.scratchTitleInput : view.scratchEditor) as unknown as StudioElement;
        control.dispatchEvent(new Event('compositionstart'));
        control.value = 'teh';
        control.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
        const composing = plugin.loadWritingDraft();
        assert.equal(composing[field], 'teh');

        control.value = 'the';
        control.dispatchEvent(new Event('compositionend'));
        const committed = plugin.loadWritingDraft();
        assert.equal(committed[field], 'the');
        assert.equal(committed.revision, composing.revision + 1);
        timers.flush();
        await plugin.writes;
        const saved = plugin.savedData as { scratch: string; composer: ComposerState };
        assert.equal(field === 'title' ? saved.composer.scratchTitle : saved.scratch, 'the');
        const writes = plugin.saveCalls;

        control.dispatchEvent(new Event('input'));
        timers.flush();
        await plugin.writes;
        assert.deepEqual(plugin.loadWritingDraft(), committed);
        assert.equal(plugin.saveCalls, writes);
      }
      await view.onClose();
    } finally {
      if (previous === undefined) delete harness.Platform.isAndroidApp;
      else harness.Platform.isAndroidApp = previous;
    }
  });
});

for (const field of ['text', 'title'] as const) test(`Escape discards an IME completion that still contains preedit in the writing ${field}`, async () => {
  await withWindow(async timers => {
    const { plugin } = createPlugin();
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    plugin.updateWritingDraft({ text: 'Committed body', title: 'Committed title' }, 0);
    const initial = plugin.loadWritingDraft();
    const view = await mountedStudio(plugin);
    const peer = await mountedStudio(plugin);
    const control = (field === 'text' ? view.scratchEditor : view.scratchTitleInput) as unknown as StudioElement;
    control.setSelectionRange(2, 5);
    control.dispatchEvent(new Event('compositionstart'));
    control.value = 'Copreedit' + initial[field].slice(5);
    control.setSelectionRange(9, 9);
    control.dispatchEvent(new Event('input'));
    assert.equal(peer.scratchEditor?.readOnly, true);

    const escape = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', code: 'Escape', isComposing: true });
    control.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, false);
    control.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'preedit' }));
    assert.deepEqual(plugin.loadWritingDraft(), initial);
    assert.equal(control.value, initial[field]);
    assert.deepEqual([control.selectionStart, control.selectionEnd], [2, 5]);
    assert.equal(peer.scratchEditor?.readOnly, false);

    timers.flush();
    await plugin.writes;
    const saved = plugin.savedData as { scratch: string; composer: ComposerState };
    assert.deepEqual([saved.scratch, saved.composer.scratchTitle], [initial.text, initial.title]);
    control.value += ' with normal input';
    control.dispatchEvent(new Event('input'));
    assert.equal(plugin.loadWritingDraft()[field], initial[field] + ' with normal input');
    await view.onClose();
    await peer.onClose();
  });
});

test('concurrent writing draft submissions save one note and clear both fields in one shared update', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.updateWritingDraft({ text: 'Save this writing once.', title: 'One shared draft' }, plugin.loadWritingDraft().revision);
    const draft = plugin.loadWritingDraft();
    const changes: WritingDraft[] = [];
    plugin.subscribeComposer(() => changes.push(plugin.loadWritingDraft()));
    const first = plugin.submitWritingDraft(draft.revision);
    const second = plugin.submitWritingDraft(draft.revision);
    assert.equal(second, first);
    await Promise.all([first, second]);
    assert.equal(draftFiles(app).length, 1);
    assert.ok(draftFiles(app)[0]!.content.includes(draft.text));
    assert.deepEqual(changes, [{ text: '', title: '', revision: draft.revision + 1 }]);
  });
});

test('writing edits and edits reverted to the same text survive an earlier submission completing', async () => {
  await withWindow(async () => {
    for (const revert of [false, true]) {
      const { plugin, app } = createPlugin();
      plugin.updateWritingDraft({ text: 'The body being saved.', title: 'The title being saved' }, plugin.loadWritingDraft().revision);
      const submitted = plugin.loadWritingDraft();
      const entered = deferred();
      const release = deferred();
      const originalCreate = app.vault.create.bind(app.vault);
      app.vault.create = async (path, content) => {
        entered.resolve();
        await release.promise;
        return originalCreate(path, content);
      };
      const saving = plugin.submitWritingDraft(submitted.revision);
      await entered.promise;
      plugin.updateWritingDraft({ text: 'New input from another window.', title: 'A newer title' }, submitted.revision);
      if (revert) plugin.updateWritingDraft({ text: submitted.text, title: submitted.title }, plugin.loadWritingDraft().revision);
      const latest = plugin.loadWritingDraft();
      release.resolve();
      await saving;
      assert.deepEqual(plugin.loadWritingDraft(), latest);
      assert.equal(draftFiles(app).length, 1);
      assert.ok(draftFiles(app)[0]!.content.includes(submitted.text));
      assert.equal((plugin.savedData as { scratch: string }).scratch, latest.text);
    }
  });
});

test('failed writing submissions retain the draft for retry and originless retries save in the background', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.updateWritingDraft({ text: 'Keep this text if writing fails.', title: 'A retryable draft' }, plugin.loadWritingDraft().revision);
    const draft = plugin.loadWritingDraft();
    app.vault.failCreates = 1;
    await assert.rejects(plugin.submitWritingDraft(draft.revision), /Simulated vault write failure/);
    assert.deepEqual(plugin.loadWritingDraft(), { ...draft, preparedProjectPath: null });
    assert.equal(draftFiles(app).length, 0);
    app.workspace.setNavigationLeaf({ view: { getViewType: () => 'markdown' }, openFile: async () => { throw new Error('Simulated navigation failure'); } });
    await plugin.submitWritingDraft(draft.revision);
    assert.equal(draftFiles(app).length, 1);
    assert.equal(plugin.loadWritingDraft().text, '');
    assert.equal(plugin.loadWritingDraft().title, '');
    await assert.rejects(plugin.submitWritingDraft(plugin.loadWritingDraft().revision), /Write a draft before saving/);
    assert.equal(draftFiles(app).length, 1);
    assert.equal(app.workspace.navigationRequests.length, 0);
    assert.equal(harness.notices.some((notice) => notice.includes('Simulated navigation failure')), false);
  });
});

test('writing submissions keep the selected project across a failed save and retry', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const project = app.vault.seedFile('20-Project/First.md', '# First project\n');
    const second = app.vault.seedFile('20-Project/Second.md', '# Second project\n');
    plugin.updateWritingDraft({ text: 'A project manuscript.', title: 'My manuscript' }, plugin.loadWritingDraft().revision);
    const { revision } = plugin.loadWritingDraft();
    app.vault.failCreates = 1;
    await assert.rejects(plugin.submitWritingDraft(revision, undefined, false, project.path), /Simulated vault write failure/);
    assert.equal(plugin.loadWritingDraft().preparedProjectPath, project.path);
    assert.equal(draftFiles(app).length, 0);
    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    const restored = restarted.loadWritingDraft();
    assert.equal(restored.preparedProjectPath, project.path);
    await restarted.submitWritingDraft(restored.revision, undefined, false, second.path);
    const drafts = draftFiles(app);
    assert.equal(drafts.length, 1);
    assert.equal(app.metadataCache.getFileCache(drafts[0]!).frontmatter?.tangrow_project, '[[20-Project/First]]');
    assert.deepEqual(restarted.workbenchDrafts(), []);
    assert.equal(project.content, '# First project\n');
    assert.equal(second.content, '# Second project\n');
  });
});

test('writing submissions qualify a same-title root project link when Obsidian prefers short links', async () => {
  for (const [projectTitle, draftTitle] of [['Launch', 'Launch'], ['Café', 'cafe\u0301']] as const) {
    await withWindow(async (timers) => {
      const { plugin, app } = createPlugin();
      const original = '# Project note\n';
      // A root-level project note keeps its manuscripts in the inbox, where a same-title link would point to itself.
      const project = app.vault.seedFile(`20-Project/${projectTitle}.md`, original);
      const projectFolder = project.path;
      const projectTarget = project.path.slice(0, -3);
      app.metadataCache.fileToLinktext = (file) => file.basename;
      app.metadataCache.getFirstLinkpathDest = (link, sourcePath) => {
        if (link === projectTarget) return project;
        const source = app.vault.getAbstractFileByPath(sourcePath);
        return link === projectTitle && source instanceof harness.TFile ? source : null;
      };
      await plugin.onload();
      plugin.updateWritingDraft({ text: 'A project manuscript.', title: draftTitle }, plugin.loadWritingDraft().revision);

      await plugin.submitWritingDraft(plugin.loadWritingDraft().revision, undefined, false, projectFolder);

      const [draft] = draftFiles(app);
      assert.ok(draft);
      assert.equal(draft.path, `00-Inbox/${draftTitle}.md`);
      assert.equal(app.metadataCache.getFileCache(draft).frontmatter?.tangrow_project, `[[${projectTarget}]]`);
      app.metadataCache.trigger('changed', draft);
      timers.flush();
      assert.ok(plugin.workbenchProjects().find(({ path }) => path === projectFolder)?.notes.some(({ path }) => path === draft.path));
      assert.deepEqual(plugin.workbenchDrafts(), []);
      assert.equal(project.content, original);
    });
  }
});

test('a manuscript saved to a folder project is created beside the project note without a portable name collision', async () => {
  // Canonical project-note names (folder name, README, index, overview) stay reserved even when no such file exists.
  for (const [projectTitle, projectNote, draftTitle, expected] of [
    ['Launch', 'Launch', 'Weekly plan', 'Weekly plan'],
    ['Launch', 'Launch', 'Launch', 'Launch (2)'],
    ['Launch', 'Launch', 'launch', 'launch (2)'],
    ['Launch', 'Launch', 'README', 'README (2)'],
    ['Launch', 'Launch', 'index', 'index (2)'],
    ['Launch', 'Launch', 'Overview', 'Overview (2)'],
    ['Launch', 'README', 'Launch', 'Launch (2)'],
    ['Café', 'Café', 'cafe\u0301', 'cafe\u0301 (2)']
  ] as const) {
    await withWindow(async (timers) => {
      const { plugin, app } = createPlugin();
      const projectFolder = `20-Project/${projectTitle}`;
      const original = '# Project note\n';
      const project = app.vault.seedFile(`${projectFolder}/${projectNote}.md`, original);
      await plugin.onload();
      plugin.updateWritingDraft({ text: 'A project manuscript.', title: draftTitle }, plugin.loadWritingDraft().revision);

      await plugin.submitWritingDraft(plugin.loadWritingDraft().revision, undefined, false, projectFolder);

      const [draft] = draftFiles(app);
      assert.ok(draft);
      assert.equal(draft.path, `${projectFolder}/${expected}.md`);
      assert.ok(app.metadataCache.getFileCache(draft).frontmatter?.tangrow_project);
      assert.deepEqual(app.vault.getMarkdownFiles().filter((file) => file.path.startsWith('00-Inbox/')), []);
      app.metadataCache.trigger('changed', draft);
      timers.flush();
      const workbench = plugin.workbenchProjects().find(({ path }) => path === projectFolder);
      assert.equal(workbench?.notes.filter(({ path }) => path === draft.path).length, 1);
      assert.deepEqual(plugin.workbenchDrafts(), []);
      assert.equal(project.content, original);
    });
  }
});

test('a failed writing save can choose a new project after the original project moves', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const project = app.vault.seedFile('20-Project/First.md', '# First project\n');
    const second = app.vault.seedFile('20-Project/Second.md', '# Second project\n');
    plugin.updateWritingDraft({ text: 'Keep this manuscript.' }, plugin.loadWritingDraft().revision);
    const { revision } = plugin.loadWritingDraft();
    app.vault.failCreates = 1;
    await assert.rejects(plugin.submitWritingDraft(revision, undefined, false, project.path), /Simulated vault write failure/);
    await app.vault.rename(project, '20-Project/Moved.md');
    await assert.rejects(plugin.submitWritingDraft(revision), /saved project is unavailable/);
    assert.deepEqual(plugin.loadWritingDraft(), { text: 'Keep this manuscript.', title: '', revision });
    assert.equal(draftFiles(app).length, 0);
    await plugin.submitWritingDraft(revision, undefined, false, second.path);
    const drafts = draftFiles(app);
    assert.equal(drafts.length, 1);
    assert.equal(app.metadataCache.getFileCache(drafts[0]!).frontmatter?.tangrow_project, '[[20-Project/Second]]');
  });
});

test('writing draft cleanup retries persistence without creating another saved note', async () => {
  await withWindow(async (timers) => {
    const { plugin, app } = createPlugin();
    plugin.updateWritingDraft({ text: 'A saved body.', title: 'A saved title' }, plugin.loadWritingDraft().revision);
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content) => {
      const file = await create(path, content);
      plugin.saveFailures = 1;
      return file;
    };
    await plugin.submitWritingDraft(plugin.loadWritingDraft().revision);
    assert.equal(draftFiles(app).length, 1);
    assert.equal(plugin.loadWritingDraft().text, '');
    timers.flush();
    await plugin.writes;
    assert.equal((plugin.savedData as { scratch: string }).scratch, '');
    assert.equal(draftFiles(app).length, 1);
  });
});

test('language changes and reload keep the existing writing persistence format without revision fields', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.updateWritingDraft({ text: 'The unfinished body.', title: 'The unfinished title' }, plugin.loadWritingDraft().revision);
    const draft = plugin.loadWritingDraft();
    await plugin.setLanguage('en');
    await plugin.setLanguage('zh-CN');
    assert.deepEqual(plugin.loadWritingDraft(), draft);
    const saved = plugin.savedData as { scratch: string; composer: ComposerState; revision?: number; writingDraft?: unknown };
    assert.equal(saved.scratch, draft.text);
    assert.equal(saved.composer.scratchTitle, draft.title);
    assert.equal(saved.revision, undefined);
    assert.equal(saved.writingDraft, undefined);
    const { plugin: reloaded } = createPlugin();
    reloaded.savedData = structuredClone(saved);
    await reloaded.onload();
    assert.deepEqual(reloaded.loadWritingDraft(), { text: draft.text, title: draft.title, revision: 0 });
  });
});

test('concurrent submissions of the same shared capture create one record and clear every client view', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const firstClient: string[] = [];
    const secondClient: string[] = [];
    plugin.subscribeComposer(() => firstClient.push(plugin.loadComposer().capture));
    plugin.subscribeComposer(() => secondClient.push(plugin.loadComposer().capture));
    plugin.saveComposer({ capture: 'Save this thought exactly once.' });
    const first = plugin.submitCaptureDraft();
    const second = plugin.submitCaptureDraft();
    const third = plugin.submitCaptureDraft();
    assert.equal(second, first);
    assert.equal(third, first);
    await Promise.all([first, second, third]);
    const records = captureFiles(app);
    assert.equal(records.length, 1);
    assert.ok(records[0]!.content.includes('Save this thought exactly once.'));
    assert.equal(plugin.loadComposer().capture, '');
    assert.equal(firstClient.at(-1), '');
    assert.deepEqual(secondClient, firstClient);
  });
});

test('an ordinary capture trims surrounding whitespace while a rescue keeps it', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.saveComposer({ capture: '\n    Indented thought  \n\n' });
    await plugin.submitCaptureDraft();
    plugin.saveComposer({ capture: '  Rescued as typed  ' });
    await plugin.submitCaptureDraft(true);
    const contents = captureFiles(app).map(file => file.content);
    assert.equal(contents.length, 2);
    assert.equal(contents.filter(content => content.endsWith('\n\nIndented thought\n')).length, 1);
    assert.equal(contents.filter(content => content.endsWith('\n\n  Rescued as typed  \n')).length, 1);
  });
});

test('text entered while a shared capture is being saved remains available for the next submission', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.saveComposer({ capture: 'The thought already being saved.' });
    const entered = deferred();
    const release = deferred();
    const originalCreate = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content) => {
      entered.resolve();
      await release.promise;
      return originalCreate(path, content);
    };
    const saving = plugin.submitCaptureDraft();
    await entered.promise;
    plugin.saveComposer({ capture: 'The newer thought typed during the save.' });
    release.resolve();
    await saving;
    assert.equal(plugin.loadComposer().capture, 'The newer thought typed during the save.');
    assert.equal(captureFiles(app).length, 1);
    assert.ok(captureFiles(app)[0]!.content.includes('The thought already being saved.'));
    await plugin.submitCaptureDraft();
    assert.equal(captureFiles(app).length, 2);
    assert.equal(plugin.loadComposer().capture, '');
    assert.ok(captureFiles(app).some((file) => file.content.includes('The newer thought typed during the save.')));
  });
});

test('failed shared capture submissions retain the draft and release the submission guard for retry', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.saveComposer({ capture: 'Keep this thought when writing fails.' });
    app.vault.failCreates = 1;
    await assert.rejects(plugin.submitCaptureDraft(), /Simulated vault write failure/);
    assert.equal(plugin.loadComposer().capture, 'Keep this thought when writing fails.');
    assert.equal(captureFiles(app).length, 0);
    await plugin.submitCaptureDraft();
    assert.equal(captureFiles(app).length, 1);
    assert.equal(plugin.loadComposer().capture, '');
  });
});

test('project tasks resolve existing property aliases and overview wikilinks, and write only the requested checkbox edit', async () => {
  const { plugin, app } = createPlugin();
  const project = app.vault.seedFile('20-Project/Plan/Plan.md', '---\ntangrow_status: "open"\n---\n\n# Plan\n');
  const folderTask = app.vault.seedFile('20-Project/Plan/Checklist.md', '- [ ] Prepare 📅 2026-12-12\n');
  const linked = app.vault.seedFile('00-Inbox/Draft.md', '---\ntangrow_kind: "draft"\ntangrow_project: "[[Plan|my plan]]"\n---\n\n- [/] Review draft\n');
  const query = '# Tasks\r\n\r\n```tasks\r\nnot done\r\n```\r\n\r\n- [x] Already done [[Plan|my plan]]\r\n';
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, query);
  app.metadataCache.getFirstLinkpathDest = (link) => link === 'Plan' || link === project.path.slice(0, -3) ? project : null;

  await plugin.addProjectTask(project.path, 'Draft the opening');
  assert.equal(overview.content, `${query}- [ ] Draft the opening [[20-Project/Plan/Plan]]\r\n`);
  assert.deepEqual(app.vault.processedPaths, [overview.path]);
  await assert.rejects(plugin.addProjectTask(linked.path, 'Out of project root'), /Choose an existing project note/);
  await assert.rejects(plugin.addProjectTask('', 'No target'), /Choose an existing project note/);

  assert.equal(plugin.workbenchProjects()[0]?.tasks.find((task) => task.path === folderTask.path)?.labelPending, true);
  await new Promise((resolve) => setImmediate(resolve));
  const [plan] = plugin.workbenchProjects();
  assert.ok(plan);
  assert.equal(plan.notePath, project.path);
  assert.deepEqual(plan.tasks.map((task) => [task.text, task.sourceKind, task.done]).sort(), [
    ['Already done [[Plan|my plan]]', 'overview', true], ['Draft the opening [[20-Project/Plan/Plan]]', 'overview', false],
    ['Prepare 📅 2026-12-12', 'folder', false], ['Review draft', 'linked', false]
  ]);
  const task = plan.tasks.find((candidate) => candidate.path === folderTask.path);
  assert.ok(task);
  assert.equal(task.labelPending, undefined);
  await app.vault.process(folderTask, (content) => content.replace('Prepare', 'Changed'));
  await assert.rejects(plugin.completeTask(task.path, task.line, task.text), /This task changed in its note/);
  assert.equal(folderTask.content, '- [ ] Changed 📅 2026-12-12\n');
  assert.equal(project.content, '---\ntangrow_status: "open"\n---\n\n# Plan\n');
});

test('PARA links, area tasks and completion affect only their explicitly selected records', async () => {
  const { plugin, app } = createPlugin();
  const projectPath = '20-Project/Plan';
  const areaPath = '30-Area/Work';
  const project = app.vault.seedFile(`${projectPath}/Plan.md`, '---\nstatus: "active"\ncustom: "keep"\n---\n\n# Plan\n');
  const area = app.vault.seedFile(`${areaPath}/README.md`, '# Work\n');
  const material = app.vault.seedFile('40-Resources/Topic/Source.md', '---\norigin: "keep"\n---\n\nOriginal research.\n');
  const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Tasks\n');
  const excluded = app.vault.seedFile('90-Archive/Archived.md', '# Do not update\n');
  app.metadataCache.getFirstLinkpathDest = (link) => {
    const target = app.vault.getAbstractFileByPath(`${link}.md`);
    return target instanceof harness.TFile ? target : null;
  };
  plugin.settings.reportExcludedFolders = [projectPath];

  await plugin.setWorkbenchProjectArea(projectPath, areaPath);
  assert.equal(app.metadataCache.getFileCache(project).frontmatter?.tangrow_area, '[[30-Area/Work/README]]');
  assert.equal(plugin.workbenchProjects()[0]?.areaPath, areaPath);
  await plugin.linkWorkbenchNote(material.path, projectPath);
  assert.deepEqual(app.metadataCache.getFileCache(material).frontmatter, { origin: 'keep', tangrow_project: '[[20-Project/Plan/Plan]]' });
  assert.equal(plugin.workbenchProjects()[0]?.references[0]?.path, material.path);
  await assert.rejects(plugin.linkWorkbenchNote(excluded.path, projectPath), /Choose an existing note to link/);
  await plugin.addAreaTask(areaPath, 'Check next milestone');
  assert.equal(overview.content, '# Tasks\n- [ ] Check next milestone [[30-Area/Work/README]]\n');
  assert.equal(area.content, '# Work\n');

  await plugin.setWorkbenchProjectStatus(projectPath, 'done');
  assert.equal(plugin.workbenchProjects()[0]?.status, 'done');
  assert.equal(project.path, `${projectPath}/Plan.md`);
  await plugin.revealWorkbenchPath(projectPath);
  assert.equal(app.workspace.locatedFiles.at(-1), projectPath);
  await plugin.setWorkbenchProjectStatus(projectPath, 'open');
  assert.equal(plugin.workbenchProjects()[0]?.status, 'open');
  await plugin.setWorkbenchProjectArea(projectPath, null);
  assert.equal(plugin.workbenchProjects()[0]?.areaPath, null);
  assert.deepEqual(app.metadataCache.getFileCache(project).frontmatter, { status: 'open', custom: 'keep' });
  assert.equal(excluded.content, '# Do not update\n');
  assert.deepEqual(app.vault.createdPaths, []);
});

test('clearing a project area uses the on-disk canonical owner and preserves the fallback note', async () => {
  const { plugin, app } = createPlugin();
  const projectPath = '20-Project/Plan';
  const primary = app.vault.seedFile(`${projectPath}/Plan.md`, '# Plan\n');
  const owner = app.vault.seedFile(`${projectPath}/README.md`, '---\ntangrow_area: "[[30-Area/Work]]"\ncustom: "keep"\n---\n# Work plan\n');
  const fallbackBody = '---\ntangrow_area: "[[30-Area/Home]]"\n---\n# Index\n';
  const fallback = app.vault.seedFile(`${projectPath}/Index.md`, fallbackBody);
  const work = app.vault.seedFile('30-Area/Work.md', '# Work\n');
  const home = app.vault.seedFile('30-Area/Home.md', '# Home\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === '30-Area/Work' ? work : link === '30-Area/Home' ? home : null;
  assert.equal(plugin.workbenchProjects()[0]?.areaPath, work.path);

  const getFileCache = app.metadataCache.getFileCache;
  app.metadataCache.getFileCache = (file) => file === primary
    ? { ...getFileCache(file), frontmatter: { tangrow_area: '[[30-Area/Work]]' } }
    : getFileCache(file);
  await plugin.setWorkbenchProjectArea(projectPath, null);
  app.metadataCache.getFileCache = getFileCache;

  assert.deepEqual(app.metadataCache.getFileCache(owner).frontmatter, { tangrow_area: null, custom: 'keep' });
  assert.equal(plugin.workbenchProjects()[0]?.areaPath, null);
  assert.equal(primary.content, '# Plan\n');
  assert.equal(fallback.content, fallbackBody);
  assert.deepEqual(app.vault.processedPaths, [owner.path]);

  await plugin.setWorkbenchProjectArea(projectPath, work.path);
  assert.equal(plugin.workbenchProjects()[0]?.areaPath, work.path);
  assert.equal(fallback.content, fallbackBody);
  assert.deepEqual(app.vault.processedPaths, [owner.path, owner.path]);
});

test('new area notes are additive in both folder and standalone note areas', async () => {
  const { plugin, app } = createPlugin();
  const areaFolder = app.vault.seedFolder('30-Area/Work');
  const areaNote = app.vault.seedFile('30-Area/Health.md', '# Health\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === '30-Area/Health' ? areaNote : null;
  await plugin.createAreaNote(areaFolder.path, 'Work update');
  await plugin.createAreaNote(areaNote.path, 'Health update');
  const folderNote = app.vault.getAbstractFileByPath('30-Area/Work/Work update.md');
  const rootNote = app.vault.getAbstractFileByPath('30-Area/Health update.md');
  assert.ok(folderNote instanceof harness.TFile && rootNote instanceof harness.TFile);
  assert.ok(rootNote.content.endsWith('# Health update\n\n[[30-Area/Health]]\n'));
  assert.equal(app.metadataCache.getFileCache(rootNote).frontmatter?.tangrow_area_member, '[[30-Area/Health]]');
  assert.equal(app.metadataCache.getFileCache(folderNote).frontmatter?.tangrow_area_member, undefined);
  const areas = plugin.workbenchAreas();
  assert.deepEqual(areas.map(area => area.path), [areaNote.path, areaFolder.path]);
  const health = areas.find(area => area.path === areaNote.path)!;
  assert.equal(health.noteCount, 2);
  assert.deepEqual(new Set(health.recent.map(note => note.path)), new Set([areaNote.path, rootNote.path]));
  assert.equal(areas.find(area => area.path === areaFolder.path)?.noteCount, 1);
  await assert.rejects(plugin.createAreaNote(rootNote.path, 'Cannot nest through a member'), /existing area/);
  assert.equal(app.metadataCache.getFileCache(rootNote).frontmatter?.tangrow_area, undefined);
  assert.equal(areaNote.content, '# Health\n');
  assert.deepEqual(app.vault.processedPaths, []);
});

test('a new area note never takes the area folder\'s canonical note name', async () => {
  const { plugin, app } = createPlugin();
  const work = app.vault.seedFolder('30-Area/Work');
  const workNote = app.vault.seedFile('30-Area/Work/Work.md', '---\ntangrow_status: archived\n---\n# Work\n');
  const empty = app.vault.seedFolder('30-Area/Money');
  const standalone = app.vault.seedFile('30-Area/Health.md', '# Health\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === '30-Area/Health' ? standalone : null;
  for (const title of ['README', 'work', 'Index', 'overview', 'README', 'README (2)', 'Readme notes']) await plugin.createAreaNote(work.path, title);
  // Reserved before any such file exists, as in an empty area folder.
  await plugin.createAreaNote(empty.path, 'money');
  // A standalone area's members sit at the area root, which has no canonical note.
  await plugin.createAreaNote(standalone.path, 'README');
  const created = app.vault.getMarkdownFiles().map((file) => file.path).filter((path) => path !== workNote.path && path !== standalone.path).sort();
  assert.deepEqual(created, [
    '30-Area/Money/money (2).md',
    '30-Area/README.md',
    '30-Area/Work/Index (2).md', '30-Area/Work/README (2) (2).md', '30-Area/Work/README (2).md', '30-Area/Work/README (3).md',
    '30-Area/Work/Readme notes.md', '30-Area/Work/overview (2).md', '30-Area/Work/work (2).md'
  ]);
  const member = app.vault.getAbstractFileByPath('30-Area/README.md');
  assert.ok(member instanceof harness.TFile);
  assert.equal(app.metadataCache.getFileCache(member).frontmatter?.tangrow_area_member, '[[30-Area/Health]]');
  assert.equal(plugin.workbenchAreas().find((area) => area.path === work.path)?.notePath, workNote.path);
  assert.equal(workNote.content, '---\ntangrow_status: archived\n---\n# Work\n');
});

test('capture history exposes every record with its creation timestamp and lazy content reads', async () => {
  const { plugin, app } = createPlugin();
  const expected = new Map<string, number>();
  for (let index = 0; index < 20; index++) {
    const timestamp = Date.UTC(2026, 10, 1) + index * 60_000;
    const file = app.vault.seedFile(`00-Inbox/Capture ${index}.md`, `---\ntangrow_kind: "capture"\ncreated: "${new Date(timestamp).toISOString()}"\n---\n\n# Capture ${index}\n\nSaved thought ${index}.\n`);
    file.stat.mtime = Date.UTC(2026, 10, 2) - index * 60_000;
    expected.set(file.path, timestamp);
  }
  const history = plugin.snapshot().captures;
  assert.equal(history.length, 20);
  assert.equal(plugin.snapshot().counts.captures, 20);
  for (const capture of history) assert.equal(capture.created, expected.get(capture.path));
  const content = await plugin.readCapture('00-Inbox/Capture 0.md');
  assert.ok(content.includes('Saved thought 0.'));
  assert.equal(app.vault.createdPaths.length, 0);
});

test('recently opened notes seed from native history and file opens are distinct from modifications', async () => {
  await withWindow(async (timers) => {
    const { plugin, app } = createPlugin();
    const first = app.vault.seedFile('00-Inbox/First note.md', '# First note\n');
    const second = app.vault.seedFile('00-Inbox/Second note.md', '# Second note\n');
    const modifiedOnly = app.vault.seedFile('00-Inbox/Modified only.md', '# Modified only\n');
    app.workspace.lastOpenFiles.push(second.path, first.path, second.path, '00-Inbox/Missing note.md');
    plugin.savedData = { version: 2, onboardingCompleted: true, settings: { ...plugin.settings, language: 'en' }, focus: null, scratch: '', composer: { capture: '', scratchTitle: '' } };
    await plugin.onload();
    app.workspace.emitLayoutReady();
    assert.deepEqual(plugin.snapshot().recentOpened.map((note) => note.path), [second.path, first.path]);
    modifiedOnly.stat.mtime += 1000;
    app.vault.trigger('modify', modifiedOnly);
    app.metadataCache.trigger('changed', modifiedOnly);
    timers.flush();
    await plugin.writes;
    assert.deepEqual(plugin.snapshot().recentOpened.map((note) => note.path), [second.path, first.path]);
    app.workspace.setActiveFile(first);
    app.workspace.trigger('file-open', first);
    timers.flush();
    await plugin.writes;
    assert.deepEqual(plugin.snapshot().recentOpened.map((note) => note.path), [first.path, second.path]);
    app.workspace.trigger('file-open', first);
    app.workspace.trigger('file-open', null);
    timers.flush();
    await plugin.writes;
    assert.deepEqual(plugin.snapshot().recentOpened.map((note) => note.path), [first.path, second.path]);
  });
});

test('startup keeps saved history through a partial vault index, including a restored file-open and an early save', async () => {
  await withWindow(async (timers) => {
    const { plugin, app } = createPlugin();
    const history = ['乙.md', '甲.md', '丙.md', 'Removed.md'];
    plugin.savedData = { version: 5, onboardingCompleted: true, settings: { ...plugin.settings, autoOpen: false }, recentOpened: history };
    app.workspace.lastOpenFiles.push('Unrelated.md');
    await plugin.onload();
    const current = app.vault.seedFile('丙.md', '# 丙');
    app.workspace.setActiveFile(current);
    app.workspace.trigger('file-open', current);
    timers.flush();
    await plugin.writes;
    const saved = () => (plugin.savedData as { recentOpened: string[] }).recentOpened;
    assert.deepEqual(saved(), ['丙.md', '乙.md', '甲.md', 'Removed.md']);
    assert.deepEqual(plugin.snapshot().recentOpened.map(note => note.path), ['丙.md']);

    app.vault.seedFile('甲.md', '# 甲');
    app.vault.seedFile('乙.md', '# 乙');
    app.workspace.emitLayoutReady();
    timers.flush();
    await plugin.writes;
    const expected = ['丙.md', '乙.md', '甲.md'];
    assert.deepEqual(saved(), expected);
    assert.deepEqual(plugin.snapshot().recentOpened.map(note => note.path), expected);

    const reloaded = new harness.TangrowPlugin(app);
    reloaded.savedData = structuredClone(plugin.savedData);
    await reloaded.onload();
    assert.deepEqual(reloaded.snapshot().recentOpened.map(note => note.path), expected);
  });
});

test('recently opened notes track renames and deletions and remain bounded after persistence reload', async () => {
  await withWindow(async (timers) => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { version: 3, onboardingCompleted: true, settings: { ...plugin.settings, language: 'en' }, focus: null, scratch: 'Keep scratch.', composer: { capture: 'Keep capture.', scratchTitle: 'Keep title.' }, recentOpened: [] };
    await plugin.onload();
    const notes = Array.from({ length: 55 }, (_, index) => app.vault.seedFile(`00-Inbox/History/Note ${index}.md`, `# Note ${index}\n`));
    for (const note of notes) app.workspace.trigger('file-open', note);
    timers.flush();
    await plugin.writes;
    assert.equal(plugin.snapshot().recentOpened.length, 50);
    assert.deepEqual(plugin.snapshot().recentOpened.map((note) => note.path), notes.slice(5).reverse().map((note) => note.path));
    const newest = notes.at(-1)!;
    await app.vault.rename(newest, '00-Inbox/History/Renamed note.md');
    timers.flush();
    await plugin.writes;
    assert.equal(plugin.snapshot().recentOpened[0]?.path, newest.path);
    const historyFolder = app.vault.getAbstractFileByPath('00-Inbox/History') as MockFolder;
    await app.vault.rename(historyFolder, '00-Inbox/Renamed history');
    timers.flush();
    await plugin.writes;
    assert.ok(plugin.snapshot().recentOpened.every((note) => note.path.startsWith('00-Inbox/Renamed history/')));
    await app.vault.delete(newest);
    timers.flush();
    await plugin.writes;
    assert.equal(plugin.snapshot().recentOpened.length, 49);
    const expected = plugin.snapshot().recentOpened.map((note) => note.path);
    const persisted = structuredClone(plugin.savedData) as { version: number; recentOpened: string[] };
    assert.equal(persisted.version, 5);
    assert.deepEqual(persisted.recentOpened, expected);
    const reloadedApp = harness.createMockApp();
    for (const file of app.vault.getFiles()) reloadedApp.vault.seedFile(file.path, file.content);
    const reloaded = new harness.TangrowPlugin(reloadedApp);
    reloaded.savedData = persisted;
    await reloaded.onload();
    reloadedApp.workspace.emitLayoutReady();
    assert.deepEqual(reloaded.snapshot().recentOpened.map((note) => note.path), expected);
    assert.equal(reloaded.loadScratch(), 'Keep scratch.');
    assert.deepEqual(reloaded.loadComposer(), { capture: 'Keep capture.', scratchTitle: 'Keep title.' });
    const renamedFolder = app.vault.getAbstractFileByPath('00-Inbox/Renamed history') as MockFolder;
    await app.vault.delete(renamedFolder);
    timers.flush();
    await plugin.writes;
    assert.deepEqual(plugin.snapshot().recentOpened, []);
  });
});

test('mobile startup prepares the Tangrow sidebar without revealing it or changing the active leaf', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    plugin.savedData = { onboardingCompleted: true, settings: { autoOpen: true } };
    app.workspace.setActiveFile(app.vault.seedFile('Open note.md', 'In progress'));
    const activeLeaf = app.workspace.getMostRecentLeaf();
    const ensureCalls: unknown[] = [];
    const reveals: unknown[] = [];
    Object.assign(app.workspace, {
      ensureSideLeaf: async (...args: unknown[]) => {
        ensureCalls.push(args);
        return { view: {} };
      },
      revealLeaf: async (leaf: unknown) => { reveals.push(leaf); }
    });
    const wasMobile = harness.Platform.isMobileApp;
    try {
      harness.Platform.isMobileApp = true;
      await plugin.onload();
      app.workspace.emitLayoutReady();
      await Promise.resolve();
      assert.deepEqual(ensureCalls, [['tangrow-sidebar', 'right', { active: false, reveal: false }]]);
      assert.deepEqual(reveals, []);
      assert.deepEqual(app.workspace.activationRequests, []);
      assert.equal(app.workspace.getMostRecentLeaf(), activeLeaf);
    } finally { harness.Platform.isMobileApp = wasMobile; }
  });
});

test('the Tangrow ribbon and Open companion command reveal the existing mobile drawer', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    const sidebar = { view: {} };
    const reveals: unknown[] = [];
    let ribbon: (() => void) | undefined;
    let command: Command | undefined;
    Object.assign(plugin, {
      addRibbonIcon(_icon: string, _title: string, callback: () => void) { ribbon = callback; },
      addCommand(candidate: Command) { if (candidate.id === 'open-companion') command = candidate; }
    });
    Object.assign(app.workspace, {
      ensureSideLeaf: async () => sidebar,
      revealLeaf: async (leaf: unknown) => { reveals.push(leaf); }
    });
    const wasMobile = harness.Platform.isMobileApp;
    try {
      harness.Platform.isMobileApp = true;
      await plugin.onload();
      assert.ok(ribbon);
      ribbon();
      await Promise.resolve();
      assert.deepEqual(reveals, [sidebar]);

      assert.ok(command?.callback);
      command.callback();
      await Promise.resolve();
      assert.deepEqual(reveals, [sidebar, sidebar]);
    } finally { harness.Platform.isMobileApp = wasMobile; }
  });
});

test('opening the desktop Tangrow sidebar reveals it without moving focus', async () => {
  const { app, plugin } = createPlugin();
  const wasMobile = harness.Platform.isMobileApp;
  Object.assign(app.workspace, {
    ensureSideLeaf: async (...args: unknown[]) => {
      assert.deepEqual(args, ['tangrow-sidebar', 'right', { active: false, reveal: true }]);
      return { view: {} };
    }
  });
  try {
    harness.Platform.isMobileApp = false;
    await plugin.openSidebar();
    await plugin.openSidebar({ reveal: true });
    assert.deepEqual(app.workspace.activationRequests, []);
  } finally { harness.Platform.isMobileApp = wasMobile; }
});

test('the welcome guide runs once per vault and completion opens Captures', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const automatic: boolean[] = [];
    plugin.openOnboarding = (onStartup) => automatic.push(onStartup ?? false);
    plugin.savedData = { settings: { ...plugin.settings, language: 'en', autoOpen: false } };
    await plugin.onload();
    app.workspace.emitLayoutReady();
    assert.deepEqual(automatic, [true]);

    const landings: string[] = [];
    const sidebar = new harness.TangrowSidebar({}, plugin);
    const leaf = { view: sidebar };
    Object.assign(sidebar, { showSection: (entry: string) => landings.push(entry) });
    const setting = {
      close() {
        assert.equal(this, setting);
        assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, true);
        landings.push('settings closed');
      }
    };
    Object.assign(app, { setting });
    Object.assign(app.workspace, {
      ensureSideLeaf: async (_viewType: string, side: string, { active }: { active: boolean }) => {
        assert.equal(side, 'right');
        assert.equal(active, false);
        return leaf;
      },
      setActiveLeaf: (activeLeaf: unknown, options: unknown) => {
        assert.equal(activeLeaf, leaf);
        assert.deepEqual(options, { focus: true });
        landings.push('captures focused');
      }
    });
    plugin.saveFailures = 1;
    await assert.rejects(plugin.finishOnboarding(), /Simulated settings write failure/);
    assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, false);
    assert.deepEqual(landings, []);
    await plugin.finishOnboarding();
    assert.deepEqual(landings, ['captures', 'settings closed', 'captures focused']);
    assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, true);

    const nextApp = harness.createMockApp();
    const reopened = new harness.TangrowPlugin(nextApp);
    reopened.savedData = structuredClone(plugin.savedData);
    reopened.openOnboarding = (onStartup) => automatic.push(onStartup ?? false);
    await reopened.onload();
    nextApp.workspace.emitLayoutReady();
    assert.deepEqual(automatic, [true]);
  });
});

interface CaptureContainer { win: { focus: () => void } }
interface CaptureLeaf {
  viewType: string;
  container: CaptureContainer;
  stateChanges: number;
  setViewState(state: { type: string }): Promise<void>;
  getContainer(): CaptureContainer;
  detach(): void;
}

function createCaptureWorkspace() {
  let focusCalls = 0;
  let detached = 0;
  let failNextViewState = false;
  const leaves: CaptureLeaf[] = [];
  const rootSplit: CaptureContainer = { win: { focus: () => { focusCalls++; } } };
  const popout: CaptureContainer = { win: { focus: () => { focusCalls++; } } };
  const calls = { popout: [] as unknown[], tabs: [] as unknown[], moved: [] as unknown[], revealed: [] as CaptureLeaf[] };
  const createLeaf = (container: CaptureContainer): CaptureLeaf => {
    const leaf: CaptureLeaf = {
      viewType: '', container, stateChanges: 0,
      async setViewState(state): Promise<void> {
        this.stateChanges++;
        if (failNextViewState) { failNextViewState = false; throw new Error('Simulated view activation failure'); }
        this.viewType = state.type;
      },
      getContainer(): CaptureContainer { return this.container; },
      detach(): void { detached++; const index = leaves.indexOf(this); if (index >= 0) leaves.splice(index, 1); }
    };
    leaves.push(leaf);
    return leaf;
  };
  const workspace = {
    rootSplit,
    getLeavesOfType: (type: string): CaptureLeaf[] => leaves.filter((leaf) => leaf.viewType === type),
    openPopoutLeaf: (options: unknown): CaptureLeaf => { calls.popout.push(options); return createLeaf(popout); },
    getLeaf: (mode: unknown): CaptureLeaf => { calls.tabs.push(mode); return createLeaf(rootSplit); },
    moveLeafToPopout: (leaf: CaptureLeaf, options: unknown): void => { calls.moved.push(options); leaf.container = popout; },
    revealLeaf: async (leaf: CaptureLeaf): Promise<void> => { calls.revealed.push(leaf); }
  };
  return { workspace, leaves, calls, createLeaf, failActivation: () => { failNextViewState = true; }, focusCalls: () => focusCalls, detached: () => detached };
}

test('concurrent desktop capture-window opens share one activation and later opens reuse its leaf', async () => {
  const { plugin } = createPlugin();
  const state = createCaptureWorkspace();
  const app = { workspace: state.workspace };
  const previous = harness.Platform.isDesktopApp;
  harness.Platform.isDesktopApp = true;
  try {
    const first = harness.openCaptureWindow(app, plugin);
    const second = harness.openCaptureWindow(app, plugin);
    assert.equal(first, second);
    await Promise.all([first, second]);
    assert.equal(state.calls.popout.length, 1);
    assert.equal(state.calls.tabs.length, 0);
    assert.equal(state.leaves.length, 1);
    assert.equal(state.leaves[0]?.stateChanges, 1);
    assert.equal(state.leaves[0]?.viewType, 'tangrow-capture');
    assert.equal(state.focusCalls(), 1);
    const options = state.calls.popout[0] as { size: { width: number; height: number } };
    assert.ok(options.size.width > 0 && options.size.height > 0);
    await harness.openCaptureWindow(app, plugin);
    assert.equal(state.calls.popout.length, 1);
    assert.equal(state.leaves[0]?.stateChanges, 1);
    assert.equal(state.focusCalls(), 2);
  } finally { harness.Platform.isDesktopApp = previous; }
});

test('capture-window opening uses a root tab on mobile and promotes an existing desktop root leaf', async () => {
  const { plugin } = createPlugin();
  const previous = harness.Platform.isDesktopApp;
  try {
    harness.Platform.isDesktopApp = false;
    const mobile = createCaptureWorkspace();
    await harness.openCaptureWindow({ workspace: mobile.workspace }, plugin);
    assert.deepEqual(mobile.calls.tabs, ['tab']);
    assert.deepEqual(mobile.calls.popout, []);
    assert.equal(mobile.leaves[0]?.container, mobile.workspace.rootSplit);
    harness.Platform.isDesktopApp = true;
    const desktop = createCaptureWorkspace();
    const existing = desktop.createLeaf(desktop.workspace.rootSplit);
    existing.viewType = 'tangrow-capture';
    await harness.openCaptureWindow({ workspace: desktop.workspace }, plugin);
    assert.equal(desktop.calls.moved.length, 1);
    assert.deepEqual(desktop.calls.popout, []);
    assert.equal(desktop.leaves[0], existing);
    assert.notEqual(existing.container, desktop.workspace.rootSplit);
    assert.equal(desktop.focusCalls(), 1);
  } finally { harness.Platform.isDesktopApp = previous; }
});

test('failed capture-window activation detaches the new leaf and allows a clean retry', async () => {
  const { plugin } = createPlugin();
  const state = createCaptureWorkspace();
  const app = { workspace: state.workspace };
  state.failActivation();
  await assert.rejects(harness.openCaptureWindow(app, plugin), /Simulated view activation failure/);
  assert.equal(state.detached(), 1);
  assert.equal(state.leaves.length, 0);
  await harness.openCaptureWindow(app, plugin);
  assert.equal(state.leaves.length, 1);
  assert.equal(state.leaves[0]?.viewType, 'tangrow-capture');
  assert.equal(state.focusCalls(), 1);
});

test('capture state-save failures retry only the cleared draft state without duplicating the saved note', async () => {
  await withWindow(async (timers) => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    plugin.saveComposer({ capture: 'A thought already saved as a note.' });
    timers.flush();
    await plugin.writes;
    assert.equal((plugin.savedData as { composer: ComposerState }).composer.capture, 'A thought already saved as a note.');
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content) => {
      const file = await create(path, content);
      plugin.saveFailures = 1;
      return file;
    };
    const first = plugin.submitCaptureDraft();
    const concurrent = plugin.submitCaptureDraft();
    assert.equal(concurrent, first);
    await Promise.all([first, concurrent]);
    const records = captureFiles(app);
    assert.equal(records.length, 1);
    const savedContent = records[0]!.content;
    assert.equal(plugin.loadComposer().capture, '');
    assert.equal((plugin.savedData as { composer: ComposerState }).composer.capture, 'A thought already saved as a note.');
    assert.equal(harness.notices.at(-1), 'Capture saved, but draft state could not be saved. It will be retried.');
    timers.flush();
    await plugin.writes;
    assert.equal((plugin.savedData as { composer: ComposerState }).composer.capture, '');
    assert.equal(captureFiles(app).length, 1);
    assert.equal(records[0]!.content, savedContent);
    const reloaded = new harness.TangrowPlugin(app);
    reloaded.savedData = structuredClone(plugin.savedData);
    await reloaded.onload();
    assert.equal(reloaded.loadComposer().capture, '');
    assert.equal(captureFiles(app).length, 1);
    assert.equal(records[0]!.content, savedContent);
  });
});

test('opening capture sources and Bases preserves the capture popout and its shared draft', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const note = app.vault.seedFile('00-Inbox/Capture source.md', '# Capture source\n\nSaved content.\n');
    const replacedCaptureFiles: string[] = [];
    let captureMounted = true;
    app.workspace.setNavigationLeaf({
      view: { getViewType: () => 'tangrow-capture' },
      openFile: async (file) => { captureMounted = false; replacedCaptureFiles.push(file.path); }
    });
    plugin.saveComposer({ capture: 'Keep this unfinished thought in the popout.' });
    await plugin.openNote(note.path, 2);
    assert.deepEqual(app.workspace.navigationRequests, [false, 'tab']);
    assert.deepEqual(app.workspace.rootOpenedFiles, [note.path]);
    assert.equal(captureMounted, true);
    assert.deepEqual(replacedCaptureFiles, []);
    assert.equal(plugin.loadComposer().capture, 'Keep this unfinished thought in the popout.');
    await plugin.openBase('captures');
    assert.equal(app.workspace.navigationRequests.at(-1), 'tab');
    assert.equal(app.workspace.rootOpenedFiles.at(-1), `${plugin.settings.supportFolder}/Tangrow Captures.base`);
    assert.equal(captureMounted, true);
    assert.deepEqual(replacedCaptureFiles, []);
    assert.equal(plugin.loadComposer().capture, 'Keep this unfinished thought in the popout.');

    const navigatedFiles: string[] = [];
    app.workspace.setNavigationLeaf({
      view: { getViewType: () => 'markdown' },
      openFile: async (file) => { navigatedFiles.push(file.path); }
    });
    const requests = app.workspace.navigationRequests.length;
    await plugin.openNote(note.path);
    assert.deepEqual(app.workspace.navigationRequests.slice(requests), [false]);
    assert.deepEqual(navigatedFiles, [note.path]);
  });
});

test('non-file root views never expose or mutate a background Markdown note', async () => {
  for (const type of ['tangrow-report', 'tangrow-capture', 'graph']) {
    const { plugin, app } = createPlugin();
    const note = app.vault.seedFile('00-Inbox/Background note.md', '# Background note\n\nKeep this content.\n');
    const markdown = new harness.MarkdownView();
    markdown.file = note;
    app.workspace.rootLeaves.push({ view: markdown });
    app.workspace.setActiveView(markdown);
    app.workspace.setActiveView(null);
    const current = new harness.ItemView();
    current.getViewType = () => type;
    app.workspace.setMostRecentLeaf({ view: current });
    assert.equal(app.workspace.getActiveFile(), note);
    assert.equal(plugin.snapshot().active, null, type);
    assert.equal(plugin.snapshot().activePinned, false, type);
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (text: string): Promise<void> => { copied.push(text); } } } });
    try {
      for (const action of ['fold', 'unfold', 'cover', 'title-date', 'timestamp', 'toggle-pin', 'page-width'] as const) {
        await assert.rejects(plugin.action(action), /^Error: Open a Markdown note first\.$/, `${type}: ${action}`);
      }
      for (const action of ['copy-link', 'copy-path', 'file-location'] as const) {
        await assert.rejects(plugin.action(action), /^Error: Open a file first\.$/, `${type}: ${action}`);
      }
    } finally {
      if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
      else Reflect.deleteProperty(globalThis, 'navigator');
    }
    await plugin.startFocus(25);
    assert.equal(plugin.focus?.filePath, null, type);
    assert.equal(note.content, '# Background note\n\nKeep this content.\n');
    assert.deepEqual(markdown.inserted, []);
    assert.deepEqual(markdown.commands, []);
    assert.deepEqual(copied, []);
    assert.deepEqual(app.vault.processedPaths, []);
    assert.deepEqual(app.workspace.locatedFiles, []);
  }
});

test('focusing the sidebar keeps the most recent real Markdown view as the file context', async () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('00-Inbox/Current note.md', '# Current note\n');
  const markdown = new harness.MarkdownView();
  markdown.file = note;
  app.workspace.rootLeaves.push({ view: markdown });
  app.workspace.setActiveView(markdown);
  app.workspace.setActiveView(null);
  assert.equal(plugin.snapshot().active?.path, note.path);
  await plugin.action('timestamp');
  assert.equal(markdown.inserted.length, 1);
  await plugin.startFocus(25);
  assert.equal(plugin.focus?.filePath, note.path);
});

test('explicitly pinned Markdown files remain available across support and archive folders', () => {
  const { plugin, app } = createPlugin();
  const ordinary = app.vault.seedFile('00-Inbox/Ordinary pin.md', '---\ntangrow_pin: true\n---\n\n# Ordinary pin\n');
  const support = app.vault.seedFile(`${plugin.settings.supportFolder}/README.md`, '---\ntangrow_pin: true\n---\n\n# Support instructions\n');
  const archived = app.vault.seedFile('90-Archive/Archived pin.md', '---\ntangrow_pin: true\n---\n\n# Archived pin\n');
  const unpinned = app.vault.seedFile('00-Inbox/Unpinned note.md', '# Not pinned\n');
  ordinary.stat.mtime = 1;
  support.stat.mtime = 3;
  archived.stat.mtime = 2;
  unpinned.stat.mtime = 4;
  const before = currentContents(app);
  assert.deepEqual(plugin.snapshot().pins.map((note) => note.path), [support.path, archived.path, ordinary.path]);
  assert.deepEqual(currentContents(app), before);
  assert.deepEqual(app.vault.processedPaths, []);
});

test('folder setting validation and persistence failures preserve paths, files and existing Base filters', async () => {
  const { plugin, app } = createPlugin();
  await plugin.setup();
  app.vault.seedFile('00-Inbox/Existing note.md', '# Existing note\n\nKeep this location and body.\n');
  app.vault.seedFolder('20-Project/Alternative root');
  const originalContents = currentContents(app);
  const originalEntries = [...app.vault.entries.keys()].sort();
  const originalCreated = [...app.vault.createdPaths];
  const originalSettings = structuredClone(plugin.settings);
  plugin.savedData = { version: 3, settings: structuredClone(plugin.settings), focus: null, scratch: '', composer: { capture: '', scratchTitle: '' }, recentOpened: [] };
  const originalSaved = structuredClone(plugin.savedData);
  const saves = plugin.saveCalls;
  for (const path of ['../outside', '/absolute/folder', '.obsidian/plugins', 'folder/../outside']) {
    await assert.rejects(plugin.updateFolderSetting('supportFolder', path));
  }
  assert.deepEqual(plugin.settings, originalSettings);
  assert.equal(plugin.saveCalls, saves);
  plugin.saveFailures = 1;
  await assert.rejects(plugin.updateFolderSetting('projectFolder', '20-Project/Alternative root'), /Simulated settings write failure/);
  assert.deepEqual(plugin.settings, originalSettings);
  assert.deepEqual(plugin.savedData, originalSaved);
  await plugin.updateFolderSetting('projectFolder', '20-Project/Alternative root');
  assert.equal(plugin.settings.projectFolder, '20-Project/Alternative root');
  assert.equal((plugin.savedData as { settings: Settings }).settings.projectFolder, '20-Project/Alternative root');
  assert.deepEqual(currentContents(app), originalContents);
  assert.deepEqual([...app.vault.entries.keys()].sort(), originalEntries);
  assert.deepEqual(app.vault.createdPaths, originalCreated);
  assert.deepEqual(app.vault.processedPaths, []);
});

test('stacked-tab commands activate the most recent root leaf before dispatch', async () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('00-Inbox/Root note.md', '# Root note\n');
  const markdown = new harness.MarkdownView();
  markdown.file = note;
  const rootLeaf = { view: markdown };
  app.workspace.setMostRecentRootLeaf(rootLeaf);
  const capture = new harness.ItemView();
  capture.getViewType = () => 'tangrow-capture';
  app.workspace.setMostRecentLeaf({ view: capture });
  let commands = 0;
  Object.assign(app, {
    commands: {
      commands: { 'workspace:toggle-stacked-tabs': {} },
      executeCommandById: (id: string): boolean => {
        commands++;
        assert.equal(id, 'workspace:toggle-stacked-tabs');
        assert.equal(app.workspace.activationRequests.at(-1)?.leaf, rootLeaf);
        assert.deepEqual(app.workspace.activationRequests.at(-1)?.options, { focus: false });
        return true;
      }
    }
  });
  await plugin.action('stack-tabs');
  assert.equal(commands, 1);
  assert.ok(app.workspace.requestedRoots.includes(app.workspace.rootSplit));
  assert.equal(app.workspace.activationRequests.at(-1)?.leaf, rootLeaf);
});

test('sidebar focus totals match report validation, stable session deduplication and decimal precision', () => {
  const { plugin, app } = createPlugin();
  const fixtures = [
    { filename: 'Invalid numeric string', id: 'session-b', minutes: '20' },
    { filename: 'Invalid negative', id: 'session-b', minutes: -1 },
    { filename: 'Original session', id: 'session-a', minutes: 1.255 },
    { filename: 'Duplicate session', id: 'session-a', minutes: 50 },
    { filename: 'Another session', id: 'session-b', minutes: 0.994 },
    { filename: 'Anonymous session', id: '', minutes: 0.5 },
    { filename: 'Whitespace identifier', id: '   ', minutes: 0.5 }
  ];
  for (const fixture of fixtures) {
    app.vault.seedFile(`${plugin.settings.supportFolder}/Records/Focus/${fixture.filename}.md`, `---\ntangrow_kind: "focus"\ntangrow_session_id: ${JSON.stringify(fixture.id)}\ntangrow_minutes: ${JSON.stringify(fixture.minutes)}\n---\n\n# Focus record\n`);
  }
  const before = currentContents(app);
  const report = aggregateReport(app.vault.getMarkdownFiles().map((file) => ({
    path: file.path,
    name: file.basename,
    created: file.stat.ctime,
    modified: file.stat.mtime,
    frontmatter: app.metadataCache.getFileCache(file).frontmatter
  })), plugin.settings);
  assert.equal(report.counts.focusMinutes, 3.25);
  assert.equal(plugin.snapshot().counts.focusMinutes, report.counts.focusMinutes);
  assert.equal(plugin.snapshot().counts.focusMinutes, 3.25);
  assert.deepEqual(currentContents(app), before);
  assert.deepEqual(app.vault.processedPaths, []);
});

test('Scratchpad language refresh keeps the composing inputs and editing lease without rebuilding or refocusing', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.updateWritingDraft({ text: 'The shared body before composition.', title: 'The shared title' }, plugin.loadWritingDraft().revision);
    const view = new harness.TangrowSidebar({}, plugin);
    view.renderShell = () => undefined;
    view.refresh = () => undefined;
    view.registerInterval = () => undefined;
    view.contentEl = Object.assign(new EventTarget(), { empty: () => undefined, removeClass: () => undefined });
    await view.onOpen();
    let focused = 0;
    let selected = 0;
    let selectedSection = 0;
    let clearedControls = 0;
    const document = { activeElement: null as DraftControl | null };
    const createControl = (value: string) => {
      const attributes: Record<string, string> = { 'aria-label': 'Writing scratchpad' };
      return {
        value, isConnected: true, readOnly: false, ownerDocument: document, selectionStart: 5, selectionEnd: 5,
        selectionDirection: 'none' as const, scrollTop: 12, dataset: {}, placeholder: '',
        focus: (): void => { focused++; },
        getAttribute: (key: string): string | null => attributes[key] ?? null,
        setAttribute: (key: string, text: string): void => { attributes[key] = text; },
        setSelectionRange: (): void => { selected++; }
      };
    };
    const text = createControl(plugin.loadScratch());
    const title = createControl(plugin.loadComposer().scratchTitle);
    view.scratchEditor = text;
    view.scratchTitleInput = title;
    document.activeElement = text;
    assert.equal(plugin.beginWritingDraftComposition(view.viewId, view.scratchRevision), true);
    text.value = 'The pending IME text still inside this input.';
    const heading = { textContent: '' };
    const caption = { textContent: '' };
    const originalClear = view.clearStudioControls.bind(view);
    const content = {
      ownerDocument: document, scrollTop: 31,
      empty: (): void => { throw new Error('The Studio shell must not be rebuilt during composition.'); },
      querySelector: (): null => null
    };
    Object.assign(view, {
      section: 'projects', projectTab: 'scratchpad', scratchComposition: { control: text, dispose() {}, flush() { return undefined; } }, contentEl: content,
      workspacePane: { querySelectorAll: () => [] },
      pane: { contains: (control: unknown) => control === text || control === title, querySelectorAll: () => [] },
      studioHeading: heading, studioCaption: caption,
      selectSection: (): void => { selectedSection++; throw new Error('Studio section selection would discard composing controls.'); },
      clearStudioControls: (): void => { clearedControls++; throw new Error('Studio controls must remain mounted during composition.'); }
    });
    plugin.settings.language = 'en';
    view.refreshLanguage();
    assert.equal(view.scratchEditor, text);
    assert.equal(view.scratchTitleInput, title);
    assert.equal(text.value, 'The pending IME text still inside this input.');
    assert.equal(title.value, 'The shared title');
    assert.equal(plugin.loadWritingDraft().editingView, view.viewId);
    assert.equal(plugin.loadWritingDraft().text, 'The shared body before composition.');
    assert.equal(heading.textContent, 'A quiet writing corner');
    assert.equal(text.placeholder, 'Start with a sentence...');
    assert.equal(title.placeholder, 'Working title');
    assert.equal(content.scrollTop, 31);
    assert.equal(selectedSection, 0);
    assert.equal(clearedControls, 0);
    assert.equal(focused, 0);
    assert.equal(selected, 0);
    view.clearStudioControls = originalClear;
    content.empty = () => undefined;
    await view.onClose();
    assert.equal(plugin.loadWritingDraft().text, 'The shared body before composition.');
    assert.equal(plugin.loadWritingDraft().editingView, undefined);
  });
});

test('plugin unload discards pending IME text while preserving the other field', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    plugin.updateWritingDraft({ text: 'The body before composition.', title: 'The title before composition' }, plugin.loadWritingDraft().revision);
    const view = new harness.TangrowSidebar({}, plugin);
    view.renderShell = () => undefined;
    view.refresh = () => undefined;
    view.registerInterval = () => undefined;
    view.contentEl = Object.assign(new EventTarget(), { empty: () => undefined, removeClass: () => undefined });
    await view.onOpen();
    const control = (value: string): DraftControl => ({
      value, isConnected: true, readOnly: false, ownerDocument: { activeElement: null }, selectionStart: 0, selectionEnd: 0,
      selectionDirection: 'none', scrollTop: 0, setSelectionRange: () => undefined
    });
    const text = control(plugin.loadScratch());
    const title = control(plugin.loadComposer().scratchTitle);
    view.scratchEditor = text;
    view.scratchTitleInput = title;
    assert.equal(plugin.beginWritingDraftComposition(view.viewId, view.scratchRevision), true);
    view.scratchComposition = { control: text, dispose() {}, flush() { return undefined; } };
    text.value = 'The latest IME body not yet published by an input event.';
    title.value = 'The latest unpublished title';
    const previousLeaves = app.workspace.getLeavesOfType;
    Object.assign(app.workspace, { getLeavesOfType: (type: string) => type === 'tangrow-sidebar' ? [{ view, detach: () => { void view.onClose(); } }] : [] });
    try {
      plugin.onunload();
      await plugin.writes;
    } finally { app.workspace.getLeavesOfType = previousLeaves; }
    const saved = plugin.savedData as { scratch: string; composer: ComposerState };
    assert.equal(saved.scratch, 'The body before composition.');
    assert.equal(saved.composer.scratchTitle, title.value);
    assert.equal(plugin.loadWritingDraft().editingView, undefined);
    const reloaded = new harness.TangrowPlugin(app);
    reloaded.savedData = structuredClone(saved);
    await reloaded.onload();
    assert.equal(reloaded.loadWritingDraft().text, 'The body before composition.');
    assert.equal(reloaded.loadWritingDraft().title, title.value);
  });
});

test('five journal periods create separate native notes and concurrent opens preserve existing content', async () => {
  const { plugin, app } = createPlugin();
  const original = app.vault.seedFile('20-Project/Original.md', '# Original\n');
  for (const period of JOURNAL_PERIODS) {
    const before = app.vault.getMarkdownFiles().length;
    await Promise.all([plugin.openPeriodicNote(period, '2026-11-09'), plugin.openPeriodicNote(period, '2026-11-09')]);
    assert.equal(app.vault.getMarkdownFiles().length, before + 1);
    const opened = app.workspace.rootOpenedFiles.at(-1)!;
    const note = app.vault.getAbstractFileByPath(opened) as MockFile;
    assert.match(note.content, new RegExp(`journal: ${period[0]!.toUpperCase() + period.slice(1)}`));
    note.content += '\nKeep my journal edits.\n';
    const saved = note.content;
    await plugin.openPeriodicNote(period, '2026-11-09');
    assert.equal(note.content, saved);
  }
  assert.equal(original.content, '# Original\n');
  assert.deepEqual(app.vault.processedPaths, []);
  assert.equal(app.vault.getMarkdownFiles().length, 6);
});

test('journals read templates only for new notes and fail without creating an empty journal', async () => {
  const { plugin, app } = createPlugin();
  const template = app.vault.seedFile('Templates/Weekly.md', '# {{title}}\n\n{{start}} to {{end}}\n\n## Review\n');
  plugin.settings.journalTemplates.weekly = template.path;
  await plugin.openPeriodicNote('weekly', '2021-01-01');
  const path = `${plugin.settings.journalFolder}/2020/Weekly/2020-W53.md`;
  const note = app.vault.getAbstractFileByPath(path) as MockFile;
  assert.equal(note.content, '# 2020-W53\n\n2020-12-28 to 2021-01-03\n\n## Review\n');
  plugin.settings.journalTemplates.weekly = 'Templates/Missing.md';
  await plugin.openPeriodicNote('weekly', '2021-01-03');
  const before = [...app.vault.createdPaths];
  await assert.rejects(plugin.openPeriodicNote('weekly', '2021-01-04'), /existing Markdown/);
  assert.deepEqual(app.vault.createdPaths, before);
  assert.equal(template.content, '# {{title}}\n\n{{start}} to {{end}}\n\n## Review\n');
});

test('journal writes and folder conflicts fail safely and can be retried', async () => {
  const { plugin, app } = createPlugin();
  app.vault.failCreates = 1;
  await assert.rejects(plugin.openPeriodicNote('monthly', '2026-11-09'), /write failure/);
  assert.equal(app.vault.getMarkdownFiles().length, 0);
  assert.equal(app.workspace.rootOpenedFiles.length, 0);
  await plugin.openPeriodicNote('monthly', '2026-11-30');
  assert.equal(app.vault.getMarkdownFiles().length, 1);
  const folder = `${plugin.settings.journalFolder}/2026/Quarterly/2026-Q4.md`;
  app.vault.seedFolder(folder);
  await assert.rejects(plugin.openPeriodicNote('quarterly', '2026-11-09'), /occupied by a folder/);
  assert.ok(app.vault.getAbstractFileByPath(folder) instanceof harness.TFolder);
});

test('journal configuration validates paths and restores settings when persistence fails', async () => {
  const { plugin, app } = createPlugin();
  const original = structuredClone(plugin.settings);
  for (const format of ['[../]/YYYY', '[/absolute]/YYYY', '']) {
    await assert.rejects(plugin.updateJournalSettings('weekly', format, ''));
    assert.deepEqual(plugin.settings, original);
  }
  await assert.rejects(plugin.updateJournalSettings('daily', 'YYYY-MM-DD', 'Templates/Missing.md'));
  plugin.saveFailures = 1;
  await assert.rejects(plugin.updateJournalSettings('monthly', '[Monthly]/YYYY-MM', ''), /settings write failure/);
  assert.deepEqual(plugin.settings, original);
  await plugin.updateJournalSettings('monthly', '[Monthly]/YYYY-MM', '');
  assert.equal(plugin.settings.journalFormats.monthly, '[Monthly]/YYYY-MM');
  assert.equal(plugin.settings.journalFormat, original.journalFormat);
  assert.deepEqual(app.vault.createdPaths, []);
});

test('periodic settings validate and persist one candidate while preserving untouched values', async () => {
  const { plugin, app } = createPlugin();
  app.vault.seedFolder('Existing Journals');
  app.vault.seedFile('Templates/Daily.md', '# {{title}}');
  plugin.settings.journalTemplates.quarterly = 'Templates/Moved.md';
  const original = structuredClone(plugin.settings);
  const candidate = {
    journalFolder: ' Existing Journals/ ',
    formats: { daily: '[Days]/YYYY-MM-DD', weekly: 'GGGG/[Weeks]/GGGG-[W]WW' },
    templates: { daily: ' Templates/Daily.md ' }
  };

  await assert.rejects(plugin.updatePeriodicSettings({ ...candidate, journalFolder: 'Absent' }), /Choose an existing folder/);
  await assert.rejects(plugin.updatePeriodicSettings({ ...candidate, formats: { weekly: '[/absolute]/YYYY' } }), /safe relative vault path/);
  await assert.rejects(plugin.updatePeriodicSettings({ ...candidate, templates: { monthly: 'Templates/Missing.md' } }), /existing Markdown journal template/);
  assert.deepEqual(plugin.settings, original);
  assert.equal(plugin.saveCalls, 0);

  plugin.saveFailures = 1;
  await assert.rejects(plugin.updatePeriodicSettings(candidate), /settings write failure/);
  assert.deepEqual(plugin.settings, original);
  assert.equal(plugin.saveCalls, 1);

  await plugin.updatePeriodicSettings(candidate);
  assert.equal(plugin.saveCalls, 2);
  assert.equal(plugin.settings.journalFolder, 'Existing Journals');
  assert.equal(plugin.settings.journalFormat, candidate.formats.daily);
  assert.equal(plugin.settings.journalFormats.weekly, candidate.formats.weekly);
  assert.deepEqual(plugin.settings.journalTemplates, { ...original.journalTemplates, daily: 'Templates/Daily.md' });
  assert.deepEqual((plugin.savedData as { settings: Settings }).settings, plugin.settings);
  assert.deepEqual(app.vault.createdPaths, []);
});

test('queued periodic updates merge against each current settings snapshot', async () => {
  const { plugin } = createPlugin();
  await Promise.all([
    plugin.updatePeriodicSettings({ formats: { daily: '[Days]/YYYY-MM-DD' } }),
    plugin.updatePeriodicSettings({ formats: { monthly: '[Months]/YYYY-MM' } })
  ]);
  assert.equal(plugin.settings.journalFormat, '[Days]/YYYY-MM-DD');
  assert.equal(plugin.settings.journalFormats.monthly, '[Months]/YYYY-MM');
});

test('the note header immersion action stays attached to its native view when the sidebar has focus', () => {
  const { plugin, app } = createPlugin();
  const note = app.vault.seedFile('00-Inbox/Existing.md', '# Existing\n');
  const view = new harness.MarkdownView();
  view.file = note;
  app.workspace.setMostRecentRootLeaf({ view });
  app.workspace.setMostRecentLeaf({ view: new harness.ItemView() });
  let removed = 0;
  const callbacks: Array<() => void> = [];
  Object.assign(view, {
    addAction: (_icon: string, _label: string, callback: () => void) => {
      callbacks.push(callback);
      return { remove: () => { removed++; } };
    }
  });
  const targets: unknown[] = [];
  plugin.toggleNoteImmersion = (target) => { targets.push(target); };
  plugin.bindNoteImmersionAction();
  assert.equal(callbacks.length, 1);
  callbacks[0]!();
  assert.deepEqual(targets, [view]);
  plugin.bindNoteImmersionAction();
  assert.equal(removed, 0);
  assert.equal(callbacks.length, 1);
  app.workspace.setMostRecentRootLeaf({ view: new harness.ItemView() });
  plugin.bindNoteImmersionAction();
  assert.equal(removed, 1);
  assert.equal(callbacks.length, 1);
  assert.equal(note.content, '# Existing\n');
});

class GateElement extends StudioElement {
  attributes = new Map<string, string>();
  children: GateElement[] = [];
  classes: string[] = [];
  focused = false;
  parent?: GateElement;
  hidden = false;
  dataset: Record<string, string> = {};
  prepend(child: GateElement): void { this.children = [child, ...this.children.filter(entry => entry !== child)]; }
  constructor(readonly tag = 'div') { super(); }
  createEl(tag = 'div', options: { attr?: Record<string, string>; cls?: string; text?: string; value?: string } = {}): GateElement {
    const child = new GateElement(tag);
    child.attributes = new Map(Object.entries(options.attr ?? {}));
    child.classes = options.cls?.split(/\s+/).filter(Boolean) ?? [];
    child.textContent = options.text ?? '';
    child.value = options.value ?? '';
    child.parent = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }
  createDiv(options = {}): GateElement { return this.createEl('div', options); }
  createSpan(options = {}): GateElement { return this.createEl('span', options); }
  addClass(): void {}
  removeClass(): void {}
  closest(): null { return null; }
  contains(node: GateElement): boolean { return this === node || this.children.some(child => child.contains(node)); }
  empty(): void { this.children = []; }
  remove(): void { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  getAttribute(key: string): string | null { return this.attributes.get(key) ?? null; }
  hasAttribute(key: string): boolean { return this.attributes.has(key); }
  removeAttribute(key: string): void { this.attributes.delete(key); }
  all(): GateElement[] { return [this, ...this.children.flatMap(child => child.all())]; }
  get lastElementChild(): GateElement | null { return this.children.at(-1) ?? null; }
  focus(): void {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }
  click(): void { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  querySelectorAll(tags: string): GateElement[] { return this.all().filter(el => tags.split(',').some(tag => tag.trim() === el.tag)); }
  querySelector(tag: string): GateElement | undefined {
    if (tag.startsWith('.')) {
      const classes = tag.slice(1).split('.');
      return this.all().find(child => classes.every(cls => child.classes.includes(cls)));
    }
    return this.all().find(child => child.tag === tag);
  }
  async clickButton(label: string): Promise<void> {
    const button = this.all().find(el => el.tag === 'button' && el.getAttribute('aria-label') === label);
    assert.ok(button, label);
    button.dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('task tooltip keeps the raw text separate from the accessible row name', () => {
  const { plugin } = createPlugin();
  plugin.settings.language = 'en';
  const view = new harness.TangrowSidebar({}, plugin);
  const pane = new GateElement();
  const tasks = [
    { path: 'Tasks.md', line: 0, text: 'Publish 🔺 🔁 every week #QA', done: false },
    { path: 'Tasks.md', line: 1, text: 'Outline <!-- private note -->', done: false }
  ];
  const original = harness.tooltipBehavior.set;
  harness.tooltipBehavior.set = (element, text) => element.setAttribute('aria-label', text);
  try {
    view.renderTaskPreview(pane, { ...plugin.snapshot(), tasks }, [], new Date(2026, 10, 28));
  } finally { harness.tooltipBehavior.set = original; }

  const targets = pane.all().filter(element => element.tag === 'button' && element.getAttribute('aria-labelledby'));
  const names = targets.map(button => {
    const id = button.getAttribute('aria-labelledby');
    const name = button.children.find(child => child.getAttribute('id') === id);
    assert.ok(name);
    assert.equal(name.getAttribute('hidden'), '');
    return name.textContent;
  });
  assert.equal(new Set(targets.map(button => button.getAttribute('aria-labelledby'))).size, 4);
  assert.deepEqual(names, ['Complete: Publish', 'Publish, Highest priority, Weekly, #QA', 'Complete: Outline', 'Outline']);
  assert.deepEqual(targets.map(button => button.getAttribute('aria-label')),
    ['Mark done in the note', tasks[0]?.text, 'Mark done in the note', tasks[1]?.text]);
});

test('clearing local usage refreshes the mounted AI sidebar and keeps the composer (usage itself is in AI settings)', async (t) => {
  const logError = t.mock.method(console, 'error', () => undefined);
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.savedData = { settings: { language: 'en', autoOpen: false }, onboardingCompleted: true, engine: {
      version: 1, proposals: [], changeSets: [], usage: null,
      usageLedger: [{ at: Date.now(), provider: 'openai', tier: 'fast', taskId: 'para-file', input: 9, output: 2, costUsd: null }]
    } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const view = new harness.TangrowSidebar({}, plugin);
    const root = new GateElement();
    Object.assign(view, { contentEl: root, workspacePane: root.createDiv(), noteLabel: root.createDiv(), renderShell() {}, registerInterval() {} });
    await view.onOpen();
    try {
      view.showSection('more/assistant');
      const composer = root.querySelector('textarea');
      assert.ok(composer);
      composer.value = 'Unsent draft';
      // The panel no longer shows monthly usage (docs/AI-WORKSPACE.md 3.1); refreshing it keeps the draft.
      assert.equal(root.all().some((element) => element.classes.includes('tangrow-ai-usage')), false);
      await plugin.engine.clearUsage();
      assert.equal(root.querySelector('textarea'), composer);
      assert.equal(composer.value, 'Unsent draft');
      assert.equal(logError.mock.callCount(), 0);
    } finally {
      await view.onClose();
      plugin.onunload();
    }
  });
});

test('sidebar captures start with the composer and a week, with an expandable month and a date-specific journal', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.settings.language = 'en';
    const opened: Array<[JournalPeriod, string | undefined]> = [];
    plugin.openPeriodicNote = async (period, date) => { opened.push([period, date]); };
    const panel = new harness.CapturePanel(plugin, 'sidebar');
    const root = new GateElement();
    panel.mount(root);
    try {
      const calendar = root.querySelector('section')!;
      assert.ok(root.all().indexOf(panel.editor) < root.all().indexOf(calendar));
      const toggle = root.all().find((element) => element.getAttribute('aria-expanded') === 'false')!;
      const days = () => root.all().filter((element) => element.dataset.captureDate);
      const journal = root.all().find((element) => element.getAttribute('aria-label') === 'Journal for this day')!;
      assert.equal(toggle.children[0]?.textContent, 'This week');
      assert.equal(days().length, 7);
      assert.equal(journal.hidden, true);

      toggle.click();
      assert.equal(toggle.getAttribute('aria-expanded'), 'true');
      assert.equal(toggle.children[0]?.textContent, 'Hide month');
      assert.equal(days().length, 42);
      assert.equal(journal.hidden, true);
      assert.ok(!root.all().some((element) => element.getAttribute('aria-label')?.startsWith('Open weekly note')));
      const historical = days()[15]!;
      historical.click();
      assert.equal(journal.hidden, false);
      await root.clickButton('Journal for this day');
      assert.deepEqual(opened, [['daily', historical.dataset.captureDate]]);
      await root.clickButton('All days');
      toggle.click();
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(days().length, 7);

      const selected = days()[0]!;
      selected.click();
      assert.equal(days()[0]?.getAttribute('aria-pressed'), 'true');
      assert.equal(journal.hidden, false);
      await root.clickButton('Journal for this day');
      assert.deepEqual(opened, [['daily', historical.dataset.captureDate], ['daily', selected.dataset.captureDate]]);
      await root.clickButton('All days');
      assert.equal(journal.hidden, true);
      assert.ok(days().every((element) => element.getAttribute('aria-pressed') === 'false'));
    } finally { panel.destroy(); }
  });
});

test('the capture timeline redraws its AI actions when the AI-excluded folders change (#353)', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    app.vault.seedFile('00-Inbox/Private.md', '---\ntangrow_kind: capture\n---\nKeep this local.\n');
    const panel = new harness.CapturePanel(plugin, 'sidebar');
    const root = new GateElement();
    panel.mount(root);
    try {
      const organize = () => root.all().some((element) => element.getAttribute('aria-label') === 'Organize');
      const excluded = () => root.all().some((element) => element.textContent === 'Excluded from AI');
      assert.ok(organize() && !excluded());
      plugin.settings.aiExcludedFolders = ['00-Inbox'];
      panel.refresh();
      assert.ok(!organize() && excluded());
      plugin.settings.aiExcludedFolders = [];
      panel.refresh();
      assert.ok(organize() && !excluded());
      plugin.settings.reportExcludedFolders = ['00-Inbox'];
      panel.refresh();
      assert.ok(!organize() && excluded(), 'report exclusions keep notes out of AI too');
      plugin.settings.reportExcludedFolders = [];
      panel.refresh();
      assert.ok(organize() && !excluded());
    } finally { panel.destroy(); }
  });
});

test('today capture mounts a one-line composer and saves through the shared draft', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const root = new GateElement();
    const today = new harness.CapturePanel(plugin, 'today');
    const sidebar = new harness.CapturePanel(plugin, 'sidebar');
    today.mount(root);
    sidebar.mount(new GateElement());
    try {
      const panel = root.children[0]!;
      assert.equal(today.editor.getAttribute('rows'), '1');
      assert.equal(today.editor.getAttribute('placeholder'), 'Capture a thought…');
      assert.equal(root.querySelector('section'), undefined);
      assert.ok(!root.all().some((element) => element.getAttribute('aria-label') === 'Immersive capture'));
      assert.equal(panel.getAttribute('data-has-draft'), 'false');
      today.editor.value = 'Captured from Today';
      today.editor.dispatchEvent(new Event('input'));
      assert.equal(sidebar.editor.value, 'Captured from Today');
      assert.equal(panel.getAttribute('data-has-draft'), 'true');
      await root.clickButton('Save capture');
      assert.equal(captureFiles(app).length, 1);
      assert.equal(sidebar.editor.value, '');
      assert.equal(panel.getAttribute('data-has-draft'), 'false');
    } finally {
      today.destroy();
      sidebar.destroy();
      plugin.onunload();
    }
  });
});

test('capture preedit stays in its window until commit, and closing discards an unfinished candidate', async () => {
  await withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const sidebar = new harness.CapturePanel(plugin, 'sidebar');
    const popout = new harness.CapturePanel(plugin, 'window');
    const root = new GateElement();
    const committed = 'Committed capture';
    plugin.saveComposer({ capture: committed });
    sidebar.mount(new GateElement());
    popout.mount(root);
    const editor = popout.editor;
    editor.dispatchEvent(new Event('compositionstart'));
    editor.value = committed + ' preedit';
    editor.dispatchEvent(new Event('input'));
    assert.equal(plugin.loadComposer().capture, committed);
    assert.equal(sidebar.editor.value, committed);
    const save = root.all().find(el => el.getAttribute('aria-label') === 'Save capture');
    assert.equal(save?.disabled, true);
    await root.clickButton('Save capture');
    assert.equal(captureFiles(app).length, 0);
    timers.flush();
    await plugin.writes;
    assert.equal((plugin.savedData as { composer: ComposerState }).composer.capture, committed);

    // Pressing the close button moves focus away from the composing control.
    editor.dispatchEvent(new Event('blur'));
    editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'preedit' }));
    assert.equal(editor.value, committed);
    popout.destroy();
    editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'preedit' }));
    assert.equal(plugin.loadComposer().capture, committed);
    assert.equal(sidebar.editor.value, committed);

    const reopened = new GateElement();
    popout.mount(reopened);
    popout.editor.dispatchEvent(new Event('compositionstart'));
    popout.editor.value = committed + ' latin';
    popout.editor.dispatchEvent(new Event('input'));
    popout.editor.dispatchEvent(Object.assign(new Event('keyup'), { key: 'n', isComposing: true }));
    popout.editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter', isComposing: true }));
    popout.editor.dispatchEvent(new Event('compositionend'));
    assert.equal(sidebar.editor.value, committed + ' latin');

    popout.editor.dispatchEvent(new Event('compositionstart'));
    popout.editor.value = committed + ' preedit';
    popout.editor.dispatchEvent(new Event('input'));
    popout.editor.dispatchEvent(Object.assign(new Event('keyup'), { key: 't', isComposing: true }));
    popout.editor.value = committed + ' selected candidate';
    popout.editor.dispatchEvent(new Event('input'));
    popout.editor.dispatchEvent(new Event('compositionend'));
    assert.equal(sidebar.editor.value, committed + ' selected candidate');
    await reopened.clickButton('Save capture');
    assert.equal(captureFiles(app).length, 1);
    assert.equal(captureFiles(app)[0]?.content.endsWith(committed + ' selected candidate\n'), true);
    popout.destroy();
    sidebar.destroy();
  });
});

test('capture keeps commits, including IME toggles and mouse picks, and drops compositions that lost focus', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    const panel = new harness.CapturePanel(plugin, 'window');
    panel.mount(new GateElement());
    const editor = panel.editor;
    const compose = (text: string) => {
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = text;
      editor.dispatchEvent(new Event('input'));
      editor.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Process', isComposing: true }));
    };
    const keydown = (fields: Record<string, unknown>) => editor.dispatchEvent(Object.assign(new Event('keydown'), { isComposing: true, ...fields }));
    // Windows IMEs report commit keys as Process; Shift and Ctrl+Space commit Latin text exactly as composed.
    const commits = [['nihao', { key: 'Process' }], ['nihao shift', { key: 'Shift', shiftKey: true }], ['nihao toggle', { key: ' ', ctrlKey: true }]] as const;
    for (const [text, key] of commits) {
      compose(text);
      keydown(key);
      editor.dispatchEvent(new Event('compositionend'));
      assert.equal(plugin.loadComposer().capture, text);
      assert.equal(editor.value, text);
    }
    // A Japanese IME reverts only the conversion on Escape; typing on and confirming keeps the result.
    compose('nihao toggle きょう');
    keydown({ key: 'Escape', code: 'Escape' });
    keydown({ key: 'Process' });
    editor.value = 'nihao toggle 京';
    editor.dispatchEvent(new Event('input'));
    keydown({ key: 'Enter' });
    editor.dispatchEvent(new Event('compositionend'));
    assert.equal(plugin.loadComposer().capture, 'nihao toggle 京');
    // A press elsewhere that keeps focus does not end the composition; a candidate picked with the mouse is kept.
    compose('nihao toggle 京 ni');
    editor.ownerDocument.dispatchEvent(new Event('pointerdown'));
    editor.value = 'nihao toggle 京 你';
    editor.dispatchEvent(new Event('input'));
    editor.dispatchEvent(new Event('compositionend'));
    assert.equal(plugin.loadComposer().capture, 'nihao toggle 京 你');
    // Switching to another window or app blurs the control, so its unconfirmed preedit is dropped.
    compose('nihao toggle 京 你 unfinished');
    editor.dispatchEvent(new Event('blur'));
    editor.dispatchEvent(new Event('compositionend'));
    assert.equal(plugin.loadComposer().capture, 'nihao toggle 京 你');
    assert.equal(editor.value, 'nihao toggle 京 你');
    panel.destroy();
  });
});

for (const surface of ['today', 'sidebar', 'window'] as const) {
  test(`plugin unload preserves confirmed capture text before Obsidian closes the ${surface} view`, async t => {
    t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
    for (const completed of [false, true]) {
      await withWindow(async () => {
        const { app, plugin } = createPlugin();
        const panel = new harness.CapturePanel(plugin, surface);
        const viewType = surface === 'window' ? 'tangrow-capture' : 'tangrow-sidebar';
        const cleanups: (() => void)[] = [];
        Object.assign(plugin, {
          register(cleanup: () => void) { cleanups.push(cleanup); },
          addSettingTab(tab: { containerEl: GateElement }) { tab.containerEl = new GateElement(); },
          registerView(type: string) {
            if (type !== viewType) return;
            cleanups.push(() => {
              panel.editor.isConnected = false;
              panel.destroy();
            });
          }
        });
        await plugin.onload();
        assert.ok(plugin.access.startTrial().ok);
        const before = 'Previously confirmed capture text';
        const candidate = completed ? `${before} 已选词` : `${before} weixuanci`;
        plugin.saveComposer({ capture: before });
        panel.mount(new GateElement());
        const editor = panel.editor;
        editor.dispatchEvent(new Event('compositionstart'));
        editor.value = candidate;
        if (completed) editor.dispatchEvent(new Event('compositionend'));
        assert.equal(plugin.loadComposer().capture, before);

        // Obsidian runs registered cleanups in reverse order before calling onunload.
        for (const cleanup of cleanups.reverse()) cleanup();
        assert.equal(editor.isConnected, false);
        plugin.onunload();
        await plugin.writes;
        const saved = plugin.savedData as { composer: ComposerState };
        assert.equal(saved.composer.capture, completed ? candidate : before);
        assert.deepEqual(captureFiles(app), []);
      });
    }
  });
}

test('a reattached capture editor accepts input and saves after an interrupted composition', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      for (const detachBeforeEnd of [true, false]) {
        const { plugin, app } = createPlugin();
        plugin.settings.language = 'en';
        plugin.saveComposer({ capture: 'Original' });
        const panel = new harness.CapturePanel(plugin, 'window');
        const root = new GateElement();
        panel.mount(root);
        const editor = panel.editor;
        const save = root.all().find(el => el.getAttribute('aria-label') === 'Save capture');
        assert.ok(save);
        editor.dispatchEvent(new Event('compositionstart'));
        editor.value += ' preedit';
        assert.equal(save.disabled, true);
        if (detachBeforeEnd) editor.isConnected = false;
        editor.dispatchEvent(new Event('compositionend'));
        editor.isConnected = false;
        timers.flush();
        editor.isConnected = true;
        assert.equal(save.disabled, false);
        assert.equal(editor.value, 'Original');
        assert.equal(plugin.loadComposer().capture, 'Original');

        editor.value += ' continued';
        editor.dispatchEvent(new Event('input'));
        assert.equal(plugin.loadComposer().capture, 'Original continued');
        await root.clickButton('Save capture');
        const files = captureFiles(app);
        assert.equal(files.length, 1);
        assert.ok(files[0]!.content.endsWith('Original continued\n'));
        assert.equal(plugin.loadComposer().capture, '');
        panel.destroy();
      }
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('an immediate save after compositionend submits the current capture exactly once', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin, app } = createPlugin();
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const editor = panel.editor;
      const save = () => {
        const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', metaKey: true });
        Object.defineProperty(key, 'target', { value: editor });
        window.dispatchEvent(key);
        return key.defaultPrevented;
      };
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'Selected candidate';
      assert.equal(save(), false);
      editor.dispatchEvent(new Event('compositionend'));
      assert.equal(save(), true);
      await new Promise(resolve => setImmediate(resolve));
      timers.flush();
      assert.equal(captureFiles(app).length, 1);
      assert.ok(captureFiles(app)[0]!.content.endsWith('Selected candidate\n'));
      panel.destroy();
      assert.equal(save(), false);
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('confirmed studio text survives an immediate focus change or teardown before the grace timer', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      for (const action of ['blur', 'close'] as const) {
        const { plugin } = createPlugin();
        const view = await mountedStudio(plugin);
        const editor = view.scratchTitleInput as unknown as StudioElement;
        editor.dispatchEvent(new Event('compositionstart'));
        editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Process', code: 'Space', isComposing: true }));
        editor.value = 'Confirmed title';
        editor.dispatchEvent(new Event('compositionend'));
        editor.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: false }));
        if (action === 'blur') editor.dispatchEvent(new Event('blur'));
        else view.clearStudioControls();
        timers.flush();
        assert.equal(plugin.loadWritingDraft().title, 'Confirmed title', action);
      }
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('switching sections preserves a selected studio candidate before its grace timer settles', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const view = new harness.TangrowSidebar({}, plugin);
      const candidate = '\u5019\u9009\u8bcd';
      const root = new GateElement();
      const workspacePane = root.createDiv();
      workspacePane.empty = () => {
        for (const child of workspacePane.children) {
          for (const node of child.all()) node.isConnected = false;
        }
        GateElement.prototype.empty.call(workspacePane);
      };
      Object.assign(view, { contentEl: root, workspacePane, renderShell() {}, refresh() {}, registerInterval() {} });
      await view.onOpen();
      try {
        for (const field of ['title', 'text'] as const) {
          view.showSection('studio');
          const editor = (field === 'title' ? view.scratchTitleInput : view.scratchEditor) as unknown as GateElement;
          assert.ok(workspacePane.contains(editor) && editor.isConnected);
          editor.dispatchEvent(new Event('compositionstart'));
          editor.value = candidate;
          editor.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertFromComposition' }));
          editor.dispatchEvent(new Event('compositionend'));
          assert.equal(plugin.loadWritingDraft()[field], '');

          view.showSection('more');
          assert.equal(editor.isConnected, false);
          timers.flush();
          assert.equal(plugin.loadWritingDraft()[field], candidate, field);
          assert.equal(plugin.loadWritingDraft().editingView, undefined);
        }
      } finally { await view.onClose(); }
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('a popout closed immediately after an explicit native commit keeps the selected text', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const editor = panel.editor;
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'Picked candidate';
      editor.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertFromComposition' }));
      editor.dispatchEvent(new Event('compositionend'));
      panel.destroy();
      timers.flush();
      assert.equal(plugin.loadComposer().capture, 'Picked candidate');
    } finally { harness.compositionTiming.later = previous; }
  });
});

function refocusScenarios() {
  const dispatch = (type: string, fields = {}) => (control: StudioElement) => {
    control.dispatchEvent(Object.assign(new Event(type), fields));
  };
  const blur = dispatch('blur');
  const focus = dispatch('focus');
  const end = dispatch('compositionend');
  const finalInput = dispatch('input', { inputType: 'insertFromComposition' });
  const pressSpace = dispatch('keydown', { key: 'Process', code: 'Space', isComposing: true });
  const releaseSpace = dispatch('keyup', { key: ' ', code: 'Space', isComposing: false });
  const releaseEnter = dispatch('keyup', { key: 'Enter', code: 'Enter', isComposing: false });
  const pressArrow = dispatch('keydown', { key: 'ArrowDown', isComposing: true });
  const pressNumpad = dispatch('keydown', { key: 'Process', code: 'Numpad2', isComposing: true });
  const releaseNumpad = dispatch('keyup', { key: '2', code: 'Numpad2', isComposing: false });
  const pressComma = dispatch('keydown', { key: 'Process', code: 'Comma', isComposing: true });
  const commaMark = dispatch('beforeinput', { inputType: 'insertText', data: '，', isComposing: false });
  const pressSeparator = dispatch('keydown', { key: 'Process', code: 'Quote', isComposing: true });
  const releaseSeparator = dispatch('keyup', { key: '\'', code: 'Quote', isComposing: true });
  const select = (control: StudioElement) => { control.value = 'Original selected'; };
  return [
    { name: 'numpad candidate number', keep: true, steps: [blur, focus, pressNumpad, select, end, releaseNumpad] },
    { name: 'punctuation that commits the candidate', keep: true, steps: [blur, focus, pressComma, select, end, commaMark] },
    { name: 'pinyin separator while still composing', keep: false, steps: [blur, focus, pressSeparator, releaseSeparator, end] },
    { name: 'matching confirmation key', keep: true, steps: [blur, focus, pressSpace, select, end, releaseSpace] },
    { name: 'matching key release before end', keep: true, steps: [blur, focus, pressSpace, select, releaseSpace, end] },
    { name: 'final input before end', keep: true, steps: [blur, focus, select, finalInput, end] },
    { name: 'final input after end', keep: true, steps: [blur, focus, end, select, finalInput] },
    { name: 'late end alone', keep: false, steps: [blur, focus, end] },
    { name: 'focus loss during settlement', keep: false, steps: [end, blur, focus] },
    { name: 'late final input after focus loss during settlement', keep: false, steps: [end, blur, focus, finalInput] },
    { name: 'release from before focus loss', keep: false, steps: [pressSpace, blur, focus, end, releaseSpace] },
    { name: 'unmatched confirmation key', keep: false, steps: [blur, focus, pressSpace, end, releaseEnter] },
    { name: 'candidate navigation without confirmation', keep: false, steps: [blur, focus, pressArrow, end] },
    { name: 'second focus loss before confirmation', keep: false, steps: [blur, focus, pressSpace, blur, focus, end, releaseSpace] },
    { name: 'final input from before a second focus loss', keep: false, steps: [blur, focus, finalInput, blur, focus, end] }
  ];
}

for (const { name, keep, steps } of refocusScenarios()) test(`IME refocus: ${name}`, async t => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      plugin.saveComposer({ capture: 'Original' });
      plugin.updateWritingDraft({ text: 'Original', title: 'Original' }, 0);
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const studio = await mountedStudio(plugin);
      for (const [field, control, shared] of [
        ['capture', panel.editor, () => plugin.loadComposer().capture],
        ['title', studio.scratchTitleInput as unknown as StudioElement, () => plugin.loadWritingDraft().title],
        ['body', studio.scratchEditor as unknown as StudioElement, () => plugin.loadWritingDraft().text]
      ] as const) {
        await t.test(field, () => {
          control.dispatchEvent(new Event('compositionstart'));
          control.value = 'Original preedit';
          control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
          assert.equal(shared(), 'Original');
          for (const step of steps) step(control);
          timers.flush();
          const expected = keep ? 'Original selected' : 'Original';
          assert.deepEqual([control.value, shared()], [expected, expected]);
        });
      }
      panel.destroy();
      await studio.onClose();
    } finally { harness.compositionTiming.later = previous; }
  });
});

for (const { name, keep, finish } of [
  { name: 'is confirmed when the key is released after the focus-change grace period', keep: true,
    finish: (control: StudioElement) => control.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: false })) },
  { name: 'is dropped at once when focus moves before the key is released', keep: false,
    finish: (control: StudioElement) => control.dispatchEvent(new Event('blur')) },
  { name: 'is dropped when the key is never released', keep: false, finish: () => undefined }
]) test(`IME refocus: a candidate picked with a held confirmation key ${name}`, async t => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const { fields, close } = await compositionFields(plugin);
      for (const [field, control, shared] of fields) {
        await t.test(field, () => {
          control.dispatchEvent(new Event('compositionstart'));
          control.value = 'Original preedit';
          control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
          control.dispatchEvent(new Event('blur'));
          control.dispatchEvent(new Event('focus'));
          // Chromium ends the composition on keydown; a normal press is released 80-120 ms later.
          control.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Process', code: 'Space', isComposing: true }));
          control.value = 'Original selected';
          control.dispatchEvent(new Event('compositionend'));
          timers.elapse(50);
          assert.equal(shared(), 'Original');
          finish(control);
          if (!keep && name.includes('never')) timers.flush();
          const expected = keep ? 'Original selected' : 'Original';
          assert.deepEqual([control.value, shared()], [expected, expected]);
          timers.flush();
          assert.deepEqual([control.value, shared()], [expected, expected]);
        });
      }
      await close();
    } finally { harness.compositionTiming.later = previous; }
  });
});

function focusLossScenarios() {
  const dispatch = (type: string, fields = {}) => (control: StudioElement) => {
    control.dispatchEvent(Object.assign(new Event(type), fields));
  };
  const blur = dispatch('blur');
  const focus = dispatch('focus');
  const end = dispatch('compositionend');
  const finalInput = dispatch('input', { inputType: 'insertFromComposition' });
  return [
    { name: 'WebKit final input after end, then focus loss', preedit: 'nihao', keep: false, steps: [end, finalInput, blur] },
    { name: 'WebKit final input before end, then focus loss', preedit: 'nihao', keep: false, steps: [finalInput, end, blur] },
    { name: 'WebKit final input without focus loss', preedit: 'nihao', keep: true, steps: [end, finalInput] },
    { name: 'Hangul syllable', preedit: '녕', keep: true, steps: [end, blur] },
    { name: 'Hangul after a late end on return', preedit: '녕', keep: true, steps: [blur, focus, end] },
    { name: 'hiragana', preedit: 'こんにちは', keep: true, steps: [end, blur] },
    { name: 'katakana with a long vowel', preedit: 'コーヒー', keep: true, steps: [end, blur] },
    { name: 'romaji not yet converted', preedit: 'にほn', keep: false, steps: [end, blur] },
    { name: 'Hanja or kanji conversion', preedit: '安寧', keep: false, steps: [end, blur] }
  ];
}

for (const { name, preedit, keep, steps } of focusLossScenarios()) test(`IME focus loss: ${name}`, async t => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      plugin.saveComposer({ capture: 'Original' });
      plugin.updateWritingDraft({ text: 'Original', title: 'Original' }, 0);
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const studio = await mountedStudio(plugin);
      for (const [field, control, shared] of [
        ['capture', panel.editor, () => plugin.loadComposer().capture],
        ['title', studio.scratchTitleInput as unknown as StudioElement, () => plugin.loadWritingDraft().title],
        ['body', studio.scratchEditor as unknown as StudioElement, () => plugin.loadWritingDraft().text]
      ] as const) {
        await t.test(field, () => {
          control.setSelectionRange(control.value.length, control.value.length);
          control.dispatchEvent(new Event('compositionstart'));
          control.value = 'Original' + preedit;
          control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
          for (const step of steps) step(control);
          timers.flush();
          const expected = keep ? 'Original' + preedit : 'Original';
          assert.deepEqual([control.value, shared()], [expected, expected]);
        });
      }
      panel.destroy();
      await studio.onClose();
    } finally { harness.compositionTiming.later = previous; }
  });
});

async function compositionFields(plugin: TestPlugin) {
  plugin.saveComposer({ capture: 'Original' });
  plugin.updateWritingDraft({ text: 'Original', title: 'Original' }, 0);
  const panel = new harness.CapturePanel(plugin, 'window');
  panel.mount(new GateElement());
  const studio = await mountedStudio(plugin);
  const fields = [
    ['capture', panel.editor, () => plugin.loadComposer().capture],
    ['title', studio.scratchTitleInput as unknown as StudioElement, () => plugin.loadWritingDraft().title],
    ['body', studio.scratchEditor as unknown as StudioElement, () => plugin.loadWritingDraft().text]
  ] as const;
  return { fields, close: async () => { panel.destroy(); await studio.onClose(); } };
}

test('iOS drops preedit after an outside tap and keeps candidates selected after returning', async t => {
  t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
  const desktop = harness.Platform.isDesktopApp;
  const ios = Object.getOwnPropertyDescriptor(harness.Platform, 'isIosApp');
  Object.assign(harness.Platform, { isDesktopApp: false, isIosApp: true });
  t.after(() => {
    harness.Platform.isDesktopApp = desktop;
    if (ios) Object.defineProperty(harness.Platform, 'isIosApp', ios);
    else Reflect.deleteProperty(harness.Platform, 'isIosApp');
  });
  await withWindow(async timers => {
    const { plugin } = createPlugin();
    const { fields, close } = await compositionFields(plugin);
    const outside = new EventTarget();
    try {
      for (const [field, control, shared] of fields) {
        await t.test(field, () => {
          const at = (type: string, timeStamp: number) =>
            Object.defineProperty(new Event(type), 'timeStamp', { value: timeStamp });
          const pointer = (type: 'pointerdown' | 'pointerup' | 'click', target: EventTarget, timeStamp: number, pointerId = 1) => {
            control.ownerDocument.dispatchEvent(Object.assign(at(type, timeStamp), {
              pointerId,
              composedPath: () => [target, control.ownerDocument]
            }));
          };
          const replaceComposition = (inputType: string, data: string | null) => {
            const event = { inputType, data };
            control.dispatchEvent(Object.assign(new Event('beforeinput'), event));
            control.value = 'Original' + (data ?? '');
            control.dispatchEvent(Object.assign(new Event('input'), event));
          };

          for (const [confirmation, releasedAt, blurredAt, clickedAt, focusedAt, abandoned] of [
            ['outside tap', 105, 104, undefined, 110, true],
            ['outside touch release', 220, 215, undefined, 225, true],
            ['outside click without pointerup', undefined, 256, 258, 279, true],
            ['outside click after delayed touch release', 210, 246, 248, 294, true],
            ['inside tap', 105, 256, 258, 279, false],
            ['keyboard', 105, 104, undefined, 110, false],
            ['non-pointer return', 105, 256, 258, 500, false],
            ['unrelated click', 105, 256, 258, 279, false]
          ] as const) {
            control.value = 'Original';
            control.dispatchEvent(new Event('input'));
            control.setSelectionRange(control.value.length, control.value.length);
            control.dispatchEvent(new Event('compositionstart'));
            control.value += 'n';
            control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
            pointer('pointerdown', outside, 100);
            if (releasedAt !== undefined && releasedAt < blurredAt) pointer('pointerup', outside, releasedAt);
            control.dispatchEvent(at('blur', blurredAt));
            if (releasedAt !== undefined && releasedAt >= blurredAt) pointer('pointerup', outside, releasedAt);
            if (clickedAt !== undefined) pointer('click', outside, clickedAt, confirmation === 'unrelated click' ? 2 : 1);
            if (confirmation === 'inside tap') pointer('pointerdown', control, focusedAt);
            control.dispatchEvent(at('focus', focusedAt));
            if (confirmation === 'keyboard') {
              control.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Process', code: 'Space', isComposing: true }));
            }
            const text = abandoned ? 'n' : '\u4f60';
            replaceComposition('deleteCompositionText', null);
            replaceComposition('insertFromComposition', text);
            control.dispatchEvent(Object.assign(new Event('compositionend'), { data: text }));
            if (confirmation === 'keyboard') {
              control.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: false }));
            }
            control.dispatchEvent(new Event('blur'));
            timers.flush();
            const expected = abandoned ? 'Original' : 'Original' + text;
            assert.deepEqual([control.value, shared()], [expected, expected], confirmation);
          }
        });
      }
    } finally { await close(); }
  });
});

function composeAndLoseFocus(control: StudioElement, timers: { flush(): void }) {
  control.setSelectionRange(control.value.length, control.value.length);
  control.dispatchEvent(new Event('compositionstart'));
  control.value += ' ni';
  control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
  control.dispatchEvent(new Event('compositionend'));
  control.dispatchEvent(new Event('blur'));
  timers.flush();
}

test('a late compositionend cannot bring back pinyin that focus loss cancelled', async t => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const { fields, close } = await compositionFields(plugin);
      for (const [field, control, shared] of fields) {
        await t.test(field, () => {
          composeAndLoseFocus(control, timers);
          assert.deepEqual([control.value, shared()], ['Original', 'Original']);
          // The IME ends the cancelled composition again and puts its text back.
          control.value = 'Original ni';
          control.selectionStart = control.selectionEnd = control.value.length;
          control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
          control.dispatchEvent(new Event('compositionend'));
          timers.flush();
          assert.deepEqual([control.value, shared(), control.selectionStart], ['Original', 'Original', 'Original'.length]);
          control.value = 'Original!';
          control.dispatchEvent(new Event('input'));
          assert.deepEqual([control.value, shared()], ['Original!', 'Original!']);
        });
      }
      await close();
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('a late compositionend keeps a newer draft from another window instead of the cancelled snapshot', async () => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const { fields, close } = await compositionFields(plugin);
      const [, editor] = fields[0];
      composeAndLoseFocus(editor, timers);
      plugin.saveComposer({ capture: 'Original, edited elsewhere' });
      assert.equal(editor.value, 'Original, edited elsewhere');
      editor.value += ' ni';
      editor.dispatchEvent(new Event('compositionend'));
      assert.deepEqual([editor.value, plugin.loadComposer().capture], ['Original, edited elsewhere', 'Original, edited elsewhere']);
      await close();
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('after a cancelled composition, a new one keeps its candidate, including one that began while read-only', async t => {
  await withWindow(async timers => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const { fields, close } = await compositionFields(plugin);
      for (const [field, control, shared] of fields) {
        await t.test(field, () => {
          composeAndLoseFocus(control, timers);
          // A tracked composition settles as usual.
          control.dispatchEvent(new Event('compositionstart'));
          control.value = 'Original 你';
          control.dispatchEvent(new Event('compositionend'));
          timers.flush();
          assert.deepEqual([control.value, shared()], ['Original 你', 'Original 你']);
          composeAndLoseFocus(control, timers);
          assert.equal(shared(), 'Original 你');
          // Access locks the field, composition starts, and the field unlocks before the candidate is picked.
          control.readOnly = true;
          control.dispatchEvent(new Event('compositionstart'));
          control.readOnly = false;
          control.value = 'Original 你好';
          control.dispatchEvent(new Event('compositionend'));
          timers.flush();
          assert.equal(control.value, 'Original 你好');
          // Capture saves an untracked ending as input; the writing view saves it with the next input.
          if (field !== 'capture') control.dispatchEvent(new Event('input'));
          assert.equal(shared(), 'Original 你好');
        });
      }
      await close();
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('on Android a late compositionend still saves the word being typed', async () => {
  await withWindow(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(harness.Platform, 'isAndroidApp');
    harness.Platform.isAndroidApp = true;
    try {
      const { plugin } = createPlugin();
      const { fields, close } = await compositionFields(plugin);
      const [, editor] = fields[0];
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'Original buy';
      editor.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
      editor.dispatchEvent(new Event('blur'));
      editor.dispatchEvent(new Event('compositionend'));
      editor.value = 'Original buy milk';
      editor.dispatchEvent(new Event('compositionend'));
      assert.deepEqual([editor.value, plugin.loadComposer().capture], ['Original buy milk', 'Original buy milk']);
      await close();
    } finally {
      if (descriptor) Object.defineProperty(harness.Platform, 'isAndroidApp', descriptor);
      else Reflect.deleteProperty(harness.Platform, 'isAndroidApp');
    }
  });
});

test('closing the writing view right after a confirmed candidate keeps it', async () => {
  await withWindow(async () => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      const studio = await mountedStudio(plugin);
      const body = studio.scratchEditor as unknown as StudioElement;
      body.dispatchEvent(new Event('compositionstart'));
      body.value = 'Picked candidate';
      body.dispatchEvent(new Event('compositionend'));
      await studio.onClose();
      assert.equal(plugin.loadWritingDraft().text, 'Picked candidate');
      assert.equal(plugin.loadWritingDraft().editingView, undefined);
    } finally { harness.compositionTiming.later = previous; }
  });
});

test('returning to a Mac draft with a cancelled preedit offers one hint and preserves ordinary input', async t => {
  t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
  const previous = harness.Platform.isMacOS;
  harness.Platform.isMacOS = true;
  t.after(() => { harness.Platform.isMacOS = previous; });
  await withWindow(async timers => {
    const { plugin } = createPlugin();
    plugin.settings.language = 'en';
    const panel = new harness.CapturePanel(plugin, 'window');
    panel.mount(new GateElement());
    const studio = await mountedStudio(plugin);
    for (const [control, shared] of [
      [panel.editor, () => plugin.loadComposer().capture],
      [studio.scratchTitleInput as unknown as StudioElement, () => plugin.loadWritingDraft().title],
      [studio.scratchEditor as unknown as StudioElement, () => plugin.loadWritingDraft().text]
    ] as const) {
      for (const text of [' ', '1', '\u4f60']) {
        const baseline = 'Original';
        control.value = baseline;
        control.dispatchEvent(new Event('input'));
        control.dispatchEvent(new Event('compositionstart'));
        control.value += 'ni';
        control.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'ni' }));
        control.dispatchEvent(new Event('blur'));
        Object.assign(control.ownerDocument, { activeElement: null });
        const firstNotice = harness.notices.length;
        if (text === '1') timers.flush();
        assert.equal(harness.notices.length, firstNotice);
        Object.assign(control.ownerDocument, { activeElement: control });
        control.dispatchEvent(new Event('focus'));
        const before = Object.assign(new Event('beforeinput', { cancelable: true }), { inputType: 'insertText', data: text, isComposing: false });
        assert.ok(control.dispatchEvent(before));
        control.value += text;
        control.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertText', data: text }));
        timers.flush();
        assert.deepEqual([control.value, shared()], [baseline + text, baseline + text]);
        control.dispatchEvent(new Event('blur'));
        control.dispatchEvent(new Event('focus'));
        assert.deepEqual(harness.notices.slice(firstNotice), ['Composition ended when focus moved. Start composing again to choose a candidate with the keyboard.']);
      }
    }
    panel.destroy();
    await studio.onClose();
  });
});

test('the recomposition hint is offered only on a prompt return', async t => {
  t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
  const previous = harness.Platform.isMacOS;
  harness.Platform.isMacOS = true;
  t.after(() => { harness.Platform.isMacOS = previous; });
  await withClock(async advance => withWindow(async timers => {
    for (const [minutes, hinted] of [[0.5, true], [2, false]] as const) {
      const { plugin } = createPlugin();
      plugin.settings.language = 'en';
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const editor = panel.editor;
      const initial = harness.notices.length;
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'ni';
      editor.dispatchEvent(new Event('compositionend'));
      editor.dispatchEvent(new Event('blur'));
      timers.flush();
      assert.equal(editor.value, '');
      advance(minutes);
      editor.dispatchEvent(new Event('focus'));
      assert.equal(harness.notices.length - initial, hinted ? 1 : 0, `${minutes} min`);
      panel.destroy();
    }
  }));
});

test('the recomposition hint is limited to discarded Mac preedit on an editable field', async t => {
  t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
  const previous = harness.Platform.isMacOS;
  t.after(() => { harness.Platform.isMacOS = previous; });
  await withWindow(async timers => {
    for (const scenario of ['escape', 'confirmed', 'empty', 'closed', 'read-only', 'other platform']) {
      harness.Platform.isMacOS = scenario !== 'other platform';
      const { plugin } = createPlugin();
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const editor = panel.editor;
      const initial = harness.notices.length;
      editor.dispatchEvent(new Event('compositionstart'));
      if (scenario !== 'empty') editor.value = 'ni';
      if (scenario === 'escape') editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', isComposing: true }));
      if (scenario === 'confirmed') editor.dispatchEvent(Object.assign(new Event('keydown'), { key: ' ', code: 'Space', isComposing: true }));
      editor.dispatchEvent(new Event('compositionend'));
      if (scenario === 'confirmed') editor.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: false }));
      editor.dispatchEvent(new Event('blur'));
      timers.flush();
      if (scenario === 'closed') panel.destroy();
      if (scenario === 'read-only') editor.readOnly = true;
      editor.dispatchEvent(new Event('focus'));
      assert.equal(harness.notices.length, initial, scenario);
      if (scenario !== 'closed') panel.destroy();
    }
  });
});

test('a popout keeps composition pending across an intervening timer before the window blurs', async () => {
  await withWindow(async () => {
    const previous = harness.compositionTiming.later;
    harness.compositionTiming.later = nativeCompositionTiming;
    try {
      const { plugin } = createPlugin();
      plugin.saveComposer({ capture: 'Kept' });
      const panel = new harness.CapturePanel(plugin, 'window');
      panel.mount(new GateElement());
      const editor = panel.editor;
      const timers = new Map<() => void, number>();
      Object.assign(editor.ownerDocument, { defaultView: {
        setTimeout: (callback: () => void, delay: number) => timers.set(callback, delay)
      } });
      const runTimersUpTo = (delay: number) => {
        for (const [callback, timeout] of timers) {
          if (timeout > delay) continue;
          timers.delete(callback);
          callback();
        }
      };
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'Kept nihao';
      editor.dispatchEvent(Object.assign(new Event('keydown'), { key: ' ', code: 'Space', isComposing: true }));
      editor.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: true }));
      editor.dispatchEvent(Object.assign(new Event('input'), { inputType: 'insertCompositionText', isComposing: true }));
      // The popout ran a zero-delay task before dispatching the focus loss caused by its close button.
      editor.dispatchEvent(new Event('compositionend'));
      assert.equal(timers.size, 1);
      runTimersUpTo(0);
      assert.equal(plugin.loadComposer().capture, 'Kept');
      editor.dispatchEvent(new Event('blur'));
      editor.dispatchEvent(new Event('focus'));
      runTimersUpTo(Infinity);
      assert.equal(plugin.loadComposer().capture, 'Kept');
      assert.equal(editor.value, 'Kept');

      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = 'Kept 你好';
      editor.dispatchEvent(new Event('input'));
      editor.dispatchEvent(new Event('compositionend'));
      // Starting the next composition must preserve the first commit before the timer fires.
      editor.dispatchEvent(new Event('compositionstart'));
      assert.equal(plugin.loadComposer().capture, 'Kept 你好');
      editor.value = 'Kept 你好 再見';
      editor.dispatchEvent(new Event('compositionend'));
      editor.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertCompositionText' }));
      assert.equal(plugin.loadComposer().capture, 'Kept 你好');
      editor.dispatchEvent(Object.assign(new Event('beforeinput'), { inputType: 'insertText' }));
      assert.equal(plugin.loadComposer().capture, 'Kept 你好 再見');
      editor.value += '!';
      editor.dispatchEvent(new Event('input'));
      runTimersUpTo(Infinity);
      assert.equal(plugin.loadComposer().capture, 'Kept 你好 再見!');
      panel.destroy();
    } finally { harness.compositionTiming.later = previous; }
  });
});

for (const platform of ['android', 'ios'] as const) test(`on ${platform}, capture ${platform === 'android' ? 'saves the word a keyboard is still composing' : 'keeps unconfirmed pinyin out of the draft'}`, async () => {
  await withWindow(async () => {
    const keys = ['isMobile', 'isDesktopApp', 'isMacOS', 'isAndroidApp', 'isIosApp'] as const;
    const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(harness.Platform, key)] as const);
    Object.assign(harness.Platform, {
      isMobile: true, isDesktopApp: false, isMacOS: platform === 'ios',
      isAndroidApp: platform === 'android', isIosApp: platform === 'ios'
    });
    try {
      const { plugin } = createPlugin();
      plugin.settings.language = 'en';
      const panel = new harness.CapturePanel(plugin, 'window');
      const root = new GateElement();
      panel.mount(root);
      const editor = panel.editor;
      const text = platform === 'android' ? 'buy milk' : 'ni hao';
      editor.dispatchEvent(new Event('compositionstart'));
      editor.value = text;
      editor.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
      const save = root.all().find(el => el.getAttribute('aria-label') === 'Save capture');
      // Tapping elsewhere ends the composition.
      const noticesBeforeBlur = harness.notices.length;
      editor.dispatchEvent(new Event('blur'));
      if (platform === 'android') {
        assert.equal(plugin.loadComposer().capture, text);
        assert.equal(save?.disabled, false);
        editor.dispatchEvent(new Event('compositionend'));
        assert.equal(editor.value, text);
        assert.equal(plugin.loadComposer().capture, text);
      } else {
        assert.equal(plugin.loadComposer().capture, '');
        assert.equal(save?.disabled, true);
        editor.dispatchEvent(new Event('compositionend'));
        assert.equal(editor.value, '');
        assert.equal(plugin.loadComposer().capture, '');
      }
      editor.dispatchEvent(new Event('focus'));
      assert.equal(harness.notices.length, noticesBeforeBlur);
      panel.destroy();
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(harness.Platform, key, descriptor);
        else Reflect.deleteProperty(harness.Platform, key);
      }
    }
  });
});

test('Escape in a composing capture synchronizes the latest committed text from another window', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    const sidebar = new harness.CapturePanel(plugin, 'sidebar');
    const popout = new harness.CapturePanel(plugin, 'window');
    plugin.saveComposer({ capture: 'Shared draft' });
    sidebar.mount(new GateElement());
    popout.mount(new GateElement());
    popout.editor.dispatchEvent(new Event('compositionstart'));
    popout.editor.value = 'Shared draft with unconfirmed preedit';
    sidebar.editor.value = 'An edit in the other window';
    sidebar.editor.dispatchEvent(new Event('input'));
    popout.editor.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', isComposing: true }));
    popout.editor.dispatchEvent(Object.assign(new Event('compositionend'), { data: 'with unconfirmed preedit' }));
    assert.equal(popout.editor.value, sidebar.editor.value);
    assert.equal(plugin.loadComposer().capture, 'An edit in the other window');
    popout.destroy();
    sidebar.destroy();
  });
});

for (const revert of [false, true]) {
  test(`a capture composition preserves itself and newer shared edits (shared text reverted: ${revert})`, async () => {
    await withWindow(async timers => {
      const { app, plugin } = createPlugin();
      plugin.settings.language = 'en';
      const composing = new harness.CapturePanel(plugin, revert ? 'immersive' : 'window');
      const other = new harness.CapturePanel(plugin, revert ? 'today' : 'sidebar');
      const root = new GateElement();
      const original = 'Original text';
      const confirmed = 'Original text 中文';
      const newer = 'An edit in the other view';
      plugin.saveComposer({ capture: original });
      composing.mount(root);
      other.mount(new GateElement());

      try {
        composing.editor.dispatchEvent(new Event('compositionstart'));
        composing.editor.value = confirmed;
        other.editor.value = newer;
        other.editor.dispatchEvent(new Event('input'));
        if (revert) {
          other.editor.value = original;
          other.editor.dispatchEvent(new Event('input'));
          const previous = harness.compositionTiming.later;
          harness.compositionTiming.later = nativeCompositionTiming;
          try {
            composing.editor.dispatchEvent(new Event('compositionend'));
            const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', metaKey: true });
            Object.defineProperty(key, 'target', { value: composing.editor });
            window.dispatchEvent(key);
            assert.equal(key.defaultPrevented, true);
          } finally { harness.compositionTiming.later = previous; }
        } else {
          composing.editor.dispatchEvent(new Event('compositionend'));
        }

        const latest = revert ? original : newer;
        assert.equal(plugin.loadComposer().capture, latest);
        assert.equal(composing.editor.value, latest);
        assert.equal(other.editor.value, latest);
        assert.deepEqual(plugin.loadRecoveryDrafts().map(({ text }) => text), [confirmed]);
        timers.flush();
        await plugin.writes;
        assert.deepEqual((plugin.savedData as { recoveryDrafts: RecoveryDraft[] }).recoveryDrafts.map(({ text }) => text), [confirmed]);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(captureFiles(app), []);

        await recoverySection(root, confirmed).clickButton('Save to Inbox');
        assert.equal(captureFiles(app).length, 1);
        assert.ok(captureFiles(app)[0]?.content.endsWith(`\n\n${confirmed}\n`));
        assert.equal(plugin.loadComposer().capture, latest);
      } finally {
        composing.destroy();
        other.destroy();
      }
    });
  });
}

for (const settlement of ['selection key release', 'settlement timer'] as const) {
  test(`a capture shortcut after stale composition settled on ${settlement} leaves the new draft alone`, async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);

    await withWindow(async timers => {
      const { app, plugin } = createPlugin();
      const popout = new harness.CapturePanel(plugin, 'window');
      const sidebar = new harness.CapturePanel(plugin, 'sidebar');
      const original = 'Old shared draft';
      const confirmed = 'Old shared draft 中文';
      const newer = 'New draft from the sidebar';
      plugin.saveComposer({ capture: original });
      popout.mount(new GateElement());
      sidebar.mount(new GateElement());
      const pressSaveShortcut = () => {
        const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', metaKey: true });
        Object.defineProperty(key, 'target', { value: popout.editor });
        window.dispatchEvent(key);
        assert.equal(key.defaultPrevented, true);
      };

      try {
        popout.editor.dispatchEvent(new Event('compositionstart'));
        sidebar.editor.value = newer;
        sidebar.editor.dispatchEvent(new Event('input'));
        popout.editor.dispatchEvent(Object.assign(new Event('keydown'), { key: ' ', code: 'Space', isComposing: true }));
        popout.editor.value = confirmed;
        popout.editor.dispatchEvent(new Event('compositionend'));
        if (settlement === 'selection key release') {
          popout.editor.dispatchEvent(Object.assign(new Event('keyup'), { key: ' ', code: 'Space', isComposing: false }));
        } else timers.elapse(50);

        assert.equal(popout.editor.value, newer);
        assert.deepEqual(plugin.loadRecoveryDrafts().map(({ text }) => text), [confirmed]);
        pressSaveShortcut();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(captureFiles(app), []);
        timers.flush();
        await plugin.writes;
        const saved = plugin.savedData as { composer: ComposerState; recoveryDrafts: RecoveryDraft[] };
        assert.equal(saved.composer.capture, newer);
        assert.deepEqual(saved.recoveryDrafts.map(({ text }) => text), [confirmed]);

        now += 1_000;
        pressSaveShortcut();
        await new Promise(resolve => setImmediate(resolve));
        const files = captureFiles(app);
        assert.equal(files.length, 1);
        assert.ok(files[0]?.content.endsWith(`\n\n${newer}\n`));
      } finally {
        popout.destroy();
        sidebar.destroy();
      }
    });
  });
}

function openQuickAdd(plugin: TestPlugin, kind: QuickKind, text: string, source?: CardSource, root = new GateElement()) {
  type KeyHandler = (event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) => boolean | void;
  const modal = new harness.QuickAddModal(plugin, kind, text, source, () => plugin.quickAdds.delete(modal));
  plugin.quickAdds.add(modal);
  const hotkeys = new Map<string, KeyHandler>();
  Object.assign(modal, {
    modalEl: new GateElement(), contentEl: root,
    scope: { register: (_modifiers: string[], key: string, handler: KeyHandler) => { hotkeys.set(key, handler); } },
    setTitle() {}, close: () => modal.onClose()
  });
  modal.onOpen();
  return { modal, root, editor: root.querySelector('textarea')!, hotkeys };
}

function openQuickAddWithHostFocus(kind: QuickKind) {
  const { plugin } = createPlugin();
  const root = new GateElement();
  let frame: FrameRequestCallback | undefined;
  Object.assign(root.ownerDocument, { defaultView: {
    requestAnimationFrame(callback: FrameRequestCallback) { frame = callback; return 1; }
  } });
  const activeTab = () => root.querySelector('.tangrow-quick-tab.is-active')!;
  const quick = openQuickAdd(plugin, kind, '', undefined, root);
  // Obsidian focuses the first tab after onOpen returns.
  activeTab().focus();
  return { ...quick, activeTab, paint: () => frame?.(0) };
}

test('Quick Add restores typing after host autofocus and respects keyboard tab changes', () => {
  const { modal, root, editor, hotkeys, activeTab, paint } = openQuickAddWithHostFocus('capture');
  paint();
  assert.ok(root.ownerDocument.activeElement === editor);
  const save = root.querySelector('.mod-cta')!;
  assert.ok(save.disabled);
  editor.value = 'needle';
  editor.dispatchEvent(new Event('input'));
  assert.equal(save.disabled, false);

  activeTab().focus();
  activeTab().dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowRight' }));
  assert.ok(root.ownerDocument.activeElement === activeTab());
  assert.equal(activeTab().lastElementChild?.textContent, '笔记');
  hotkeys.get('3')!({ isComposing: false, keyCode: 0 });
  assert.ok(root.ownerDocument.activeElement === root.querySelector('textarea'));
  modal.onClose();
});

test('a pending Quick Add autofocus yields to a type change before the first frame', () => {
  const { modal, root, activeTab, paint } = openQuickAddWithHostFocus('task');
  activeTab().dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowLeft' }));
  paint();
  assert.ok(root.ownerDocument.activeElement === activeTab());
  modal.onClose();
});

test('quick project creation offers existing types and keeps a newly typed value across view changes', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.settings.language = 'en';
    plugin.workbenchProjectTypes = () => [{ key: 'writing', name: 'Writing', count: 2 }];
    const calls: unknown[][] = [];
    plugin.createNote = async (...args) => { calls.push(args); };
    const { modal, root } = openQuickAdd(plugin, 'project', 'Publish\n\nPlan');
    const typeInput = () => root.all().find((element) => element.getAttribute('aria-label') === 'Project type (optional)');
    const suggestions = root.all().find((element) => element.getAttribute('aria-label') === 'Existing project types')!;
    suggestions.value = 'Writing';
    suggestions.dispatchEvent(new Event('change'));
    assert.equal(typeInput()?.value, 'Writing');
    typeInput()!.value = '  Podcast  ';
    typeInput()!.dispatchEvent(new Event('input'));
    modal.setKind('note');
    assert.equal(typeInput(), undefined);
    modal.setKind('project');
    assert.equal(typeInput()?.value, '  Podcast  ');
    await modal.save();
    assert.deepEqual(calls, [['project', 'Publish', undefined, 'Plan', 'Podcast']]);
  });
});

test('quick project creation retries with its type and body and completes if opening fails', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const { modal, root } = openQuickAdd(plugin, 'project', 'Publish\n\nPlan');
    const type = root.all().find((element) => element.getAttribute('aria-label') === 'Project type (optional)')!;
    type.value = 'Writing';
    type.dispatchEvent(new Event('input'));
    const folder = `${plugin.settings.projectFolder}/Publish`;
    const path = `${folder}/Publish.md`;
    app.vault.failCreates = 1;
    await modal.save();
    const created = app.vault.getAbstractFileByPath(folder);
    assert.ok(created instanceof harness.TFolder);
    assert.equal(app.vault.getAbstractFileByPath(path), null);
    assert.equal(root.all().find((element) => element.getAttribute('aria-label') === 'Project type (optional)')?.value, 'Writing');

    app.workspace.setNavigationLeaf({
      view: { getViewType: () => 'markdown' },
      openFile: async () => { throw new Error('Navigation unavailable'); }
    });
    await modal.save();
    await modal.save();
    const note = app.vault.getAbstractFileByPath(path);
    assert.ok(note instanceof harness.TFile);
    assert.equal(app.vault.getAbstractFileByPath(folder), created);
    assert.equal(app.metadataCache.getFileCache(note).frontmatter?.tangrow_project_type, 'Writing');
    assert.ok(note.content.endsWith('# Publish\n\nPlan\n'));
    assert.equal(app.vault.createdPaths.filter((entry) => entry === folder).length, 1);
    assert.deepEqual(app.vault.getMarkdownFiles().map((file) => file.path), [path]);
    assert.equal(root.querySelector('textarea'), undefined);
    assert.equal(harness.notices.at(-1), `Note saved at ${path}. Could not open it. Navigation unavailable`);
  });
});

test('quick project creation omits project type when creating inside an existing project folder', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const folder = app.vault.seedFolder(`${plugin.settings.projectFolder}/Existing`);
    const calls: unknown[][] = [];
    plugin.createNote = async (...args) => { calls.push(args); };
    const { modal, root } = openQuickAdd(plugin, 'project', 'Related project note');
    const type = root.all().find((element) => element.getAttribute('aria-label') === 'Project type (optional)')!;
    type.value = 'Local type';
    type.dispatchEvent(new Event('input'));
    const location = root.all().find((element) => element.getAttribute('aria-label') === 'Project location')!;
    location.value = folder.path;
    location.dispatchEvent(new Event('change'));
    assert.equal(type.parent?.parent?.hidden, true);
    await modal.save();
    assert.deepEqual(calls, [['project', 'Related project note', folder.path, '', undefined]]);
  });
});

test('quick project creation blocks save while the project type is composing', async () => {
  await withWindow(async () => {
    const { plugin } = createPlugin();
    plugin.settings.language = 'en';
    const calls: unknown[][] = [];
    plugin.createNote = async (...args) => { calls.push(args); };
    const { modal, root, hotkeys } = openQuickAdd(plugin, 'project', 'Publish');
    const enter = hotkeys.get('Enter')!;
    const type = root.all().find((element) => element.getAttribute('aria-label') === 'Project type (optional)')!;
    type.dispatchEvent(new Event('compositionstart'));
    type.value = 'boke';
    type.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
    enter({ isComposing: true, keyCode: 229 });
    enter({ isComposing: false, keyCode: 13 });
    await modal.save();
    assert.deepEqual(calls, []);
    type.value = '播客';
    type.dispatchEvent(new Event('compositionend'));
    enter({ isComposing: true, keyCode: 13 });
    assert.deepEqual(calls, []);
    enter({ isComposing: false, keyCode: 13 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [['project', 'Publish', undefined, '', '播客']]);
  });
});

test('distilling a capture opens an editable card with its required source link and leaves the source untouched', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const sourceBody = 'First paragraph about [context](./Context.md).\n\n> A second paragraph.\n';
    const sourceText = `---\ntangrow_kind: "capture"\ntangrow_processed_at: "2026-11-27T12:00:00Z"\ntangrow_capture_result: "[[Existing result]]"\n---\n\n# Capture 1\n\n${sourceBody}`;
    const source = app.vault.seedFile('00-Inbox/Capture 1.md', sourceText);
    app.vault.seedFile('00-Inbox/Context.md', '# Context\n');
    const opened: ReturnType<typeof openQuickAdd>[] = [];
    const steps: string[] = [];
    Object.assign(plugin, { openQuickAdd: (kind: QuickKind, text: string, cardSource: CardSource) => {
      steps.push('open');
      opened.push(openQuickAdd(plugin, kind, text, cardSource));
    } });

    assert.equal(await plugin.openCardFromCapture(source.path, () => { steps.push('close processing'); return true; }), true);
    assert.deepEqual(steps, ['close processing', 'open']);
    const dialog = opened[0];
    assert.ok(dialog);
    assert.equal(dialog.editor.value, `Capture 1\n\n${sourceBody}`);
    assert.ok(dialog.root.all().some((element) => element.textContent === `Source capture: ${source.path}`));
    assert.equal(markProcessedToggle(dialog), undefined);
    assert.deepEqual(app.vault.createdPaths, []);

    dialog.editor.value = 'A distinct idea\n\nMy argument after reading [context](./Context.md).';
    await dialog.modal.save();

    const cardPath = `${plugin.settings.cardFolder}/A distinct idea.md`;
    const card = app.vault.getAbstractFileByPath(cardPath);
    assert.ok(card instanceof harness.TFile);
    assert.deepEqual(app.metadataCache.getFileCache(card).frontmatter?.tangrow_sources, ['[[00-Inbox/Capture 1]]']);
    assert.ok(card.content.endsWith('# A distinct idea\n\nMy argument after reading [context](../00-Inbox/Context.md).\n'));
    assert.equal(source.content, sourceText);
    assert.deepEqual(app.vault.createdPaths, [plugin.settings.cardFolder, cardPath]);
    assert.deepEqual(app.vault.processedPaths, []);
  });
});

function markProcessedToggle(dialog: ReturnType<typeof openQuickAdd>) {
  const row = dialog.root.all().find((element) => element.tag === 'label'
    && element.children.some((child) => child.textContent === 'Also mark this capture processed'));
  return row?.children.find((child) => child.tag === 'input');
}

function captureFields(app: MockApp, file: MockFile): Record<string, unknown> {
  return app.metadataCache.getFileCache(file).frontmatter ?? {};
}

test('distilling a pending capture can mark it processed after the card is saved, and leaves it pending by default', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const sourceBody = '# Capture\n\nCaptured idea.\n';
    const sourceText = `---\ntangrow_kind: "capture"\ncustom: "keep"\n---\n\n${sourceBody}`;
    const source = app.vault.seedFile('00-Inbox/Capture.md', sourceText);
    const opened: ReturnType<typeof openQuickAdd>[] = [];
    Object.assign(plugin, { openQuickAdd: (kind: QuickKind, text: string, cardSource: CardSource) => {
      opened.push(openQuickAdd(plugin, kind, text, cardSource));
    } });

    assert.equal(await plugin.openCardFromCapture(source.path), true);
    const unchanged = opened[0]!;
    const unchecked = markProcessedToggle(unchanged);
    assert.ok(unchecked);
    assert.equal((unchecked as GateElement & { checked?: boolean }).checked, false);
    unchanged.editor.value = 'First idea\n\nOne use of the capture.';
    await unchanged.modal.save();
    assert.ok(app.vault.getAbstractFileByPath(`${plugin.settings.cardFolder}/First idea.md`) instanceof harness.TFile);
    assert.equal(source.content, sourceText);

    assert.equal(await plugin.openCardFromCapture(source.path), true);
    const finishing = opened[1]!;
    const toggle = markProcessedToggle(finishing);
    assert.ok(toggle);
    Object.assign(toggle, { checked: true });
    toggle.dispatchEvent(new Event('change'));
    finishing.editor.value = 'Second idea\n\nThe last use of the capture.';
    await finishing.modal.save();

    const card = app.vault.getAbstractFileByPath(`${plugin.settings.cardFolder}/Second idea.md`);
    assert.ok(card instanceof harness.TFile);
    assert.deepEqual(captureFields(app, card).tangrow_sources, ['[[00-Inbox/Capture]]']);
    const fields = captureFields(app, source);
    assert.ok(Number.isFinite(Date.parse(String(fields.tangrow_processed_at))));
    assert.equal(fields.custom, 'keep');
    assert.equal(fields.tangrow_capture_results, undefined);
    assert.ok(source.content.endsWith(sourceBody));
    assert.equal(source.path, '00-Inbox/Capture.md');

    assert.equal(await plugin.openCardFromCapture(source.path), true);
    assert.equal(markProcessedToggle(opened[2]!), undefined);
  });
});

test('a capture with an unfinished action does not offer to be marked processed from the card editor', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const job = { id: '0f8fad5b-d9cb-469f-a165-70867728950e', action: 'note', target: '00-Inbox/Pending note.md', title: 'Pending note' };
    const source = app.vault.seedFile('00-Inbox/Capture.md', `---\ntangrow_kind: "capture"\ntangrow_capture_processing: ${JSON.stringify(job)}\n---\n\nCaptured idea.\n`);
    let dialog: ReturnType<typeof openQuickAdd> | undefined;
    Object.assign(plugin, { openQuickAdd: (kind: QuickKind, text: string, cardSource: CardSource) => {
      dialog = openQuickAdd(plugin, kind, text, cardSource);
    } });
    assert.equal(await plugin.openCardFromCapture(source.path), true);
    assert.ok(dialog);
    assert.equal(markProcessedToggle(dialog), undefined);
  });
});

test('a saved card is kept, not duplicated, when its capture cannot be marked processed', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    plugin.settings.language = 'en';
    const sourceText = '---\ntangrow_kind: "capture"\n---\n\nCaptured idea.\n';
    const source = app.vault.seedFile('00-Inbox/Capture.md', sourceText);
    let dialog: ReturnType<typeof openQuickAdd> | undefined;
    Object.assign(plugin, { openQuickAdd: (kind: QuickKind, text: string, cardSource: CardSource) => {
      dialog = openQuickAdd(plugin, kind, text, cardSource);
    } });
    assert.equal(await plugin.openCardFromCapture(source.path), true);
    assert.ok(dialog);
    const toggle = markProcessedToggle(dialog);
    assert.ok(toggle);
    Object.assign(toggle, { checked: true });
    toggle.dispatchEvent(new Event('change'));
    app.fileManager.processFrontMatter = async () => { throw new Error('Simulated property failure'); };
    dialog.editor.value = 'Kept idea\n\nStill worth keeping.';
    await dialog.modal.save();

    const cards = app.vault.getMarkdownFiles().filter((file) => file.path.startsWith(`${plugin.settings.cardFolder}/`));
    assert.deepEqual(cards.map((file) => file.path), [`${plugin.settings.cardFolder}/Kept idea.md`]);
    assert.equal(dialog.editor.value, '');
    assert.equal(source.content, sourceText);
    assert.ok(harness.notices.includes('Card saved, but the capture could not be marked processed: Simulated property failure'));
  });
});

test('distilling a capture under its original title qualifies the source when Obsidian prefers short links', async () => {
  await withWindow(async () => {
    const { plugin, app } = createPlugin();
    const sourceText = '---\ntangrow_kind: "capture"\n---\n\n# Capture\n\nCaptured idea.\n';
    const source = app.vault.seedFile('00-Inbox/Capture.md', sourceText);
    app.metadataCache.fileToLinktext = (file) => file.basename;
    let dialog: ReturnType<typeof openQuickAdd> | undefined;
    Object.assign(plugin, { openQuickAdd: (kind: QuickKind, text: string, cardSource: CardSource) => {
      dialog = openQuickAdd(plugin, kind, text, cardSource);
    } });

    assert.equal(await plugin.openCardFromCapture(source.path), true);
    assert.ok(dialog);
    assert.equal(dialog.editor.value, 'Capture\n\nCaptured idea.\n');
    await dialog.modal.save();

    const card = app.vault.getAbstractFileByPath(`${plugin.settings.cardFolder}/Capture.md`);
    assert.ok(card instanceof harness.TFile);
    assert.deepEqual(app.metadataCache.getFileCache(card).frontmatter?.tangrow_sources, ['[[00-Inbox/Capture]]']);
    assert.equal(source.content, sourceText);
  });
});

test('a same-title card preserves its source at the vault root with an explicit relative link', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.cardFolder = 'Knowledge/Cards';
  const source = app.vault.seedFile('Capture.md', '---\ntangrow_kind: "capture"\n---\n\nCaptured idea.\n');
  app.metadataCache.fileToLinktext = (file) => file.basename;

  await plugin.createCard('Capture', 'Captured idea.', { path: source.path, captureFile: source as unknown as CardSource['captureFile'] });

  const card = app.vault.getAbstractFileByPath('Knowledge/Cards/Capture.md');
  assert.ok(card instanceof harness.TFile);
  assert.deepEqual(app.metadataCache.getFileCache(card).frontmatter?.tangrow_sources, ['[[../../Capture]]']);
});

test('capture derivation can be canceled and rejects a reclassified or replaced source', async () => {
  const { plugin, app } = createPlugin();
  const source = app.vault.seedFile('00-Inbox/Capture.md', '---\ntangrow_kind: "capture"\n---\n\nCaptured idea.\n');
  let opened = 0;
  Object.assign(plugin, { openQuickAdd: () => { opened++; } });
  assert.equal(await plugin.openCardFromCapture(source.path, () => false), false);
  assert.equal(opened, 0);

  const oldCache = app.metadataCache.getFileCache(source);
  app.metadataCache.getFileCache = () => oldCache;
  source.content = source.content.replace('"capture"', '"note"');
  await assert.rejects(plugin.openCardFromCapture(source.path), /This capture no longer exists/);
  const cardSource: CardSource = { path: source.path, captureFile: source as unknown as CardSource['captureFile'] };
  await assert.rejects(plugin.createCard('Stale derivation', 'Copied text', cardSource), /This capture no longer exists/);
  await app.vault.delete(source);
  app.vault.seedFile(source.path, '---\ntangrow_kind: "capture"\n---\n\nReplacement idea.\n');
  await assert.rejects(plugin.createCard('Replaced derivation', 'Copied text', cardSource), /This capture no longer exists/);
  assert.equal(opened, 0);
  assert.deepEqual(app.vault.createdPaths, []);
});

test('capture derivation checks source identity again after preparing the card folder', async () => {
  const { plugin, app } = createPlugin();
  const source = app.vault.seedFile('00-Inbox/Capture.md', '---\ntangrow_kind: "capture"\n---\n\nAn earlier idea.\n');
  const createFolder = app.vault.createFolder.bind(app.vault);
  app.vault.createFolder = async (path) => {
    const folder = await createFolder(path);
    await app.vault.delete(source);
    app.vault.seedFile(source.path, '---\ntangrow_kind: "capture"\n---\n\nA different idea.\n');
    return folder;
  };
  await assert.rejects(plugin.createCard('No stale link', 'Earlier idea', { path: source.path, captureFile: source as unknown as CardSource['captureFile'] }), /This capture no longer exists/);
  assert.deepEqual(app.vault.createdPaths, [plugin.settings.cardFolder]);
});

test('creating a hub uses the configured card folder and creates a new file even when its title already exists', async () => {
  const { plugin, app } = createPlugin();
  plugin.settings.cardFolder = '55-Knowledge';
  const existing = app.vault.seedFile('55-Knowledge/Research notes.md', '# My existing research\n');
  await plugin.createHub('Research notes');
  const path = '55-Knowledge/Research notes (2).md';
  const hub = app.vault.getAbstractFileByPath(path);
  assert.ok(hub instanceof harness.TFile);
  assert.equal(app.metadataCache.getFileCache(hub).frontmatter?.tangrow_kind, 'hub');
  assert.equal(existing.content, '# My existing research\n');
  assert.deepEqual(app.vault.createdPaths, [path]);
  assert.deepEqual(app.vault.processedPaths, []);
  plugin.settings.knowledgeEnabled = false;
  await assert.rejects(plugin.createHub('Disabled'), /Knowledge features are disabled/);
  assert.deepEqual(app.vault.createdPaths, [path]);
});

function recoverySection(root: GateElement, text: string): GateElement {
  const section = root.all().find(node => node.tag === 'section' && node.children.some(el => el.tag === 'textarea' && el.attributes.has('readonly') && el.value === text));
  assert.ok(section, `Missing recovery actions for ${JSON.stringify(text)}`);
  return section;
}

test('an organizing change set interrupted before a restart finishes once the layout is ready, even while locked', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    const note = app.vault.seedFile('Notes/A.md', 'Text\n');
    const split = (content: string) => ({ fields: null, body: content });
    const proposal = {
      id: 'p', taskId: 'dev-echo', taskVersion: 1, createdAt: new Date().toISOString(), dropped: [],
      revisions: { 'Notes/A.md': revisionOf({ split }, 'Text\n') },
      changes: [{ id: 'a', kind: 'add-task' as const, target: 'Notes/A.md', text: 'Follow up', reason: '', sources: [], confidence: 'high' as const }]
    };
    const record = prepareChangeSet(proposal, new Set(['a']), { id: 'cs', now: new Date().toISOString(), locale: 'en' });
    const device = (plugin as unknown as { engineDevice(): string }).engineDevice();
    plugin.savedData = { settings: { language: 'en', autoOpen: false }, onboardingCompleted: true, engine: {
      version: 1, proposals: [{ proposal, sources: [], usage: { input: 1, output: 2 } }],
      changeSets: [{ device, proposalId: 'p', sources: {}, record }], usage: { month: 'stale', input: 9, output: 9 }
    } };
    await plugin.onload();
    assert.equal(plugin.access.canUse(), false);
    assert.equal(note.content, 'Text\n', 'nothing is written before the vault is ready');
    app.workspace.emitLayoutReady();
    await plugin.engine.whenIdle();
    await plugin.writes;
    assert.match(note.content, /^Text\n- \[ \] Follow up <!-- tangrow:change:cs\.a -->\n$/u);
    const saved = plugin.savedData as { engine: { changeSets: Array<{ record: { state: string } }>; proposals: unknown[] } };
    assert.equal(saved.engine.changeSets[0]!.record.state, 'applied');
    assert.equal(saved.engine.proposals.length, 1, 'pending proposals are kept with plugin data');
    assert.equal(plugin.engine.pendingCount(), 1);
    assert.equal(harness.notices.at(-1), 'Finished 1 interrupted organizing changes.');
    plugin.onunload();
  });
});

test('every registered command and editor menu item has a purchase-scope classification', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    const commands = new Map<string, Command>();
    let shown = 0;
    let opened = 0;
    let ribbons = 0;
    let reviews = 0;
    Object.assign(window, { document: new EventTarget() });
    window.document.addEventListener('tangrow:open-activation', () => { shown++; });
    Object.assign(app, { setting: { open() {}, openTabById(id: string) { assert.equal(id, 'tangrow'); } } });
    Object.assign(plugin, {
      addCommand(command: Command) { commands.set(command.id, command); },
      openSidebar: async () => { opened++; },
      openEngineReview: async () => { reviews++; },
      addRibbonIcon(_icon: string, _title: string, open: () => void) { open(); ribbons++; }
    });
    await plugin.onload();
    const restricted = [
      'quick-add', 'new-note', 'new-task', 'new-project', 'new-card', 'quick-capture', 'open-capture-window',
      'open-immersive-capture', 'open-assistant', 'open-report', 'pin-note', 'setup-bases', 'migrate-companion-folder',
      'open-daily-note', 'open-weekly-note', 'open-monthly-note', 'open-quarterly-note', 'open-yearly-note',
      'engine-dev-echo', 'engine-wiki-compile', 'flomo-sync'
    ];
    // The proposal review stays open while locked: it hosts undo and change set results, which are always allowed.
    // Organizing commands are restricted too, and listed only while AI features are on.
    const organizing = ['ai-ask', 'ai-daily-review', 'ai-sort-inbox', 'ai-distill-note', 'ai-weekly-review', 'ai-monthly-review', 'ai-task-review', 'ai-project-brief', 'ai-project-plan'];
    assert.deepEqual([...commands.keys()].sort(), [...restricted, ...organizing, 'open-companion', 'open-engine-review', 'engine-wiki-pause', 'export-agent-contract', 'open-tasks', 'toggle-note-immersion'].sort());
    for (const id of organizing) assert.equal(commands.get(id)!.checkCallback!(true), false, id);
    assert.equal(commands.get('engine-wiki-pause')!.checkCallback!(true), false);
    // Note commands are only offered with an open note, locked or not.
    const open = new harness.MarkdownView();
    open.file = app.vault.seedFile('Open note.md', '# Open note\n');
    app.workspace.setActiveView(open);
    for (const id of [...restricted, 'toggle-note-immersion']) {
      const command = commands.get(id)!;
      const before = shown;
      if (command.checkCallback) {
        assert.equal(command.checkCallback(true), true, id);
        assert.equal(shown, before, id);
        command.checkCallback(false);
      } else command.callback!();
      assert.equal(shown, before + 1, id);
      assert.equal(harness.notices.at(-1), 'Activate Tangrow to use this feature.');
    }
    // A command that is unavailable anyway stays hidden instead of prompting for activation.
    app.workspace.setActiveFile(null);
    plugin.settings.knowledgeEnabled = false;
    for (const id of ['pin-note', 'toggle-note-immersion', 'new-card', 'engine-dev-echo']) {
      const before = shown;
      assert.equal(commands.get(id)!.checkCallback!(true), false, id);
      assert.equal(shown, before, id);
    }
    plugin.settings.knowledgeEnabled = true;
    let exited = false;
    Object.assign(plugin, { noteImmersion: { close() { exited = true; } } });
    commands.get('toggle-note-immersion')!.checkCallback!(false);
    assert.ok(exited);
    commands.get('open-companion')!.callback!();
    assert.equal(opened, ribbons + 1);
    // The task view opens read-only without activation, so its command never prompts.
    let tasksOpened = 0;
    Object.assign(plugin, { openTasks: async () => { tasksOpened++; } });
    const beforeTasks = shown;
    commands.get('open-tasks')!.callback!();
    assert.equal(tasksOpened, 1);
    assert.equal(shown, beforeTasks);
    const prompts = shown;
    commands.get('open-engine-review')!.callback!();
    assert.equal(reviews, 1);
    assert.equal(shown, prompts);
    commands.get('export-agent-contract')!.callback!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(app.vault.getAbstractFileByPath('tangrow-agent-contract.json'));
    assert.equal(shown, prompts);
    const actions = new Map<string, () => void>();
    const menu = { addItem(build: (item: unknown) => void) {
      let title = '';
      const item = { setTitle(value: string) { title = value; return item; }, setIcon() { return item; },
        onClick(callback: () => void) { actions.set(title, callback); } };
      build(item);
    } };
    const file = app.vault.seedFile('Note.md', 'selection');
    app.workspace.trigger('editor-menu', menu, { getSelection: () => 'selection', getCursor: () => ({ line: 0 }) }, { file });
    assert.deepEqual([...actions.keys()].sort(), ['Tangrow: add selection as task', 'Tangrow: capture selection', 'Tangrow: extract selection to card']);
    for (const run of actions.values()) { const before = shown; run(); assert.equal(shown, before + 1); }
    delete (app as unknown as { setting?: unknown }).setting;
    commands.get('quick-add')!.callback!();
    assert.equal(harness.notices.at(-1), 'Open Settings → Tangrow → Activation and updates.');
    // The external capture URI is a restricted capture entry: it keeps the text as a draft and opens the gate.
    assert.deepEqual([...plugin.protocolHandlers.keys()], ['tangrow-capture']);
    plugin.settings.externalCapture = true;
    const before = opened;
    await plugin.protocolHandlers.get('tangrow-capture')!({ action: 'tangrow-capture', text: 'Locked capture' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(opened, before + 1);
    assert.equal(harness.notices.at(-1), 'Activate Tangrow to use this feature. The external capture was kept as an unsaved draft.');
    assert.equal(captureFiles(app).length, 0);
    assert.deepEqual(plugin.loadRecoveryDrafts().map(draft => draft.text), ['Locked capture']);
  });
});

test('a locked view switches language, starts trial only on click, and rescues IME and in-flight work at expiry', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { app, plugin } = createPlugin();
    await plugin.onload();
    const root = new GateElement();
    const capture = new harness.CapturePanel(plugin, 'window');
    capture.mount(root);
    assert.equal(plugin.access.snapshot().state, 'not_started');
    await root.clickButton('English');
    assert.equal(plugin.settings.language, 'en');
    assert.equal(plugin.access.snapshot().state, 'not_started');
    await root.clickButton('Start 24-hour trial');
    assert.ok(plugin.access.canUse());
    const sidebar = new GateElement();
    const studio = await mountedStudio(plugin, sidebar);
    const writing = studio.scratchEditor as unknown as StudioElement;
    const input = capture.editor;
    plugin.saveComposer({ capture: 'Earlier capture in flight' });
    await plugin.startFocus(10);
    const entered = deferred(), release = deferred();
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, data) => { entered.resolve(); await release.promise; return create(path, data); };
    const inFlight = plugin.submitCaptureDraft();
    await entered.promise;
    input.dispatchEvent(new Event('compositionstart'));
    input.value = 'Unpublished capture';
    writing.dispatchEvent(new Event('compositionstart'));
    writing.value = 'Unpublished writing';
    advance(24 * 60);
    timers.flush();
    assert.equal(plugin.access.snapshot().state, 'expired');
    assert.equal(capture.editor, input);
    assert.equal(studio.scratchEditor, writing);
    assert.equal(input.readOnly, true);
    assert.equal(writing.readOnly, true);
    assert.equal(plugin.loadComposer().capture, input.value);
    assert.equal(plugin.loadWritingDraft().text, writing.value);
    const finishing = Promise.all([plugin.finishFocus(), plugin.finishFocus()]);
    release.resolve();
    await Promise.all([inFlight, finishing]);
    assert.equal(focusFiles(app).length, 1);
    assert.equal(plugin.loadComposer().capture, 'Unpublished capture');
    await plugin.writes;
    await studio.onClose();
    capture.destroy();
    plugin.onunload();
    await plugin.writes;
    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    const after = new GateElement();
    const reopened = new harness.CapturePanel(restarted, 'immersive');
    reopened.mount(after);
    assert.equal(restarted.access.snapshot().state, 'expired');
    const drafts = after.all().filter(el => el.tag === 'textarea' && el.attributes.has('readonly')).map(el => el.value);
    assert.deepEqual(drafts, ['Unpublished capture', 'Unpublished writing']);
    const readOnly = after.all().find(el => el.tag === 'textarea' && el.attributes.has('readonly'))!;
    let copied = '';
    Object.assign(readOnly.ownerDocument, { defaultView: { navigator: { clipboard: { writeText: async (value: string) => { copied = value; } } } } });
    await after.clickButton('Copy to clipboard');
    assert.equal(copied, drafts[0]);
    await after.clickButton('Save to Inbox');
    await after.clickButton('Save to Inbox');
    const files = app.vault.getMarkdownFiles().filter(file => ['capture', 'draft'].includes(String(app.metadataCache.getFileCache(file).frontmatter?.tangrow_kind)));
    assert.equal(files.length, 3);
    for (const body of [...drafts, 'Earlier capture in flight']) assert.equal(files.filter(file => file.content.includes(body)).length, 1);
    reopened.destroy();
  }));
});

for (const st of ['released', 'revoked'] as const) {
  test(`${st} flushes the composing capture before removing the lease`, async () => {
    await withWindow(async () => {
      const { plugin } = createPlugin();
      plugin.settings.language = 'en';
      const { exp: _exp, ...base } = vector.payload;
      const terminal = signLease({ ...base, st } as Lease, Buffer.from(vector.seedHex, 'hex'));
      let lease = vector.lease;
      const access = plugin.access = new Access({
        storage: () => window.localStorage, now: () => base.iat * 1000, bytes: () => Buffer.from(vector.deviceId, 'hex'),
        coordination: { async initializeDevice(initialize) { initialize(); }, tryActivate: activate => activate() },
        jitter: () => 0, keys: { 'test-1': vector.publicKey }, platform: 'iOS', version: '1',
        request: async () => ({ status: 200, text: JSON.stringify({ lease, devices: [], deviceLimit: 3 }) }),
        later: window.setTimeout, cancel: window.clearTimeout, warn() {}
      });
      access.start();
      if (st === 'released') assert.ok(access.startTrial().ok);
      assert.ok((await access.activate(vector.code)).ok);
      const capture = new harness.CapturePanel(plugin, 'immersive');
      capture.mount(new GateElement());
      const quick = openQuickAdd(plugin, 'note', 'Waiting for input');
      quick.editor.value = 'Quick Add before lease removal';
      capture.editor.dispatchEvent(new Event('compositionstart'));
      capture.editor.value = 'IME before removal';
      let beforeRemoval: string[] = [];
      access.subscribe(event => {
        if (event === st) beforeRemoval = [access.snapshot().state, plugin.loadComposer().capture, ...plugin.loadRecoveryDrafts().map(draft => draft.text)];
      });
      lease = terminal;
      assert.ok((await (st === 'released' ? access.release() : access.renew())).ok);
      assert.deepEqual(beforeRemoval, ['active', 'IME before removal', 'Quick Add before lease removal']);
      assert.equal(capture.editor.readOnly, st === 'revoked');
      assert.equal(quick.editor.readOnly, st === 'revoked');
      assert.equal(access.snapshot().state, st === 'released' ? 'trial' : 'not_started');
      quick.modal.onClose();
      if (st === 'revoked') assert.ok(access.startTrial().ok);
      const activeRoot = new GateElement();
      const active = new harness.CapturePanel(plugin, 'window');
      active.mount(activeRoot);
      await recoverySection(activeRoot, 'Quick Add before lease removal').clickButton('Save to Inbox');
      assert.deepEqual(plugin.loadRecoveryDrafts(), []);
      active.destroy();
      capture.destroy();
      access.dispose();
    });
  });
}

test('unloading protects open Quick Add text while ordinary dismissal still discards it', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    plugin.saveComposer({ capture: 'Separate shared capture' });
    const modes: QuickKind[] = ['capture', 'note', 'project', 'task', 'card'];
    modes.forEach(kind => {
      const { editor } = openQuickAdd(plugin, kind, '');
      editor.value = `  unsaved ${kind}\nsecond line  `;
      editor.dispatchEvent(new Event('input'));
    });
    openQuickAdd(plugin, 'note', 'Explicitly dismissed').modal.onClose();
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
    plugin.onunload();
    await plugin.writes;
    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    const drafts = restarted.loadRecoveryDrafts();
    assert.deepEqual(drafts.map(draft => draft.text), modes.map(kind => `  unsaved ${kind}\nsecond line  `));
    assert.ok(drafts.every(draft => draft.label === 'Quick add' && !draft.saving));
    assert.equal(restarted.loadComposer().capture, 'Separate shared capture');
    assert.deepEqual(app.vault.getMarkdownFiles(), []);
    restarted.onunload();
    await restarted.writes;
  });
});

for (const outcome of ['written', 'startup read fails', 'not written', 'edited after failure'] as const) {
  test(`Quick Add reconciles an ambiguous ordinary note across unload and reload (${outcome})`, async () => {
    await withWindow(async () => {
      const { app, plugin } = createPlugin();
      await plugin.onload();
      assert.ok(plugin.access.startTrial().ok);
      const text = 'Release notes\n\n  Keep the details.  ';
      const quick = openQuickAdd(plugin, 'note', text);
      const create = app.vault.create.bind(app.vault);
      const read = app.vault.read.bind(app.vault);
      app.vault.create = async (path, content) => {
        if (outcome !== 'not written') await create(path, content);
        throw new Error('Write acknowledgement failed');
      };
      app.vault.read = async () => { throw new Error('Vault temporarily unreadable'); };
      await quick.modal.save();
      app.vault.create = create;
      const edited = 'Release notes\n\nNew details.';
      if (outcome === 'edited after failure') {
        const editor = quick.root.querySelector('textarea')!;
        editor.value = edited;
        editor.dispatchEvent(new Event('input'));
      }
      plugin.onunload();
      await plugin.writes;
      const stored = (plugin.savedData as { recoveryDrafts: StoredRecoveryDraft[] }).recoveryDrafts[0]!;
      const original = app.vault.getMarkdownFiles()[0];
      if (original) await app.fileManager.renameFile(original, 'Moved.md');
      if (outcome !== 'startup read fails') app.vault.read = read;
      const restarted = new harness.TangrowPlugin(app);
      restarted.savedData = structuredClone(plugin.savedData);
      await restarted.onload();
      try {
        const drafts = restarted.loadRecoveryDrafts();
        if (outcome === 'written') {
          assert.deepEqual(drafts, []);
        } else {
          const remaining = outcome === 'edited after failure' ? edited : text;
          assert.deepEqual(drafts.map(draft => draft.text), [remaining]);
          if (outcome === 'startup read fails') {
            await assert.rejects(restarted.submitRecoveryDraft(stored.id), /Vault temporarily unreadable/);
            app.vault.read = read;
          }
          await Promise.all([restarted.submitRecoveryDraft(stored.id), restarted.submitRecoveryDraft(stored.id)]);
          if (outcome !== 'startup read fails') {
            const rescue = app.vault.getMarkdownFiles().find(file => file !== original)!;
            assert.equal(app.metadataCache.getFileCache(rescue).frontmatter?.tangrow_kind, 'capture');
            assert.ok(rescue.content.endsWith(`\n${remaining}\n`));
          }
        }
        assert.deepEqual(restarted.loadRecoveryDrafts(), []);
        assert.equal(app.vault.getMarkdownFiles().length, outcome === 'edited after failure' ? 2 : 1);
        if (outcome === 'edited after failure') assert.equal(stored.noteSubmission, undefined);
        else {
          assert.equal(stored.noteSubmission?.path, '00-Inbox/Release notes.md');
          if (original) assert.equal(stored.noteSubmission?.id, app.metadataCache.getFileCache(original).frontmatter?.tangrow_submission_id);
        }
      } finally {
        app.vault.read = read;
        restarted.onunload();
        await restarted.writes;
      }
    });
  });
}

test('legacy recovery receipts still reconcile captures and drafts without receipts remain available', async () => {
  await withWindow(async () => {
    const { app, plugin } = createPlugin();
    const receipt = { id: crypto.randomUUID(), path: 'Existing.md' };
    const draft = { id: crypto.randomUUID(), label: 'Quick add', text: 'Existing capture', submission: receipt };
    const unsaved = { id: crypto.randomUUID(), label: 'Quick add', text: 'Older draft without a receipt' };
    app.vault.seedFile(receipt.path, `---\ntangrow_kind: capture\ntangrow_submission_id: ${receipt.id}\n---\n\nExisting capture`);
    plugin.savedData = { recoveryDrafts: [draft, unsaved] };
    await plugin.onload();
    assert.deepEqual(plugin.loadRecoveryDrafts(), [{ ...unsaved, saving: false }]);
    assert.equal(app.vault.getMarkdownFiles().length, 1);
    plugin.onunload();
    await plugin.writes;
  });
});

for (const outcome of ['saved', 'failed', 'finished'] as const) {
  test(`reloading during a Quick Add task write keeps only unfinished lines (${outcome})`, async () => {
    await withWindow(async () => {
      const { app, plugin } = createPlugin();
      const restarted = new harness.TangrowPlugin(app);
      let dataJson = '{}';
      plugin.saveData = async data => { dataJson = JSON.stringify(data); };
      restarted.loadData = async () => JSON.parse(dataJson);
      await plugin.onload();
      assert.ok(plugin.access.startTrial().ok);
      const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, '# Tasks\n');
      const entered = deferred(), release = deferred();
      const process = app.vault.process.bind(app.vault);
      app.vault.process = async (file, update) => {
        entered.resolve();
        await release.promise;
        if (outcome === 'failed') throw new Error('Write failed');
        return process(file, update);
      };
      const text = outcome === 'finished' ? 'First task' : 'First task\nSecond task';
      const quick = openQuickAdd(plugin, 'task', text);
      const saving = quick.modal.save();
      await entered.promise;
      if (outcome !== 'finished') quick.modal.onClose();
      plugin.onunload();
      const loading = restarted.onload();
      release.resolve();
      await Promise.all([saving, loading]);
      const remaining = outcome === 'failed' ? [text] : outcome === 'saved' ? ['Second task'] : [];
      assert.deepEqual(restarted.loadRecoveryDrafts().map(draft => draft.text), remaining);
      assert.equal(overview.content, outcome === 'failed' ? '# Tasks\n' : '# Tasks\n- [ ] First task\n');
      restarted.onunload();
      await restarted.writes;
    });
  });
}

test('every Quick Add mode preserves its live textarea alongside the shared draft across a locked restart', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const shared = 'Existing shared capture';
    plugin.saveComposer({ capture: shared });
    const modes: QuickKind[] = ['capture', 'note', 'task', 'project', 'card'];
    const dialogs = modes.map(kind => {
      const quick = openQuickAdd(plugin, kind, 'Last committed input');
      const text = `  ${kind}\n\n\u4e2d\u6587 \n  `;
      quick.editor.dispatchEvent(new Event('compositionstart'));
      quick.editor.value = text;
      return { ...quick, text };
    });
    advance(24 * 60);
    // The first close may happen after waking up, before the deadline callback runs.
    dialogs[0]!.modal.onClose();
    timers.flush();
    const expected = dialogs.map(dialog => dialog.text);
    assert.deepEqual(plugin.loadRecoveryDrafts().map(draft => draft.text), expected);
    for (const dialog of dialogs.slice(1)) {
      assert.equal(dialog.editor, dialog.root.querySelector('textarea'));
      assert.equal(dialog.editor.readOnly, true);
      dialog.modal.setKind('capture');
      await dialog.modal.save();
      assert.equal(dialog.editor, dialog.root.querySelector('textarea'));
      recoverySection(dialog.root, dialog.text);
      dialog.modal.onClose();
    }
    assert.equal(plugin.loadComposer().capture, shared);
    assert.deepEqual(captureFiles(app), []);
    plugin.onunload();
    await plugin.writes;
    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    const root = new GateElement();
    const view = new harness.CapturePanel(restarted, 'immersive');
    view.mount(root);
    for (const text of expected) {
      const section = recoverySection(root, text);
      let copied: string | undefined;
      Object.assign(section.querySelector('textarea')!.ownerDocument, { defaultView: { navigator: { clipboard: { writeText: async (value: string) => { copied = value; } } } } });
      await section.clickButton('Copy to clipboard');
      assert.equal(copied, text);
      await section.clickButton('Save to Inbox');
      assert.equal(captureFiles(app).filter(file => file.content.endsWith(text + '\n')).length, 1);
    }
    assert.equal(captureFiles(app).length, modes.length);
    assert.deepEqual(restarted.loadRecoveryDrafts(), []);
    recoverySection(root, shared);
    view.destroy();
  }));
});

for (const latest of ['A new draft', '', 'Original']) {
  test(`expiry preserves the latest shared revision when its editor closed before an older composition ended (${JSON.stringify(latest)})`, async () => {
    await withClock(async advance => withWindow(async timers => {
      const { plugin, app } = createPlugin();
      await plugin.onload();
      assert.ok(plugin.access.startTrial().ok);
      plugin.saveComposer({ capture: 'Original' });
      const old = new harness.CapturePanel(plugin, 'window');
      const other = new harness.CapturePanel(plugin, 'immersive');
      old.mount(new GateElement());
      other.mount(new GateElement());
      old.editor.dispatchEvent(new Event('compositionstart'));
      old.editor.value = 'Original ni';
      old.editor.dispatchEvent(new Event('blur'));
      for (const edit of ['Intermediate revision', latest]) {
        other.editor.value = edit;
        other.editor.dispatchEvent(new Event('input'));
      }
      other.destroy();
      timers.flush();
      await plugin.writes;
      assert.equal((plugin.savedData as { composer: ComposerState }).composer.capture, latest);
      advance(24 * 60);
      plugin.access.refresh();
      old.destroy();
      plugin.onunload();
      await plugin.writes;
      const restarted = new harness.TangrowPlugin(app);
      restarted.savedData = structuredClone(plugin.savedData);
      await restarted.onload();
      assert.equal(restarted.loadComposer().capture, latest);
      assert.deepEqual(restarted.loadRecoveryDrafts().map(draft => draft.text), ['Original ni']);
      restarted.onunload();
      await restarted.writes;
    }));
  });
}

for (const dispatchedInput of [false, true]) test(`two simultaneous capture preedits keep their controls, exports and restart receipts (input dispatched: ${dispatchedInput})`, async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const roots = [new GateElement(), new GateElement()];
    const views = [new harness.CapturePanel(plugin, 'window'), new harness.CapturePanel(plugin, 'immersive')];
    const values = ['  First preedit\n', '\nSecond preedit  '];
    views.forEach((view, index) => {
      view.mount(roots[index]!);
      view.editor.dispatchEvent(new Event('compositionstart'));
      view.editor.value = values[index]!;
      if (dispatchedInput) view.editor.dispatchEvent(new Event('input'));
    });
    assert.equal(plugin.loadComposer().capture, '');
    advance(24 * 60);
    timers.flush();
    for (const [index, view] of views.entries()) {
      assert.equal(view.editor.readOnly, true);
      assert.equal(view.editor.value, values[index]);
      for (const text of values) recoverySection(roots[index]!, text);
      view.destroy();
    }
    plugin.onunload();
    await plugin.writes;
    const next = new harness.TangrowPlugin(app);
    next.savedData = structuredClone(plugin.savedData);
    await next.onload();
    const root = new GateElement();
    const reopened = new harness.CapturePanel(next, 'window');
    reopened.mount(root);
    const recovered = next.loadRecoveryDrafts();
    assert.equal(recovered.length, 1);
    const secondary = recovered[0]!;
    assert.deepEqual(new Set([next.loadComposer().capture, secondary.text]), new Set(values));
    for (const text of values) recoverySection(root, text);
    const save = next.saveData.bind(next);
    next.saveData = async data => {
      if (captureFiles(app).length) throw new Error('Interrupted recovery cleanup');
      await save(data);
    };
    await Promise.all([next.submitRecoveryDraft(secondary.id), next.submitRecoveryDraft(secondary.id)]);
    assert.equal(captureFiles(app).length, 1);
    reopened.destroy();
    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(next.savedData);
    await restarted.onload();
    assert.deepEqual(restarted.loadRecoveryDrafts(), []);
    // The gate exports the protected shared capture as a rescue, which keeps it exactly as typed.
    await restarted.submitCaptureDraft(true);
    assert.equal(captureFiles(app).length, 2);
    for (const text of values) assert.equal(captureFiles(app).filter(file => file.content.endsWith(text + '\n')).length, 1);
  }));
});

for (const closed of ['window', 'sidebar'] as const) test(`closing a ${closed} capture after the deadline but before its timer still rescues every preedit`, async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const roots = [new GateElement(), new GateElement()];
    const views = [new harness.CapturePanel(plugin, closed), new harness.CapturePanel(plugin, 'immersive')];
    const values = ['Closed window preedit', 'Open window preedit'];
    views.forEach((view, index) => {
      view.mount(roots[index]!);
      view.editor.dispatchEvent(new Event('compositionstart'));
      view.editor.value = values[index]!;
    });
    const closingEditor = views[0]!.editor;
    closingEditor.dispatchEvent(Object.assign(new Event('keyup'), { key: 't', isComposing: true }));
    advance(24 * 60);
    // Obsidian can end composition before it reports that the popout has closed.
    if (closed === 'window') closingEditor.dispatchEvent(new Event('compositionend'));
    views[0]!.destroy();
    timers.flush();
    assert.equal(views[1]!.editor.readOnly, true);
    for (const text of values) recoverySection(roots[1]!, text);
    views[1]!.destroy();
    plugin.onunload();
    await plugin.writes;
    const next = new harness.TangrowPlugin(app);
    next.savedData = structuredClone(plugin.savedData);
    await next.onload();
    assert.deepEqual(new Set([next.loadComposer().capture, ...next.loadRecoveryDrafts().map(draft => draft.text)]), new Set(values));
  }));
});

test('closing the sidebar after the deadline but before its timer keeps the writing preedit', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const studio = await mountedStudio(plugin, new GateElement());
    const writing = studio.scratchEditor as unknown as StudioElement;
    writing.dispatchEvent(new Event('compositionstart'));
    writing.value = 'Writing preedit';
    writing.dispatchEvent(Object.assign(new Event('keyup'), { key: 't', isComposing: true }));
    advance(24 * 60);
    writing.dispatchEvent(new Event('compositionend'));
    await studio.onClose();
    timers.flush();
    assert.equal(plugin.loadWritingDraft().text, 'Writing preedit');
  }));
});

async function mountTaskSidebar(plugin: TestPlugin) {
  const root = new GateElement();
  const pane = root.createDiv();
  const sidebar = new harness.TangrowSidebar({}, plugin);
  Object.assign(sidebar, { contentEl: root, renderShell() {}, refresh() {}, registerInterval() {} });
  await sidebar.onOpen();
  const input = (action: string) => {
    const field = pane.all().find(element => element.dataset.tangrowAction === action);
    assert.ok(field, action);
    return field;
  };
  return { root, pane, sidebar, input };
}

test('inline task text from Today, a project and an area stays available after trial expiry and restart', async () => {
  await withClock(async advance => withWindow(async () => {
    const { plugin, app } = createPlugin();
    app.vault.seedFile('20-Project/Launch/Launch.md', '# Launch\n');
    app.vault.seedFile('30-Area/Work/Work.md', '# Work\n');
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const today = await mountTaskSidebar(plugin);
    today.sidebar.renderTaskPreview(today.pane, plugin.snapshot(), [], new Date());
    const todayInput = today.input('task-add');
    todayInput.value = 'Today task';
    todayInput.dispatchEvent(new Event('input'));

    const workbench = await mountTaskSidebar(plugin);
    const projects = workbench.sidebar.projectWorkbench;
    const pane = workbench.pane as unknown as HTMLElement;
    projects.showProject('20-Project/Launch');
    projects.render(pane);
    const projectInput = workbench.input('project-task-add');
    projectInput.value = 'Project task';
    projectInput.dispatchEvent(new Event('input'));
    projects.showArea('30-Area/Work');
    projects.renderAreas(pane);
    const areaInput = workbench.input('area-task-add');
    areaInput.dispatchEvent(new Event('compositionstart'));
    areaInput.value = '  Area task still composing  ';

    advance(24 * 60);
    plugin.access.refresh();
    assert.equal(todayInput.readOnly, true);
    assert.equal(areaInput.readOnly, true);
    areaInput.dispatchEvent(new Event('compositionend'));
    await today.sidebar.onClose();
    await workbench.sidebar.onClose();
    plugin.onunload();
    await plugin.writes;

    const restarted = new harness.TangrowPlugin(app);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    const locked = await mountTaskSidebar(restarted);
    try {
      const saved = restarted.loadRecoveryDrafts().map(({ label, text }) => [label, text]);
      assert.deepEqual(saved, [
        ['New task', 'Today task'], ['New task', 'Project task'], ['New task', '  Area task still composing  ']
      ]);
      await recoverySection(locked.root, '  Area task still composing  ').clickButton('Save to Inbox');
      assert.equal(captureFiles(app).length, 1);
      assert.ok(captureFiles(app)[0]?.content.endsWith('  Area task still composing  \n'));
    } finally {
      await locked.sidebar.onClose();
      restarted.onunload();
      await restarted.writes;
    }
  }));
});

for (const outcome of ['saved', 'failed']) {
  test(`inline task recovery waits for a task save crossing trial expiry (${outcome})`, async () => {
    await withClock(async advance => withWindow(async () => {
      const { plugin, app } = createPlugin();
      plugin.savedData = { settings: { language: 'en' } };
      await plugin.onload();
      assert.ok(plugin.access.startTrial().ok);
      const today = await mountTaskSidebar(plugin);
      today.sidebar.renderTaskPreview(today.pane, plugin.snapshot(), [], new Date());
      const task = today.input('task-add');
      const text = 'A task already being written';
      const entered = deferred();
      const finish = deferred();
      Object.assign(plugin, { addTask: async (title: string) => {
        entered.resolve();
        assert.equal(title, text);
        await finish.promise;
        if (outcome === 'failed') throw new Error('Task write failed');
      } });
      task.value = text;
      task.dispatchEvent(new Event('input'));
      task.parent?.dispatchEvent(new Event('submit'));
      await entered.promise;
      try {
        advance(24 * 60);
        plugin.access.refresh();
        const draft = plugin.loadRecoveryDrafts()[0];
        assert.ok(draft?.saving);
        const section = recoverySection(today.root, text);
        assert.equal(section.all().find(item => item.getAttribute('aria-label') === 'Save to Inbox')?.disabled, true);
        await plugin.submitRecoveryDraft(draft.id);
        assert.deepEqual(captureFiles(app), []);

        finish.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        const remaining = plugin.loadRecoveryDrafts();
        if (outcome === 'saved') assert.deepEqual(remaining, []);
        else {
          assert.equal(remaining[0]?.saving, false);
          assert.equal(remaining[0]?.text, text);
          await recoverySection(today.root, text).clickButton('Save to Inbox');
          assert.equal(captureFiles(app).length, 1);
        }
      } finally {
        finish.resolve();
        await today.sidebar.onClose();
        plugin.onunload();
        await plugin.writes;
      }
    }));
  });
}

for (const outcome of ['saved', 'failed']) {
  test(`reloading during an inline task write after access expires settles recovery (${outcome})`, async () => {
    await withClock(async advance => withWindow(async () => {
      const app = harness.createMockApp();
      // The two plugin instances share the same mock Obsidian data.json.
      let dataJson = JSON.stringify({ settings: { language: 'en' } });
      const instance = () => {
        const plugin = new harness.TangrowPlugin(app);
        plugin.loadData = async () => JSON.parse(dataJson);
        plugin.saveData = async data => { dataJson = JSON.stringify(data); };
        return plugin;
      };
      const plugin = instance();
      const restarted = instance();
      await plugin.onload();
      assert.ok(plugin.access.startTrial().ok);
      const initialMarkdown = '# Tasks\n';
      const overview = app.vault.seedFile(plugin.settings.taskOverviewPath, initialMarkdown);
      const today = await mountTaskSidebar(plugin);
      today.sidebar.renderTaskPreview(today.pane, plugin.snapshot(), [], new Date());
      const task = today.input('task-add');
      const text = 'A task already being written';
      const entered = deferred();
      const finish = deferred();
      const process = app.vault.process.bind(app.vault);
      app.vault.process = async (file, transform) => {
        assert.equal(file, overview);
        entered.resolve();
        await finish.promise;
        if (outcome === 'failed') throw new Error('Task write failed');
        return process(file, transform);
      };
      task.value = text;
      task.dispatchEvent(new Event('input'));
      task.parent?.dispatchEvent(new Event('submit'));
      await entered.promise;
      advance(24 * 60);
      plugin.access.refresh();
      const draft = plugin.loadRecoveryDrafts()[0];
      assert.ok(draft?.saving);
      plugin.onunload();
      const loading = restarted.onload();
      try {
        finish.resolve();
        await loading;
        await plugin.writes;
        const expected = outcome === 'saved' ? [] : [{ id: draft.id, label: 'New task', text, submission: null }];
        const persisted = (JSON.parse(dataJson) as { recoveryDrafts: StoredRecoveryDraft[] }).recoveryDrafts;
        assert.deepEqual(persisted, expected);
        assert.deepEqual(restarted.loadRecoveryDrafts(), expected.map(({ id, label, text }) => ({ id, label, text, saving: false })));
        assert.equal(overview.content, outcome === 'saved' ? `${initialMarkdown}- [ ] ${text}\n` : initialMarkdown);
        assert.deepEqual(app.vault.getMarkdownFiles(), [overview]);
      } finally {
        await today.sidebar.onClose();
        restarted.onunload();
        await restarted.writes;
      }
    }));
  });
}

test('a Quick Add task save that crosses expiry exposes only the unfinished lines after failure', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const ready = deferred(), completeFirst = deferred();
    const committed: string[] = [];
    Object.assign(plugin, { addTask: async (line: string) => {
      if (committed.length) throw new Error('Task write failed');
      ready.resolve();
      await completeFirst.promise;
      committed.push(line);
    } });
    const unfinished = '  Finish later  ';
    const text = `Already saving\n${unfinished}`;
    const quick = openQuickAdd(plugin, 'task', text);
    const saving = quick.modal.save();
    await ready.promise;
    advance(24 * 60);
    timers.flush();
    const draft = plugin.loadRecoveryDrafts()[0]!;
    assert.equal(draft.saving, true);
    assert.equal(draft.text, text);
    await plugin.submitRecoveryDraft(draft.id);
    assert.deepEqual(captureFiles(app), []);
    completeFirst.resolve();
    await saving;
    assert.deepEqual(committed, ['Already saving']);
    assert.equal(quick.root.querySelector('textarea'), quick.editor);
    const remaining = plugin.loadRecoveryDrafts()[0]!;
    assert.equal(remaining.saving, false);
    assert.equal(remaining.text, unfinished);
    assert.deepEqual((plugin.savedData as { recoveryDrafts: RecoveryDraft[] }).recoveryDrafts.map(draft => draft.text), [unfinished]);
    await recoverySection(quick.root, unfinished).clickButton('Save to Inbox');
    assert.equal(captureFiles(app).length, 1);
    assert.ok(captureFiles(app)[0]!.content.endsWith(unfinished + '\n'));
    quick.modal.onClose();
  }));
});

test('a rescued Quick Add draft can be discarded after confirmation without creating a note', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin, app } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const quick = openQuickAdd(plugin, 'capture', 'Not worth keeping');
    advance(24 * 60);
    timers.flush();
    assert.deepEqual(plugin.loadRecoveryDrafts().map(draft => draft.text), ['Not worth keeping']);
    quick.modal.onClose();
    const root = new GateElement();
    const panel = new harness.CapturePanel(plugin, 'immersive');
    panel.mount(root);
    const section = recoverySection(root, 'Not worth keeping');
    await section.clickButton('Discard');
    // The first click only asks for confirmation.
    assert.equal(plugin.loadRecoveryDrafts().length, 1);
    await section.clickButton('Confirm discard');
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
    timers.flush();
    await plugin.writes;
    assert.deepEqual((plugin.savedData as { recoveryDrafts: RecoveryDraft[] }).recoveryDrafts, []);
    assert.deepEqual(captureFiles(app), []);
    panel.destroy();
  }));
});

test('a late Quick Add suggestion cannot replace a protected IME buffer', async () => {
  await withClock(async advance => withWindow(async timers => {
    const { plugin } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const finish = deferred();
    let signal: AbortSignal | undefined;
    Object.assign(plugin, { suggestCapture: async (_text: string, pending: AbortSignal) => {
      signal = pending;
      await finish.promise;
      return { kind: 'note', title: 'Late suggestion' };
    } });
    const quick = openQuickAdd(plugin, 'capture', 'Before suggestion');
    const suggesting = quick.modal.suggest();
    quick.editor.value = 'Still composing';
    advance(24 * 60);
    timers.flush();
    assert.ok(signal?.aborted);
    finish.resolve();
    await suggesting;
    assert.equal(quick.root.querySelector('textarea'), quick.editor);
    assert.equal(quick.editor.readOnly, true);
    recoverySection(quick.root, 'Still composing');
    quick.modal.onClose();
  }));
});

for (const timerFired of [false, true]) test(`a normal Quick Add save at expiry does not leave an already saved recovery draft (timer fired: ${timerFired})`, async () => {
  await withClock(async advance => withWindow(async timers => {
    const { app, plugin } = createPlugin();
    plugin.savedData = { settings: { language: 'en' } };
    await plugin.onload();
    assert.ok(plugin.access.startTrial().ok);
    const ready = deferred(), finish = deferred();
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content) => {
      ready.resolve();
      await finish.promise;
      return create(path, content);
    };
    const quick = openQuickAdd(plugin, 'capture', 'Saved while waiting for the deadline timer');
    const saving = quick.modal.save();
    await ready.promise;
    advance(24 * 60);
    if (timerFired) {
      timers.flush();
      await plugin.writes;
      assert.equal(plugin.loadRecoveryDrafts().length, 1);
    }
    finish.resolve();
    await saving;
    assert.equal(captureFiles(app).length, 1);
    assert.equal(quick.editor.readOnly, true);
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
    assert.deepEqual((plugin.savedData as { recoveryDrafts: RecoveryDraft[] }).recoveryDrafts, []);
    quick.modal.onClose();
  }));
});

function mountFocusView(plugin: TestPlugin) {
  const view = new harness.TangrowSidebar({}, plugin);
  const pane = new GateElement();
  Object.assign(view, { pane });
  view.mountFocus();
  const refresh = () => view.refreshSection(plugin.snapshot());
  const button = (label: string) => {
    const control = pane.all().find((element) => element.tag === 'button' && element.getAttribute('aria-label') === label);
    assert.ok(control, label);
    return control;
  };
  refresh();
  return { pane, refresh, button };
}

test('focus uses a single preset row and follows the configured duration until the user chooses another preset', async () => {
  const { plugin } = createPlugin();
  plugin.settings.language = 'en';
  plugin.settings.focusMinutes = 32;
  const { pane, refresh, button } = mountFocusView(plugin);
  const row = pane.all().find((element) => element.getAttribute('aria-label') === 'Session length');
  assert.ok(row);
  assert.deepEqual(row.all().filter((element) => element.tag === 'button').map((element) => element.getAttribute('aria-label')),
    ['15 minutes', '25 minutes', 'Default duration: 32 minutes', '45 minutes', 'Custom']);
  assert.equal(button('Default duration: 32 minutes').getAttribute('aria-pressed'), 'true');
  assert.equal(button('Start 32 min').lastElementChild?.textContent, 'Start 32 min');
  assert.equal(pane.querySelector('input'), undefined);

  plugin.settings.focusMinutes = 45;
  refresh();
  assert.equal(button('Default duration: 45 minutes').getAttribute('aria-pressed'), 'true');
  assert.equal(pane.all().filter((element) => element.getAttribute('aria-label') === '45 minutes').length, 0);
  await pane.clickButton('15 minutes');
  plugin.settings.focusMinutes = 55;
  refresh();
  assert.equal(button('15 minutes').getAttribute('aria-pressed'), 'true');
  assert.equal(button('Default duration: 55 minutes').getAttribute('aria-pressed'), 'false');
  assert.equal(button('Start 15 min').lastElementChild?.textContent, 'Start 15 min');
});

test('custom focus stays in the same row, rejects invalid values, and supports keyboard cancel and start', async () => {
  const { plugin } = createPlugin();
  plugin.settings.language = 'en';
  const { pane, refresh, button } = mountFocusView(plugin);
  const customSlot = button('Custom').parent;
  await pane.clickButton('Custom');
  const input = pane.querySelector('input');
  assert.ok(input);
  assert.equal(input.parent, customSlot);
  assert.equal(input.focused, true);
  const key = (name: string) => Object.assign(new Event('keydown', { cancelable: true }), { key: name });
  for (const value of ['', '0', '12.5', '241']) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(button('Begin focus').disabled, true);
    input.dispatchEvent(key('Enter'));
    assert.equal(plugin.focus, null);
  }
  input.dispatchEvent(key('Escape'));
  assert.equal(button('Custom').focused, true);
  assert.equal(button('Default duration: 25 minutes').getAttribute('aria-pressed'), 'true');
  await pane.clickButton('Custom');
  const valid = pane.querySelector('input');
  assert.ok(valid);
  valid.value = '37';
  valid.dispatchEvent(new Event('input'));
  assert.equal(valid.getAttribute('aria-invalid'), 'false');
  assert.equal(button('Start 37 min').disabled, false);
  valid.dispatchEvent(key('Enter'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(plugin.focus?.durationMs, 37 * 60_000);

  refresh();
  assert.equal(pane.querySelector('input'), undefined);
  assert.deepEqual(pane.all().filter((element) => element.classes.includes('mod-cta')).map((element) => element.getAttribute('aria-label')), ['Finish & record']);
  await pane.clickButton('Pause');
  refresh();
  assert.equal(plugin.focus?.endsAt, null);
  assert.ok(button('Resume'));
  await pane.clickButton('Resume');
  assert.notEqual(plugin.focus?.endsAt, null);
  refresh();
  await pane.clickButton('Discard session');
  assert.equal(plugin.focus, null);
});

function externalCapturePlugin(): { plugin: TestPlugin; app: MockApp; opened: number[] } {
  const { plugin, app } = createPlugin();
  plugin.settings.language = 'en';
  plugin.settings.externalCapture = true;
  const opened: number[] = [];
  Object.assign(plugin, { openSidebar: async () => { opened.push(1); } });
  return { plugin, app, opened };
}

function withoutSubmissionDetails(content: string): string {
  return content.replace(/tangrow_submission_id: \S+/, 'tangrow_submission_id: <id>').replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:?\d{2}:?\d{2}[^\n]*/g, '<time>');
}

test('an external capture writes the same note as a sidebar capture, plus an http(s) source', async () => {
  await withWindow(async () => {
    const { plugin, app } = externalCapturePlugin();
    const text = '外部速记 🌱\nSecond line';
    plugin.saveComposer({ capture: `  ${text}  ` });
    await plugin.submitCaptureDraft();
    const [sidebar] = captureFiles(app);
    await plugin.captureFromUri({ action: 'tangrow-capture', text: `  ${text}  `, folder: '90-Archive', title: 'Ignored' });
    const external = captureFiles(app).find(file => file !== sidebar)!;
    assert.ok(external.path.startsWith(`${plugin.settings.inboxFolder}/`));
    assert.equal(withoutSubmissionDetails(external.content), withoutSubmissionDetails(sidebar!.content));
    assert.equal(harness.notices.at(-1), 'Capture saved.');
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
    await plugin.captureFromUri({ text: 'From the web', source: 'https://example.com/page' });
    const sourced = captureFiles(app).find(file => file.content.includes('From the web'))!;
    assert.match(sourced.content, /^---\ntangrow_kind: "capture"\ncreated: .+\nsource: "https:\/\/example\.com\/page"\ntangrow_submission_id: /);
    await plugin.captureFromUri({ text: 'Bad source', source: 'javascript:alert(1)' });
    const unsourced = captureFiles(app).find(file => file.content.includes('Bad source'))!;
    assert.doesNotMatch(unsourced.content, /source:/);
    assert.ok(harness.notices.includes('The source was not an http or https address and was ignored.'));
    assert.equal(captureFiles(app).length, 4);
  });
});

test('only a newly saved external capture with open=true reveals the pending timeline in the existing sidebar', async () => {
  await withWindow(async () => {
    const { plugin, app } = externalCapturePlugin();
    const view = new harness.TangrowSidebar({}, plugin);
    let resets = 0;
    Object.assign(view, { section: 'captures', isMounted: true, capturePanel: { showPending: () => { resets++; } } });
    Object.assign(app.workspace, { ensureSideLeaf: async () => ({ view }) });
    await plugin.captureFromUri({ text: 'Quiet' });
    assert.equal(resets, 0);
    await plugin.captureFromUri({ text: 'Rain', id: 'rain-1', open: 'true' });
    assert.equal(resets, 1);
    await plugin.captureFromUri({ text: 'Rain', id: 'rain-1', open: 'true' });
    assert.equal(resets, 1);
    assert.equal(captureFiles(app).length, 2);
  });
});

test('external capture rejects empty, oversized, disabled, repeated and too-frequent requests without writing', async () => {
  await withWindow(async () => {
    const { plugin, app } = externalCapturePlugin();
    // A restart prunes remembered ids against the real clock, so the test runs at the current time, not a fixed date.
    const now = Date.now();
    plugin.settings.externalCapture = false;
    await plugin.captureFromUri({ text: 'Off by default' }, now);
    assert.match(harness.notices.at(-1)!, /^External capture is off\./);
    plugin.settings.externalCapture = true;
    await plugin.captureFromUri({ text: '   ' }, now + 1);
    assert.equal(harness.notices.at(-1), 'The external capture was empty, so nothing was saved.');
    await plugin.captureFromUri({ text: 'x'.repeat(20_001) }, now + 2);
    assert.equal(harness.notices.at(-1), 'The external capture is longer than 20,000 characters, so nothing was saved.');
    assert.deepEqual(captureFiles(app), []);
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
    await plugin.captureFromUri({ text: 'Once', id: 'shortcut-1' }, now + 3);
    await plugin.captureFromUri({ text: 'Once', id: 'shortcut-1' }, now + 4);
    assert.equal(harness.notices.at(-1), 'This capture was already recorded.');
    assert.equal(captureFiles(app).length, 1);
    const saved = plugin.savedData as { captureUriIds: unknown };
    assert.deepEqual(saved.captureUriIds, [{ id: 'shortcut-1', at: now + 3 }]);
    assert.doesNotMatch(JSON.stringify(saved.captureUriIds), /Once/);
    // The ID survives a restart for 7 days.
    const { plugin: restarted } = externalCapturePlugin();
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    restarted.settings.externalCapture = true;
    Object.assign(restarted, { access: { canUse: () => true, refresh() {}, dispose() {}, subscribe: () => () => {}, snapshot: () => ({ state: 'active' }) } });
    await restarted.captureFromUri({ text: 'Once', id: 'shortcut-1' }, now + 5);
    assert.equal(harness.notices.at(-1), 'This capture was already recorded.');
    restarted.onunload();
    // Five requests are already counted in this minute; five more fill it, then one warning and silent drops.
    for (let index = 0; index < 5; index++) await plugin.captureFromUri({ text: `Burst ${index}` }, now + 10 + index);
    const notices = harness.notices.length;
    await plugin.captureFromUri({ text: 'Dropped' }, now + 20);
    await plugin.captureFromUri({ text: 'Dropped too' }, now + 21);
    assert.deepEqual(harness.notices.slice(notices), ['Too many external captures in a minute. Later requests were ignored.']);
    assert.equal(captureFiles(app).length, 6);
    await plugin.captureFromUri({ text: 'Next minute' }, now + 60_001);
    assert.equal(captureFiles(app).length, 7);
  });
});

test('a restricted external capture keeps the text as a draft and opens the gate without writing', async () => {
  await withWindow(async () => {
    const { plugin, app, opened } = externalCapturePlugin();
    let refreshed = 0;
    Object.assign(plugin.access, { canUse: () => false, refresh: () => { refreshed++; } });
    await plugin.captureFromUri({ text: 'Locked thought', source: 'https://example.com/', id: 'locked-1' });
    assert.deepEqual(captureFiles(app), []);
    assert.deepEqual(app.vault.createdPaths, []);
    assert.equal(refreshed, 1);
    assert.deepEqual(opened, [1]);
    assert.equal(harness.notices.at(-1), 'Activate Tangrow to use this feature. The external capture was kept as an unsaved draft.');
    assert.deepEqual(plugin.loadRecoveryDrafts().map(({ label, text, saving }) => ({ label, text, saving })), [{ label: 'External capture', text: 'Locked thought', saving: false }]);
    const stored = (plugin.savedData as { recoveryDrafts: StoredRecoveryDraft[] }).recoveryDrafts;
    assert.deepEqual(stored.map(({ label, text, source }) => ({ label, text, source })), [{ label: 'External capture', text: 'Locked thought', source: 'https://example.com/' }]);
    // The gate page's "Save to Inbox" writes it later with its source.
    await plugin.submitRecoveryDraft(stored[0]!.id);
    const [note] = captureFiles(app);
    assert.match(note!.content, /\nsource: "https:\/\/example\.com\/"\n/);
    assert.ok(note!.content.endsWith('\n\nLocked thought\n'));
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
  });
});

test('a failed external capture write keeps the text as a retryable draft', async () => {
  await withWindow(async () => {
    const { plugin, app } = externalCapturePlugin();
    app.vault.failCreates = 1;
    await plugin.captureFromUri({ text: 'Do not lose me', source: 'https://example.com/a' });
    assert.deepEqual(captureFiles(app), []);
    assert.match(harness.notices.at(-1)!, /The external capture was kept as an unsaved draft on the captures page\.$/);
    const [draft] = plugin.loadRecoveryDrafts();
    assert.deepEqual({ label: draft!.label, text: draft!.text, saving: draft!.saving }, { label: 'External capture', text: 'Do not lose me', saving: false });
    await plugin.submitRecoveryDraft(draft!.id);
    const [note] = captureFiles(app);
    assert.match(note!.content, /\nsource: "https:\/\/example\.com\/a"\n/);
    assert.deepEqual(plugin.loadRecoveryDrafts(), []);
  });
});

test('an external capture interrupted after its receipt is recovered on restart without a duplicate', async () => {
  await withWindow(async () => {
    const { plugin, app } = externalCapturePlugin();
    await plugin.captureFromUri({ text: 'Written before the crash' });
    const [note] = captureFiles(app);
    // Simulate a crash after the note was written but before the draft was cleared.
    const saved = structuredClone(plugin.savedData) as { recoveryDrafts: StoredRecoveryDraft[] };
    const id = /tangrow_submission_id: "?([^"\s]+)/.exec(note!.content)![1]!;
    saved.recoveryDrafts = [{ id: crypto.randomUUID(), label: 'External capture', text: 'Written before the crash', submission: { id, path: note!.path } }];
    const restarted = new harness.TangrowPlugin(app) as unknown as TestPlugin;
    restarted.savedData = saved;
    await restarted.onload();
    Object.assign(restarted.access, { dispose() {} });
    assert.deepEqual(restarted.loadRecoveryDrafts(), []);
    assert.equal(captureFiles(app).length, 1);
    restarted.onunload();
  });
});

test('a saved flomo token can always be removed, but a new one needs access', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  assert.equal(plugin.hasFlomoToken(), true);
  Object.assign(plugin.access, { canUse: () => false });
  await assert.rejects(plugin.setFlomoToken('another-test-token'), /Activate Tangrow/);
  await plugin.setFlomoToken('');
  assert.equal(plugin.hasFlomoToken(), false);
  assert.equal((plugin.savedData as { settings: Settings }).settings.flomoToken, '');
});

test('moving the flomo start day earlier rescans from it, and a failed save keeps the old cursor', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  await plugin.updateFlomoSettings({ flomoStartDate: '2026-12-01' });
  const internal = plugin as unknown as { flomo: { cursor: string | null } };
  internal.flomo = { ...internal.flomo, cursor: '2026-12-14' };
  await plugin.updateFlomoSettings({ flomoStartDate: '2026-12-05' });
  assert.equal(internal.flomo.cursor, '2026-12-14', 'a later start day keeps the cursor');
  plugin.saveFailures = 1;
  await assert.rejects(plugin.updateFlomoSettings({ flomoStartDate: '2026-01-01' }), /Simulated settings write failure/);
  assert.equal(internal.flomo.cursor, '2026-12-14');
  assert.equal(plugin.settings.flomoStartDate, '2026-12-05');
  await plugin.updateFlomoSettings({ flomoStartDate: '2026-01-01' });
  assert.equal(internal.flomo.cursor, null);
  assert.equal((plugin.savedData as { flomo: { cursor: string | null } }).flomo.cursor, null);
});

test('a flomo sync still running when the plugin unloads writes nothing more', async () => {
  const { app, plugin } = createPlugin();
  const host = (plugin as unknown as { flomoHost(): import('../src/flomo').FlomoSyncHost }).flomoHost();
  // What onunload() does to a running sync: the instance is no longer alive.
  Object.assign(plugin, { alive: false });
  const memo = { id: 'late', url: null, content: 'late', truncated: false, createdAt: '2026-12-10T10:00:00+08:00', updatedAt: '2026-12-10T10:00:00+08:00', files: [] };
  await assert.rejects(host.create(memo, 'late'), /turned off while syncing from flomo/);
  await assert.rejects(host.save({ cursor: null, synced: {}, retired: {}, token: null, previous: {}, retry: {}, retryDays: {}, last: null }), /turned off while syncing from flomo/);
  assert.deepEqual(app.vault.createdPaths, []);
});

test('the flomo start day cannot change while a sync runs, so its save cannot undo the rescan', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  await plugin.updateFlomoSettings({ flomoStartDate: '2026-12-01' });
  Object.assign(plugin, { flomoRun: new Promise(() => {}) });
  await assert.rejects(plugin.updateFlomoSettings({ flomoStartDate: '2026-01-01' }), /Wait for the flomo sync to finish/);
  assert.equal(plugin.settings.flomoStartDate, '2026-12-01');
  await plugin.updateFlomoSettings({ flomoAutoSync: false });
  assert.equal(plugin.settings.flomoAutoSync, false, 'other flomo settings still change');
});

test('a flomo capture reports exactly the text it wrote after the frontmatter', async () => {
  const { app, plugin } = createPlugin();
  const host = (plugin as unknown as { flomoHost(): import('../src/flomo').FlomoSyncHost }).flomoHost();
  const memo = { id: 'm1', url: null, content: 'memo text', truncated: false, createdAt: '2026-12-10T10:00:00+08:00', updatedAt: '2026-12-10T10:00:00+08:00', files: [] };
  const { path, tail } = await host.create(memo, 'memo text #tag');
  const { splitFrontmatter } = await import('../src/flomo');
  assert.equal(splitFrontmatter(await app.vault.read(app.vault.getAbstractFileByPath(path) as never)).tail, tail);
});

test('a flomo sync stops writing once access ends, even mid-run', async () => {
  const { app, plugin } = createPlugin();
  const host = (plugin as unknown as { flomoHost(): import('../src/flomo').FlomoSyncHost }).flomoHost();
  Object.assign(plugin.access, { canUse: () => false });
  const memo = { id: 'late', url: null, content: 'late', truncated: false, createdAt: '2026-12-10T10:00:00+08:00', updatedAt: '2026-12-10T10:00:00+08:00', files: [] };
  await assert.rejects(host.create(memo, 'late'), /Activate Tangrow/);
  await assert.rejects(host.download(memo, { type: 'image', url: 'https://static.flomoapp.com/x.jpg' }, 1), /Activate Tangrow/);
  assert.deepEqual(app.vault.createdPaths, []);
});

test('a flomo token whose settings save fails is taken back out of secret storage', async () => {
  const { app, plugin } = createPlugin();
  const secrets = new Map<string, string>();
  (app as unknown as { secretStorage: unknown }).secretStorage = { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => { secrets.set(id, value); } };
  plugin.saveFailures = 1;
  await assert.rejects(plugin.setFlomoToken('flomo-test-token'), /Simulated settings write failure/);
  assert.equal(plugin.hasFlomoToken(), false);
  assert.equal(plugin.settings.flomoStartDate, '');
  await plugin.setFlomoToken('flomo-test-token');
  assert.equal(plugin.hasFlomoToken(), true);
});

test('a flomo token is kept per vault, so another vault on the device never syncs with it', async () => {
  const secrets = new Map<string, string>();
  const storage = { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => { secrets.set(id, value); } };
  const first = createPlugin();
  Object.assign(first.app, { secretStorage: storage, appId: 'vault-one' });
  await first.plugin.setFlomoToken('flomo-test-token');
  const second = createPlugin();
  Object.assign(second.app, { secretStorage: storage, appId: 'vault-two' });
  assert.equal(second.plugin.hasFlomoToken(), false);
  await second.plugin.setFlomoToken('');
  assert.equal(first.plugin.hasFlomoToken(), true, 'removing in one vault leaves the other');
});

test('a different flomo token rescans from the start day and drops the old retries and result', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  const internal = plugin as unknown as { flomo: import('../src/flomo').FlomoState };
  internal.flomo = { ...internal.flomo, cursor: '2026-12-14', retry: { m1: 1 }, retryDays: { m1: '2026-12-01' } };
  await plugin.setFlomoToken('flomo-test-token');
  assert.equal(internal.flomo.cursor, '2026-12-14', 'the same token keeps the state');
  await plugin.setFlomoToken('');
  await plugin.setFlomoToken('flomo-test-token');
  assert.equal(internal.flomo.cursor, '2026-12-14', 'nor does entering it again after removing it, as on another device');
  internal.flomo = { ...internal.flomo, synced: { m2: '0'.repeat(32) } };
  await plugin.setFlomoToken('another-test-token');
  assert.equal(internal.flomo.cursor, null);
  assert.deepEqual(internal.flomo.retry, {});
  assert.deepEqual(internal.flomo.synced, {});
  assert.equal(internal.flomo.retired.m2, '0'.repeat(32), 'memos of the old token are kept apart, not forgotten');
  assert.equal((plugin.savedData as { flomo: { cursor: string | null } }).flomo.cursor, null);
});

test('a flomo sync waits for the note index and never shares another run\'s failure', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  const sync = (plugin as unknown as { syncFlomo(mode: 'incremental', manual?: boolean): Promise<unknown> }).syncFlomo.bind(plugin);
  Object.assign(plugin, { externalLinksReady: false });
  await assert.rejects(sync('incremental'), /still indexing notes/);
  assert.equal(await sync('incremental', false), null);
  Object.assign(plugin, { externalLinksReady: true, flomoRun: Promise.reject(new Error('busy run failed')) });
  (plugin as unknown as { flomoRun: Promise<unknown> }).flomoRun.catch(() => {});
  assert.equal(await sync('incremental', false), null);
});

test('a flomo token can be removed while a sync runs, but not replaced', async () => {
  const { plugin } = createPlugin();
  await plugin.setFlomoToken('flomo-test-token');
  Object.assign(plugin, { flomoRun: new Promise(() => {}) });
  await assert.rejects(plugin.setFlomoToken('another-test-token'), /already running/);
  await plugin.setFlomoToken('');
  assert.equal(plugin.hasFlomoToken(), false);
});

test('a vault that saved and removed its own flomo token never takes the shared one left from before', async () => {
  const secrets = new Map<string, string>([['tangrow-flomo-token', 'legacy-test-token']]);
  const storage = { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => { secrets.set(id, value); } };
  const fresh = createPlugin();
  Object.assign(fresh.app, { secretStorage: storage, appId: 'vault-fresh' });
  await fresh.plugin.setFlomoToken('flomo-test-token');
  await fresh.plugin.setFlomoToken('');
  assert.equal(fresh.plugin.hasFlomoToken(), false, 'removing leaves the vault without a token');
  assert.equal(secrets.get('tangrow-flomo-token'), 'legacy-test-token', 'the shared token stays for the vault it belongs to');
});

test('a flomo token saved under the shared id moves to this vault, and a token another device switched to stops this one', async () => {
  const { app, plugin } = createPlugin();
  const secrets = new Map<string, string>([['tangrow-flomo-token', 'flomo-test-token']]);
  Object.assign(app, { appId: 'vault-one', secretStorage: { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => { secrets.set(id, value); } } });
  assert.equal(plugin.hasFlomoToken(), false, 'a vault that never set up flomo does not take it');
  Object.assign(plugin, { settings: { ...plugin.settings, flomoStartDate: '2026-12-01' } });
  assert.equal(plugin.hasFlomoToken(), true);
  assert.equal(secrets.get('tangrow-flomo-token'), '');
  const internal = plugin as unknown as { flomo: import('../src/flomo').FlomoState };
  internal.flomo = { ...internal.flomo, token: 'ffffffff' };
  Object.assign(plugin, { externalLinksReady: true });
  const sync = (plugin as unknown as { syncFlomo(mode: 'incremental', manual?: boolean): Promise<unknown> }).syncFlomo.bind(plugin);
  await assert.rejects(sync('incremental'), /another token/);
  assert.equal(await sync('incremental', false), null);
});

for (const surface of ['sidebar', 'window'] as const) {
  test(`a shortcut save closes tag options so they cannot change the next draft (${surface}, #131)`, async () => {
    await withWindow(async () => {
      const { app, plugin } = createPlugin();
      const tag = { name: 'life/travel', segment: 'travel', count: 1, children: [] };
      const tree = [{ name: 'life', segment: 'life', count: 1, children: [tag] }];
      Object.assign(plugin, { tagTree: (scope: string) => scope === 'all' ? tree : [] });
      const panel = new harness.CapturePanel(plugin, surface);
      const root = new GateElement();
      panel.mount(root);
      try {
        const editor = panel.editor as GateElement;
        Object.assign(editor, { parentElement: editor.parent });
        Object.assign(editor.ownerDocument, { activeElement: editor });
        editor.value = 'Weekend #life/';
        editor.setSelectionRange(editor.value.length, editor.value.length);
        editor.dispatchEvent(new Event('input'));
        const menu = () => root.all().find(el => el.classes.includes('tangrow-tag-suggest'));
        const option = menu()?.children[0];
        assert.ok(option);
        const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', metaKey: true });
        Object.defineProperty(key, 'target', { value: editor });
        window.dispatchEvent(key);
        assert.ok(key.defaultPrevented);
        await new Promise<void>(resolve => setImmediate(resolve));
        await plugin.writes;
        assert.equal(captureFiles(app).length, 1);
        assert.equal(editor.value, '');
        assert.equal(plugin.loadComposer().capture, '');
        assert.equal(menu(), undefined, 'the save closes the list');
        option.dispatchEvent(new Event('mousedown', { cancelable: true }));
        assert.equal(plugin.loadComposer().capture, '', 'an old option must not change the next draft');
        assert.equal(editor.value, '');
      } finally { panel.destroy(); }
    });
  });
}

for (const surface of ['sidebar', 'window'] as const) {
  test(`tag options wait for an ended composition to be kept or cancelled (${surface}, #135)`, async t => {
    t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
    await withWindow(async timers => {
      const { plugin } = createPlugin();
      const photos = { name: 'life/photos', segment: 'photos', count: 1, children: [] };
      const travel = { name: 'life/travel', segment: 'travel', count: 1, children: [] };
      const tree = [{ name: 'life', segment: 'life', count: 2, children: [photos, travel] }];
      Object.assign(plugin, { tagTree: (scope: string) => scope === 'all' ? tree : [] });
      const panel = new harness.CapturePanel(plugin, surface);
      const root = new GateElement();
      panel.mount(root);
      try {
        const editor = panel.editor as GateElement;
        Object.assign(editor, { parentElement: editor.parent });
        Object.assign(editor.ownerDocument, { activeElement: editor });
        const menu = () => root.all().find(el => el.classes.includes('tangrow-tag-suggest'));
        const key = (fields: Record<string, unknown>) => {
          const event = Object.assign(new Event('keydown', { cancelable: true }), { isComposing: false, keyCode: 0, ...fields });
          editor.dispatchEvent(event);
          return event;
        };
        const compose = () => {
          editor.value = 'Weekend #life/';
          editor.setSelectionRange(editor.value.length, editor.value.length);
          editor.dispatchEvent(new Event('input'));
          editor.dispatchEvent(new Event('compositionstart'));
          editor.value = 'Weekend #life/p';
          editor.setSelectionRange(editor.value.length, editor.value.length);
          editor.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
        };

        // Escape cancels the pinyin; an Enter that arrives before the cancel settles keeps its ordinary meaning.
        compose();
        key({ key: 'Escape', code: 'Escape', isComposing: true, keyCode: 229 });
        editor.dispatchEvent(new Event('compositionend'));
        await Promise.resolve();
        assert.equal(menu(), undefined, 'no list while the composition may still revert');
        for (const name of ['Enter', 'Tab']) {
          assert.equal(key({ key: name }).defaultPrevented, false, `${name} is not taken by a tag option`);
        }
        timers.flush();
        assert.equal(editor.value, 'Weekend #life/');
        assert.equal(plugin.loadComposer().capture, 'Weekend #life/');
        assert.equal(menu(), undefined);

        // Kept text completes a tag as soon as the composition settles.
        compose();
        editor.dispatchEvent(new Event('compositionend'));
        await Promise.resolve();
        assert.equal(menu(), undefined);
        timers.flush();
        assert.equal(plugin.loadComposer().capture, 'Weekend #life/p');
        assert.equal(menu()?.children.length, 1, 'options for the kept text');
        assert.ok(key({ key: 'Enter' }).defaultPrevented);
        assert.equal(editor.value, 'Weekend #life/photos ');
        assert.equal(plugin.loadComposer().capture, 'Weekend #life/photos ');
      } finally { panel.destroy(); }
    });
  });
}

for (const surface of ['sidebar', 'window'] as const) {
  test(`a cancelled composition closes tag options built from its text (${surface}, #135)`, async t => {
    t.mock.method(harness.compositionTiming, 'later', nativeCompositionTiming);
    await withWindow(async timers => {
      const { plugin } = createPlugin();
      const photos = { name: 'life/photos', segment: 'photos', count: 1, children: [] };
      const travel = { name: 'life/travel', segment: 'travel', count: 1, children: [] };
      const tree = [{ name: 'life', segment: 'life', count: 2, children: [photos, travel] }];
      Object.assign(plugin, { tagTree: (scope: string) => scope === 'all' ? tree : [] });
      const panel = new harness.CapturePanel(plugin, surface);
      const root = new GateElement();
      panel.mount(root);
      try {
        const editor = panel.editor as GateElement;
        Object.assign(editor, { parentElement: editor.parent });
        Object.assign(editor.ownerDocument, { activeElement: editor });
        editor.value = 'Weekend #life/';
        editor.setSelectionRange(editor.value.length, editor.value.length);
        editor.dispatchEvent(new Event('input'));
        const menu = () => root.all().find(el => el.classes.includes('tangrow-tag-suggest'));
        editor.dispatchEvent(new Event('compositionstart'));
        editor.value = 'Weekend #life/p';
        editor.setSelectionRange(editor.value.length, editor.value.length);
        editor.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
        // Focus leaves and comes back quickly. A click before the cancel settles must not list options for the preedit.
        Object.assign(editor.ownerDocument, { activeElement: null });
        editor.dispatchEvent(new Event('blur'));
        editor.dispatchEvent(new Event('compositionend'));
        await Promise.resolve();
        Object.assign(editor.ownerDocument, { activeElement: editor });
        editor.dispatchEvent(new Event('focus'));
        editor.dispatchEvent(new Event('click'));
        assert.equal(menu(), undefined, 'no options for the preedit');
        timers.flush();
        assert.equal(editor.value, 'Weekend #life/');
        assert.equal(plugin.loadComposer().capture, 'Weekend #life/');
        assert.equal(menu(), undefined, 'options for the cancelled text are gone');
      } finally { panel.destroy(); }
    });
  });
}
