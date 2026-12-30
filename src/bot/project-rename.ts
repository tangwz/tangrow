import { digest } from '../engine/chat';
import { exclusionReason, folderExclusion } from '../engine/context';
import { canonicalEntityNames } from '../report-metrics';
import { memoryContent, projectHeadingEdit, projectReferences, unlinkedProject, type MemoryEdit, type sections } from '../engine/memory-patch';
import type { ProjectIdUndo } from '../engine/project-note';
import type { MemoryChange } from '../engine/types';
import { accessibleProject } from './access';
import { headingGuard } from './facts';
import { serializeFacts } from './window-lock';
import type { BotHost } from './host';
import { archivedProjectNames, openProjectFields, projectFingerprint, projectId, projectMarker, projectReference, retireProject, sameProjectId, watchProjectFiles } from './project-history';
import { memoryProjects } from './setup';
import { running } from './gate';
import { schedule } from './scheduler';

function child(root: string, path: string, folder: boolean) {
  if (!root || !path.startsWith(root + '/')) return;
  const relative = path.slice(root.length + 1);
  if (!relative.includes('/') && (folder || relative.endsWith('.md'))) return folder ? relative : relative.slice(0, -3);
}

interface Permit {
  allows(change: MemoryChange): boolean;
  change?: MemoryChange;
  written?: string;
}
const fold = (value: string) => value.normalize().toLowerCase();

export function projectRenames(host: BotHost) {
  const pending = new Set<Permit>();
  const assignments = new Map<string, Assignment>();
  return {
    allows(change: MemoryChange) {
      const permit = [...pending].find(p => (!p.change || p.change === change) && p.allows(change));
      if (!permit) return false;
      permit.change = change;
      return true;
    },
    written(change: MemoryChange, version: string) {
      const permit = [...pending].find(p => p.change === change);
      if (permit) permit.written = version;
    },
    deleted(root: string, path: string, folder: boolean) {
      const name = child(root, path, folder);
      if (name) retireProject(host, name);
    },
    review(grant: string, body: string, groups: ReturnType<typeof sections>, authorized: () => boolean) {
      return reviewBindings(host, pending, assignments, grant, body, groups, authorized);
    },
    rename: (consent: () => string | undefined, root: string, oldPath: string, path: string, folder: boolean, sameItem: () => boolean) =>
      renameProject(host, pending, consent, root, oldPath, path, folder, sameItem)
  };
}

async function submitHeading(host: BotHost, pending: Set<Permit>, grant: string, target: string, body: string, edit: MemoryEdit,
  guard: ReturnType<typeof headingGuard>) {
  const permit: Permit = {
    allows: change => change.target === target && change.grant === grant
      && change.line === edit.line && change.original === edit.original && change.replacement === edit.replacement
      && change.section === edit.section && change.ending === edit.ending && guard.valid()
  };
  pending.add(permit);
  try { await host.memory!.submit(target, grant, edit, body); }
  finally { pending.delete(permit); }
  await guard.committed(body, edit, permit.written);
}

