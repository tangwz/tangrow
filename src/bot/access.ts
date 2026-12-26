import { exclusionReason, folderExclusion, type ContextExclusions } from '../engine/context';
import type { BotHost, BotIndex } from './host';
import { logFacts } from './setup';
import { validFolder } from './store';

export type LookupVault = Pick<BotHost, 'index' | 'note' | 'read'>;

export interface LookupScope {
  folders: readonly string[];
  channel: 'main' | 'chat';
  anchor?: string;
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

function projectFiles(project: Project) {
  const paths = new Set(project.notes.map(n => n.path));
  if (project.notePath) paths.add(project.notePath);
  for (const task of project.tasks) paths.add(task.path);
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
  return !exclusionReason(path, fields, rules) && (!!scope.selected || project?.has(path)
    || scope.folders.some(folder => validFolder(folder) && path.startsWith(folder + '/')));
}

export interface SourceText {
  path: string;
  body: string;
  tags: string;
  revision?: string;
}

export class LookupAccess {
  readonly index: BotIndex;
  readonly entries: Map<string, BotIndex['notes'][number]>;
  readonly scope: LookupScope;
  readonly anchor?: Project;
  private readonly project?: Set<string>;
  private readonly key: string;
  private readonly tracked = new Map<string, SourceText>();

  constructor(private vault: LookupVault, private current: () => LookupScope | null, private signal: AbortSignal) {
    const scope = current();
    if (!scope || signal.aborted) throw new AccessChanged();
    this.scope = { ...scope, folders: [...scope.folders], selected: scope.selected?.slice() };
    this.key = JSON.stringify(scope);
    this.index = vault.index();
    if (!this.index.ready) throw new AccessChanged();
    if (scope.anchor && !scope.selected) {
      this.anchor = accessibleProject(this.index, scope.anchor);
      if (!this.anchor) throw new AccessChanged();
      this.project = projectFiles(this.anchor);
    }
    this.entries = new Map(this.index.notes.filter(n => this.allowed(n.path, n.fields, this.index.exclusions)).map(n => [n.path, n]));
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

  async open(path: string): Promise<SourceText | null> {
    this.check();
    const before = this.live(path);
    if (!before) return null;
    const text = await this.vault.read(path).catch(() => null);
    this.check();
    const now = this.live(path);
    if (!text || !now || !this.allowed(path, text.fields, now.exclusions)) return null;
    if (before.revision !== now.revision) throw new AccessChanged();
    const isLog = specialSource(path, now.exclusions)?.kind === 'log';
    const body = isLog ? logFacts(text.body, Infinity).join('\n') : text.body;
    const tags = isLog ? '' : String(text.fields?.tags ?? '');
    return { path, body, tags, revision: now.revision };
  }

  track(source: SourceText) {
    const old = this.tracked.get(source.path);
    if (old && (old.body !== source.body || old.tags !== source.tags || old.revision !== source.revision)) throw new AccessChanged();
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
    if (this.anchor) {
      const index = this.vault.index();
      const project = index.ready && accessibleProject(index, this.anchor.path);
      if (!project || project.name !== this.anchor.name || project.notePath !== this.anchor.notePath) throw new AccessChanged();
      const paths = projectFiles(project);
      for (const path of this.tracked.keys()) {
        if (!allowedSource(path, null, index.exclusions, this.scope, paths)) throw new AccessChanged();
      }
    }
    for (const source of this.tracked.values()) {
      const note = this.live(source.path);
      if (!note || note.revision !== source.revision) throw new AccessChanged();
    }
  }
}
