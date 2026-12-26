import { revisionOfParts } from '../engine/revision';
import { VaultLinks } from './links';
import { markdownBlocks } from './markdown';
import { exclusionReason, folderExclusion, type ContextExclusions } from '../engine/context';
import type { BotHost, BotIndex } from './host';
import { logFactLines } from './setup';
import { validFolder } from './store';

export type LookupVault = Pick<BotHost, 'index' | 'note' | 'read'>;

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
  return date ? { kind: 'log', date } as const : null;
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
  private readonly projects = new Map<string, string>();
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

  async open(path: string): Promise<SourceText | null> {
    const source = await this.raw(path);
    if (!source) return null;
    const { text, now } = source;
    const isLog = specialSource(path, now.exclusions)?.kind === 'log';
    const memory = isLog && this.scope.memory && [...this.entries.keys()].find(p => specialSource(p, now.exclusions)?.kind === 'memory');
    const includeMemory = memory && await this.raw(memory);
    const parsed = isLog ? markdownBlocks(text.body, true) : undefined;
    const rows = parsed ? logFactLines(parsed, !!includeMemory).map(line => line.row) : undefined;
    const tags = isLog ? '' : String(text.fields?.tags ?? '');
    const visible = await this.links.filter(path, text.body, async target => target === path || !!await this.raw(target), rows, parsed);
    this.check();
    const file = this.live(path);
    if (!file || file.revision !== now.revision) throw new AccessChanged();
    return { path, ...visible, filtered: visible.body !== text.body, tags, revision: now.revision,
      lineOffset: text.lineOffset ?? 0, rows, original: text.body };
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
    if (this.projects.size) {
      const index = this.vault.index();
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
