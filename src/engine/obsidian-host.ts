// Obsidian adapter for the organizing engine (docs/AI-ENGINE.md section 5).
// "Current content" is the open editor buffer when it has unsaved edits, otherwise the file on disk;
// context reads and execution checks both go through `read`, so their revisions always agree.

import { MarkdownView, TFile, TFolder, getFrontMatterInfo, normalizePath, parseYaml, stringifyYaml, type App, type Editor } from 'obsidian';
import { WriteConflict } from './apply';
import type { ChangeSetRecord, EngineHost, IndexedLinks, LinkFormat } from './types';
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
  declare allowProjectCompletion?: EngineHost['allowProjectCompletion'];
  declare allowRelaySchedule?: EngineHost['allowRelaySchedule'];
  allowBriefPlan?: EngineHost['allowBriefPlan'];
  memoryUndoGrant?: EngineHost['memoryUndoGrant'];
  journal?: EngineHost['journal'];
  declare factUndo?: EngineHost['factUndo'];
  declare factGeneration?: () => unknown;
  declare factVersion?: (path: string) => string | undefined;
  declare factWritten?: EngineHost['factWritten'];
  declare writeFact?: EngineHost['writeFact'];
  declare allowFact?: EngineHost['allowFact'];
  declare allowProjectRename?: EngineHost['allowProjectRename'];
  declare projectRenameWritten?: EngineHost['projectRenameWritten'];
  allowMemory?: EngineHost['allowMemory'];
  declare saveTaskEdit?: EngineHost['saveTaskEdit'];
  declare taskReady?: EngineHost['taskReady'];
  declare taskFile?: EngineHost['taskFile'];
  declare laterTag?: EngineHost['laterTag'];
  allowTaskEdit?: EngineHost['allowTaskEdit'];
  declare saveTask?: EngineHost['saveTask'];
  constructor(private readonly app: App, private readonly save: (record: ChangeSetRecord) => Promise<void>) {
    ownerBot: this.writeFact = async (path, expected, next, valid, permitted) => {
      if (!this.factVersion || !valid()) return;
      let file = this.file(path);
      const views = file ? this.views(file) : [];
      // A disk-only operation cannot cause editor edits. Check across the
      // entire async write, even when a view has already closed again.
      const generation = this.factGeneration?.();
      let intact = () => !!file && this.views(file).length === 0 && this.factGeneration?.() === generation;
      if (expected === null) {
        if (file) return;
        await this.create(path, next, valid);
        file = this.file(path);
      } else if (file && views.length) {
        // Bind the write to CodeMirror's immutable document, not just the
        // resulting text. A manual edit followed by an identical copy loses it.
        if (views.length !== 1) return;
        const view = views[0]!;
        const disk = await this.app.vault.read(file);
        const editorState = () =>
          (view.editor as Editor & { cm?: { state?: { doc?: object }; composing?: boolean } }).cm;
        if (file.path !== path || this.file(path) !== file || !valid() || view.file !== file
          || this.views(file).length !== 1 || this.views(file)[0] !== view || view.getViewData() !== expected
          || editorState()?.composing || !editorState()?.state?.doc) return;
        replaceEditorText(view.editor, expected, next);
        const doc = editorState()?.state?.doc;
        intact = () => {
          const active = file && this.views(file);
          return !!active && active.length === 1 && active[0] === view && !!doc
            && editorState()?.state?.doc === doc && !editorState()?.composing && view.getViewData() === next;
        };
        if (!intact()) return;
        // A failed save must not leave an unacknowledged change waiting for
        // the next autosave. Never reverse a later edit, even an identical one.
        let saved = false;
        if (permitted()) {
          try { await view.save(); saved = true; } catch { /* verify the disk below */ }
        }
        const stored = await this.app.vault.read(file);
        if (!saved || stored !== next) {
          if (stored === disk && this.file(path) === file && intact()) replaceEditorText(view.editor, next, expected);
          return;
        }
      } else if (!file || !await this.replace(path, expected, next, () => valid() && intact())) return;
      const version = this.factVersion(path);
      if (!file || !version || !intact() || await this.app.vault.read(file) !== next
        || this.file(path) !== file || file.path !== path || !intact() || !permitted()
        || this.factVersion(path) !== version) return;
      return version;
    };
    ownerBot: this.taskFile = path => this.file(path);
    ownerBot: this.taskReady = change => {
      const file = this.file(change.target);
      if (!file || file.path !== change.target) return 'blocked';
      const views = this.views(file);
      if (views.some(view => (view.editor as Editor & { cm?: { composing?: boolean } }).cm?.composing
        || view.getViewData() !== views[0]!.getViewData())) return 'busy';
      const cache = this.app.metadataCache.getFileCache(file);
      if (!cache) return 'busy';
      return cache.listItems?.some(i => i.position.start.line === change.line && i.task !== undefined) ? 'ready' : 'blocked';
    };
    ownerBot: this.saveTask = async (path, expected, valid, options) => {
      const file = this.file(path);
      if (!file || file.path !== path || !valid()) return false;
      const matches = () => valid() && file.path === path && this.file(path) === file && this.views(file).every(view =>
        !(view.editor as Editor & { cm?: { composing?: boolean } }).cm?.composing && view.getViewData() === expected);
      const state = await this.unsaved(file);
      if (!matches() || (options?.verifyOnly && state.view)) return false;
      if (state.view) {
        await state.view.save();
        // Saving can temporarily invalidate the task index used by valid().
        await options?.settle?.();
      }
      return await this.app.vault.read(file) === expected && matches();
    };
  }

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

  async create(path: string, content: string, guard?: Parameters<EngineHost['create']>[2]): Promise<void> {
    const target = normalizePath(path);
    const slash = target.lastIndexOf('/');
    if (slash > 0) await this.ensureFolder(target.slice(0, slash), guard);
    if (guard && (!guard() || target !== path)) throw new WriteConflict();
    // Only the TFile returned by the create itself can anchor further approved lines.
    ownerBot: if (guard?.created) {
      guard.created(await this.app.vault.create(target, content));
      return;
    }
    await this.app.vault.create(target, content);
  }

  private async ensureFolder(folder: string, guard?: () => boolean): Promise<void> {
    let current = '';
    for (const part of folder.split('/')) {
      current = current ? `${current}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) continue;
      if (existing) throw new WriteConflict();
      if (guard && !guard()) throw new WriteConflict();
      await this.app.vault.createFolder(current);
    }
  }

  async replace(path: string, expected: string, next: string, taskGuard?: Parameters<EngineHost['replace']>[3]): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    const state = await this.unsaved(file).catch(error => {
      // Only this preflight is provably before any editor or Vault.process write.
      ownerBot: taskGuard?.abort?.();
      throw error;
    });
    ownerBot: if (taskGuard?.diskOnly && state.view) return false;
    // Task edits and undo must not interrupt composition or choose between divergent buffers.
    const permitted = () => !taskGuard || (file.path === path && taskGuard() && this.views(file).every(view => {
      const editor = view.editor as Editor & { cm?: { composing?: boolean } };
      return !editor.cm?.composing && view.getViewData() === expected;
    }));
    if (state.view) {
      // Unsaved edits: write through the editor so the buffer is never overwritten by stale disk text.
      if (!permitted() || state.content !== expected || state.view.getViewData() !== expected) return false;
      replaceEditorText(state.view.editor, expected, next);
      return true;
    }
    let matched = false;
    await this.app.vault.process(file, (content) => {
      // Re-checked inside the atomic update: an editor that started diverging since is left alone.
      if (!permitted() || content !== expected || this.views(file).some((view) => view.getViewData() !== content)) {
        // Returning identical text can still commit a write on some adapters.
        ownerBot: taskGuard?.abort?.();
        return content;
      }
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
    // Native property writes normalize CRLF on undo. Keep those on the same atomic path as apply.
    const crlf = /^---[ \t]*\r\n/u;
    if (!unchanged && !crlf.test(state.view ? state.content : state.disk)) {
      await this.app.fileManager.processFrontMatter(file, update);
      return true;
    }
    // The properties API cannot see the body, so the guarded update does the same property rewrite (the whole block
    // through `stringifyYaml`, body kept byte for byte) inside one atomic vault update that also checks the guard.
    let written = false;
    await this.app.vault.process(file, (content) => {
      if ((unchanged && !unchanged(content)) || this.views(file).some((view) => view.getViewData() !== content)) return content;
      const info = getFrontMatterInfo(content);
      const fields: unknown = info.exists ? parseYaml(info.frontmatter) ?? {} : {};
      // Unreadable properties are never rewritten; the properties API refuses them too.
      if (!isRecord(fields)) throw new WriteConflict();
      update(fields);
      written = true;
      const eol = info.exists && crlf.test(content) ? '\r\n' : '\n';
      const yaml = stringifyYaml(fields).replace(/\r?\n/gu, eol);
      return `---${eol}${yaml}---${eol}${info.exists ? content.slice(info.contentStart) : content}`;
    });
    return written;
  }

  async trash(path: string, expected: string, valid?: () => boolean): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    // Same view of the content as read(): unsaved editor text counts, so a note being typed into is kept.
    const state = await this.unsaved(file);
    if ((state.view ? state.content : state.disk) !== expected) return false;
    ownerBot: if (valid && (!valid() || file.path !== path || state.disk !== expected
      || this.views(file).some(view => view.getViewData() !== expected))) return false;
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
