import { exclusionReason, folderExclusion } from '../engine/context';
import { parseTaskDisplay } from '../task-display';
import { isLater } from '../task-lists';
import { dayKey } from '../model';
import type { BotHost, BotIndex } from './host';
import { validFolder, type Grants } from './store';

const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;
const taskKey = (task: { path: string; line: number }) => JSON.stringify([task.path, task.line]);

function ordinaryNotes(index: BotIndex) {
  return new Map(index.notes.filter(note => !exclusionReason(note.path, note.fields, index.exclusions))
    .map(note => [note.path, note.modified]));
}

function tasksFor(index: BotIndex, notes: Map<string, number>, today: string, preview: boolean) {
  const now = Date.parse(today);
  const next = day(new Date(now + 86400000))!;
  const soon = day(new Date(now + 3 * 86400000))!;
  let loading = !index.ready;
  const tasks = index.tasks.flatMap(task => {
    if (task.done || !notes.has(task.path)) return [];
    if (task.labelPending) { loading = true; return []; }
    const display = parseTaskDisplay(task.text);
    if (isLater({ display }, index.laterTag)) return [];
    const planned = day(display.scheduled);
    const due = day(display.due);
    const current = !!((planned && planned <= today) || (due && due <= today));
    if (!current && (preview || (planned !== next && (!due || due > soon)))) return [];
    return [{
      key: taskKey(task), title: display.title || task.text, raw: index.original(task) ?? task.text,
      planned, due, overdue: !!due && due < today, current
    }];
  });
  return { loading, tasks };
}

export function preview(host: BotHost) {
  const index = host.index();
  return tasksFor(index, ordinaryNotes(index), host.today(), true);
}

function folderOptions(notes: Map<string, number>) {
  const counts = new Map<string, number>();
  for (const path of notes.keys()) {
    for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {
      const folder = path.slice(0, end);
      if (validFolder(folder)) counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([path, count]) => ({ path, count }));
}

export function distinctFolders(folders: string[]): string[] {
  return [...new Set(folders)].filter(path => !folders.some(parent => path.startsWith(parent + '/')));
}

function memoryPreview(body: string, relevant: Set<string>) {
  let include = false;
  const lines: string[] = [];
  for (const text of body.split(/\r?\n/)) {
    const heading = /^#+\s+(.+)$/.exec(text)?.[1]?.trim();
    if (heading) {
      const project = /^(?:项目|Project)\s*·\s*(.+)$/.exec(heading)?.[1];
      include = project ? relevant.has(project) : ['你定的', '关于你', 'Your rules', 'About you'].includes(heading);
      if (include || project) lines.push(heading);
    } else if (include && text.trim()) lines.push(text);
  }
  return lines;
}

function logFacts(body: string) {
  let facts = false;
  const lines: string[] = [];
  for (const text of body.split(/\r?\n/)) {
    const heading = /^#+\s+(.+)$/.exec(text)?.[1]?.trim();
    if (heading) facts = /^(今天发生的事|What happened today|Today's events)$/i.test(heading);
    else if (facts && text.trim() && !/你定的|关于你|记忆|新记|顶掉|合并 ·|移出 ·|your rules|about you|memor(?:y|ies)|previously:/i.test(text)) lines.push(text);
  }
  return lines.slice(-60);
}

async function specialSources(host: BotHost, index: BotIndex, today: string, relevant: Set<string>) {
  const { supportFolder, ...rules } = index.exclusions;
  const prefix = supportFolder + '/';
  const candidates = index.notes.filter(note => supportFolder && note.path.startsWith(prefix)
    && !exclusionReason(note.path, note.fields, rules));
  const memory = candidates.find(note => ['Bot 记忆.md', 'Bot memory.md'].includes(note.path.slice(prefix.length)));
  const logs = candidates.flatMap(note => {
    const date = /^(?:Bot 日志|Bot log)\/(\d{4}-\d{2}-\d{2})\.md$/.exec(note.path.slice(prefix.length))?.[1];
    return date && date < today ? [{ path: note.path, date }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date));
  const read = async (path?: string) => {
    if (!path) return '';
    const note = await host.read(path);
    return note && !exclusionReason(path, note.fields, rules) ? note.body : '';
  };
  const [content, log] = await Promise.all([read(memory?.path), read(logs[0]?.path)]);
  return { memory: memoryPreview(content, relevant), log: logFacts(log), logDate: logs[0]?.date };
}

export function connections(host: BotHost) {
  return host.connections().filter(c => c.id && c.id !== 'doubao-cli' && c.recipient).map(c => ({ ...c }));
}

export async function review(host: BotHost) {
  const index = host.index();
  const today = host.today();
  const notes = ordinaryNotes(index);
  const { tasks, loading } = tasksFor(index, notes, today, false);
  const current = new Set(tasks.filter(t => t.current).map(t => t.key));
  const relevant = new Set<string>();
  const projects = index.projects.flatMap(project => {
    if (project.status !== 'open' || folderExclusion(project.path, index.exclusions)
      || (project.notePath && !notes.has(project.notePath))) return [];
    const modified = [project.notePath, ...project.notes.map(note => note.path)]
      .reduce((latest, path) => path ? Math.max(latest, notes.get(path) ?? 0) : latest, 0);
    if (!modified && project.notes.length) return [];
    const open = project.tasks.filter(task => !task.done && notes.has(task.path));
    if (open.some(task => current.has(taskKey(task)))) relevant.add(project.name);
    return [{ name: project.name, open: open.length, modified: modified ? dayKey(modified) : null }];
  });
  const special = await specialSources(host, index, today, relevant);
  return { today, loading, tasks, projects, folders: folderOptions(notes), connections: connections(host), ...special };
}

export type Review = Awaited<ReturnType<typeof review>>;

export type Source = { kind: 'note'; path: string } | { kind: 'memory' } | { kind: 'log'; fromMemory?: boolean };

export function permitted(host: BotHost, grants: Grants, source: Source, selected?: readonly string[]) {
  if (source.kind === 'memory') return !selected && grants.memory;
  if (source.kind === 'log') return !selected && grants.log && (!source.fromMemory || grants.memory);
  const allowed = selected ? selected.includes(source.path) : grants.folders.some(folder => source.path.startsWith(folder + '/'));
  if (!allowed) return false;
  const index = host.index();
  const note = index.notes.find(n => n.path === source.path);
  return !!note && !exclusionReason(note.path, note.fields, index.exclusions);
}
