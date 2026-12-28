import { archivedProjectNames, historyBoundary, openProjectFields, sameProjectId, watchProjectMarker } from './project-history';
import { projectReferences } from '../engine/memory-patch';
import { habitSources, journalLine, journalTag } from '../engine/journal';
import { exclusionReason, folderExclusion, type ContextExclusions } from '../engine/context';
import { parseTaskDisplay } from '../task-display';
import { indexedTaskLabel } from '../task-tools';
import { dateInputValue, isLater } from '../task-lists';
import { dayKey } from '../model';
import type { BotHost, BotIndex } from './host';
import { VaultLinks } from './links';
import { markdownBlocks } from './markdown';
import { validFolder, type Grants } from './store';

const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;
export const taskKey = (task: { path: string; line: number }) => JSON.stringify([task.path, task.line]);

export function ordinaryNotes(index: BotIndex) {
  return new Map(index.notes.filter(note => !exclusionReason(note.path, note.fields, index.exclusions))
    .map(note => [note.path, note.modified]));
}

function tasksFor(index: BotIndex, notes: Map<string, number>, today: string, preview: boolean, dependencies?: Set<string>,
  displayed?: Set<string>) {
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
      for (const ref of targets) if (ref.target && ref.target !== task.path) {
        if (original) dependencies?.add(ref.target);
        displayed?.add(ref.target);
      }
    }
    displayed?.add(task.path);
    seen.add(key);
    return [{
      key, title: display.title || task.text, raw,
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

// A nested or hidden heading may end the current grant but cannot open one.
// The scanner has already distinguished comments from literal code. Ignore
// complete comment rows without discarding the following visible contents.
function* sectionRows(parsed: ReturnType<typeof markdownBlocks>) {
  let uncertainSpan = false;
  for (const [row, line] of parsed.lines.entries()) {
    const { text, kind, container, hidden } = line;
    // An escaped delimiter or a possible multiline code span can reverse
    // subsequent comment boundaries. Never infer a grant past that point.
    uncertainSpan = !!line.uncertainSpan || (line.continues && uncertainSpan);
    if (hidden && (uncertainSpan || /\\(?:%%|<!--|-->)/u.test(text))) return;
    if (kind === 'heading' || kind === 'setext') {
      const heading = kind === 'heading' && !container && !hidden
        ? /^ {0,3}##[ \t]+(.*)$/u.exec(text)?.[1]?.trim() ?? '' : '';
      yield { row, text, kind, heading };
    } else if (!hidden && kind !== 'blank' && kind !== 'code' && kind !== 'rule') {
      yield { row, text, kind, heading: undefined };
    }
  }
}

function parentVisibility(line: ReturnType<typeof markdownBlocks>['lines'][number]) {
  if (!line.container && line.kind === 'heading' && /^ {0,3}#[ \t]+/u.test(line.text)) {
    return !line.hidden && /^ {0,3}#[ \t]+Bot (memory|记忆)\s*$/iu.test(line.text);
  }
}

export function memoryProjects(body: string, visibleOnly = false) {
  const names = new Set<string>();
  const parsed = markdownBlocks(body, true);
  let visible = true;
  for (const { heading, row } of sectionRows(parsed)) {
    if (heading === undefined) continue;
    if (visibleOnly) visible = parentVisibility(parsed.lines[row]!) ?? visible;
    if (!visible) continue;
    const name = heading && /^(?:项目|Project)\s*·\s*(.+)$/u.exec(heading)?.[1]?.trim();
    if (name) names.add(name);
  }
  return names;
}

// Only headings accepted by the shared scanner can grant a section. A hidden,
// unknown or nested heading closes it without ever opening a new grant.
export function projectedRows(body: string, projects: Set<string>, relevant?: Set<string>) {
  const rows: number[] = [];
  const parsed = markdownBlocks(body, true);
  let include = !relevant;
  let blockedParent = false;
  for (const { row, kind, heading } of sectionRows(parsed)) {
    if (heading !== undefined) {
      const visibility = parentVisibility(parsed.lines[row]!);
      if (visibility !== undefined) {
        blockedParent = !visibility;
        include = !blockedParent && !relevant;
      } else {
        const name = /^(?:项目|Project)\s*·\s*(.+)$/u.exec(heading)?.[1]?.trim();
        const open = !!name && projects.has(name);
        include = !blockedParent && (name ? open && (!relevant || relevant.has(name))
          : ['你定的', '关于你', 'Your rules', 'About you'].includes(heading));
        if (!blockedParent && open && !include) rows.push(row);
      }
    }
    if (include && kind !== 'definition') rows.push(row);
  }
  return rows;
}

export function memoryPreview(body: string, relevant: Set<string>, allHeadings = true) {
  let include = false;
  const lines: string[] = [];
  for (const { text, kind, heading: title } of sectionRows(markdownBlocks(body, true))) {
    if (kind === 'definition') continue;
    if (title !== undefined) {
      const project = /^(?:项目|Project)\s*·\s*(.+)$/.exec(title)?.[1];
      include = project ? relevant.has(project) : ['你定的', '关于你', 'Your rules', 'About you'].includes(title);
      if (include || (allHeadings && project)) lines.push(title);
    } else if (include && text.trim()) lines.push(text);
  }
  return lines;
}

export function logFactLines(body: string, includeMemory = false, parsed = markdownBlocks(body, true)) {
  let include = false;
  const lines: { row: number; text: string }[] = [];
  for (const { row, text, heading: title } of sectionRows(parsed)) {
    if (title !== undefined) {
      include = /^(今天发生的事|What happened today|Today's events)$/i.test(title)
        || includeMemory && /^(记下的|Recorded)$/i.test(title);
      if (include && includeMemory) lines.push({ row, text });
      continue;
    }
    if (!include) continue;
    if (!includeMemory && /tangrow_bot_(?:log|project)/iu.test(text)) continue;
    if (!includeMemory && /你定的|关于你|记忆|新记|顶掉|合并 ·|移出 ·|(?:项目|Project)\s*·|your rules|about you|memor(?:y|ies)|previously:/i.test(text)) continue;
    lines.push({ row, text });
  }
  return lines;
}

export function logFacts(body: string, limit = 60) {
  return logFactLines(body).slice(-limit).map(line => line.text);
}

export function specialPaths(index: BotIndex, today: string) {
  const { supportFolder, ...rules } = index.exclusions;
  const prefix = supportFolder + '/';
  const candidates = index.notes.filter(note => supportFolder && note.path.startsWith(prefix)
    && !exclusionReason(note.path, note.fields, rules));
  const memory = candidates.find(note => ['Bot 记忆.md', 'Bot memory.md'].includes(note.path.slice(prefix.length)));
  const logs = candidates.flatMap(note => {
    const date = /^(?:Bot 日志|Bot log)\/(\d{4}-\d{2}-\d{2})\.md$/.exec(note.path.slice(prefix.length))?.[1];
    return date && dateInputValue(date) && date < today ? [{ path: note.path, date }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date));
  return { rules, memoryPath: memory?.path, logPath: logs[0]?.path, logDate: logs[0]?.date };
}

async function readAllowed(host: BotHost, rules: ContextExclusions, path?: string) {
  if (!path) return null;
  const note = await host.read(path);
  return note && !exclusionReason(path, note.fields, rules) ? note.body : null;
}

export async function filterLog(links: VaultLinks, path: string, body: string, allowed: (target: string) => Promise<boolean>, includeMemory = false,
  project?: (name: string | undefined, text: string, tag: string) => Promise<boolean>) {
  const parsed = markdownBlocks(body, true);
  const rows: number[] = [];
  const lines = body.split(/\r?\n/u);
  const day = /(\d{4}-\d\d-\d\d)\.md$/u.exec(path)?.[1];
  const personal = includeMemory && habitSources(logFactLines(body, false, parsed));
  for (const { text, row } of logFactLines(body, includeMemory, parsed)) {
    const entry = journalLine(text);
    if (!entry) continue;
    const { line, tag, id, habit } = entry;
    if (tag) {
      if (!includeMemory || !day) continue;
      if (!(habit && tag === journalTag('personal', day, line)) && !await project?.(entry.project, line, tag)) continue;
      lines[row] = line;
    } else if (id && !(habit && personal && personal.get(id))) {
      continue;
    }
    rows.push(row);
  }
  const clean = lines.join('\n');
  return { ...await links.filter(path, clean, allowed, rows, clean === body ? parsed : undefined), rows };
}

export async function briefFields(host: BotHost, path: string) {
  try { return await (host.currentFields?.(path) ?? host.read(path)); }
  catch { return null; }
}

export function briefLinks(host: BotHost, index: BotIndex, notes: ReadonlyMap<string, number>, checked: ReadonlySet<string> | 'preview',
  visible?: Set<string>) {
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
    const filtered = await links.filter(path, body, allowed, rows);
    if (visible) for (const target of filtered.links) visible.add(target);
    return filtered.body;
  };
}

type Signals = ReturnType<typeof reviewSignals>;

function watchProject(host: BotHost, index: BotIndex, project: Signals['projects'][number], reference: string | undefined,
  boundary: string, relevant: boolean) {
  const { name, path, notePath } = project;
  const marker = watchProjectMarker(host, name);
  const lookup = index.projectObject;
  const object = lookup?.(path);
  const id = notePath && index.notes.find(note => note.path === notePath)?.fields?.tangrow_id;
  const revision = notePath && host.note(notePath)?.revision;
  return (rules: ContextExclusions, latest?: Signals, archived?: (name: string) => boolean) => {
    if (!marker() || folderExclusion(path, rules) || object !== lookup?.(path)) return false;
    if (notePath) {
      const note = host.note(notePath);
      if (!note || note.revision !== revision || exclusionReason(notePath, note.fields, note.exclusions)
        || !openProjectFields(note.fields) || !sameProjectId(note.fields, { tangrow_id: id })) return false;
    }
    if (!latest) return true;
    return latest.projects.some(item => item.name === name && item.path === path && item.notePath === notePath)
      && latest.relevant.has(name) === relevant && (reference || !archived?.(name))
      && historyBoundary(host, latest.index, name, reference) === boundary;
  };
}

async function specialSources(host: BotHost, signals: Signals, scope: ReviewScope | null, dependencies: Set<string>) {
  const { index, today, relevant, projects, notes } = signals;
  const filter = briefLinks(host, index, notes, 'preview', dependencies);
  const { rules, memoryPath, logPath, logDate } = specialPaths(index, today);
  const paths = { memoryPath: scope?.memory === false ? undefined : memoryPath, logPath: scope?.log === false ? undefined : logPath };
  const version = previewVersion(host, paths);
  let indexRevision = host.indexRevision?.();
  const [content, log] = await Promise.all([
    readAllowed(host, rules, paths.memoryPath),
    readAllowed(host, rules, paths.logPath)
  ]);
  const checks: ReturnType<typeof watchProject>[] = [];
  const active = new Set<string>();
  const owners = projectReferences(content ?? '');
  const referenced = memoryProjects(owners.body);
  const archived = archivedProjectNames(index);
  const count = new Map<string, number>();
  for (const { name } of index.projects) count.set(name, (count.get(name) ?? 0) + 1);
  for (const project of projects) {
    const reference = owners.refs.get(project.name);
    if (!referenced.has(project.name) || count.get(project.name) !== 1 || owners.ambiguous.has(project.name.normalize().toLowerCase())
      || !reference && archived(project.name)) continue;
    const boundary = historyBoundary(host, index, project.name, reference);
    if (!boundary) continue;
    const check = watchProject(host, index, project, reference, boundary, relevant.has(project.name));
    if (project.notePath && host.currentFields) {
      const current = await briefFields(host, project.notePath);
      if (!current || exclusionReason(project.notePath, current.fields, index.exclusions)
        || !openProjectFields(current.fields)
        || !sameProjectId(current.fields, index.notes.find(n => n.path === project.notePath)?.fields)) continue;
    }
    active.add(project.name);
    checks.push(check);
  }
  const memory = memoryPath && content ? await filter(memoryPath, owners.body, projectedRows(owners.body, active, relevant)) : '';
  const facts = log && logPath ? await filter(logPath, log, logFactLines(log).slice(-60).map(line => line.row)) : '';
  for (const project of projects) if (project.notePath) dependencies.add(project.notePath);
  function current() {
    if (version === undefined || version !== previewVersion(host, paths)) return false;
    for (const path of dependencies) {
      const note = host.note(path);
      if (!note || exclusionReason(path, note.fields, note.exclusions)) return false;
    }
    const revision = host.indexRevision?.();
    const latest = revision !== undefined && revision === indexRevision ? undefined : reviewSignals(host);
    if (latest) {
      const rows = new Map(latest.tasks.map(task => [task.key, task.raw]));
      const active = new Map(latest.projects.map(project => [project.path, project]));
      if (signals.tasks.some(task => rows.get(task.key) !== task.raw)
        || projects.some(project => active.get(project.path)?.name !== project.name
          || active.get(project.path)?.notePath !== project.notePath)) return false;
    }
    if (checks.length) {
      const rules = memoryPath && host.note(memoryPath)?.exclusions;
      const archived = latest && archivedProjectNames(latest.index);
      if (!rules || !checks.every(check => check(rules, latest, archived))) return false;
    }
    indexRevision = revision;
    return true;
  }
  return {
    current,
    memory: memoryPreview(memory, relevant), memoryPath: content === null ? undefined : memoryPath,
    log: facts ? facts.split('\n') : [],
    logPath: log === null ? undefined : logPath, logDate: log === null ? undefined : logDate
  };
}

export function connections(host: Pick<BotHost, 'connections'>) {
  return host.connections().filter(c => c.id && c.id !== 'doubao-cli' && c.recipient).map(c => ({ ...c }));
}

export function reviewSignals(host: BotHost, index = host.index(), displayed?: Set<string>) {
  const today = host.today();
  const notes = ordinaryNotes(index);
  const dependencies = new Set<string>();
  const { tasks, loading } = tasksFor(index, notes, today, false, dependencies, displayed);
  const current = new Set(tasks.filter(t => t.current).map(t => t.key));
  const relevant = new Set<string>();
  const seen = new Set<string>();
  const projects = index.projects.flatMap(project => {
    if (project.status !== 'open' || folderExclusion(project.path, index.exclusions)
      || (project.notePath && !notes.has(project.notePath))) return [];
    const modified = [project.notePath, ...project.notes.map(note => note.path)]
      .reduce((latest, path) => path ? Math.max(latest, notes.get(path) ?? 0) : latest, 0);
    if (!modified && project.notes.length) return [];
    if (seen.has(project.path)) return [];
    seen.add(project.path);
    const open = [...new Map(project.tasks.filter(task => !task.done && notes.has(task.path))
      .map(task => [taskKey(task), task])).values()];
    if (open.some(task => current.has(taskKey(task)))) relevant.add(project.name);
    return [{ path: project.path, notePath: project.notePath, name: project.name, open: open.length, modified: modified ? dayKey(modified) : null }];
  });
  return { index, today, loading, tasks, projects, notes, relevant, dependencies };
}

export function previewVersion(host: BotHost, seen: { memoryPath?: string; logPath?: string }) {
  const revisions = [];
  for (const path of [seen.memoryPath, seen.logPath]) {
    if (!path) continue;
    const note = host.note(path);
    if (!note) return;
    const { supportFolder, ...rules } = note.exclusions;
    if (!supportFolder || !path.startsWith(supportFolder + '/') || exclusionReason(path, note.fields, rules)) return;
    revisions.push(note.revision);
  }
  return JSON.stringify(revisions);
}

export type ReviewScope = Pick<Grants, 'memory' | 'log'>;

export async function consentReview(host: BotHost, scope: ReviewScope | null) {
  const displayed = new Set<string>();
  const signals = reviewSignals(host, host.index(), displayed);
  const { today, loading, tasks, projects, notes } = signals;
  const { current, ...special } = await specialSources(host, signals, scope, displayed);
  const seen = { today, loading, tasks, projects, folders: folderOptions(notes), connections: connections(host), ...special };
  return { seen, current };
}

export async function review(host: BotHost, scope: ReviewScope | null = null) {
  return (await consentReview(host, scope)).seen;
}

export type Review = Awaited<ReturnType<typeof review>>;

export function visibleReview(seen: Review, scope: ReviewScope): Review {
  return {
    ...seen,
    ...(!scope.memory && { memory: [], memoryPath: undefined }),
    ...(!scope.log && { log: [], logPath: undefined, logDate: undefined })
  };
}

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
