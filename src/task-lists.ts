import { calendarDay, type TaskDisplay, type TaskPriority } from './task-display';
import { tagMatches } from './tag-index';

/** The task view's derived lists. None is stored; each is recomputed from the notes. */
export const TASK_LISTS = ['unsorted', 'today', 'upcoming', 'ready', 'later'] as const;
export type TaskListId = typeof TASK_LISTS[number];

export interface TaskOwner { path: string; name: string }

export interface TaskItem {
  key: string;
  path: string;
  line: number;
  noteName: string;
  /** Note modification time, for ordering newly written tasks first. */
  modified: number;
  status: string;
  label: string;
  /** The label is still being read; only the location is known. */
  pending: boolean;
  display: TaskDisplay;
  projects: TaskOwner[];
  areas: TaskOwner[];
  /** In the task overview, the inbox, or a daily note written since tasks were first tracked. */
  inSortScope: boolean;
}

export interface TaskGroup {
  id: string;
  /** Interface text to translate, or a note, project or area name shown as is. */
  title: { source: string } | { name: string } | { day: string } | { month: string };
  items: TaskItem[];
  collapsed?: boolean;
  /** Only for today's planned group: shows the original day of overdue plans. */
  kind?: 'overdue' | 'planned' | 'due';
}

const PRIORITY_ORDER: Record<TaskPriority | 'none', number> = { highest: 0, high: 1, medium: 2, none: 3, low: 4, lowest: 5 };
const DAY = 86_400_000;
const UPCOMING_DAYS = 60;

export function isLater(item: Pick<TaskItem, 'display'>, laterTag: string): boolean {
  return laterTag !== '' && item.display.tags.some((tag) => tag.slice(1).normalize('NFC').toLowerCase() === laterTag.normalize('NFC').toLowerCase());
}

export function taskList(item: TaskItem, today: Date, laterTag: string): TaskListId {
  if (isLater(item, laterTag)) return 'later';
  const day = calendarDay(today);
  const { scheduled, due, start } = item.display;
  if ((scheduled && scheduled.getTime() <= day) || (due && due.getTime() <= day)) return 'today';
  if ((scheduled && scheduled.getTime() > day) || (start && start.getTime() > day)) return 'upcoming';
  if (!scheduled && !due && !start && !item.projects.length && !item.areas.length && item.inSortScope) return 'unsorted';
  return 'ready';
}

function compareWork(left: TaskItem, right: TaskItem): number {
  return Number(right.status === '/') - Number(left.status === '/')
    || PRIORITY_ORDER[left.display.priority ?? 'none'] - PRIORITY_ORDER[right.display.priority ?? 'none']
    || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) || left.line - right.line;
}

function byName(left: TaskOwner, right: TaskOwner): number {
  return left.name.localeCompare(right.name) || (left.path < right.path ? -1 : 1);
}

function isoDay(time: number): string { return new Date(time).toISOString().slice(0, 10); }

