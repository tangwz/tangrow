import { digest } from '../engine/chat';
import { exclusionReason, folderExclusion } from '../engine/context';
import { canonicalEntityNames } from '../report-metrics';
import { projectHeadingEdit, projectReferences, type MemoryEdit, type sections } from '../engine/memory-patch';
import type { MemoryChange } from '../engine/types';
import { accessibleProject } from './access';
import { headingGuard, serializeFacts } from './facts';
import type { BotHost } from './host';
import { archivedProjectNames, openProjectFields, projectFingerprint, projectId, projectMarker, projectReference, retireProject, sameProjectId } from './project-history';
import { memoryProjects } from './setup';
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
      return reviewBindings(host, pending, grant, body, groups, authorized);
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
    if (!sameItem() || !source.current() || !destination.current() || !now.active
      || epoch.epoch !== now.epoch || consent() !== grant || port.path() !== target) return;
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
    const fingerprint = projectFingerprint(host.index(), note);
    const valid = () => current()?.notePath === note && projectFingerprint(host.index(), note) === fingerprint
      && (!note || !!revision && host.note(note)?.revision === revision);
    if (note) {
      const fields = await host.currentFields?.(note);
      if (!fields || !valid() || exclusionReason(note, fields.fields, host.index().exclusions)
        || fields.fields?.tangrow_id !== undefined && !fingerprint
        || !sameProjectId(fields.fields, host.index().notes.find(n => n.path === note)?.fields)
        || !openProjectFields(fields.fields, project.former)) return;
    }
    if (!valid()) return;
    const guard = headingGuard(host, grant, valid);
    const body = await port.read(target, grant);
    if (!body || !guard.valid()) return;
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

function reviewBindings(host: BotHost, pending: Set<Permit>, grant: string, body: string,
  groups: ReturnType<typeof sections>, authorized: () => boolean) {
  const actions = new Map<string, ProjectBinding>();
  const port = host.memory;
  const index = host.index();
  if (!port || !index.ready) return actions;
  const target = port.path();
  const owners = projectReferences(body);
  const archived = archivedProjectNames(index);
  for (const { title } of groups) {
    const name = /^(?:Project|\u9879\u76ee) · (.+)$/u.exec(title)?.[1];
    if (!name || owners.refs.has(name) || owners.ambiguous.has(fold(name))) continue;
    const project = index.projects.find(p => p.name === name);
    if (!project || !accessibleProject(index, project.path)) continue;
    const marker = projectMarker(host, name);
    if (!marker) continue;
    const note = project.notePath;
    const initial = note ? index.notes.find(n => n.path === note)?.fields : undefined;
    const identify = note && !marker.fingerprint && port.identify ? note : undefined;
    const synced = !!(identify || marker.fingerprint);
    if (!synced && (!marker.pending || archived(name))) continue;
    const instance = index.projectObject?.(project.path);
    const original = note && host.note(note)?.revision;
    actions.set(title, { path: project.path, identify, synced, confirm: async () => serializeFacts(host, async () => {
      let assigned: string | undefined;
      let revision = original;
      const valid = () => {
        if (!authorized() || !assigned && !marker.current()) return false;
        const latest = host.index();
        if (instance && instance !== latest.projectObject?.(project.path)) return false;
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
      const edit = projectHeadingEdit(body, name, name, projectReference(host, fingerprint));
      if (!edit) return false;
      try {
        if (identify && id) {
          const result = await port.identify?.(identify, id, valid);
          if (result !== true) return result ?? false;
          assigned = id;
          await port.settle?.();
          revision = host.note(identify)?.revision;
        }
        const ready = () => valid() && projectFingerprint(host.index(), note) === fingerprint;
        if (!ready() || await port.read(target, grant) !== body || !ready()) return assigned ? 'check' : false;
        const guard = headingGuard(host, grant, ready);
        await submitHeading(host, pending, grant, target, body, edit, guard);
        return true;
      } catch {
        return 'check';
      }
    }) });
  }
  return actions;
}
