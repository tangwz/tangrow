import momentLibrary from 'moment';
import { ViewElement } from './fixtures/bot-view';
import type { KeymapContext, KeymapEventListener, Modifier } from 'obsidian';

export const notices: string[] = [];
export async function requestUrl(): Promise<never> { throw new Error('Unexpected network request'); }
export const Platform = { isDesktopApp: true, isMacOS: process.platform === 'darwin' };

export function resolveSubpath(cache: { headings?: Array<{ heading: string }>; blocks?: Record<string, unknown> }, anchor: string): unknown {
  return anchor.startsWith('#^') ? cache.blocks?.[anchor.slice(2)] ?? null : cache.headings?.find(({ heading }) => heading === anchor.slice(1)) ?? null;
}

export function stripHeadingForLink(heading: string): string {
  return heading.replace(/[:#|^\\\r\n]|%%|\[\[|\]\]/g, ' ').replace(/\s+/g, ' ').trim();
}

class MockEvents {
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  on = (name: string, callback: (...args: unknown[]) => void): object => {
    const callbacks = this.listeners.get(name) ?? new Set<(...args: unknown[]) => void>();
    callbacks.add(callback);
    this.listeners.set(name, callbacks);
    return { name, callback };
  };
  trigger = (name: string, ...args: unknown[]): void => {
    for (const callback of this.listeners.get(name) ?? []) callback(...args);
  };
  offref = (ref: object): void => {
    const { name, callback } = ref as { name: string; callback: (...args: unknown[]) => void };
    this.listeners.get(name)?.delete(callback);
  };
}

export class TFolder {
  name: string;
  parent: TFolder | null = null;
  constructor(public path: string, private readonly entries: () => (TFile | TFolder)[]) { this.name = path.split('/').at(-1) ?? ''; }
  get children(): (TFile | TFolder)[] { return this.entries().filter((entry) => entry.parent === this); }
}

export class TFile {
  name: string;
  basename: string;
  extension: string;
  parent: TFolder | null = null;
  stat = { mtime: Date.now(), ctime: Date.now(), size: 0 };
  constructor(public path: string, public content = '') {
    this.name = path.split('/').at(-1) ?? '';
    const dot = this.name.lastIndexOf('.');
    this.basename = dot < 0 ? this.name : this.name.slice(0, dot);
    this.extension = dot < 0 ? '' : this.name.slice(dot + 1);
    this.stat.size = content.length;
  }
}

export function stringifyYaml(value: Record<string, unknown>): string {
  return Object.entries(value).map(([key, item]) => `${key}: ${JSON.stringify(item)}\n`).join('');
}

export { parseBlockYaml } from './yaml-block';

/** Generated Base tests switch to parseBlockYaml; frontmatter fixtures are written for the flat reader. */
export const yamlBehavior: { parse(content: string): Record<string, unknown> } = { parse: parseFlatYaml };

export function parseYaml(content: string): Record<string, unknown> {
  return yamlBehavior.parse(content);
}

function parseFlatYaml(content: string): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match?.[1]) continue;
    const raw = match[2] ?? '';
    try { parsed[match[1]] = JSON.parse(raw); }
    catch { parsed[match[1]] = raw; }
  }
  return parsed;
}

export class MockVault {
  getName(): string { return 'Test vault'; }
  private events = new MockEvents();
  entries = new Map<string, TFile | TFolder>();
  createdPaths: string[] = [];
  processedPaths: string[] = [];
  failCreates = 0;
  getMarkdownFilesCalls = 0;

