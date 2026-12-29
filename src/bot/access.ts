import { revisionOfParts } from '../engine/revision';
import { projectReferences } from '../engine/memory-patch';
import { VaultLinks } from './links';
import { exclusionReason, folderExclusion, optedOut, type ContextExclusions } from '../engine/context';
import type { BotHost, BotIndex } from './host';
import { dateInputValue } from '../task-lists';
import { filterLog, projectedRows, memoryProjects } from './setup';
import { validFolder } from './store';
import { allowsProjectLog, archivedProjectNames, historyBoundary, openProjectFields, sameProjectId } from './project-history';

export type LookupVault = Pick<BotHost, 'index' | 'note' | 'read' | 'currentFields'> & Partial<Pick<BotHost, 'loadLocal'>>;

export interface LookupScope {
  folders: readonly string[];
  channel: 'main' | 'chat';
  anchor?: string;
  memoryProject?: string;
  /** Explicit one-turn choice, pinned to the support folder when the card was created. */
  historyFolder?: string;
  selected?: readonly string[];
  memory: boolean;
  log: boolean;
}

type Fields = Record<string, unknown> | null | undefined;
type Project = BotIndex['projects'][number];

export class AccessChanged extends Error {}

export function specialSource(path: string, rules: ContextExclusions) {
  const prefix = rules.supportFolder && rules.supportFolder + '/';
  if (!prefix || !path.startsWith(prefix)) return null;
  const name = path.slice(prefix.length);
  if (/^Bot (?:memory|记忆)\.md$/u.test(name)) return { kind: 'memory' } as const;
  const date = /^Bot (?:log|日志)\/(\d{4}-\d{2}-\d{2})\.md$/u.exec(name)?.[1];
  return date && dateInputValue(date) ? { kind: 'log', date } as const : null;
}

export function projectFiles(project: Project) {
  const paths = new Set(project.notes.map(n => n.path));
  for (const task of project.tasks) if (task.sourceKind === 'overview') paths.delete(task.path);
  if (project.notePath) paths.add(project.notePath);
  return paths;
}

export function accessibleProject(index: BotIndex, path: string) {
  const project = index.projects.find(p => p.path === path && p.status === 'open');
  if (!project || folderExclusion(project.path, index.exclusions)) return;
  if (project.notePath) {
    const note = index.notes.find(n => n.path === project.notePath);
    if (!note || exclusionReason(note.path, note.fields, index.exclusions)) return;
  }
  return project;
}

export function allowedSource(path: string, fields: Fields, rules: ContextExclusions, scope: LookupScope, project?: Set<string>) {
  if (!validFolder(path) || !path.endsWith('.md') || (scope.selected && !scope.selected.includes(path))) return false;
  const special = specialSource(path, rules);
  if (special) {
    if (scope.channel === 'chat' && !scope.selected) return false;
    return scope[special.kind] && !exclusionReason(path, fields, { ...rules, supportFolder: undefined });
  }
  return !scope.historyFolder && !exclusionReason(path, fields, rules) && (!!scope.selected || project?.has(path)
    || scope.folders.some(folder => validFolder(folder) && path.startsWith(folder + '/')));
}

export interface SourceText {
  path: string;
  body: string;
  tags: string;
  links: Set<string>;
  filtered: boolean;
  lineOffset: number;
  rows?: number[];
  original: string;
  revision?: string;
}

export class LookupAccess {
  // The editor revision guards live reads. Only the fingerprint of the
  // authorized source is stable across restarts.
  fingerprint(path: string) {
    return this.digest(path, this.tracked.get(path));
  }

  private digest(path: string, source?: SourceText) {
    if (!source) return;
    const project = specialSource(path, this.index.exclusions)?.kind === 'memory' && this.memoryProject;
    const text = JSON.stringify([source.original, source.body, source.tags, source.lineOffset, source.rows,
      ...(project ? [project.path, project.name] : [])]);
    return revisionOfParts(null, text, text);
  }

