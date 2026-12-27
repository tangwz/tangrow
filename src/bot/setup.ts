import { exclusionReason, folderExclusion, type ContextExclusions } from '../engine/context';
import { parseTaskDisplay } from '../task-display';
import { indexedTaskLabel } from '../task-tools';
import { isLater } from '../task-lists';
import { dayKey } from '../model';
import type { BotHost, BotIndex } from './host';
import { VaultLinks } from './links';
import { markdownBlocks } from './markdown';
import { validFolder, type Grants } from './store';
import { localDateKey } from '../memory-format';

const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;
const taskKey = (task: { path: string; line: number }) => JSON.stringify([task.path, task.line]);

export function ordinaryNotes(index: BotIndex) {
  return new Map(index.notes.filter(note => !exclusionReason(note.path, note.fields, index.exclusions))
    .map(note => [note.path, note.modified]));
}

function tasksFor(index: BotIndex, notes: Map<string, number>, today: string, preview: boolean, dependencies?: Set<string>) {
  const now = Date.parse(today);
  const next = day(new Date(now + 86400000))!;
  const soon = day(new Date(now + 3 * 86400000))!;
  let loading = !index.ready;
  const seen = new Set<string>();
  let links: VaultLinks | undefined;
  let definitions: Map<string, BotIndex['notes'][number]['referenceLinks']> | undefined;
  const resolvers = new Map<string, ReturnType<VaultLinks['taskReferences']>>();
  const tasks = index.tasks.flatMap(task => {
    if (task.done || !notes.has(task.path)) return [];
    if (task.labelPending) { loading = true; return []; }
    const display = parseTaskDisplay(task.text);
    if (isLater({ display }, index.laterTag)) return [];
    const planned = day(display.scheduled);
    const due = day(display.due);
    const current = !!((planned && planned <= today) || (due && due <= today));
    if (!current && (preview || (planned !== next && (!due || due > soon)))) return [];
    const original = index.original(task);
    const raw = original ?? task.text;
    const key = taskKey(task);
    if (!raw || seen.has(key)) return [];
    const label = indexedTaskLabel(raw) ?? raw;
    if (label.includes('[')) {
      if (!index.ready) return [];
      links ??= new VaultLinks(index.notes);
      definitions ??= new Map(index.notes.map(note => [note.path, note.referenceLinks]));
      const resolve = resolvers.get(task.path) ?? links.taskReferences(task.path, definitions.get(task.path));
      resolvers.set(task.path, resolve);
      const targets = resolve(label);
      if (targets.some(ref => !ref.target || !notes.has(ref.target))) return [];
      for (const ref of targets) if (original && ref.target && ref.target !== task.path) dependencies?.add(ref.target);
    }
    seen.add(key);
    return [{
      key, path: task.path, line: task.line, title: display.title || task.text, raw, indexed: !!original,
      planned, due, overdue: !!due && due < today, current
    }];
  });
  return { loading, tasks };
}

export function preview(host: BotHost) {
  const index = host.index();
  return tasksFor(index, ordinaryNotes(index), host.today(), true);
}

