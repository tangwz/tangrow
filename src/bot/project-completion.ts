import { canonicalEntityNotes, normalizeReportStatus } from '../report-metrics';
import { exclusionReason, folderExclusion } from '../engine/context';
import type { BotIndex } from './host';
import type { Authorization } from './store';

export interface EmptyProject {
  path: string;
  name: string;
  target?: string;
  blocked?: 'missing' | 'access' | 'status';
}

// A workbench display note may just be the most recently touched child.
// Never turn that fallback, a legacy status field or two competing indexes
// into a write target. Engine property writes are restricted to tangrow_*.
function writable(fields?: Record<string, unknown> | null) {
  return normalizeReportStatus(fields?.tangrow_status) === 'open'
    && (fields?.status == null || fields.status === '');
}

export function emptyProjects(index: BotIndex, grants: Authorization): EmptyProject[] {
  if (!index.ready || !grants.followUps) return [];
  const notes = new Map(index.notes.map(note => [note.path, note]));
  const folders = new Map<string, BotIndex['notes'][number][]>();
  for (const note of index.notes) {
    const folder = note.path.slice(0, note.path.lastIndexOf('/'));
    const group = folders.get(folder) ?? [];
    group.push(note);
    folders.set(folder, group);
  }
  const result: EmptyProject[] = [];
  for (const { path, name, notePath, tasks, status } of index.projects) {
    if (folderExclusion(path, index.exclusions) || tasks.some(task => !task.done)) continue;
    const note = notePath && notes.get(notePath);
    if (note && exclusionReason(note.path, note.fields, index.exclusions)) continue;
    const canonical = path === notePath && note ? [note] : canonicalEntityNotes(folders.get(path) ?? [], path);
    if (status !== 'open' && !(status === 'unknown' && !canonical.length)) continue;
    if (!note || canonical.length !== 1 || canonical[0]?.path !== notePath) result.push({ path, name, blocked: 'missing' });
    else if (!grants.folders.some(folder => note.path.startsWith(folder + '/'))) result.push({ path, name, blocked: 'access' });
    else if (!writable(note.fields)) result.push({ path, name, blocked: 'status' });
    else result.push({ path, name, target: note.path });
  }
  return result;
}

export function allowsCompletion(index: BotIndex, grants: Authorization, path: string, fields?: Record<string, unknown> | null) {
  return (fields === undefined || (writable(fields) && !exclusionReason(path, fields, index.exclusions)))
    && emptyProjects(index, grants).some(project => project.target === path);
}
