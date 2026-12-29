import { MarkdownView, TFile, type App } from 'obsidian';
import type { ContextExclusions, ContextReader } from '../engine/context';
import type { WorkbenchProject } from '../project-workbench-data';
import type { Settings, TaskSummary } from '../types';

interface Labels {
  revision?: string;
  lines: ReadonlyMap<number, string>;
  duplicates?: ReadonlyMap<number, string>;
}

interface NoteInputs<Read> {
  inFolder(path: string, folder: string): boolean;
  vault(): Pick<App['vault'], 'getAbstractFileByPath' | 'getMarkdownFiles'>;
  cache(): Pick<App['metadataCache'], 'getFileCache'> & { resolved?: boolean; inProgressTaskCount?: number };
  workspace(): Pick<App['workspace'], 'layoutReady' | 'getLeavesOfType'>;
  reader(): ContextReader;
  settings(): Pick<Settings, 'projectFolder' | 'laterTag'>;
  engineExclusions(): ContextExclusions;
  externalLinksReady(): boolean;
  indexRevision(): number | undefined;
  questionRevision(path: string): number | undefined;
  established(): boolean | undefined;
  tasks(): TaskSummary[];
  projects(): WorkbenchProject[];
  labels(): ReadonlyMap<string, Read>;
  currentTaskRead(read: Read, file: TFile): boolean;
  canReadTask(path: string): boolean;
}

export function createNotes<Read extends Labels>(input: NoteInputs<Read>) {
  const botIndexReady = () => {
    const cache = input.cache();
    if (!input.workspace().layoutReady || cache.resolved === false) return false;
    if (cache.inProgressTaskCount !== undefined) return cache.inProgressTaskCount === 0;
    return input.externalLinksReady() || cache.resolved === true;
  };
  const inspectNote = (path: string) => {
    const file = input.vault().getAbstractFileByPath(path);
    if (!file) return { file: null, note: null };
    if (!(file instanceof TFile) || file.path !== path || file.extension !== 'md') return;
    const cached = input.cache().getFileCache(file);
    if (!cached) return;
    const revision = file.stat.mtime + '/' + file.stat.size + '/' + input.questionRevision(path);
    return { file, note: { exclusions: input.engineExclusions(), revision, fields: cached.frontmatter } };
  };

  const notes = {
    indexRevision: () => JSON.stringify([input.indexRevision(), input.settings().projectFolder, input.engineExclusions()]),
    index: () => {
      let ready = botIndexReady();
      const notes = input.vault().getMarkdownFiles().map(file => {
        const cached = input.cache().getFileCache(file);
        if (!cached || file.parent && input.inFolder(file.parent.path, input.settings().projectFolder)
          && !input.inFolder(file.path, file.parent.path)) ready = false;
        return { path: file.path, modified: file.stat.mtime, created: file.stat.ctime, fields: cached?.frontmatter, referenceLinks: cached?.referenceLinks };
      });
      const tasks = input.tasks();
      const hidden = new Set<string>();
      if (input.established()) for (const { view } of input.workspace().getLeavesOfType('markdown')) {
        if (view instanceof MarkdownView && view.file && input.labels().has(view.file.path)
          && !input.canReadTask(view.file.path)) hidden.add(view.file.path);
      }
      return {
        ready, laterTag: input.settings().laterTag, projectFolder: input.settings().projectFolder,
        projectObject: (path: string) => input.vault().getAbstractFileByPath(path),
        tasks: hidden.size ? tasks.filter(task => !hidden.has(task.path)) : tasks, projects: input.projects(), exclusions: input.engineExclusions(), notes,
        duplicateRevision: (task: Pick<TaskSummary, 'path' | 'line'>) => input.labels().get(task.path)?.duplicates?.get(task.line),
        original: (task: TaskSummary) => input.labels().get(task.path)?.lines.get(task.line)
      };
    },
    note: (path: string) => botIndexReady() ? inspectNote(path)?.note ?? null : null,
    followFile: (path: string) => {
      const file = inspectNote(path)?.file;
      const read = input.labels().get(path);
      if (file && read?.revision && input.currentTaskRead(read, file)) return { file, revision: read.revision };
    },
    currentFields: async (path: string) => {
      const text = await input.reader().read(path);
      if (text === null) return null;
      const { fields } = input.reader().split(text);
      return !fields && /^---[ \t]*\r?\n/u.test(text) ? null : { fields };
    },
    read: async (path: string) => {
      const text = await input.reader().read(path);
      if (text === null) return null;
      const parts = input.reader().split(text);
      if (parts.fields === null && /^---[ \t]*\r?\n/u.test(text)) return null;
      const header = text.slice(0, text.length - parts.body.length);
      return { ...parts, lineOffset: header.split('\n').length - 1 };
    }
  };
  return { botIndexReady, inspectNote, notes };
}