  seedFolder(path: string): TFolder {
    const existing = this.entries.get(path);
    if (existing instanceof TFolder) return existing;
    if (existing) throw new Error(`Occupied: ${path}`);
    const folder = new TFolder(path, () => [...this.entries.values()]);
    const slash = path.lastIndexOf('/');
    folder.parent = slash < 0 ? null : this.seedFolder(path.slice(0, slash));
    this.entries.set(path, folder);
    return folder;
  }
  seedFile(path: string, content: string): TFile {
    if (this.entries.has(path)) throw new Error(`Occupied: ${path}`);
    const file = new TFile(path, content);
    const slash = path.lastIndexOf('/');
    file.parent = slash < 0 ? null : this.seedFolder(path.slice(0, slash));
    this.entries.set(path, file);
    return file;
  }
  getAbstractFileByPath(path: string): TFile | TFolder | null { return this.entries.get(path) ?? null; }
  getMarkdownFiles(): TFile[] { this.getMarkdownFilesCalls++; return [...this.entries.values()].filter((file): file is TFile => file instanceof TFile && file.extension === 'md'); }
  getFiles(): TFile[] { return [...this.entries.values()].filter((file): file is TFile => file instanceof TFile); }
  getAllFolders(): TFolder[] { return [...this.entries.values()].filter((entry): entry is TFolder => entry instanceof TFolder); }
  async createFolder(path: string): Promise<TFolder> {
    if (this.entries.has(path)) throw new Error(`Occupied: ${path}`);
    const folder = this.seedFolder(path);
    this.createdPaths.push(path);
    return folder;
  }
  async create(path: string, content: string, options?: { ctime?: number; mtime?: number }): Promise<TFile> {
    if (this.failCreates > 0) { this.failCreates--; throw new Error('Simulated vault write failure'); }
    const file = this.seedFile(path, content);
    if (options?.ctime !== undefined) file.stat.ctime = options.ctime;
    if (options?.mtime !== undefined) file.stat.mtime = options.mtime;
    this.createdPaths.push(path);
    return file;
  }
  async cachedRead(file: TFile): Promise<string> { return file.content; }
  async read(file: TFile): Promise<string> { return file.content; }
  async process(file: TFile, transform: (content: string) => string): Promise<string> {
    if (this.entries.get(file.path) !== file) throw new Error('The file no longer exists in this vault.');
    this.processedPaths.push(file.path);
    const next = transform(file.content);
    if (next !== file.content) {
      file.content = next;
      file.stat.mtime++;
      file.stat.size = next.length;
    }
    return next;
  }
  async rename(entry: TFile | TFolder, path: string): Promise<void> {
    const oldPath = entry.path;
    const changed = [...this.entries.values()].filter((item) => item.path === oldPath || item.path.startsWith(`${oldPath}/`));
    for (const item of changed) this.entries.delete(item.path);
    for (const item of changed) {
      item.path = path + item.path.slice(oldPath.length);
      item.name = item.path.split('/').at(-1) ?? '';
      if (item instanceof TFile) {
        const dot = item.name.lastIndexOf('.');
        item.basename = dot < 0 ? item.name : item.name.slice(0, dot);
        item.extension = dot < 0 ? '' : item.name.slice(dot + 1);
      }
      this.entries.set(item.path, item);
    }
    for (const item of changed) {
      const slash = item.path.lastIndexOf('/');
      item.parent = slash < 0 ? null : this.seedFolder(item.path.slice(0, slash));
    }
    this.trigger('rename', entry, oldPath);
  }
  trashedPaths: { path: string; system: boolean }[] = [];
  async trash(entry: TFile | TFolder, system: boolean): Promise<void> {
    this.trashedPaths.push({ path: entry.path, system });
    await this.delete(entry);
  }
  async delete(entry: TFile | TFolder): Promise<void> {
    for (const path of [...this.entries.keys()]) {
      if (path === entry.path || path.startsWith(`${entry.path}/`)) this.entries.delete(path);
    }
    this.trigger('delete', entry);
  }
  on = this.events.on;
  trigger = this.events.trigger;
}

interface MockNavigationLeaf {
  view: { getViewType(): string };
  openFile(file: TFile): Promise<void>;
}

interface MockKeymapHandler {
  scope: Scope;
  modifiers: string | null;
  key: string | null;
}

