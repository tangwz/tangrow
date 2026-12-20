import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { CaptureSuggestion, QuickKind } from '../src/ai';
import { AiModelError } from '../src/ai-client';
import type { CardSource, Settings } from '../src/types';
import type { MockApp, TFile, createMockApp as AppFactory } from './obsidian-mock';

class Element extends EventTarget {
  children: Element[] = [];
  textContent = '';
  value = '';
  checked = false;
  disabled = false;
  classes = new Set<string>();
  attributes = new Map<string, string>();
  constructor(readonly tag = 'div') { super(); }
  createEl(tag: string, options: { text?: string; value?: string; cls?: string; attr?: Record<string, string> } = {}): Element {
    const child = new Element(tag);
    child.textContent = options.text ?? '';
    child.value = options.value ?? '';
    child.classes = new Set(options.cls?.split(' ') ?? []);
    child.attributes = new Map(Object.entries(options.attr ?? {}));
    this.children.push(child);
    return child;
  }
  createDiv(options = {}): Element { return this.createEl('div', options); }
  createSpan(options = {}): Element { return this.createEl('span', options); }
  addClass(...names: string[]): void { names.forEach((name) => this.classes.add(name)); }
  empty(): void { this.children = []; }
  focus(): void {}
  setSelectionRange(): void {}
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  getAttribute(key: string): string | null { return this.attributes.get(key) ?? null; }
  removeAttribute(key: string): void { this.attributes.delete(key); }
  querySelectorAll(selector: string): Element[] {
    const matches = (element: Element): boolean => selector.split(',').some((part) => {
      const value = part.trim();
      return value.startsWith('.') ? element.classes.has(value.slice(1)) : element.tag === value;
    });
    return this.children.flatMap((child) => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string): Element | null { return this.querySelectorAll(selector)[0] ?? null; }
}

interface Host {
  settings: Settings;
  savedData: unknown;
  writes: Promise<unknown>;
  onload(): Promise<void>;
  onunload(): void;
  loadRecoveryDrafts(): Array<{ id: string; text: string }>;
  aiReady(): boolean;
  suggestCapture(text: string, signal?: AbortSignal): Promise<CaptureSuggestion>;
}
interface Dialog {
  text: string;
  original: string | null;
  kind: QuickKind;
  contentEl: Element;
  render(): void;
  suggest(): Promise<void>;
  setKind(kind: QuickKind): void;
  save(): Promise<void>;
  protectDraft(locked: boolean): void;
}

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { contents: "export { default as TangrowPlugin } from './src/main'; export { QuickAddModal } from './src/quick-add'; export * from './tests/obsidian-mock';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  plugins: [{ name: 'mock-quick-add', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const harness = moduleObject.exports as {
  TangrowPlugin: new (app: MockApp) => Host;
  QuickAddModal: new (host: Host, kind: QuickKind, text: string, source?: CardSource) => Dialog;
  createMockApp: typeof AppFactory;
  notices: string[];
};

function setup(text: string, kind: QuickKind = 'capture', source?: CardSource) {
  const app = harness.createMockApp();
  const plugin = new harness.TangrowPlugin(app);
  Object.assign(plugin, { requireAccess: () => true });
  plugin.settings.language = 'en';
  plugin.aiReady = () => true;
  plugin.suggestCapture = async () => ({ kind: 'project', title: 'Launch', due: null, project: null, reason: 'Project material' });
  const dialog = new harness.QuickAddModal(plugin, kind, text, source);
  let closed = false;
  Object.assign(dialog, { contentEl: new Element(), setTitle: () => undefined, close: () => { closed = true; } });
  dialog.render();
  return { app, plugin, dialog, isClosed: () => closed };
}

const SOURCE = 'Ship the launch\n\n- Keep the migration checklist\n- [ ] Verify rollback\n\n[Spec](https://example.com/spec) and [[Design]]';

for (const input of ['Launch', 'Launch\nBody text']) {
  test(`ordinary note verifies a write that the vault reported as failed (${input.includes('\n') ? 'body' : 'title only'})`, async () => {
    const { app, dialog, isClosed } = setup(input, 'note');
    const existing = app.vault.seedFile('00-Inbox/Launch.md', '# Unrelated');
    const create = app.vault.create.bind(app.vault);
    app.vault.create = async (path, content) => {
      await create(path, content);
      throw new Error('Write reported as failed');
    };
    await dialog.save();
    assert.ok(isClosed());
    assert.equal(dialog.text, '');
    await dialog.save();
    const notes = app.vault.getMarkdownFiles();
    assert.deepEqual(notes.map(note => note.path), [existing.path, '00-Inbox/Launch (2).md']);
    assert.equal(existing.content, '# Unrelated');
    assert.ok(notes[1]!.content.endsWith(`# Launch\n\n${input.split('\n')[1] ?? ''}\n`));
    assert.match(notes[1]!.content, /tangrow_submission_id:/);
  });
}

test('an unchanged Quick Add retry recognizes its moved note after immediate verification failed', async () => {
  const { app, dialog, isClosed } = setup('Launch\nBody', 'note');
  const create = app.vault.create.bind(app.vault);
  const read = app.vault.read.bind(app.vault);
  app.vault.create = async (path, content) => {
    await create(path, content);
    throw new Error('Write reported as failed');
  };
  app.vault.read = async () => { throw new Error('Read temporarily unavailable'); };
  await dialog.save();
  assert.equal(isClosed(), false);
  assert.equal(dialog.text, 'Launch\nBody');
  app.vault.read = read;
  app.vault.create = create;
  const note = app.vault.getMarkdownFiles()[0]!;
  await app.fileManager.renameFile(note, '00-Inbox/Moved.md');
  app.vault.seedFile('00-Inbox/Launch.md', '# Other user content');
  await dialog.save();
  assert.ok(isClosed());
  assert.deepEqual(app.vault.getMarkdownFiles().map(file => file.path).sort(), ['00-Inbox/Launch.md', '00-Inbox/Moved.md']);
});

test('editing a Quick Add note after ambiguous acknowledgement gives the new submission its own identity', async () => {
  const { app, dialog } = setup('Launch\nOriginal', 'note');
  const create = app.vault.create.bind(app.vault);
  const read = app.vault.read.bind(app.vault);
  app.vault.create = async (path, content) => { await create(path, content); throw new Error('Write acknowledgement failed'); };
  app.vault.read = async () => { throw new Error('Read temporarily unavailable'); };
  await dialog.save();
  app.vault.create = create;
  app.vault.read = read;
  const editor = dialog.contentEl.querySelector('textarea')!;
  editor.value = 'Launch\nUpdated';
  editor.dispatchEvent(new Event('input'));
  await dialog.save();
  const notes = app.vault.getMarkdownFiles();
  assert.equal(notes.length, 2);
  assert.ok(notes[0]!.content.endsWith('Original\n'));
  assert.ok(notes[1]!.content.endsWith('Updated\n'));
  assert.notEqual(app.metadataCache.getFileCache(notes[0]!).frontmatter?.tangrow_submission_id,
    app.metadataCache.getFileCache(notes[1]!).frontmatter?.tangrow_submission_id);
});

test('in-flight sorting cannot overwrite a changed and restored type, text, date or project destination', async () => {
  for (const change of ['type', 'text', 'date', 'folder', 'task target', 'composition'] as const) {
    const kind = change === 'folder' ? 'project' : change === 'date' || change === 'task target' ? 'task' : 'capture';
    const { app, plugin, dialog } = setup('Launch', kind);
    app.vault.seedFolder('20-Project/Existing');
    dialog.render();
    let resolve!: (suggestion: CaptureSuggestion) => void;
    let signal!: AbortSignal;
    plugin.suggestCapture = (_text, request) => { signal = request!; return new Promise(done => { resolve = done; }); };
    const pending = dialog.suggest();
    const editor = dialog.contentEl.querySelector('textarea')!;
    if (change === 'type') {
      dialog.setKind('note');
      dialog.setKind('capture');
    } else if (change === 'text') {
      for (const text of ['New input', 'Launch']) { editor.value = text; editor.dispatchEvent(new Event('input')); }
    } else if (change === 'folder') {
      const select = dialog.contentEl.querySelector('select')!;
      select.value = '20-Project/Existing';
      select.dispatchEvent(new Event('change'));
    } else if (change === 'date') {
      const date = dialog.contentEl.querySelectorAll('input').find(el => el.getAttribute('aria-label') === 'Due date')!;
      date.value = '2026-12-02';
      date.dispatchEvent(new Event('change'));
    } else if (change === 'task target') {
      dialog.contentEl.querySelectorAll('button').find(el => el.textContent === "Today's journal")!.dispatchEvent(new Event('click'));
    } else editor.dispatchEvent(new Event('compositionstart'));
    assert.ok(signal.aborted, change);
    const answer: CaptureSuggestion = { kind: 'note', title: 'Late result', due: null, project: null, reason: 'Timed reply' };
    resolve(answer);
    await pending;
    assert.equal(dialog.kind, kind);
    assert.equal(dialog.text, 'Launch');
  }
});

test('editing releases the sort button for a fresh request even if the provider ignores cancellation', async () => {
  const { dialog, plugin } = setup('First text');
  const requests: Array<(suggestion: CaptureSuggestion) => void> = [];
  plugin.suggestCapture = () => new Promise(done => requests.push(done));
  const sort = dialog.contentEl.querySelectorAll('button').find(el => el.getAttribute('aria-label') === 'Sort with AI')!;
  const flush = () => new Promise<void>(done => setImmediate(done));
  sort.dispatchEvent(new Event('click'));
  await flush();
  const editor = dialog.contentEl.querySelector('textarea')!;
  editor.value = 'New text';
  editor.dispatchEvent(new Event('input'));
  await flush();
  sort.dispatchEvent(new Event('click'));
  await flush();
  assert.equal(requests.length, 2);
  const answer: CaptureSuggestion = { kind: 'note', title: 'Current', due: null, project: null, reason: '' };
  requests[1]!(answer);
  await flush();
  requests[0]!({ ...answer, title: 'Stale' });
  await flush();
  assert.equal(dialog.text, 'Current\nNew text');
});

test('Quick Add capture recognizes a note written before the vault reported a failure', async () => {
  const { app, dialog, isClosed } = setup(SOURCE);
  const create = app.vault.create.bind(app.vault);
  app.vault.create = async (path, content) => {
    await create(path, content);
    throw new Error('Create failed after writing the capture');
  };

  await dialog.save();
  assert.equal(dialog.text, '');
  assert.equal(isClosed(), true);
  app.vault.create = create;
  await dialog.save();

  const files = app.vault.getMarkdownFiles();
  assert.equal(files.length, 1);
  assert.match(files[0]!.content, /tangrow_submission_id/);
  assert.ok(files[0]!.content.endsWith(`${SOURCE}\n`));
});

test('reload recognizes a Quick Add capture that landed before access recovery finished', async () => {
  const { app, plugin, dialog } = setup(SOURCE);
  const globals = globalThis as unknown as { window?: unknown };
  globals.window ??= { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };
  dialog.protectDraft(false);
  let wrote!: () => void;
  const written = new Promise<void>((resolve) => { wrote = resolve; });
  let finish!: () => void;
  const finishing = new Promise<void>((resolve) => { finish = resolve; });
  const create = app.vault.create.bind(app.vault);
  app.vault.create = async (path, content) => {
    const file = await create(path, content);
    wrote();
    await finishing;
    return file;
  };
  const save = dialog.save();
  try {
    await written;
    dialog.protectDraft(true);
    await plugin.writes;
    assert.equal(plugin.loadRecoveryDrafts()[0]?.text, SOURCE);
    const freshApp = harness.createMockApp();
    for (const file of app.vault.getMarkdownFiles()) freshApp.vault.seedFile(file.path, file.content);
    const restarted = new harness.TangrowPlugin(freshApp);
    restarted.savedData = structuredClone(plugin.savedData);
    await restarted.onload();
    try {
      assert.deepEqual(restarted.loadRecoveryDrafts(), []);
      assert.equal(freshApp.vault.getMarkdownFiles().length, 1);
    } finally { restarted.onunload(); }
  } finally {
    finish();
    await save;
  }
});

test('AI sorting reports when the model cannot produce structured outputs', async () => {
  for (const [language, label, message] of [
    ['zh-CN', 'AI 分拣', '此模型不支持结构化输出，请在 Tangrow 设置中换用支持结构化输出的模型。'],
    ['en', 'Sort with AI', 'This model does not support structured outputs. Choose a model that supports structured outputs in Tangrow settings.']
  ] as const) {
    const { app, plugin, dialog } = setup(SOURCE);
    plugin.settings.language = language;
    plugin.suggestCapture = async () => { throw new AiModelError('structuredOutputUnsupported'); };
    dialog.render();
    const sort = dialog.contentEl.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === label)!;
    sort.dispatchEvent(new Event('click'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(harness.notices.at(-1), message, language);
    assert.equal(sort.getAttribute('aria-busy'), null);
    assert.equal(dialog.contentEl.querySelector('textarea')!.value, SOURCE);
    assert.equal(app.vault.getMarkdownFiles().length, 0);
  }
});

test('a project suggestion preserves the source in the editable input and the new project note', async () => {
  const { app, dialog, isClosed } = setup(SOURCE);
  await dialog.suggest();
  assert.equal(dialog.contentEl.querySelector('textarea')!.value, `Launch\n${SOURCE}`);
  assert.equal(app.vault.getMarkdownFiles().length, 0);
  await dialog.save();
  const file = app.vault.getAbstractFileByPath('20-Project/Launch/Launch.md') as TFile;
  assert.ok(file);
  assert.ok(file.content.endsWith(`# Launch\n\n${SOURCE}\n`));
  assert.equal(app.metadataCache.getFileCache(file).frontmatter?.tangrow_kind, 'project');
  assert.equal(app.vault.getMarkdownFiles().length, 1);
  assert.equal(dialog.original, null);
  assert.equal(dialog.text, '');
  assert.equal(isClosed(), true);
});

test('project edits and source material survive a failed write to an existing project and a retry', async () => {
  const { app, dialog, isClosed } = setup(SOURCE);
  const existing = app.vault.seedFile('20-Project/Existing/Launch.md', '# Keep the existing note\n');
  await dialog.suggest();
  const editor = dialog.contentEl.querySelector('textarea')!;
  editor.value += '\n\nAdded during review.';
  editor.dispatchEvent(new Event('input'));
  const project = dialog.contentEl.querySelector('select')!;
  project.value = '20-Project/Existing';
  project.dispatchEvent(new Event('change'));
  const submitted = dialog.text;
  app.vault.failCreates = 1;
  await dialog.save();
  assert.equal(dialog.text, submitted);
  assert.equal(dialog.original, SOURCE);
  assert.equal(isClosed(), false);
  assert.equal(existing.content, '# Keep the existing note\n');
  assert.equal(harness.notices.at(-1), 'Simulated vault write failure');
  await dialog.save();
  const saved = app.vault.getAbstractFileByPath('20-Project/Existing/Launch (2).md') as TFile;
  assert.ok(saved.content.endsWith(`${SOURCE}\n\nAdded during review.\n`));
  assert.equal(existing.content, '# Keep the existing note\n');
  assert.equal(app.vault.getMarkdownFiles().length, 2);
  assert.equal(isClosed(), true);
});

test('undoing a project suggestion restores the exact original capture', async () => {
  const { app, dialog } = setup(SOURCE);
  await dialog.suggest();
  const undo = dialog.contentEl.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Undo')!;
  undo.dispatchEvent(new Event('click'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(dialog.kind, 'capture');
  assert.equal(dialog.text, SOURCE);
  await dialog.save();
  const files = app.vault.getMarkdownFiles();
  assert.equal(files.length, 1);
  assert.ok(files[0]!.path.startsWith('00-Inbox/'));
  assert.ok(files[0]!.content.endsWith(`${SOURCE}\n`));
});

test('undoing a suggestion restores the type and destination chosen before sorting', async () => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const undo = (dialog: Dialog) => {
    dialog.contentEl.querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Undo')!.dispatchEvent(new Event('click'));
    return flush();
  };
  const tasks = setup('Call Ann\nBuy milk', 'task');
  const date = tasks.dialog.contentEl.querySelectorAll('input').find(el => el.getAttribute('aria-label') === 'Due date')!;
  date.value = '2026-12-02';
  date.dispatchEvent(new Event('change'));
  tasks.plugin.suggestCapture = async () => ({ kind: 'task', title: 'Call Ann', due: '2026-12-09', project: null, reason: 'One task' });
  await tasks.dialog.suggest();
  assert.equal(tasks.dialog.text, 'Call Ann');
  await undo(tasks.dialog);
  assert.equal(tasks.dialog.kind, 'task');
  assert.equal(tasks.dialog.text, 'Call Ann\nBuy milk');
  const added: Array<[string, string | undefined]> = [];
  Object.assign(tasks.plugin, { addTask: async (line: string, options: { due?: string }) => { added.push([line, options.due]); return line; } });
  await tasks.dialog.save();
  assert.deepEqual(added, [['Call Ann', '2026-12-02'], ['Buy milk', '2026-12-02']]);

  const projects = setup('Kickoff notes', 'project');
  projects.app.vault.seedFolder('20-Project/Existing');
  projects.dialog.render();
  const select = projects.dialog.contentEl.querySelector('select')!;
  select.value = '20-Project/Existing';
  select.dispatchEvent(new Event('change'));
  await projects.dialog.suggest();
  assert.equal(projects.dialog.kind, 'project');
  await undo(projects.dialog);
  assert.equal(projects.dialog.kind, 'project');
  assert.equal(projects.dialog.contentEl.querySelector('select')!.value, '20-Project/Existing');
  await projects.dialog.save();
  const files = projects.app.vault.getMarkdownFiles();
  assert.equal(files.length, 1);
  assert.ok(files[0]!.path.startsWith('20-Project/Existing/'), files[0]!.path);
});

test('every task in one multiline save keeps the date chosen when Save was pressed', async () => {
  const { plugin, dialog } = setup('First task\nSecond task', 'task');
  const date = () => dialog.contentEl.querySelectorAll('input').find(el => el.getAttribute('aria-label') === 'Due date')!;
  date().value = '2026-12-02';
  date().dispatchEvent(new Event('change'));
  const added: Array<[string, string | undefined]> = [];
  let release!: () => void;
  const first = new Promise<void>((resolve) => { release = resolve; });
  Object.assign(plugin, { addTask: async (line: string, options: { due?: string }) => {
    added.push([line, options.due]);
    if (added.length === 1) await first;
    return line;
  } });
  const saving = dialog.save();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const input = date();
  assert.equal(input.disabled, true);
  input.value = '2026-12-25';
  input.dispatchEvent(new Event('change'));
  release();
  await saving;
  assert.deepEqual(added, [['First task', '2026-12-02'], ['Second task', '2026-12-02']]);
});

test('manually entered project bodies are saved while title-only projects still work', async () => {
  for (const body of ['', '\n\nRequirements\n\n- Keep every line']) {
    const { app, dialog } = setup(`Manual${body}`, 'project');
    await dialog.save();
    const saved = app.vault.getAbstractFileByPath('20-Project/Manual/Manual.md') as TFile;
    assert.ok(saved.content.endsWith(`# Manual\n\n${body.trim()}\n`));
  }
});

for (const [scenario, kind, body, projectFolder, expectedPath] of [
  ['a title-only note', 'note', '', '', '00-Inbox/Launch.md'],
  ['a note with a body', 'note', 'Body text', '', '00-Inbox/Launch.md'],
  ['a new project', 'project', 'Body text', '', '20-Project/Launch/Launch.md'],
  ['a note in an existing project', 'project', 'Body text', '20-Project/Existing', '20-Project/Existing/Launch.md']
] as const) {
  test(`Quick Add finishes saving ${scenario} when the workspace cannot open it`, async () => {
    const { app, dialog, isClosed } = setup(`Launch\n${body}`, kind);
    if (projectFolder) {
      app.vault.seedFolder(projectFolder);
      dialog.render();
      const select = dialog.contentEl.querySelector('select')!;
      select.value = projectFolder;
      select.dispatchEvent(new Event('change'));
    }
    app.workspace.setNavigationLeaf({
      view: { getViewType: () => 'markdown' },
      openFile: async () => { throw new Error('Navigation unavailable'); }
    });

    await dialog.save();

    const files = app.vault.getMarkdownFiles();
    assert.deepEqual(files.map((file) => file.path), [expectedPath]);
    assert.ok(files[0]!.content.endsWith(`# Launch\n\n${body}\n`));
    assert.equal(dialog.text, '');
    assert.equal(isClosed(), true);
    assert.equal(harness.notices.at(-1), `Note saved at ${expectedPath}. Could not open it. Navigation unavailable`);
  });
}

test('a project suggestion without a title preserves the source heading and body', async () => {
  const { app, plugin, dialog } = setup(SOURCE);
  plugin.suggestCapture = async () => ({ kind: 'project', title: '', due: null, project: null, reason: 'Project material' });
  await dialog.suggest();
  await dialog.save();
  const saved = app.vault.getAbstractFileByPath('20-Project/Ship the launch/Ship the launch.md') as TFile;
  assert.ok(saved.content.endsWith(`# ${SOURCE}\n`));
});

test('extracted cards rebase copied links when the source property is unchecked', async () => {
  const reference = '40-Resources/Reference.md';
  const selection = '[details](./Details.md) and [heading](#Details) and [[#^part|original block]]';
  const sourceBody = `${selection}\n\n## Details\n\nSource passage. ^part\n`;
  const { app, dialog, isClosed } = setup(`Extracted card\n${selection}`, 'card', { path: reference });
  const source = app.vault.seedFile(reference, sourceBody);
  app.vault.seedFile('40-Resources/Details.md', '# Details\n');
  const checkbox = dialog.contentEl.querySelector('.tangrow-quick-row')!.querySelector('input')!;
  assert.equal(checkbox.checked, true);
  checkbox.checked = false;
  checkbox.dispatchEvent(new Event('change'));

  await dialog.save();

  const card = app.vault.getAbstractFileByPath('50-Zettel/Extracted card.md') as TFile;
  assert.ok(card.content.endsWith('# Extracted card\n\n[details](../40-Resources/Details.md) and [heading](../40-Resources/Reference.md#Details) and [[40-Resources/Reference.md#^part|original block]]\n'));
  assert.equal(app.metadataCache.getFileCache(card).frontmatter?.tangrow_sources, undefined);
  assert.equal(source.content, sourceBody);
  assert.equal(isClosed(), true);
});

test('keeping the card dialog open drops the extraction context after saving', async () => {
  const reference = '40-Resources/Reference.md';
  const { app, dialog, isClosed } = setup('Extracted card\nCopied [[#Details|details]].', 'card', { path: reference });
  app.vault.seedFile(reference, '# Reference\n\n## Details\n');
  const keepOpen = dialog.contentEl.querySelector('.tangrow-quick-keep')!.querySelector('input')!;
  keepOpen.checked = true;
  keepOpen.dispatchEvent(new Event('change'));

  await dialog.save();

  const firstCard = app.vault.getAbstractFileByPath('50-Zettel/Extracted card.md') as TFile;
  assert.deepEqual(app.metadataCache.getFileCache(firstCard).frontmatter?.tangrow_sources, ['[[40-Resources/Reference]]']);
  assert.ok(firstCard.content.endsWith('# Extracted card\n\nCopied [[40-Resources/Reference.md#Details|details]].\n'));
  assert.equal(isClosed(), false);
  assert.equal(dialog.contentEl.querySelector('.tangrow-quick-row'), null);

  app.vault.seedFile('50-Zettel/Local.md', '# Local card\n');
  const editor = dialog.contentEl.querySelector('textarea')!;
  editor.value = 'Next card\n[local card](./Local.md) [[#Next card]]';
  editor.dispatchEvent(new Event('input'));
  await dialog.save();

  const nextCard = app.vault.getAbstractFileByPath('50-Zettel/Next card.md') as TFile;
  assert.ok(nextCard.content.endsWith('# Next card\n\n[local card](./Local.md) [[#Next card]]\n'));
  assert.equal(app.metadataCache.getFileCache(nextCard).frontmatter?.tangrow_sources, undefined);
});