export function folderOptions(notes: Map<string, number>) {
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

export function projectedRows(body: string, projects: Set<string>, relevant?: Set<string>) {
  const visible: number[] = [];
  const stack: { depth: number; hidden: boolean; include: boolean }[] = [];
  const parsed = markdownBlocks(body, true);
  for (const [i, line] of parsed.lines.entries()) {
    const heading = !line.container && line.kind === 'heading' ? /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(line.text) : null;
    if (line.hidden) {
      if (heading) stack.push({ depth: heading[1]!.length, hidden: true, include: false });
      continue;
    }
    if (line.kind === 'code') continue;
    if (heading || !line.container && line.kind === 'setext') {
      const depth = heading?.[1]?.length ?? 1;
      while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
      const name = heading?.[2]?.replace(/[ \t]+#+$/u, '').trim() ?? '';
      const project = /^(?:项目|Project)\s*·\s*(.+)$/u.exec(name)?.[1];
      const known = ['你定的', '关于你', 'Your rules', 'About you'].includes(name);
      const hidden = !!stack.at(-1)?.hidden || (project ? !projects.has(project) : !known && !(depth === 1 && /^(?:Bot memory|Bot 记忆)$/iu.test(name)));
      const restricted = hidden || !heading || !!project && !!relevant && !relevant.has(project);
      stack.push({ depth, hidden: restricted, include: !restricted && (!relevant || known || !!project) });
      if (heading && !hidden && (known || project || !relevant)) visible.push(i);
    } else if (stack.at(-1)?.include ?? !relevant) visible.push(i);
  }
  return visible;
}

export function memoryPreview(body: string, relevant: Set<string>, projects = new Set<string>()) {
  const lines = body.split(/\r?\n/u);
  return previewLines(projectedRows(body, projects, relevant).map(row => lines[row]!));
}

function previewLines(lines: string[]) {
  return lines.flatMap(line => {
    const text = line.replace(/^ {0,3}#{1,6}[ \t]+/u, '');
    return text.trim() ? [text] : [];
  });
}

export function logFactLines(body: string, includeMemory = false, parsed = markdownBlocks(body, true)) {
  let include = false;
  const lines: { row: number; text: string }[] = [];
  for (const [row, { text, kind, container, hidden }] of parsed.lines.entries()) {
    if (kind === 'blank' || kind === 'code' || kind === 'rule') continue;
    if (kind === 'setext' || kind === 'heading') {
      include = false;
      if (kind === 'setext' || container || hidden) continue;
      const title = text.trim().replace(/^##[ \t]+/u, '');
      include = /^(今天发生的事|What happened today|Today's events)$/i.test(title)
        || includeMemory && /^(记下的|Recorded)$/i.test(title);
      if (include && includeMemory) lines.push({ row, text });
      continue;
    }
    if (!include || hidden) continue;
    if (!includeMemory && /你定的|关于你|记忆|新记|顶掉|合并 ·|移出 ·|(?:Project|项目)\s*·|your rules|about you|memor(?:y|ies)|previously:/i.test(text)) continue;
    lines.push({ row, text });
  }
  return lines;
}

export function specialPaths(index: BotIndex, today: string) {
  const { supportFolder, ...rules } = index.exclusions;
  const prefix = supportFolder + '/';
  const candidates = index.notes.filter(note => supportFolder && note.path.startsWith(prefix)
    && !exclusionReason(note.path, note.fields, rules));
  const memory = candidates.find(note => ['Bot 记忆.md', 'Bot memory.md'].includes(note.path.slice(prefix.length)));
  const logs = candidates.flatMap(note => {
    const date = /^(?:Bot 日志|Bot log)\/(\d{4}-\d{2}-\d{2})\.md$/.exec(note.path.slice(prefix.length))?.[1];
    return date && localDateKey(date) && date < today ? [{ path: note.path, date }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date));
  return { rules, memoryPath: memory?.path, logPath: logs[0]?.path, logDate: logs[0]?.date };
}

async function readAllowed(host: BotHost, rules: ContextExclusions, path?: string) {
  if (!path) return null;
  const note = await host.read(path);
  return note && !exclusionReason(path, note.fields, rules) ? note.body : null;
}

export async function filterLog(links: VaultLinks, path: string, body: string, allowed: (target: string) => Promise<boolean>, includeMemory = false,
  project?: (name: string) => Promise<boolean>) {
  const parsed = markdownBlocks(body, true);
  const rows: number[] = [];
  for (const { text, row } of logFactLines(body, includeMemory, parsed)) {
    const names = [...text.matchAll(/(?:项目|Project)\s*·\s*([^：:→]+)(?=[:：→]|$)/gu)].map(m => m[1]!.trim());
    if (!names.length || project && (await Promise.all(names.map(project))).every(Boolean)) rows.push(row);
  }
  return { ...await links.filter(path, body, allowed, rows, parsed), rows };
}

export async function briefFields(host: BotHost, path: string) {
  try { return await (host.currentFields?.(path) ?? host.read(path)); }
  catch { return null; }
}

export function briefLinks(host: BotHost, index: BotIndex, notes: ReadonlyMap<string, number>, checked: ReadonlySet<string> | 'preview') {
  const targets = new Map<string, Promise<boolean>>();
  const allowed = async (path: string) => {
    if (!notes.has(path)) return false;
    if (checked === 'preview' ? !host.currentFields : checked.has(path)) return true;
    let pending = targets.get(path);
    if (!pending) {
      pending = briefFields(host, path).then(note => !!note && !exclusionReason(path, note.fields, index.exclusions));
      targets.set(path, pending);
    }
    return pending;
  };
  let links: VaultLinks | undefined;
  return async (path: string, body: string, rows?: number[]) => {
    if (!body.includes('[')) {
      if (!rows) return body;
      const lines = body.split(/\r?\n/u);
      return rows.map(row => lines[row]!).join('\n');
    }
    links ??= new VaultLinks(index.notes);
    return (await links.filter(path, body, allowed, rows)).body;
  };
}

async function specialSources(host: BotHost, index: BotIndex, today: string, relevant: Set<string>, filter: ReturnType<typeof briefLinks>,
  projects: Set<string>, grants?: Grants) {
  const { rules, memoryPath, logPath, logDate } = specialPaths(index, today);
  const [content, log] = await Promise.all([
    grants && !grants.memory ? null : readAllowed(host, rules, memoryPath),
    grants && !grants.log ? null : readAllowed(host, rules, logPath)
  ]);
  const memory = memoryPath && content ? await filter(memoryPath, content, projectedRows(content, projects, relevant)) : '';
  const facts = log && logPath ? await filter(logPath, log, logFactLines(log).slice(-60).map(line => line.row)) : '';
  return {
    memory: previewLines(memory.split('\n')), memoryPath: content === null ? undefined : memoryPath,
    log: facts ? facts.split('\n') : [],
    logPath: log === null ? undefined : logPath, logDate: log === null ? undefined : logDate
  };
}

export function connections(host: Pick<BotHost, 'connections'>) {
  return host.connections().filter(c => c.id && c.id !== 'doubao-cli' && c.recipient).map(c => ({ ...c }));
}

export function briefIndex(index: BotIndex, today: string) {
  const notes = ordinaryNotes(index);
  const dependencies = new Set<string>();
  const { tasks, loading } = tasksFor(index, notes, today, false, dependencies);
  const current = new Set(tasks.filter(t => t.current).map(t => t.key));
  const relevant = new Set<string>();
  const seen = new Set<string>();
  const projects = index.projects.flatMap(project => {
    if (seen.has(project.path) || project.status !== 'open' || folderExclusion(project.path, index.exclusions)
      || (project.notePath && !notes.has(project.notePath))) return [];
    const modified = [project.notePath, ...project.notes.map(note => note.path)]
      .reduce((latest, path) => path ? Math.max(latest, notes.get(path) ?? 0) : latest, 0);
    if (!modified && project.notes.length) return [];
    const open = project.tasks.filter(task => !task.done && notes.has(task.path));
    if (open.some(task => current.has(taskKey(task)))) relevant.add(project.name);
    seen.add(project.path);
    return [{ path: project.path, notePath: project.notePath, name: project.name,
      open: new Set(open.map(taskKey)).size, modified: modified ? dayKey(modified) : null }];
  });
  return { today, loading, tasks, projects, notes, relevant, dependencies };
}

export async function review(host: BotHost, grants?: Grants, index = host.index(), filter?: ReturnType<typeof briefLinks>) {
  const { today, notes, tasks, projects, loading, relevant } = briefIndex(index, host.today());
  const links = filter ?? briefLinks(host, index, notes, 'preview');
  const special = await specialSources(host, index, today, relevant, links, new Set(projects.map(item => item.name)), grants);
  return { today, loading, tasks, projects, folders: folderOptions(notes), connections: connections(host), ...special };
}

export type Review = Awaited<ReturnType<typeof review>>;

export type Source = { kind: 'note'; path: string } | { kind: 'memory'; path: string }
  | { kind: 'log'; path: string; fromMemory?: boolean; memoryPath?: string };

export async function permitted(host: BotHost, grants: Grants, source: Source, selected?: readonly string[]) {
  const { kind, path } = source;
  if (!path || (selected && kind !== 'note')) return false;
  if (kind === 'memory' && !grants.memory) return false;
  if (kind === 'log' && !grants.log) return false;
  const dependency = kind === 'log' && source.fromMemory ? source.memoryPath : undefined;
  if (kind === 'log' && source.fromMemory && (!grants.memory || !dependency)) return false;

  function currentRules() {
    if (kind === 'note') {
      const inScope = selected ? selected.includes(path) : grants.folders.some(folder => path.startsWith(folder + '/'));
      const note = inScope && host.note(path);
      return note && !exclusionReason(path, note.fields, note.exclusions) ? note.exclusions : null;
    }
    const index = host.index();
    if (!index.ready) return null;
    const { rules, memoryPath, logPath } = specialPaths(index, host.today());
    if (kind === 'memory') return path === memoryPath ? rules : null;
    return kind === 'log' && path === logPath && (!dependency || dependency === memoryPath) ? rules : null;
  }
  try {
    const rules = currentRules();
    if (!rules) return false;
    const paths = dependency ? [path, dependency] : [path];
    const contents = await Promise.all(paths.map(file => readAllowed(host, rules, file)));
    return contents.every(content => content !== null) && !!currentRules();
  } catch { return false; }
}