export class Scope {
  private handlers = new Map<MockKeymapHandler, KeymapEventListener>();
  constructor(private readonly parent?: Scope) {}
  register(modifiers: Modifier[] | null, key: string | null, callback: KeymapEventListener): MockKeymapHandler {
    const handler = { scope: this, modifiers: modifiers?.join(',') ?? null, key };
    this.handlers.set(handler, callback);
    return handler;
  }
  unregister(handler: MockKeymapHandler): void { this.handlers.delete(handler); }
  handleEvent(event: KeyboardEvent): boolean {
    const pressed = [event.ctrlKey ? 'Ctrl' : '', event.metaKey ? 'Meta' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : ''].filter(Boolean);
    for (const [handler, callback] of this.handlers) {
      if (handler.key !== null && handler.key.toLowerCase() !== event.key.toLowerCase()) continue;
      if (handler.modifiers !== null) {
        const expected = new Set(handler.modifiers.split(',').filter(Boolean).map((modifier) => modifier === 'Mod' ? Platform.isMacOS ? 'Meta' : 'Ctrl' : modifier));
        if (expected.size !== pressed.length || pressed.some((modifier) => !expected.has(modifier))) continue;
      }
      const context: KeymapContext = { modifiers: handler.modifiers, key: handler.key, vkey: event.key };
      if (callback(event, context) === false) event.preventDefault();
      return true;
    }
    return this.parent?.handleEvent(event) ?? false;
  }
}

export class Keymap {
  private scopes: Scope[];
  constructor(root: Scope) { this.scopes = [root]; }
  pushScope(scope: Scope): void { this.scopes.push(scope); }
  popScope(scope: Scope): void {
    const index = this.scopes.lastIndexOf(scope);
    if (index >= 0) this.scopes.splice(index, 1);
  }
  handleEvent(event: KeyboardEvent): boolean { return this.scopes.at(-1)?.handleEvent(event) ?? false; }
}

