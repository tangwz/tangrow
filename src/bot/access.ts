import { VaultLinks } from './links';
import { exclusionReason, folderExclusion, type ContextExclusions } from '../engine/context';
import type { BotHost, BotIndex } from './host';
import { filterLog, projectedRows } from './setup';
import { memoryFile } from '../memory-format';
import { validFolder } from './store';

export type LookupVault = Pick<BotHost, 'index' | 'note' | 'read' | 'currentFields'>;

export interface LookupScope {
  folders: readonly string[];
  channel: 'main' | 'chat';
  onlySpecial?: true;
  anchor?: string;
  selected?: readonly string[];
  memory: boolean;
  log: boolean;
}

type Fields = Record<string, unknown> | null | undefined;
type Project = BotIndex['projects'][number];

export class AccessChanged extends Error {}

export function specialSource(path: string, rules: ContextExclusions) {
  const file = memoryFile(path);
  if (!file || file.folder !== rules.supportFolder) return null;
  return file.day ? { kind: 'log', date: file.day } as const : { kind: 'memory' } as const;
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
  return !scope.onlySpecial && !exclusionReason(path, fields, rules) && (!!scope.selected || project?.has(path)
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
  readonly index: BotIndex;
  readonly entries: Map<string, BotIndex['notes'][number]>;
  readonly scope: LookupScope;
  readonly anchor?: Project;
  private readonly project?: Set<string>;
  private readonly key: string;
  private readonly links: VaultLinks;
  private readonly projects = new Map<string, string>();
  private readonly memoryProjects = new Map<string, string>();
  private readonly tracked = new Map<string, SourceText>();

  constructor(private vault: LookupVault, private current: () => LookupScope | null, private signal: AbortSignal) {
    const scope = current();
    if (!scope || signal.aborted) throw new AccessChanged();
    if (scope.onlySpecial) {
      if (scope.channel !== 'main' || scope.anchor || scope.selected || scope.folders.length || !(scope.memory || scope.log)) throw new AccessChanged();
    } else if (!scope.selected?.length && !scope.anchor && !scope.folders.some(validFolder)) throw new AccessChanged();
    this.scope = { ...scope, folders: [...scope.folders], selected: scope.selected?.slice() };
    this.key = JSON.stringify(scope);
    this.index = vault.index();
    this.links = new VaultLinks(this.index.notes);
    if (!this.index.ready) throw new AccessChanged();
    if (scope.anchor && !scope.selected) {
      this.anchor = accessibleProject(this.index, scope.anchor);
      if (!this.anchor) throw new AccessChanged();
      this.project = projectFiles(this.anchor);
      this.watchProject(this.anchor);
    }
    this.entries = new Map(this.index.notes.filter(n => this.allowed(n.path, n.fields, this.index.exclusions)).map(n => [n.path, n]));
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

  private activeProject(name: string, index: BotIndex) {
    const matches = index.projects.filter(p => p.name === name);
    const project = index.ready && matches.length === 1 && accessibleProject(index, matches[0]!.path);
    if (!project) return;
    if (!project.notePath) return project.path;
    const file = this.vault.note(project.notePath);
    if (!file || exclusionReason(project.notePath, file.fields, file.exclusions)) return;
    return JSON.stringify([project.path, project.notePath, file.revision]);
  }

  private async includeProject(name: string) {
    const key = this.activeProject(name, this.index);
    if (!key) return false;
    const project = this.index.projects.find(p => p.name === name);
    if (project?.notePath) {
      const path = project.notePath;
      const current = await (this.vault.currentFields?.(path) ?? this.vault.read(path)).catch(() => null);
      this.check();
      if (!current || exclusionReason(path, current.fields, this.index.exclusions)
        || current.fields?.tangrow_status && current.fields.tangrow_status !== 'open') return false;
      if (this.activeProject(name, this.vault.index()) !== key) throw new AccessChanged();
    }
    if (this.memoryProjects.has(name) && this.memoryProjects.get(name) !== key) throw new AccessChanged();
    this.memoryProjects.set(name, key);
    return true;
  }

  private async memoryRows(path: string, body: string, allowed: (path: string) => Promise<boolean>) {
    const lines = body.split(/\r?\n/u);
    const names = new Set<string>();
    for (const line of lines) {
      const name = /^ {0,3}#{1,6}[ \t]+(?:项目|Project)\s*·\s*(.+?)\s*$/u.exec(line)?.[1]?.replace(/[ \t]+#+$/u, '').trim();
      if (name && !names.has(name) && await this.includeProject(name)) names.add(name);
    }
    const rows = projectedRows(body, names);
    if (rows.length === lines.length) return this.links.filter(path, body, allowed);
    return { ...await this.links.filter(path, body, allowed, rows), rows };
  }

  async open(path: string): Promise<SourceText | null> {
    const source = await this.raw(path);
    if (!source) return null;
    const { text, now } = source;
    const kind = specialSource(path, now.exclusions)?.kind;
    const isLog = kind === 'log';
    const memory = isLog && this.scope.memory && [...this.entries.keys()].find(p => specialSource(p, now.exclusions)?.kind === 'memory');
    const includeMemory = memory && await this.raw(memory);
    const tags = kind ? '' : String(text.fields?.tags ?? '');
    const allowed = async (target: string) => target === path || !!await this.raw(target);
    const visible = isLog ? await filterLog(this.links, path, text.body, allowed, !!includeMemory, name => this.includeProject(name))
      : kind === 'memory' ? await this.memoryRows(path, text.body, allowed)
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

  async require(path: string) {
    const source = await this.open(path);
    if (!source) throw new AccessChanged();
    this.track(source);
    return source;
  }

  async verify() {
    this.check();
    await Promise.all([...this.tracked.keys()].map(path => this.require(path)));
    this.verifyNow();
  }

  verifyNow() {
    this.check();
    if (this.projects.size || this.memoryProjects.size) {
      const index = this.vault.index();
      for (const [name, key] of this.memoryProjects) if (this.activeProject(name, index) !== key) throw new AccessChanged();
      for (const [path, snapshot] of this.projects) {
        const project = index.ready && accessibleProject(index, path);
        if (!project || this.projectKey(project, index) !== snapshot) throw new AccessChanged();
      }
    }
    for (const source of this.tracked.values()) {
      for (const link of source.links) if (!this.live(link)) throw new AccessChanged();
      const note = this.live(source.path);
      if (!note || note.revision !== source.revision) throw new AccessChanged();
    }
  }
}