export function groupTaskList(list: TaskListId, items: readonly TaskItem[], today: Date): TaskGroup[] {
  const day = calendarDay(today);
  if (list === 'today') {
    const overdue: TaskItem[] = [];
    const planned: TaskItem[] = [];
    const due: TaskItem[] = [];
    for (const item of items) {
      const { scheduled, due: deadline } = item.display;
      if (deadline && deadline.getTime() < day) overdue.push(item);
      else if (scheduled && scheduled.getTime() <= day) planned.push(item);
      else due.push(item);
    }
    return ([['overdue', 'Overdue', overdue], ['planned', 'Planned for today', planned], ['due', 'Due today', due]] as const)
      .filter(([, , entries]) => entries.length)
      .map(([kind, source, entries]) => ({ id: kind, kind, title: { source }, items: [...entries].sort(compareWork) }));
  }
  if (list === 'upcoming') {
    const groups = new Map<string, TaskGroup>();
    const dated = items.map((item) => {
      const { scheduled, start } = item.display;
      const time = scheduled && scheduled.getTime() > day ? scheduled.getTime() : start?.getTime() ?? scheduled?.getTime() ?? day;
      return { item, time };
    }).sort((left, right) => left.time - right.time || compareWork(left.item, right.item));
    for (const { item, time } of dated) {
      const iso = isoDay(time);
      const id = time - day <= UPCOMING_DAYS * DAY ? `day:${iso}` : `month:${iso.slice(0, 7)}`;
      const group = groups.get(id) ?? { id, title: id.startsWith('day:') ? { day: iso } : { month: iso.slice(0, 7) }, items: [] };
      group.items.push(item);
      groups.set(id, group);
    }
    return [...groups.values()];
  }
  if (list === 'ready') {
    const groups = new Map<string, TaskGroup>();
    const owners: Array<[string, TaskOwner, 'project' | 'area']> = [];
    const other: TaskItem[] = [];
    for (const item of items) {
      const project = [...item.projects].sort(byName)[0];
      const area = [...item.areas].sort(byName)[0];
      const owner = project ? ['project', project] as const : area ? ['area', area] as const : null;
      if (!owner) { other.push(item); continue; }
      const id = `${owner[0]}:${owner[1].path}`;
      if (!groups.has(id)) {
        groups.set(id, { id, title: { name: owner[1].name }, items: [] });
        owners.push([id, owner[1], owner[0]]);
      }
      groups.get(id)!.items.push(item);
    }
    owners.sort((left, right) => Number(left[2] === 'area') - Number(right[2] === 'area') || byName(left[1], right[1]));
    const result = owners.map(([id]) => ({ ...groups.get(id)!, items: groups.get(id)!.items.sort(compareWork) }));
    if (other.length) result.push({ id: 'other', title: { source: 'Other notes' }, items: [...other].sort(compareWork), collapsed: true });
    return result;
  }
  if (list === 'unsorted') {
    const sorted = [...items].sort((left, right) => right.modified - left.modified
      || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) || right.line - left.line);
    return sorted.length ? [{ id: 'unsorted', title: { source: 'To sort' }, items: sorted }] : [];
  }
  const sorted = [...items].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) || left.line - right.line);
  return sorted.length ? [{ id: 'later', title: { source: 'Later' }, items: sorted }] : [];
}