export function createMockApp() {
  const localStorage = new Map<string, string>();
  const vault = new MockVault();
  const scope = new Scope();
  const keymap = new Keymap(scope);
  let activeFile: TFile | null = null;
  let activeView: MarkdownView | null = null;
  let mostRecentLeaf: { view: MockView } | null = null;
  let mostRecentRootLeaf: { view: MockView } | null = null;
  const rootLeaves: { view: MockView }[] = [];
  const rootSplit = { kind: 'root' };
  const requestedRoots: unknown[] = [];
  const activationRequests: { leaf: { view: MockView }; options: unknown }[] = [];
  const locatedFiles: string[] = [];
  const workspaceEvents = new MockEvents();
  const cacheEvents = new MockEvents();
  const layoutCallbacks: (() => void)[] = [];
  const lastOpenFiles: string[] = [];
  const navigationRequests: ('tab' | boolean | undefined)[] = [];
  const rootOpenedFiles: string[] = [];
  let navigationLeaf: MockNavigationLeaf | null = null;
  const rootFileView = new FileView();
  const rootFileLeaf: MockNavigationLeaf = {
    view: rootFileView,
    openFile: async (file) => {
      activeFile = file;
      activeView = null;
      rootFileView.file = file;
      mostRecentLeaf = { view: rootFileView };
      mostRecentRootLeaf = mostRecentLeaf;
      rootOpenedFiles.push(file.path);
      workspaceEvents.trigger('file-open', file);
    }
  };
  const workspace = {
    layoutReady: false,
    rootLeaves,
    rootSplit,
    requestedRoots,
    activationRequests,
    locatedFiles,
    lastOpenFiles,
    navigationRequests,
    rootOpenedFiles,
    setNavigationLeaf: (leaf: MockNavigationLeaf | null): void => { navigationLeaf = leaf; },
    getLastOpenFiles: (): string[] => [...lastOpenFiles],
    getActiveFile: (): TFile | null => activeFile,
    setActiveFile: (file: TFile | null): void => {
      activeFile = file;
      activeView = null;
      const view = new FileView();
      view.file = file;
      mostRecentLeaf = file ? { view } : null;
      mostRecentRootLeaf = mostRecentLeaf;
    },
    setActiveView: (view: MarkdownView | null): void => {
      activeView = view;
      if (view?.file) { activeFile = view.file; mostRecentLeaf = { view }; mostRecentRootLeaf = mostRecentLeaf; }
    },
    setMostRecentLeaf: (leaf: { view: MockView } | null): void => { mostRecentLeaf = leaf; },
    setMostRecentRootLeaf: (leaf: { view: MockView } | null): void => { mostRecentRootLeaf = leaf; },
    getActiveViewOfType: (): MarkdownView | null => activeView,
    getMostRecentLeaf: (root?: unknown): { view: MockView } | null => {
      requestedRoots.push(root);
      return root === rootSplit ? mostRecentRootLeaf : mostRecentLeaf;
    },
    setActiveLeaf: (leaf: { view: MockView }, options: unknown): void => {
      activationRequests.push({ leaf, options });
      mostRecentLeaf = leaf;
      activeView = leaf.view instanceof MarkdownView ? leaf.view : null;
      if (leaf.view instanceof FileView) activeFile = leaf.view.file;
    },
    iterateAllLeaves: (callback: (leaf: { view: MockView }) => void): void => { rootLeaves.forEach(callback); },
    iterateRootLeaves: (callback: (leaf: { view: MockView }) => void): void => { rootLeaves.forEach(callback); },
    getLeaf: (newLeaf?: 'tab' | boolean): MockNavigationLeaf => {
      navigationRequests.push(newLeaf);
      return newLeaf === 'tab' || newLeaf === true ? rootFileLeaf : navigationLeaf ?? rootFileLeaf;
    },
    ensureSideLeaf: async () => ({ view: { revealInFolder: async (file: TFile): Promise<void> => { locatedFiles.push(file.path); } } }),
    getLeavesOfType: (): never[] => [],
    on: workspaceEvents.on,
    trigger: workspaceEvents.trigger,
    onLayoutReady: (callback: () => void): void => { layoutCallbacks.push(callback); },
    emitLayoutReady: (): void => { workspace.layoutReady = true; layoutCallbacks.splice(0).forEach((callback) => callback()); }
  };
  const metadataCache = {
    offref: cacheEvents.offref,
    getFirstLinkpathDest: (_linkpath: string, _sourcePath: string): TFile | null => null,
    fileToLinktext: (file: TFile, _sourcePath: string, omitMdExtension = true): string => omitMdExtension ? file.path.replace(/\.md$/i, '') : file.path,
    getFileCache: (file: TFile) => {
      const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(file.content)?.[1];
      const listItems = file.content.split(/\r?\n/).flatMap((line, index) => {
        const task = /^\s*(?:[-*+]|\d+[.)])\s+\[([^\]])\]/.exec(line)?.[1];
        return task === undefined ? [] : [{ task, position: { start: { line: index } } }];
      });
      return { frontmatter: frontmatter ? parseFlatYaml(frontmatter) : undefined, listItems };
    },
    on: cacheEvents.on,
    trigger: cacheEvents.trigger
  };
  const fileManager = {
    generateMarkdownLink: (file: TFile, _sourcePath?: string, anchor = ''): string => `[[${file.path}${anchor}]]`,
    renameFile: (file: TFile | TFolder, path: string): Promise<void> => vault.rename(file, path),
    processFrontMatter: async (file: TFile, update: (fields: Record<string, unknown>) => void): Promise<void> => {
      await vault.process(file, (content) => {
        const info = getFrontMatterInfo(content);
        const fields = info.exists ? parseFlatYaml(info.frontmatter) : {};
        update(fields);
        return `---\n${stringifyYaml(fields)}---\n${info.exists ? content.slice(info.contentStart) : content}`;
      });
    }
  };
  return {
    loadLocalStorage: (key: string): unknown => JSON.parse(localStorage.get(key) ?? 'null'),
    saveLocalStorage: (key: string, value: unknown): void => { if (value == null) localStorage.delete(key); else localStorage.set(key, JSON.stringify(value)); }, vault, workspace, metadataCache, fileManager, scope, keymap };
}
export type MockApp = ReturnType<typeof createMockApp>;

