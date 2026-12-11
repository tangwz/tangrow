import { inFolder } from './model';
import type { WorkbenchArea, WorkbenchProject } from './project-workbench-data';
import { parseTaskDisplay } from './task-display';
import type { TaskItem, TaskOwner } from './task-lists';
import type { Settings, TagPreferences, TaskSummary, TaskViewData, TaskViewState } from './types';

export interface TaskNoteInfo {
  name: string;
  modified: number;
  /** `YYYY-MM-DD` when the note is a daily note. */
  daily: string | null;
}

/** Daily notes written from a week before tasks were first tracked still count as places for new tasks. */
export function sortScopeStart(tasksSince: string): string {
  const time = Date.parse(`${tasksSince}T00:00:00Z`);
  return Number.isFinite(time) ? new Date(time - 7 * 86_400_000).toISOString().slice(0, 10) : tasksSince;
}

/** The `journal-date` of a note stamped as a daily journal; `journal: Daily` (as Tangrow writes it) matches in any case. */
export function stampedDailyDate(fields: Record<string, unknown> | undefined): string | null {
  const journal = fields?.journal;
  return typeof journal === 'string' && journal.trim().toLowerCase() === 'daily' ? readTasksSince(fields?.['journal-date']) : null;
}

export function readTasksSince(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 02-30 over into March; only a real calendar day round-trips.
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

/**
 * Joins the open-task index with the existing project and area membership. Membership rules are those of the
 * project and area details; the task view adds no new ones.
 */
export function buildTaskViewData(
  tasks: readonly TaskSummary[],
  para: { projects: readonly WorkbenchProject[]; areas: readonly WorkbenchArea[] },
  note: (path: string) => TaskNoteInfo | undefined,
  settings: Pick<Settings, 'taskOverviewPath' | 'inboxFolder'>,
  tasksSince: string
): TaskViewData {
  const key = (path: string, line: number) => `${path}\u0000${line}`;
  const projects = new Map<string, TaskOwner[]>();
  const areas = new Map<string, TaskOwner[]>();
  const add = (index: Map<string, TaskOwner[]>, owner: TaskOwner, path: string, line: number) => {
    const list = index.get(key(path, line)) ?? [];
    if (!list.some((entry) => entry.path === owner.path)) list.push(owner);
    index.set(key(path, line), list);
  };
  for (const project of para.projects) for (const task of project.tasks) if (!task.done) add(projects, { path: project.path, name: project.name }, task.path, task.line);
  for (const area of para.areas) for (const task of area.tasks) if (!task.done) add(areas, { path: area.path, name: area.name }, task.path, task.line);
  const since = sortScopeStart(tasksSince);
  const items: TaskItem[] = [];
  let pending = 0;
  for (const task of tasks) {
    if (task.done) continue;
    const info = note(task.path);
    if (!info) continue;
    if (task.labelPending) pending++;
    const id = key(task.path, task.line);
    items.push({
      key: id, path: task.path, line: task.line, noteName: info.name, modified: info.modified, status: task.status ?? ' ',
      label: task.text, pending: task.labelPending === true, display: parseTaskDisplay(task.labelPending ? '' : task.text),
      projects: projects.get(id) ?? [], areas: areas.get(id) ?? [],
      inSortScope: task.path === settings.taskOverviewPath || inFolder(task.path, settings.inboxFolder) || (info.daily !== null && info.daily >= since)
    });
  }
  const open = (project: Pick<WorkbenchProject, 'status'>) => project.status !== 'done' && project.status !== 'archived';
  return {
    items,
    areas: para.areas.map((area) => ({ path: area.path, name: area.name, projects: area.projects.filter(open).map(({ path, name }) => ({ path, name })) })),
    projects: para.projects.filter((project) => open(project) && !project.areaPath).map(({ path, name }) => ({ path, name })),
    pending
  };
}

function stringList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= 400))].slice(0, limit);
}

export function readTagPreferences(value: unknown): TagPreferences {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const keys = (entries: unknown) => [...new Set(stringList(entries, 500).map((tag) => tag.replace(/^#/, '').normalize('NFC').toLowerCase()))];
  return { pinned: keys(raw.pinned), expanded: keys(raw.expanded), collapsed: raw.collapsed === true };
}

export function readTaskViewState(value: unknown): TaskViewState {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const list = typeof raw.list === 'string' && raw.list.length <= 400 && /^(?:unsorted|today|upcoming|ready|later|(?:project|area):.+)$/.test(raw.list) ? raw.list : 'today';
  return { list, collapsed: stringList(raw.collapsed, 500) };
}
