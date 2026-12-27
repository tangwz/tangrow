// Obsidian adapter for the organizing engine (docs/AI-ENGINE.md section 5).
// "Current content" is the open editor buffer when it has unsaved edits, otherwise the file on disk;
// context reads and execution checks both go through `read`, so their revisions always agree.

import { MarkdownView, TFile, TFolder, getFrontMatterInfo, normalizePath, parseYaml, stringifyYaml, type App, type Editor } from 'obsidian';
import { TaskEditorBusy, WriteConflict } from './apply';
import { replaceTaskLine } from './task-changes';
import type { ChangeSetRecord, EditTaskChange, EngineHost, IndexedLinks, LinkFormat } from './types';
import type { ValidationHost } from './validate';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Splits a note into parsed properties and body; unreadable properties count as plain text. */
export function splitNote(content: string): { fields: Record<string, unknown> | null; body: string } {
  const info = getFrontMatterInfo(content);
  if (!info.exists) return { fields: null, body: content };
  let fields: unknown;
  try { fields = parseYaml(info.frontmatter); }
  catch { return { fields: null, body: content }; }
  if (fields === null || fields === undefined) fields = {};
  if (!isRecord(fields)) return { fields: null, body: content };
  return { fields, body: content.slice(info.contentStart) };
}

export function serializeNote(fields: Record<string, unknown>, body: string): string {
  return Object.keys(fields).length ? `---\n${stringifyYaml(fields)}---\n${body}` : body;
}