async function renameProject(host: BotHost, pending: Set<Permit>, consent: () => string | undefined, root: string,
  oldPath: string, path: string, folder: boolean, sameItem: () => boolean) {
  const from = child(root, oldPath, folder);
  const to = child(root, path, folder);
  if (!from || from === to) return;
  const source = retireProject(host, from);
  const destination = to && retireProject(host, to);
  if (!source || !destination || !to) return;
  const port = host.memory;
  const grant = consent();
  const epoch = schedule(host);
  if (!port || !grant || !epoch.active) return;
  const target = port.path();
  const names = new Set([fold(from), fold(to)]);
  const current = () => {
    const now = schedule(host);
    if (!sameItem() || !source.current() || !destination.current() || !running(() => now, epoch).active
      || consent() !== grant || port.path() !== target) return;
    const index = host.index();
    const archived = archivedProjectNames(index);
    if (archived(to) && !index.projects.some(p => p.path === path && projectFingerprint(index, p.notePath))) return;
    const matches = index.projects.filter(p => names.has(fold(p.name)));
    const project = matches[0];
    if (!index.ready || matches.length !== 1 || project?.path !== path || project.name !== to) return;
    const formerNames = folder ? canonicalEntityNames(oldPath).map(name => fold(path + '/' + name + '.md')) : [];
    const previous = index.notes.filter(n => formerNames.includes(fold(n.path)))
      .sort((a, b) => formerNames.indexOf(fold(a.path)) - formerNames.indexOf(fold(b.path)));
    const former = previous[0];
    if (former && (exclusionReason(former.path, former.fields, index.exclusions)
      || previous[1] && fold(previous[1].path) === fold(former.path))) return;
    if (accessibleProject(index, path)) {
      if (former && former.path !== project.notePath) return;
      return { notePath: project.notePath, former: false };
    }
    if (!folder || project.status !== 'unknown' || folderExclusion(path, index.exclusions)) return;
    const currentNotes = new Set(canonicalEntityNames(path).map(name => fold(path + '/' + name + '.md')));
    if (!former || index.notes.some(n => currentNotes.has(fold(n.path)))) return;
    return { notePath: former.path, former: true };
  };
  return serializeFacts(host, async () => {
    await port.settle?.();
    const project = current();
    if (!project) return;
    const note = project.notePath;
    const revision = note && host.note(note)?.revision;
    const index = host.index();
    const fingerprint = projectFingerprint(index, note);
    const file = project.former && note && revision && fingerprint
      && fold(note) === fold(path + '/' + from + '.md') && index.projectObject?.(note);
    const version = file && port.fileVersion?.(note);
    const canonical = path + '/' + to + '.md';
    let movedRevision: string | undefined;
    const valid = () => {
      const live = current();
      if (!live) return false;
      const next = live.notePath;
      const latest = host.index();
      if (projectFingerprint(latest, next) !== fingerprint) return false;
      if (file && (!next || latest.projectObject?.(next) !== file)) return false;
      if (next === note) return !note || !!revision && host.note(note)?.revision === revision;
      if (!file || !version || live.former || next !== canonical || port.fileVersion?.(next) !== version) return false;
      const currentRevision = host.note(next)?.revision;
      movedRevision ??= currentRevision;
      return !!currentRevision && currentRevision === movedRevision;
    };
    const open = async (p: string, former: boolean) => {
      const fields = await host.currentFields?.(p).catch(() => null);
      if (file) await port.settle?.();
      const latest = host.index();
      return !!fields && !exclusionReason(p, fields.fields, latest.exclusions)
        && (fields.fields?.tangrow_id === undefined || !!fingerprint)
        && sameProjectId(fields.fields, latest.notes.find(n => n.path === p)?.fields)
        && openProjectFields(fields.fields, former);
    };
    if (note && !await open(note, project.former) && !(file && current()?.notePath === canonical)) return;
    if (!valid()) return;
    const guard = headingGuard(host, grant, valid);
    const body = await port.read(target, grant);
    if (file) await port.settle?.();
    if (!body || !guard.valid()) return;
    if (file && current()?.notePath === canonical && (!await open(canonical, false) || !guard.valid())) return;
    const owners = projectReferences(body);
    const headings = memoryProjects(owners.body);
    if (owners.ambiguous.has(fold(from)) || owners.ambiguous.has(fold(to))
      || [...headings].some(name => fold(name) === fold(to) && name !== from) || !headings.has(from)) return;
    const reference = owners.refs.get(from);
    if (reference ? reference.slice(0, 64) !== fingerprint
      : archivedProjectNames(host.index())(from) || !source.owned({ path: oldPath, notePath: note }, path)) return;
    const edit = projectHeadingEdit(body, from, to, fingerprint && projectReference(host, fingerprint));
    if (!edit) return;
    await submitHeading(host, pending, grant, target, body, edit, guard);
    if (valid() && !fingerprint) destination.release({ path, notePath: note });
  });
}

interface ProjectBinding {
  path: string;
  identify?: string;
  synced: boolean;
  confirm(): Promise<boolean | 'check'>;
}

interface Assignment {
  id: string;
  path: string;
  project: string;
  memoryFile: object | null | undefined;
  grant: string;
  target: string;
  reference: string;
  undo: ProjectIdUndo;
}

interface ProjectDisconnect {
  synced: boolean;
  linked: boolean;
  restore?: string;
  sameProject?(): boolean;
  disconnect(restore: boolean): Promise<boolean | 'retained' | 'check'>;
}

interface BindingReview {
  host: BotHost;
  pending: Set<Permit>;
  assignments: Map<string, Assignment>;
  grant: string;
  target: string;
  body: string;
  authorized(): boolean;
}

