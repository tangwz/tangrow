import { MarkdownView, TFile, type App } from 'obsidian';
import type { AssignmentAction, Destination, Row } from '../engine/assignment';
import type { ContextExclusions, exclusionReason } from '../engine/context';
import type { ObsidianEngineHost } from '../engine/obsidian-host';
import type { EngineRuntime } from '../engine/runtime';
import type { taskSubmissions } from '../engine/task-dialog';
import type { taskReview } from '../engine/task-review';
import type { TaskItem } from '../task-lists';
import type { Settings } from '../types';

type Preview = 'relay' | 'proactive';
type Brief = { planId?: string; preparedAt?: number };
interface TaskIndex {
  ready: boolean;
  tasks: readonly { path: string }[];
  notes: readonly { path: string; fields?: Record<string, unknown> | null }[];
  exclusions: ContextExclusions;
}

interface TaskInputs<Read, Index, Rows> {
  vault(): Pick<App['vault'], 'getAbstractFileByPath'>;
  cache(): Pick<App['metadataCache'], 'getFileCache'>;
  workspace(): Pick<App['workspace'], 'getLeavesOfType'>;
  engine(): Pick<EngineRuntime, 'assignment' | 'hasAssignment' | 'planTomorrow'>;
  reader(): Pick<ObsidianEngineHost, 'allowTaskEdit' | 'readForWrite' | 'read'>;
  settings(): Pick<Settings, 'taskOverviewPath' | 'inboxFolder'>;
  alive(): boolean;
  bot(): {
    taskAccess(consent?: string): boolean;
    tab: { delegateTask(row: Row, kind?: Preview): Promise<void>; openTasks(): Promise<void> } | null;
    delegate: { list: readonly { patch: Pick<Row, 'path' | 'line'>; state: string }[] };
    briefs: { unreadItem: Brief | undefined };
    linkReplan: NonNullable<Parameters<typeof taskReview>[3]>;
  } | null;
  botHost(): { index(): Index } | null;
  botIndexReady(): boolean;
  engineExclusions(): ContextExclusions;
  exclusionReason: typeof exclusionReason;
  manualTaskRows(index: Index | undefined): Rows;
  taskItems(): readonly TaskItem[];
  labels(): ReadonlyMap<string, Read>;
  indexTaskLabels(file: TFile): void;
  currentTaskRead(read: Read, file: TFile): boolean;
  taskReview(canRead: Parameters<typeof taskReview>[2], link: Parameters<typeof taskReview>[3]): ReturnType<typeof taskReview>;
  taskSubmissions(open: () => Promise<void> | undefined, t: (key: string) => string, brief: () => Brief | undefined): ReturnType<typeof taskSubmissions>;
  t(key: string): string;
  openEngineReview(id: string): Promise<void>;
}

