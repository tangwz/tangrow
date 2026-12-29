import { getFrontMatterInfo, TFile, TFolder, type App } from 'obsidian';
import type { ContextExclusions, exclusionReason } from '../engine/context';
import type { JournalEvent } from '../engine/journal';
import type { memoryWrites } from '../engine/memory-writes';
import type { ObsidianEngineHost } from '../engine/obsidian-host';
import type { ProjectIdUndo, projectIdUndo, projectNoteWithId } from '../engine/project-note';
import type { EngineRuntime } from '../engine/runtime';
import type { Settings } from '../types';
import type { createNotes } from './notes';

type Scope = Parameters<typeof memoryWrites>[2];
interface MemoryInputs {
  vault(): Pick<App['vault'], 'getAbstractFileByPath' | 'read'>;
  cache(): Pick<App['metadataCache'], 'getFileCache'>;
  workspace(): Pick<App['workspace'], 'ensureSideLeaf'>;
  engine(): Pick<EngineRuntime, 'appendJournal' | 'changeSets' | 'ownDevice' | 'undo'>;
  reader(): Pick<ObsidianEngineHost, 'factGeneration' | 'factVersion' | 'allowMemory' | 'read' | 'readForWrite'
    | 'split' | 'replace' | 'saveTask'>;
  settings(): Pick<Settings, 'supportFolder' | 'language'>;
  alive(): boolean;
  bot(): {
    established: boolean;
    memory: { path(): string | undefined; scope: Scope };
    questions: { revision(path: string): number };
    access(log: false): string | undefined;
  } | null;
  engineDevice(): string;
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, value: string): void;
  engineExclusions(): ContextExclusions;
  exclusionReason: typeof exclusionReason;
  projectNoteWithId: typeof projectNoteWithId;
  projectIdUndo: typeof projectIdUndo;
  memoryWrites(scope: Scope): ReturnType<typeof memoryWrites>;
}