/** A project's tasks, grouped by the note they are written in. */
export function groupProjectTasks(items: readonly TaskItem[]): TaskGroup[] {
  const groups = new Map<string, TaskGroup>();
  for (const item of [...items].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0) || left.line - right.line)) {
    const id = `note:${item.path}`;
    const group = groups.get(id) ?? { id, title: { name: item.noteName }, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  return [...groups.values()];
}

/**
 * An area's own tasks first, then the tasks of each project that serves it. Area details are unchanged. Each task
 * appears once, as the area's count counts it: under the area itself if it is the area's own task, else under the
 * first serving project by name; its other owners show as markers on the row.
 */
export function groupAreaTasks(area: TaskOwner, items: readonly TaskItem[], projects: readonly TaskOwner[]): TaskGroup[] {
  const own = items.filter((item) => item.areas.some((entry) => entry.path === area.path));
  const groups: TaskGroup[] = own.length ? [{ id: `area:${area.path}`, title: { name: area.name }, items: [...own].sort(compareWork) }] : [];
  const placed = new Set(own.map((item) => item.key));
  for (const project of [...projects].sort(byName)) {
    const tasks = items.filter((item) => !placed.has(item.key) && item.projects.some((entry) => entry.path === project.path));
    for (const item of tasks) placed.add(item.key);
    if (tasks.length) groups.push({ id: `project:${project.path}`, title: { name: project.name }, items: [...tasks].sort(compareWork) });
  }
  return groups;
}

export interface TagFacet { tag: string; segment: string; count: number; hasChildren: boolean }

/**
 * Tags used in the current list, one level at a time: top level first, then the children of `parent`.
 * The later tag is a status, not a topic, so a task carrying it is not counted under it. Its child tags (such as
 * `#later/someday`) do not put a task in Later, so they are offered like any other tag.
 */
export function taskTagFacets(items: readonly TaskItem[], parent: string | null, laterTag: string, assignmentTag = ''): TagFacet[] {
  const prefix = parent ? `${parent.replace(/^#/, '').normalize('NFC').toLowerCase()}/` : '';
  const facets = new Map<string, { tag: string; tasks: Set<string>; deeper: boolean }>();
  const later = laterTag.normalize('NFC').toLowerCase();
  for (const item of items) {
    for (const raw of item.display.tags) {
      const tag = raw.slice(1);
      const key = tag.normalize('NFC').toLowerCase();
      if ((later && key === later) || key === assignmentTag.normalize('NFC').toLowerCase()) continue;
      if (!key.startsWith(prefix)) continue;
      const depth = prefix.split('/').length - 1;
      const parts = tag.split('/');
      const facetKey = key.split('/').slice(0, depth + 1).join('/');
      const facet = facets.get(facetKey) ?? { tag: parts.slice(0, depth + 1).join('/'), tasks: new Set<string>(), deeper: false };
      facet.tasks.add(item.key);
      if (parts.length > depth + 1) facet.deeper = true;
      facets.set(facetKey, facet);
    }
  }
  return [...facets.values()].map(({ tag, tasks, deeper }) => ({ tag, segment: tag.slice(tag.lastIndexOf('/') + 1), count: tasks.size, hasChildren: deeper }))
    .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
}

export function filterByTag(items: readonly TaskItem[], tag: string | null): TaskItem[] {
  return tag ? items.filter((item) => tagMatches(item.display.tags, tag)) : [...items];
}

function isoOffset(days: number, from = new Date()): string {
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, 12);
  return isoDay(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
}

/** Days offered while a task is dragged: today and the seven after it. */
export function dragPlanDays(today: Date): string[] {
  return Array.from({ length: 8 }, (_, days) => isoOffset(days, today));
}

/**
 * The plan date a list or group stands for, or `null` when it names no single day: a deadline group, a month, or a
 * project is not a day to plan for.
 */
export function planDateOfGroup(list: string, group: string | null, today: Date): string | null {
  if (list === 'today' && (group === null || group === 'planned')) return isoOffset(0, today);
  return list === 'upcoming' && group?.startsWith('day:') ? group.slice('day:'.length) : null;
}

/** Range offered by the detail's date inputs. Years typed digit by digit (0002, 0020, 0202) fall outside it. */
export const DATE_INPUT_MIN = '1900-01-01';
export const DATE_INPUT_MAX = '2999-12-31';

/**
 * What a date input's value means for the task: a date to write, `null` to remove the date (the field was
 * cleared), or `undefined` to write nothing because the value is incomplete or out of range. An empty value with
 * `badInput` set means a segment was deleted (Chromium reports half-typed dates as empty): that keeps the date.
 */
export function dateInputValue(value: string, badInput = false): string | null | undefined {
  if (value === '') return badInput ? undefined : null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < DATE_INPUT_MIN || value > DATE_INPUT_MAX) return undefined;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : undefined;
}

/** Quick plan days: tomorrow, this Saturday (today at the weekend), next Monday. */
export function quickPlanDays(today: Date): { today: string; tomorrow: string; weekend: string; nextWeek: string } {
  const weekday = today.getDay();
  const toSaturday = weekday === 0 || weekday === 6 ? 0 : 6 - weekday;
  const toMonday = ((8 - weekday) % 7) || 7;
  return { today: isoOffset(0, today), tomorrow: isoOffset(1, today), weekend: isoOffset(toSaturday, today), nextWeek: isoOffset(toMonday, today) };
}

/**
 * Counts for the list navigation, keyed by list id, `project:path` and `area:path`. An area list shows its own
 * tasks and those of the projects serving it, so its count uses the same union, each task once.
 */
export function taskNavCounts(items: readonly TaskItem[], areas: ReadonlyArray<TaskOwner & { projects: readonly TaskOwner[] }>, today: Date, laterTag: string): Map<string, number> {
  const served = new Map<string, string[]>();
  for (const area of areas) for (const project of area.projects) served.set(project.path, [...served.get(project.path) ?? [], area.path]);
  const counts = new Map<string, number>();
  const add = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const item of items) {
    if (item.pending) continue;
    add(taskList(item, today, laterTag));
    const ids = new Set<string>();
    for (const owner of item.projects) {
      ids.add(`project:${owner.path}`);
      for (const area of served.get(owner.path) ?? []) ids.add(`area:${area}`);
    }
    for (const owner of item.areas) ids.add(`area:${owner.path}`);
    for (const id of ids) add(id);
  }
  return counts;
}