export class Plugin {
  manifest = { id: 'tangrow' };
  saveFailures = 0;
  savedData: unknown = null;
  saveCalls = 0;
  constructor(public app: MockApp) {}
  async saveData(data: unknown): Promise<void> {
    this.saveCalls++;
    if (this.saveFailures > 0) { this.saveFailures--; throw new Error('Simulated settings write failure'); }
    this.savedData = structuredClone(data);
  }
  async loadData(): Promise<unknown> { return this.savedData; }
  registerView(): void {}
  addRibbonIcon(): null { return null; }
  addCommand(): void {}
  removeCommand(): void {}
  addSettingTab(): void {}
  register(): void {}
  registerEvent(): void {}
  registerDomEvent(): void {}
  registerMarkdownPostProcessor(): void {}
  registerInterval(): void {}
  protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void { this.protocolHandlers.set(action, handler); }
}

export class Notice {
  readonly messageEl = new ViewElement();
  /** The notice shown last, so tests can click it. */
  static last: Notice | undefined;
  /** The whole notice, padding included: Obsidian hides the notice on a click anywhere here. */
  readonly containerEl = Object.assign(new EventTarget(), { click(this: EventTarget) { this.dispatchEvent(new Event('click')); } });
  /** Clicking the message dispatches `click` here, then bubbles to the container, as in Obsidian. */
  readonly noticeEl = Object.assign(new EventTarget(), {
    click: (): void => { this.noticeEl.dispatchEvent(new Event('click')); this.containerEl.dispatchEvent(new Event('click')); }
  });
  hidden = false;
  constructor(readonly text: string, readonly duration?: number) { notices.push(text); Notice.last = this; }
  hide(): void { this.hidden = true; }
}
export class Modal {}
export class SuggestModal<T> { constructor(_app?: unknown) {} setPlaceholder(_text: string): void {} declare readonly item?: T; }
export class Menu {
  /** The menu opened last, so tests can pick its items. */
  static last: Menu | undefined;
  constructor() { Menu.last = this; }
  items: Array<{ title: string; click?: () => void }> = [];
  addItem(build: (item: { setTitle(title: string): unknown; setIcon(icon: string): unknown; onClick(click: () => void): unknown }) => void): this {
    const entry: { title: string; click?: () => void } = { title: '' };
    const item = {
      setTitle(title: string) { entry.title = title; return item; },
      setIcon() { return item; },
      onClick(click: () => void) { entry.click = click; return item; }
    };
    build(item);
    this.items.push(entry);
    return this;
  }
  showAtMouseEvent(): void {}
  showAtPosition(): void {}
}
/** Frontmatter `tags` plus inline tags, as Obsidian reports them: each with a leading `#`. */
export function getAllTags(cache: { tags?: Array<{ tag: string }>; frontmatter?: Record<string, unknown> } | null): string[] | null {
  if (!cache) return null;
  const raw = cache.frontmatter?.tags;
  const front = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [])
    .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0).map((tag) => tag.startsWith('#') ? tag : `#${tag}`);
  return [...front, ...(cache.tags ?? []).map((entry) => entry.tag)];
}
export const MarkdownRenderer = { render: async (): Promise<void> => {} };
export class MockView {
  containerEl = { toggleClass: (): void => {}, removeClass: (): void => {} };
  getViewType(): string { return 'unknown'; }
  async setState(_state: unknown, _result: unknown): Promise<void> {}
}
export class ItemView extends MockView {}
export class FileView extends MockView {
  file: TFile | null = null;
  getViewType(): string { return 'file'; }
}
export class PluginSettingTab {}
export class Setting {}
interface EditorPosition { line: number; ch: number }
interface EditorSelection { anchor: EditorPosition; head: EditorPosition }

