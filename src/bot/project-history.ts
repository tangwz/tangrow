import { canonicalEntityNames, normalizeReportStatus } from '../report-metrics';
import { digest } from '../engine/chat';
import { journalTag } from '../engine/journal';
import { unlinkedProject } from '../engine/memory-patch';
import { normalizePath } from '../engine/validate';
import type { BotHost, BotIndex } from './host';
import { localMemoryGrant } from './store';

type Storage = Partial<Pick<BotHost, 'loadLocal'>>;
const unavailable = new WeakSet<Storage>();
const instances = new WeakMap<object, string>();

export function archivedProjectNames(index: BotIndex) {
  const root = normalizePath(index.exclusions.archiveFolder ?? '');
  const projects = normalizePath(index.projectFolder ?? '').normalize().toLowerCase().split('/').at(-1);
  const names = new Set<string>();
  if (root) {
    for (const { path } of index.notes) {
      if (!path.startsWith(root + '/')) continue;
      const parts = path.slice(root.length + 1).normalize().toLowerCase().replace(/\.md$/u, '').split('/');
      const container = projects ? parts.slice(0, -1).indexOf(projects) : -1;
      const parent = parts.at(-2);
      const note = parts.at(-1)!;
      if (container >= 0) names.add(parts[container + 1]!);
      else if (parent && canonicalEntityNames(parent).includes(note)) names.add(parent);
      else names.add(parts[/^\d{4}(?:-\d\d)*$/u.test(parts[0]!) && parts.length > 1 ? 1 : 0]!);
    }
  }
  return (name: string) => names.has(name.normalize().toLowerCase());
}

function key(name: string) {
  return 'tangrow-bot-project-history-' + digest(name.normalize());
}

type Project = Pick<BotIndex['projects'][number], 'path' | 'notePath'>;

export function watchProjectFiles(index: BotIndex, { path, notePath }: Project) {
  const lookup = index.projectObject;
  const root = lookup?.(path);
  const nested = notePath && notePath !== path ? notePath : null;
  const note = nested && lookup?.(nested);
  return (latest?: BotIndex) => {
    const current = latest ? latest.projectObject : lookup;
    return !lookup || !!root && current?.(path) === root && (!nested || !!note && current?.(nested) === note);
  };
}

export function projectId(fields: Record<string, unknown> | null | undefined) {
  const value = fields?.tangrow_id;
  if (typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value)) return value.toLowerCase();
}

export function sameProjectId(live: Parameters<typeof projectId>[0], cached: Parameters<typeof projectId>[0]) {
  if (live?.tangrow_id === undefined && cached?.tangrow_id === undefined) return true;
  const id = projectId(live);
  return !!id && id === projectId(cached);
}

export function projectFingerprint(index: BotIndex, path: string | null) {
  if (!path || !index.ready) return;
  const id = projectId(index.notes.find(n => n.path === path)?.fields);
  if (id && !index.notes.some(n => n.path !== path && projectId(n.fields) === id)) return digest(id);
}

function stamp(host: BotHost) {
  const now = host.automatic?.now() ?? new Date();
  const time = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
  return host.today() + 'T' + time;
}

export function projectReference(host: BotHost, fingerprint: string) {
  return fingerprint + ':' + stamp(host) + ':' + crypto.randomUUID();
}

function binding(host: Storage, index: BotIndex, project: Project, livePath = project.path) {
  const note = project.notePath ? index.notes.find(n => n.path === project.notePath) : undefined;
  if (note?.fields?.tangrow_id !== undefined && !projectFingerprint(index, project.notePath)) return;
  const current = index.projectObject ? index.projectObject(livePath) : host.loadLocal;
  if (!current) return;
  let instance = instances.get(current);
  if (!instance) {
    instance = crypto.randomUUID();
    instances.set(current, instance);
  }
  return digest(JSON.stringify([localMemoryGrant(host), index.exclusions.supportFolder, project.path, note?.created, projectId(note?.fields), instance]));
}

function identity(host: Storage, index: BotIndex, name: string) {
  const matching = index.projects.filter(project => project.name.normalize().toLowerCase() === name.normalize().toLowerCase());
  const project = matching[0];
  if (index.ready && matching.length === 1 && project?.name === name) return binding(host, index, project);
}

function readMarker(host: Storage, name: string) {
  if (unavailable.has(host)) return;
  try {
    const state = host.loadLocal?.(key(name));
    const match = typeof state === 'string' && /^([a-f0-9]{64}):(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}):[\da-f-]{36}$/u.exec(state);
    return { state, scope: match ? match[1] : undefined, boundary: match ? match[2] : undefined };
  } catch {}
}

export function watchProjectMarker(host: Storage, name: string) {
  const marker = readMarker(host, name);
  return () => {
    const latest = readMarker(host, name);
    return !!marker && !!latest && latest.state === marker.state;
  };
}

export function historyBoundary(host: Storage, index: BotIndex, name: string, reference?: string) {
  if (reference === unlinkedProject) return;
  if (reference) {
    const matches = index.projects.filter(p => p.name.normalize().toLowerCase() === name.normalize().toLowerCase());
    if (matches.length !== 1 || matches[0]?.name !== name || projectFingerprint(index, matches[0].notePath) !== reference.slice(0, 64)) return;
    return reference.slice(65);
  }
  const marker = readMarker(host, name);
  if (marker?.scope && marker.scope === identity(host, index, name)) return marker.boundary;
}

export function allowsProjectLog(day: string, line: string, tag: string, reference: string) {
  return journalTag(reference, day, line) === tag;
}

function mark(host: BotHost, name: string, state: string) {
  try {
    host.saveLocal(key(name), state);
    if (host.loadLocal(key(name)) === state) return true;
  } catch {}
  unavailable.add(host);
  return false;
}

function bind(host: BotHost, name: string, scope: string) {
  return mark(host, name, projectReference(host, scope));
}

export function retireProject(host: BotHost, name: string) {
  const previous = readMarker(host, name);
  const state = crypto.randomUUID();
  if (!mark(host, name, state)) return;
  const current = () => readMarker(host, name)?.state === state;
  return {
    current,
    owned: (project: Project, livePath: string) => !!previous?.scope && previous.scope === binding(host, host.index(), project, livePath),
    release: (project: Project) => {
      const scope = binding(host, host.index(), project);
      return !!scope && current() && bind(host, name, scope);
    }
  };
}

export function projectMarker(host: BotHost, name: string) {
  const marker = readMarker(host, name);
  const index = host.index();
  const scope = identity(host, index, name);
  if (!marker || !scope) return;
  const fingerprint = projectFingerprint(index, index.projects.find(p => p.name === name)!.notePath);
  const current = () => {
    try { return !unavailable.has(host) && host.loadLocal(key(name)) === marker.state && identity(host, host.index(), name) === scope; }
    catch { return false; }
  };
  return {
    current, pending: marker.scope !== scope, fingerprint,
    release: () => current() && bind(host, name, scope)
  };
}

export function openProjectFields(fields: Record<string, unknown> | null | undefined, required = false) {
  const status = fields?.tangrow_status || fields?.status;
  return status == null || status === '' ? !required : normalizeReportStatus(status) === 'open';
}