  // Reconstruct only the receipted line in memory. Re-filter the old text
  // under today's permissions, leaving the live source tracked for dispatch.
  async beforeEdit(path: string, line: number, before: string, after: string) {
    const source = this.tracked.get(path);
    if (!source || source.rows || /[\r\n]/u.test(before)) return;
    const lines = source.original.split('\n');
    const index = line - source.lineOffset;
    const current = lines[index];
    if (current === undefined || current.replace(/\r$/u, '') !== after) return;
    lines[index] = before + (current.endsWith('\r') ? '\r' : '');
    const original = lines.join('\n');
    const visible = await this.links.filter(path, original, async target => target === path || !!await this.raw(target));
    return this.digest(path, { ...source, original, body: visible.body });
  }

  readonly index: BotIndex;
  readonly entries: Map<string, BotIndex['notes'][number]>;
  readonly scope: LookupScope;
  readonly anchor?: Project;
  readonly memoryProject?: Project;
  private readonly project?: Set<string>;
  private readonly key: string;
  private readonly links: VaultLinks;
  private readonly linkReads = new Map<string, Promise<boolean | null>>();
  private readonly projects = new Map<string, string>();
  private readonly memoryDependencies = new Map<string, string | undefined>();
  private readonly memoryProjects = new Map<string, { key: string; reference?: string }>();
  // One check per project between two verifications. Every log line that names
  // a project asks again, and each check rebuilds the vault index.
  private readonly included = new Map<string, Promise<boolean>>();
  private isArchived?: (name: string) => boolean;
  private readonly tracked = new Map<string, SourceText>();

  constructor(private vault: LookupVault, private current: () => LookupScope | null, private signal: AbortSignal) {
    const scope = current();
    if (!scope || signal.aborted) throw new AccessChanged();
    if (scope.historyFolder) {
      if (scope.channel !== 'main' || scope.selected || scope.anchor || scope.memoryProject || scope.folders.length
        || !(scope.log || scope.memory)) throw new AccessChanged();
    } else if (!scope.selected?.length && !scope.anchor && !scope.folders.some(validFolder)) throw new AccessChanged();
    this.scope = { ...scope, folders: [...scope.folders], selected: scope.selected?.slice() };
    this.key = JSON.stringify(scope);
    this.index = vault.index();
    this.links = new VaultLinks(this.index.notes);
    if (!this.index.ready || (scope.historyFolder && scope.historyFolder !== this.index.exclusions.supportFolder)) throw new AccessChanged();
    // An assignment's project selects a memory heading, never additional note access.
    if (scope.memoryProject && scope.memory && !scope.selected && scope.channel === 'main') {
      const project = accessibleProject(this.index, scope.memoryProject);
      if (!project || !scope.folders.some(folder => project.path === folder || project.path.startsWith(folder + '/'))) throw new AccessChanged();
      this.memoryProject = project;
      this.watchProject(project);
    }
    if (scope.anchor && !scope.selected) {
      this.anchor = accessibleProject(this.index, scope.anchor);
      if (!this.anchor) throw new AccessChanged();
      this.project = projectFiles(this.anchor);
      this.watchProject(this.anchor);
    }
    this.entries = new Map(this.index.notes.filter(n => this.allowed(n.path, n.fields, this.index.exclusions)).map(n => [n.path, n]));
    if (scope.historyFolder && !this.entries.size) throw new AccessChanged();
  }

  private projectKey(project: Project, index: BotIndex) {
    return JSON.stringify([project.name, project.notePath, [...projectFiles(project)].sort(),
      project.tasks.map(task => [task.path, task.line, task.done, task.text, task.sourceKind, index.original(task)])]);
  }

  watchProject(project: Project) {
    this.projects.set(project.path, this.projectKey(project, this.index));
  }

  private allowed(path: string, fields: Fields, rules: ContextExclusions) {
    return allowedSource(path, fields, rules, this.scope, this.project);
  }

  check() {
    if (this.signal.aborted || JSON.stringify(this.current()) !== this.key) throw new AccessChanged();
  }