function disconnectAction(review: BindingReview, name: string, linked: boolean,
  local: ReturnType<typeof projectMarker>, restore: Assignment | undefined, sameProject: (writing?: boolean) => boolean,
  owner?: { path: string; tangrow_id: unknown }): ProjectDisconnect {
  const { host, pending, assignments, grant, target, body, authorized } = review;
  const port = host.memory!;
  const disconnect = async (removeId: boolean) => {
    const revision = owner && host.note(owner.path)?.revision;
    const current = () => authorized() && port.path() === target && sameProject(true)
      && (!owner || host.note(owner.path)?.revision === revision);
    const active = () => current() && (!local || local.current());
    if (!active() || removeId && !restore || !removeId && !linked && !local
      || await port.read(target, grant) !== body || !active()) return false;
    if (owner && host.currentFields) {
      const live = await host.currentFields(owner.path).catch(() => null);
      const note = host.note(owner.path);
      if (!live || !note || !sameProjectId(live.fields, owner) || !openProjectFields(live.fields)
        || exclusionReason(owner.path, live.fields, note.exclusions) || !active()) return false;
    }
    const retired = retireProject(host, name);
    if (!retired) return false;
    host.ui?.refresh?.();
    if (local) return true;
    const valid = () => current() && retired.current();
    let expected = body;
    if (linked) {
      const edit = projectHeadingEdit(body, name, name, unlinkedProject);
      if (!edit) return false;
      const next = memoryContent(body, edit);
      if (next === null) return false;
      try {
        await submitHeading(host, pending, grant, target, body, edit, headingGuard(host, grant, valid));
      } catch { return 'check' as const; }
      expected = next;
    }
    if (!restore || !removeId) return true;
    const version = port.fileVersion?.(target);
    const ready = () => {
      const latest = host.index();
      const current = accessibleProject(latest, restore.project);
      return valid() && !!version && version === port.fileVersion?.(target)
        && assignments.get(restore.path) === restore && current?.name === name && current.notePath === restore.path
        && projectFingerprint(latest, restore.path) === digest(restore.id);
    };
    const retained = linked ? 'retained' as const : false;
    try {
      if (!ready() || await port.read(target, grant) !== expected || !ready()) return retained;
      if (!await restore.undo.restore(ready)) return retained;
      assignments.delete(restore.path);
      return true;
    } catch { return 'check' as const; }
  };
  return { synced: linked, linked: linked || !!local, restore: restore?.path, sameProject,
    disconnect: async removeId => serializeFacts(host, () => disconnect(removeId)) };
}