export function createMemory(input: MemoryInputs) {
  // The editor can return to the exact same bytes before autosave.
  // Keep only a vault-local generation, never the edit or note path.
  const memoryGeneration = 'tangrow-bot-memory-generation-v1';
  let generationFailed = false;
  input.reader().factGeneration = () => input.loadLocalStorage(memoryGeneration);
  input.reader().factVersion = path => {
    const file = input.vault().getAbstractFileByPath(path);
    if (generationFailed || !(file instanceof TFile) || file.path !== path) return;
    const generation = input.reader().factGeneration?.();
    if (generation != null && typeof generation !== 'string') return;
    return JSON.stringify([file.stat.ctime, file.stat.mtime, file.stat.size, generation]);
  };
  const memoryEdited = (path: string) => {
    if (!input.bot()?.established || path !== input.bot()!.memory.path()) return;
    try { input.saveLocalStorage(memoryGeneration, crypto.randomUUID()); }
    catch { generationFailed = true; }
  };

  const port = (inspectNote: ReturnType<typeof createNotes>['inspectNote'], settle: () => Promise<void>) => ({
    inspect: inspectNote,
    path: (day?: string) => {
      const root = input.settings().supportFolder + '/';
      const names = day ? ['Bot 日志/' + day + '.md', 'Bot log/' + day + '.md'] : ['Bot 记忆.md', 'Bot memory.md'];
      if (input.settings().language === 'en') names.reverse();
      return root + (names.find(name => input.vault().getAbstractFileByPath(root + name)) ?? names[0]!);
    },
    read: async (path: string, grant: string) => {
      if (!input.reader().allowMemory?.(path, null, grant, false)) throw new Error('Access changed');
      const content = await input.reader().read(path);
      if (!input.reader().allowMemory!(path, content, grant, false)) throw new Error('Access changed');
      return content;
    },
    log: (row: JournalEvent) => input.engine().appendJournal(row),
    identify: async (path: string, id: string, valid: () => boolean, remember: (undo: ProjectIdUndo) => void): Promise<boolean | 'check'> => {
      const file = input.vault().getAbstractFileByPath(path);
      if (!(file instanceof TFile) || !valid()) return false;
      const state = await input.reader().readForWrite(path);
      if (state.fromEditor || state.content === null || !valid()) return false;
      const content = state.content;
      const { fields, body } = input.reader().split(content);
      if (input.exclusionReason(path, fields, input.engineExclusions()) || !fields && getFrontMatterInfo(content).exists) return false;
      const next = input.projectNoteWithId(content, id, fields);
      if (!next) return false;
      const checked = input.reader().split(next);
      if (checked.fields?.tangrow_id !== id || checked.body !== body) return false;
      if (!await input.reader().replace(path, content, next, () => valid() && input.vault().getAbstractFileByPath(path) === file)) return false;
      if (await input.vault().read(file) !== next) return 'check';
      const { ctime, mtime, size } = file.stat;
      remember(input.projectIdUndo(input.reader(), path, id, content, next, () =>
        input.alive() && file.path === path && input.vault().getAbstractFileByPath(path) === file
        && file.stat.ctime === ctime && file.stat.mtime === mtime && file.stat.size === size));
      for (let i = 0; i < 60 && input.alive(); i++) {
        if (file.path !== path || input.vault().getAbstractFileByPath(path) !== file) return 'check';
        if (input.cache().getFileCache(file)?.frontmatter?.tangrow_id === id) return true;
        await new Promise(resolve => window.setTimeout(resolve, 50));
      }
      return 'check';
    },
    settle,
    fileVersion: input.reader().factVersion,
    device: () => input.engineDevice(),
    persistSource: async (row: JournalEvent, body: string, valid: () => boolean) => {
      const { path, grant, day } = row;
      const allowed = () => valid() && !!input.reader().allowMemory?.(path, null, grant, true);
      if (!allowed()) return false;
      const raw = await input.reader().read(path);
      if (!raw) return false;
      const parts = input.reader().split(raw);
      if (parts.body !== body || parts.fields?.tangrow_bot_log !== day) return false;
      // A journal append may have changed only a dirty MarkdownView.
      // Flush that exact version and verify every view and the disk.
      return !!await input.reader().saveTask?.(path, raw, () =>
        allowed() && !!input.reader().allowMemory?.(path, raw, grant, true));
    },
    sourceStamp: (path: string) => {
      const file = input.vault().getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.path !== path) return;
      return JSON.stringify([file.stat.mtime, file.stat.size, input.bot()?.questions.revision(path),
        input.engineExclusions(), input.cache().getFileCache(file)?.frontmatter?.tangrow_ai]);
    },
    source: async (row: JournalEvent) => {
      if (!input.reader().allowMemory?.(row.path, null, row.grant, true)) return;
      const raw = await input.reader().read(row.path);
      if (!raw || !input.reader().allowMemory!(row.path, raw, row.grant, true)) return;
      const { body, fields } = input.reader().split(raw);
      if (fields?.tangrow_bot_log === row.day) return body;
    },
    owned: (grant: string) => input.engine().changeSets().flatMap(entry => {
      const change = entry.record.changes[0];
      if (entry.source !== 'bot' || !input.engine().ownDevice(entry) || entry.record.state !== 'applied'
        || change?.kind !== 'update-bot-memory' || !change.fact || !change.replacement
        || input.bot()?.access(false) !== grant || change.target !== input.bot()!.memory.path()
        || entry.record.items[change.id]?.status !== 'done') return [];
      return [{ section: change.section, line: change.line, raw: change.replacement, day: change.fact.day, id: change.fact.id }];
    }),
    ...input.memoryWrites(() => input.bot()?.memory.scope()),
    undo: async (id: string) => !!(await input.engine().undo(id)).undone.length,
    folder: async (path: string) => {
      const folder = input.vault().getAbstractFileByPath(path);
      if (!(folder instanceof TFolder)) throw new Error('Missing log folder');
      const leaf = await input.workspace().ensureSideLeaf('file-explorer', 'left', { active: true });
      const explorer = leaf.view as { revealInFolder?(folder: TFolder): void };
      if (!explorer.revealInFolder) throw new Error('File explorer unavailable');
      explorer.revealInFolder(folder);
    }
  });
  return { memoryEdited, port };
}