/** Replaces the editor text with the smallest edit, keeping every cursor and selection in place. */
export function replaceEditorText(editor: Editor, current: string, next: string): void {
  if (current === next) return;
  let from = 0;
  while (from < current.length && from < next.length && current[from] === next[from]) from++;
  let oldEnd = current.length;
  let newEnd = next.length;
  while (oldEnd > from && newEnd > from && current[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
  const delta = newEnd - oldEnd;
  const position = (offset: number): { line: number; ch: number } => {
    const mapped = offset < from ? offset : offset >= oldEnd ? offset + delta : newEnd;
    const before = next.slice(0, mapped);
    return { line: before.split('\n').length - 1, ch: before.length - before.lastIndexOf('\n') - 1 };
  };
  const selections = editor.listSelections().map(({ anchor, head }) => ({ anchor: position(editor.posToOffset(anchor)), head: position(editor.posToOffset(head)) }));
  editor.replaceRange(next.slice(from, newEnd), editor.offsetToPos(from), editor.offsetToPos(oldEnd));
  editor.setSelections(selections);
}

export class ObsidianEngineHost implements EngineHost, ValidationHost {
  botRecorded?: EngineHost['botRecorded'];
  memoryAllowed?: EngineHost['memoryAllowed'];
  memoryParts?: EngineHost['memoryParts'];
  taskEnabled?: EngineHost['taskEnabled'];
  taskAllowed?: EngineHost['taskAllowed'];
  taskIndexPending?: EngineHost['taskIndexPending'];
  readonly composing = new WeakSet<EventTarget>();
  constructor(private readonly app: App, private readonly save: (record: ChangeSetRecord) => Promise<void>) {}

  private file(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    return file instanceof TFile ? file : null;
  }

  /** Markdown views showing this file, in every window. */
  private views(file: TFile): MarkdownView[] {
    const views: MarkdownView[] = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && leaf.view.file === file && !views.includes(leaf.view)) views.push(leaf.view);
    });
    return views;
  }

  /** The view holding unsaved edits, if any, with its text and the disk text it differs from. */
  private async unsaved(file: TFile): Promise<{ view: MarkdownView; content: string; disk: string } | { view?: undefined; disk: string }> {
    const disk = await this.app.vault.read(file);
    for (const view of this.views(file)) {
      const content = view.getViewData();
      if (content !== disk) return { view, content, disk };
    }
    return { disk };
  }

  async read(path: string): Promise<string | null> {
    return (await this.readForWrite(path)).content;
  }

  async readForWrite(path: string): Promise<{ content: string | null; fromEditor: boolean }> {
    const file = this.file(path);
    if (!file) return { content: null, fromEditor: false };
    const state = await this.unsaved(file);
    return state.view ? { content: state.content, fromEditor: true } : { content: state.disk, fromEditor: false };
  }

  async create(path: string, content: string): Promise<void> {
    const target = normalizePath(path);
    const slash = target.lastIndexOf('/');
    if (slash > 0) await this.ensureFolder(target.slice(0, slash));
    await this.app.vault.create(target, content);
  }

  private async ensureFolder(folder: string, allowed?: () => boolean): Promise<void> {
    let current = '';
    for (const part of folder.split('/')) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) continue;
      if (existing || allowed && !allowed()) throw new WriteConflict();
      await this.app.vault.createFolder(current);
    }
  }

  async writeMemory(path: string, expected: string | null, next: string, current: () => boolean) {
    if (!current() || normalizePath(path) !== path) return false;
    if (expected === null) {
      await this.ensureFolder(path.slice(0, path.lastIndexOf('/')), current);
      if (!current() || this.exists(path)) return false;
      await this.app.vault.create(path, next);
      return true;
    }
    const file = this.file(path);
    if (!file || file.path !== path) return false;
    await this.app.vault.process(file, content => {
      if (file.path !== path || this.file(path) !== file || content !== expected || !current()) throw new WriteConflict();
      if (this.busy(file, content)) throw new TaskEditorBusy();
      return next;
    });
    return true;
  }

  taskBusy(change: EditTaskChange, content: string) {
    const file = this.file(change.target);
    return !!file && this.busy(file, content);
  }

  private busy(file: TFile, content: string) {
    return this.views(file).some(view => {
      const editor = view.editor as Editor & { cm?: { composing?: boolean } };
      return this.composing.has(view.containerEl) || editor?.cm?.composing || view.getViewData() !== content;
    });
  }

  async replaceTask(change: EditTaskChange, expected: string, next: string, undo: boolean, writeAllowed?: () => boolean): Promise<boolean> {
    const file = this.file(change.target);
    if (!file) return false;
    await this.app.vault.process(file, content => {
      if (this.taskIndexPending?.(change)) throw new TaskEditorBusy();
      if (file.path !== change.target || this.file(change.target) !== file || !this.taskAllowed?.(change, content, undo)) throw new WriteConflict();
      if (this.taskBusy(change, content)) throw new TaskEditorBusy();
      const verified = replaceTaskLine(content, change, undo);
      if (undo && verified !== null && content !== expected) throw new TaskEditorBusy();
      if (content !== expected || verified !== next || writeAllowed && !writeAllowed()) throw new WriteConflict();
      return next;
    });
    return true;
  }

  async replace(path: string, expected: string, next: string): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    const state = await this.unsaved(file);
    if (state.view) {
      // Unsaved edits: write through the editor so the buffer is never overwritten by stale disk text.
      if (state.content !== expected || state.view.getViewData() !== expected) return false;
      replaceEditorText(state.view.editor, expected, next);
      return true;
    }
    let matched = false;
    await this.app.vault.process(file, (content) => {
      // Re-checked inside the atomic update: an editor that started diverging since is left alone.
      if (content !== expected || this.views(file).some((view) => view.getViewData() !== content)) return content;
      matched = true;
      return next;
    });
    return matched;
  }

  async processFrontMatter(path: string, update: (fields: Record<string, unknown>) => void, unchanged?: (content: string) => boolean): Promise<boolean> {
    const file = this.file(path);
    if (!file) throw new WriteConflict();
    const state = await this.unsaved(file);
    if (state.view) {
      // The properties API writes the file directly: flush the buffer first, never race it.
      await state.view.save();
      const after = await this.unsaved(file);
      if (after.view || after.disk !== state.content) throw new WriteConflict();
    }
    if (!unchanged) {
      await this.app.fileManager.processFrontMatter(file, update);
      return true;
    }
    // The properties API cannot see the body, so the guarded update does the same property rewrite (the whole block
    // through `stringifyYaml`, body kept byte for byte) inside one atomic vault update that also checks the guard.
    let written = false;
    await this.app.vault.process(file, (content) => {
      if (!unchanged(content) || this.views(file).some((view) => view.getViewData() !== content)) return content;
      const info = getFrontMatterInfo(content);
      const fields: unknown = info.exists ? parseYaml(info.frontmatter) ?? {} : {};
      // Unreadable properties are never rewritten; the properties API refuses them too.
      if (!isRecord(fields)) throw new WriteConflict();
      update(fields);
      written = true;
      return `---\n${stringifyYaml(fields)}---\n${info.exists ? content.slice(info.contentStart) : content}`;
    });
    return written;
  }

  async trash(path: string, expected: string): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    // Same view of the content as read(): unsaved editor text counts, so a note being typed into is kept.
    const state = await this.unsaved(file);
    if ((state.view ? state.content : state.disk) !== expected) return false;
    await this.app.vault.trash(file, false);
    return true;
  }

  split(content: string): { fields: Record<string, unknown> | null; body: string } { return splitNote(content); }
  serialize(fields: Record<string, unknown>, body: string): string { return serializeNote(fields, body); }
  saveRecord(record: ChangeSetRecord): Promise<void> { return this.save(record); }

  exists(path: string): boolean { return this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null; }
  resolveLink(linkpath: string, from: string): string | null {
    return this.app.metadataCache.getFirstLinkpathDest(linkpath, from)?.path ?? null;
  }
  indexedLinks(path: string): IndexedLinks | null {
    const file = this.file(path);
    const cache = file ? this.app.metadataCache.getFileCache(file) : null;
    if (!cache) return null;
    return {
      body: [...cache.links ?? [], ...cache.embeds ?? []]
        .map(({ position, original }) => ({ start: position.start.offset, end: position.end.offset, original })),
      properties: (cache.frontmatterLinks ?? []).map(({ key, original }) => ({ key, original }))
    };
  }
  linkFormat(): LinkFormat | undefined {
    const format = (this.app.vault as unknown as { getConfig?(key: string): unknown }).getConfig?.('newLinkFormat');
    return format === 'shortest' || format === 'relative' || format === 'absolute' ? format : undefined;
  }
}