function reviewBindings(host: BotHost, pending: Set<Permit>, assignments: Map<string, Assignment>, grant: string, body: string,
  groups: ReturnType<typeof sections>, authorized: () => boolean) {
  const unconfirmed = new Map<string, ProjectBinding>();
  const disconnects = new Map<string, ProjectDisconnect>();
  const actions = { unconfirmed, disconnects };
  const port = host.memory;
  const index = host.index();
  if (!port || !index.ready) return actions;
  const target = port.path();
  const owners = projectReferences(body);
  const archived = archivedProjectNames(index);
  const review = { host, pending, assignments, grant, target, body, authorized };
  const memoryFile = port.inspect?.(target)?.file;
  for (const { title } of groups) {
    const name = /^(?:Project|\u9879\u76ee) · (.+)$/u.exec(title)?.[1];
    if (!name || owners.ambiguous.has(fold(name))) continue;
    const reference = owners.refs.get(name);
    const linked = !!reference && reference !== unlinkedProject;
    const project = index.projects.find(p => p.name === name);
    const allowed = project && accessibleProject(index, project.path);
    const marker = allowed && projectMarker(host, name);
    const local = !reference && marker && !marker.pending && !marker.fingerprint && !archived(name) ? marker : undefined;
    const assignment = allowed?.notePath && assignments.get(allowed.notePath);
    const restore = assignment && assignment.grant === grant && assignment.target === target && assignment.memoryFile === memoryFile
      && assignment.project === project?.path && assignment.undo.current()
      && (!linked || assignment.reference === reference) && marker?.fingerprint === digest(assignment.id)
      && (linked || !owners.occupied.has(marker.fingerprint))
      ? assignment : undefined;
    const location = project?.path;
    const sameFiles = project && watchProjectFiles(index, project);
    if (linked || local || restore) {
      const note = project?.notePath;
      const owner = note ? { path: note, tangrow_id: index.notes.find(n => n.path === note)?.fields?.tangrow_id } : undefined;
      let checked: string | undefined;
      const sameProject = (writing = false) => {
        const revision = host.indexRevision?.();
        if (owner) {
          const live = host.note(owner.path);
          if (!live || !sameProjectId(live.fields, owner)
            || allowed && exclusionReason(owner.path, live.fields, live.exclusions)) return false;
        }
        if (!writing && revision !== undefined && checked === revision) return sameFiles?.() !== false;
        const latest = host.index();
        if (!latest.ready || sameFiles?.(latest) === false) return false;
        const matches = latest.projects.filter(p => fold(p.name) === fold(name));
        if (!location) return matches.length === 0;
        const current = matches[0];
        if (matches.length !== 1 || current?.name !== name || current.path !== location || current.notePath !== note
          || allowed && !accessibleProject(latest, location)) return false;
        if (owner) {
          const cached = latest.notes.find(n => n.path === owner.path);
          if (!cached || !sameProjectId(cached.fields, owner)
            || owner.tangrow_id !== undefined && !projectFingerprint(latest, owner.path)) return false;
        }
        checked = revision;
        return true;
      };
      disconnects.set(title, disconnectAction(review, name, linked, local, restore, sameProject, allowed ? owner : undefined));
    }
    if (linked || !project || !allowed || !marker) continue;
    const note = project.notePath;
    if (marker.fingerprint && owners.occupied.has(marker.fingerprint)) continue;
    const initial = note ? index.notes.find(n => n.path === note)?.fields : undefined;
    const identify = note && !marker.fingerprint && port.identify ? note : undefined;
    const synced = !!(identify || marker.fingerprint);
    if (!synced && (!marker.pending || archived(name) || reference === unlinkedProject)) continue;
    const original = note && host.note(note)?.revision;
    unconfirmed.set(title, { path: project.path, identify, synced, confirm: async () => serializeFacts(host, async () => {
      let assigned: string | undefined;
      let revision = original;
      const valid = () => {
        if (!authorized() || !assigned && !marker.current()) return false;
        const latest = host.index();
        if (!sameFiles?.(latest)) return false;
        const active = accessibleProject(latest, project.path);
        if (assigned && projectId(latest.notes.find(n => n.path === note)?.fields) !== assigned) return false;
        return latest.ready && active?.name === name && active.notePath === note && (synced || !archivedProjectNames(latest)(name))
          && latest.projects.filter(p => fold(p.name) === fold(name)).length === 1
          && (!note || !!revision && host.note(note)?.revision === revision);
      };
      if (!valid() || await port.read(target, grant) !== body || !valid()) return false;
      if (note) {
        const fields = await host.currentFields?.(note);
        if (!fields || !sameProjectId(fields.fields, initial)
          || exclusionReason(note, fields.fields, host.index().exclusions) || !openProjectFields(fields.fields)) return false;
      }
      if (!valid() || await port.read(target, grant) !== body || !valid()) return false;
      if (!synced) return marker.release();
      const id = identify && crypto.randomUUID();
      const fingerprint = id ? digest(id) : marker.fingerprint;
      if (!fingerprint) return false;
      const nextReference = projectReference(host, fingerprint);
      const edit = projectHeadingEdit(body, name, name, nextReference);
      if (!edit) return false;
      try {
        if (identify && id) {
          const result = await port.identify?.(identify, id, valid, undo =>
            assignments.set(identify, { id, target, grant, reference: nextReference, undo, path: identify, project: project.path, memoryFile }));
          if (result !== true) return result ?? false;
          assigned = id;
          await port.settle?.();
          revision = host.note(identify)?.revision;
        }
        const ready = () => valid() && projectFingerprint(host.index(), note) === fingerprint;
        if (!ready() || await port.read(target, grant) !== body || !ready()) return assigned ? 'check' : false;
        const guard = headingGuard(host, grant, ready);
        await submitHeading(host, pending, grant, target, body, edit, guard);
        if (restore && assignments.get(restore.path) === restore) restore.reference = nextReference;
        return true;
      } catch {
        return 'check';
      }
    }) });
  }
  return actions;
}