  live(path: string) {
    if (!this.entries.has(path)) return null;
    const note = this.vault.note(path);
    if (!note || !this.allowed(path, note.fields, note.exclusions)
      || note.exclusions.supportFolder !== this.index.exclusions.supportFolder) return null;
    return note;
  }

  private async raw(path: string) {
    this.check();
    const before = this.live(path);
    if (!before) return null;
    const text = await this.vault.read(path).catch(() => null);
    this.check();
    const now = this.live(path);
    if (!text || !now || !this.allowed(path, text.fields, now.exclusions)) return null;
    if (before.revision !== now.revision) throw new AccessChanged();
    return { text, now };
  }

  private async linkAllowed(path: string): Promise<boolean> {
    this.check();
    const before = this.live(path);
    if (!before) return false;
    // Only the file's opt-out is stable for a revision. Each caller must check live access on both sides of the await.
    const cache = before.revision === undefined ? undefined : this.linkReads;
    const key = JSON.stringify([path, before.revision]);
    const shared = cache?.get(key);
    let visible: boolean | null;
    if (shared) {
      visible = await shared;
    } else {
      const read = this.vault.read(path).then(text => text && !optedOut(text.fields), () => null);
      cache?.set(key, read);
      visible = await read;
      if (visible === null) {
        cache?.delete(key);
        visible = false;
      }
    }
    this.check();
    const now = this.live(path);
    if (!now || visible === false) return false;
    if (before.revision !== now.revision) throw new AccessChanged();
    // A failed read masks only its own link. Waiters still need a chance to read.
    return visible ?? this.linkAllowed(path);
  }

  private activeProject(name: string, index: BotIndex, reference?: string, archived = archivedProjectNames(index)) {
    const boundary = historyBoundary(this.vault, index, name, reference);
    if (boundary === undefined || !reference && archived(name)) return;
    const matches = index.projects.filter(p => p.name === name);
    const project = index.ready && matches.length === 1 && accessibleProject(index, matches[0]!.path);
    if (!project) return;
    if (!project.notePath) return JSON.stringify([project.path, boundary]);
    const file = this.vault.note(project.notePath);
    if (!file || exclusionReason(project.notePath, file.fields, file.exclusions)
      || !sameProjectId(file.fields, index.notes.find(n => n.path === project.notePath)?.fields)) return;
    return JSON.stringify([project.path, project.notePath, file.revision, boundary]);
  }

  private includeProject(name: string, owners: ReturnType<typeof projectReferences>) {
    if (owners.ambiguous.has(name.normalize().toLowerCase())) return Promise.resolve(false);
    const reference = owners.refs.get(name);
    const id = JSON.stringify([name, reference]);
    let checked = this.included.get(id);
    if (!checked) {
      checked = this.checkProject(name, reference);
      this.included.set(id, checked);
    }
    return checked;
  }

  private async checkProject(name: string, reference?: string) {
    const key = this.activeProject(name, this.index, reference, this.isArchived ??= archivedProjectNames(this.index));
    if (!key) return false;
    const project = this.index.projects.find(p => p.name === name);
    if (project?.notePath) {
      const path = project.notePath;
      // Never fall back to opening a non-selected project body just because
      // the memory or a log mentions it. The owner host offers metadata only.
      if (!this.vault.currentFields && !this.live(path)) return false;
      const current = await (this.vault.currentFields?.(path) ?? this.vault.read(path)).catch(() => null);
      this.check();
      if (!current || exclusionReason(path, current.fields, this.index.exclusions)
        || !openProjectFields(current.fields) || !sameProjectId(current.fields, this.entries.get(path)?.fields
          ?? this.index.notes.find(n => n.path === path)?.fields)) return false;
      if (this.activeProject(name, this.vault.index(), reference) !== key) throw new AccessChanged();
    }
    const last = this.memoryProjects.get(name);
    if (last && (last.key !== key || last.reference !== reference)) throw new AccessChanged();
    this.memoryProjects.set(name, { key, reference });
    return true;
  }