export function createTasks<Read extends { lines: ReadonlyMap<number, string>; revision?: string }, Index extends TaskIndex, Rows>(
  input: TaskInputs<Read, Index, Rows>
) {
  const settle = async () => {
    for (let i = 0; i < 60 && input.alive() && !input.botHost()?.index().ready; i++) {
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
  };
  const canReadTask = (path: string, consent?: string) => {
    if (!input.alive() || !input.bot()?.taskAccess(consent)) return false;
    const file = input.vault().getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path) return false;
    const cached = input.cache().getFileCache(file);
    if (!cached || input.exclusionReason(path, cached.frontmatter, input.engineExclusions())) return false;
    return input.workspace().getLeavesOfType('markdown').every(({ view }) => !(view instanceof MarkdownView)
      || view.file !== file || !!input.reader().allowTaskEdit?.(path, view.getViewData()));
  };
  const review = input.taskReview(canReadTask,
    (previous, next, change) => input.bot()?.linkReplan(previous, next, change));

  const host = () => ({
    taskItems: () => input.taskItems(),
    handoffPreview: async (row: Row, kind: Preview) => { await input.bot()?.tab?.delegateTask(row, kind); },
    splitPreview: async (row: Row) => { await input.bot()?.tab?.delegateTask(row); },
    assignment: {
      retained: (id: string) => input.engine().hasAssignment(id),
      destination: (tag: string) => ({ overview: input.settings().taskOverviewPath, inbox: input.settings().inboxFolder, tag }),
      overviewSaved: async (path: string, expected: string | null) => {
        if (path !== input.settings().taskOverviewPath) return false;
        const state = await input.reader().readForWrite(path);
        return !state.fromEditor && state.content === expected;
      },
      overview: async (path: string) => {
        if (path !== input.settings().taskOverviewPath) throw new Error('Task overview changed');
        const current = await input.reader().read(path);
        if (!input.reader().allowTaskEdit?.(path, current ?? '')) throw new Error('Access changed');
        return current;
      },
      apply: async (action: AssignmentAction, dest: Destination, guard: () => boolean) => {
        await input.engine().assignment(action, dest, guard, settle);
        if (action.kind !== 'verify') await settle();
      }
    },
    checkedChild: (path: string, line: number) => {
      if (!input.alive() || !input.bot()?.taskAccess() || !input.botIndexReady()) return;
      if (path !== input.settings().taskOverviewPath && !input.bot()!.delegate.list.some(d =>
        d.patch.path === path && d.patch.line === line && (d.state === 'returned' || d.state === 'filed'))) return;
      const file = input.vault().getAbstractFileByPath(path);
      if (!(file instanceof TFile)) return;
      const cache = input.cache().getFileCache(file);
      if (input.exclusionReason(path, cache?.frontmatter, input.engineExclusions())
        || !cache?.listItems?.some(i => i.position.start.line === line && (i.task === 'x' || i.task === 'X'))) return;
      input.indexTaskLabels(file);
      const labels = input.labels().get(path);
      return labels && input.currentTaskRead(labels, file) ? labels.lines.get(line) : undefined;
    }
  });
  function taskRevision(path: string) {
    const file = input.vault().getAbstractFileByPath(path);
    const labels = input.labels().get(path);
    return file instanceof TFile && labels && input.currentTaskRead(labels, file) ? labels.revision : undefined;
  }
  const cards = () => ({
    ...review,
    planTomorrow: input.engine().planTomorrow,
    ...input.taskSubmissions(() => input.bot()?.tab?.openTasks(), key => input.t(key), () => input.bot()?.briefs.unreadItem),
    manualRows: () => input.bot()?.taskAccess() ? input.manualTaskRows(input.botHost()?.index()) : [],
    taskSnapshot: (path: string) => {
      const revision = canReadTask(path) && taskRevision(path);
      if (!revision) return;
      return () => {
        const current = taskRevision(path);
        return current === undefined ? undefined : current === revision;
      };
    },
    taskLines: (target?: string) => {
      if (target !== undefined) {
        if (!canReadTask(target)) return [];
        const file = input.vault().getAbstractFileByPath(target);
        const labels = input.labels().get(target);
        if (!(file instanceof TFile) || !labels || !input.currentTaskRead(labels, file)) return [];
        return [...labels.lines].map(([line, original]) => ({ path: target, line, original }));
      }
      const index = input.botHost()?.index();
      if (!index?.ready || !input.bot()?.taskAccess()) return [];
      const allowed = new Set(index.notes.filter(n => !input.exclusionReason(n.path, n.fields, index.exclusions)).map(n => n.path));
      // The open-task snapshot omits completed rows that can collide with a new result.
      return [...new Set(index.tasks.map(task => task.path))].flatMap(path => allowed.has(path)
        ? [...input.labels().get(path)?.lines ?? []].map(([line, original]) => ({ path, line, original })) : []);
    },
    review: (id: string) => input.openEngineReview(id)
  });
  return { settle, canReadTask, review, host, cards };
}