export class MockEditor {
  private content = '';
  inserted: string[] = [];
  commands: string[] = [];
  replacements: { text: string; from: EditorPosition; to: EditorPosition }[] = [];
  private selections: EditorSelection[] = [{ anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 0 } }];
  getValue(): string { return this.content; }
  setValue(content: string): void { this.content = content; }
  listSelections(): EditorSelection[] { return structuredClone(this.selections); }
  setSelections(selections: EditorSelection[]): void { this.selections = structuredClone(selections); }
  posToOffset(position: EditorPosition): number {
    const lines = this.content.split('\n');
    return lines.slice(0, position.line).reduce((total, line) => total + line.length + 1, 0) + position.ch;
  }
  offsetToPos(offset: number): EditorPosition {
    const prefix = this.content.slice(0, offset).split('\n');
    return { line: prefix.length - 1, ch: prefix.at(-1)?.length ?? 0 };
  }
  replaceRange(text: string, from: EditorPosition, to: EditorPosition = from): void {
    const start = this.posToOffset(from);
    const end = this.posToOffset(to);
    this.replacements.push({ text, from: structuredClone(from), to: structuredClone(to) });
    this.content = this.content.slice(0, start) + text + this.content.slice(end);
  }
  replaceSelection(text: string): void {
    this.inserted.push(text);
    const selection = this.selections[0]!;
    this.replaceRange(text, selection.anchor, selection.head);
  }
  exec(command: string): void { this.commands.push(command); }
}

export class MarkdownView extends FileView {
  editor = new MockEditor();
  inserted = this.editor.inserted;
  commands = this.editor.commands;
  saves = 0;
  /** Simulates a failed save that leaves the buffer unsaved. */
  failSave = false;
  getViewType(): string { return 'markdown'; }
  getViewData(): string { return this.editor.getValue(); }
  async save(): Promise<void> {
    this.saves++;
    if (this.failSave || !this.file) return;
    this.file.content = this.editor.getValue();
  }
}
export function setIcon(): void {}
export function addIcon(): void {}
export function removeIcon(): void {}
export function normalizePath(path: string): string { return path.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, ''); }
export const moment = momentLibrary;
export const tooltipBehavior = { set: (_element: { setAttribute(key: string, value: string): void }, _text: string): void => {} };
export function setTooltip(element: { setAttribute(key: string, value: string): void }, text: string): void {
  tooltipBehavior.set(element, text);
}
export function getFrontMatterInfo(content: string): { exists: boolean; frontmatter: string; from: number; to: number; contentStart: number } {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return { exists: !!match, frontmatter: match?.[1] ?? '', from: 0, to: match?.[0].length ?? 0, contentStart: match?.[0].length ?? 0 };
}

export function memoryStorage() {
  const entries = new Map<string, string>();
  return {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); }
  };
}

// Node 22 has no native Web Locks. Model both admission modes for browser lifecycle tests.
export function testWebLocks() {
  const holders = new Map<string, Promise<void>>();
  type Grant<T> = (lock: { name: string } | null) => T | Promise<T>;
  return {
    async request<T>(name: string, options: { ifAvailable: true } | Grant<T>, callback?: Grant<T>) {
      const held = holders.get(name);
      if (typeof options !== 'function' && options.ifAvailable && held) return callback!(null);
      let release!: () => void;
      const done = new Promise<void>(resolve => { release = resolve; });
      holders.set(name, done);
      try {
        await held;
        return await (typeof options === 'function' ? options : callback!)({ name });
      } finally {
        release();
        if (holders.get(name) === done) holders.delete(name);
      }
    }
  };
}