  private async memoryRows(path: string, content: string, allowed: (path: string) => Promise<boolean>) {
    const owners = projectReferences(content);
    const { body } = owners;
    const lines = body.split(/\r?\n/u);
    const names = new Set<string>();
    for (const name of memoryProjects(body)) {
      if (await this.includeProject(name, owners)) names.add(name);
    }
    const rows = projectedRows(body, names);
    if (rows.length === lines.length) return this.links.filter(path, body, allowed);
    return { ...await this.links.filter(path, body, allowed, rows), rows };
  }

  async open(path: string, freshLinks = false): Promise<SourceText | null> {
    const source = await this.raw(path);
    if (!source) return null;
    const { text, now } = source;
    const special = specialSource(path, now.exclusions);
    const isLog = special?.kind === 'log';
    const memory = isLog && this.scope.memory && [...this.entries.keys()].find(p => specialSource(p, now.exclusions)?.kind === 'memory');
    const includeMemory = memory && await this.raw(memory);
    if (memory && includeMemory) this.memoryDependencies.set(memory, includeMemory.now.revision);
    const owners = includeMemory && projectReferences(includeMemory.text.body);
    const sections = owners && memoryProjects(owners.body, true);
    const tags = special ? '' : String(text.fields?.tags ?? '');
    const allowed = async (target: string) => target === path ||
      (freshLinks ? !!await this.raw(target) : await this.linkAllowed(target));
    const visible = isLog ? await filterLog(this.links, path, text.body, allowed, !!includeMemory,
      async (name, line, tag) => {
        if (!owners || !sections) return false;
        const matches = [...owners.refs].filter(([, reference]) => allowsProjectLog(special.date, line, tag, reference));
        const owner = matches[0]?.[0];
        return matches.length === 1 && !!owner && (!name || name === owner) && sections.has(owner) && await this.includeProject(owner, owners);
      })
      : special?.kind === 'memory' ? await this.memoryRows(path, text.body, allowed)
        : await this.links.filter(path, text.body, allowed);
    this.check();
    const file = this.live(path);
    if (!file || file.revision !== now.revision) throw new AccessChanged();
    return { path, ...visible, filtered: visible.body !== text.body, tags, revision: now.revision,
      lineOffset: text.lineOffset ?? 0, original: text.body };
  }

  track(source: SourceText) {
    const old = this.tracked.get(source.path);
    if (old && (old.body !== source.body || old.original !== source.original || old.lineOffset !== source.lineOffset || old.tags !== source.tags || old.revision !== source.revision)) throw new AccessChanged();
    this.tracked.set(source.path, source);
  }

  async require(path: string, freshLinks = false) {
    const source = await this.open(path, freshLinks);
    if (!source) throw new AccessChanged();
    this.track(source);
    return source;
  }

  async verify() {
    this.check();
    this.included.clear();
    await Promise.all([...this.tracked.keys()].map(path => this.require(path, true)));
    this.verifyNow();
  }

  verifyNow() {
    this.check();
    if (this.projects.size || this.memoryProjects.size) {
      const index = this.vault.index();
      const archived = archivedProjectNames(index);
      for (const [name, { key, reference }] of this.memoryProjects) {
        if (this.activeProject(name, index, reference, archived) !== key) throw new AccessChanged();
      }
      for (const [path, snapshot] of this.projects) {
        const project = index.ready && accessibleProject(index, path);
        if (!project || this.projectKey(project, index) !== snapshot) throw new AccessChanged();
      }
    }
    for (const [path, revision] of this.memoryDependencies) {
      const file = this.live(path);
      if (!file || file.revision !== revision) throw new AccessChanged();
    }
    for (const source of this.tracked.values()) {
      for (const link of source.links) if (!this.live(link)) throw new AccessChanged();
      const note = this.live(source.path);
      if (!note || note.revision !== source.revision) throw new AccessChanged();
    }
  }
}
