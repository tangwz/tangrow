import { revisionOfParts } from './revision';
import { editTaskLine, normalizeTag, type TaskEdit } from '../task-edit';
import { TASK_LINE } from '../task-tools';
import type { EngineHost } from './types';
import { taskLines, openTask } from './context-rules';
import { WriteConflict } from './apply';

export interface Row { path: string; line: number; original: string }
export interface AssignmentPatch extends Row {
  tag: string;
  after: string;
  unchanged?: true;
  append?: { separator: string; ending: string; length: number; before?: string };
}
export interface Collect {
  path: string; body: string; sources: string[];
  link: boolean; remove: boolean; done: boolean;
}
export type AssignmentAction = { receipt?: string } & (
  | { kind: 'split' | 'undo-split'; overview: string; patch: AssignmentPatch; snapshot: string | null; lines: string[] }
  | { kind: 'start' | 'undo' | 'verify' | 'check-undo'; patch: AssignmentPatch; snapshot?: string | null; verifySaved?: boolean }
  | { kind: 'collect' | 'check-collection' | 'unfile' | 'check-unfile'; patch: AssignmentPatch; output: Collect });
export interface Destination { overview: string; inbox: string; tag: string }

function safe(path: string) {
  return path.endsWith('.md') && !/[\[\]#|^\\:\x00-\x1f]/u.test(path)
    && path.split('/').every(part => part && !part.startsWith('.') && part.trim() === part);
}

function edit(raw: string, change: TaskEdit) {
  const match = TASK_LINE.exec(raw);
  if (!match || ![' ', '/'].includes(match[2]!) || /[\r\n]/u.test(raw)) throw new WriteConflict();
  return editTaskLine(raw, { line: 0, status: match[2]!, label: match[4] ?? '' }, change).content;
}
export function tagged(raw: string, tag: string) {
  return edit(raw, { kind: 'tag', present: true, tag });
}
export function collected(patch: AssignmentPatch, output: Collect) {
  let text = patch.after;
  if (output.link) text = edit(text, { kind: 'link', path: output.path });
  if (output.remove) text = edit(text, { kind: 'tag', tag: patch.tag, present: false });
  if (output.done) text = edit(text, { kind: 'status', done: true });
  return text;
}
export function appendPatch(path: string, content: string | null, goal: string, tag: string): AssignmentPatch {
  if (!goal.trim() || /[\x00-\x1f\u2028\u2029]|<!--|%%|!\[|<|>/u.test(goal)) throw new WriteConflict();
  const separator = content && !content.endsWith('\n') ? (content.includes('\r\n') ? '\r\n' : '\n') : '';
  const ending = content?.includes('\r\n') ? '\r\n' : '\n';
  const line = ((content ?? '') + separator).split('\n').length - 1;
  return { path, line, original: '', tag, after: tagged('- [ ] ' + goal, tag),
    append: { separator, ending, length: content?.length ?? -1, before: revisionOfParts(null, content ?? '', content ?? '') } };
}

function visibleTask(host: EngineHost, text: string, line: number, done = false) {
  const { body } = host.split(text);
  if (!text.endsWith(body)) return false;
  const offset = text.slice(0, text.length - body.length).split('\n').length - 1;
  return taskLines(body).some(task => task.line + offset === line + 1 && (done ? task.status === 'x' : openTask(task)));
}

// Only a short-lived controller approval can reach this path. Never replay a
// write on restart. File creation precedes linking so a race cannot leave a dangling link.
export async function applyAssignment(host: EngineHost, action: AssignmentAction, dest: Destination, valid: () => boolean, settle?: () => Promise<void>,
  authorize?: ReturnType<typeof import('./assignment-history').history>['authorize']) {
  if (action.kind === 'split' || action.kind === 'undo-split') {
    const { patch, lines, snapshot } = action;
    // The clicked parent is a precondition, never a destination for child rows.
    await applyAssignment(host, { kind: 'verify', patch }, dest, valid);
    const path = dest.overview;
    if (action.overview !== path || !safe(path) || !lines.length || lines.length > 5 || lines.some(line =>
      !line.startsWith('- [ ] ') || /[\x00-\x1f<>#]|%%|!\[/u.test(line))) throw new WriteConflict();
    const ending = snapshot?.includes('\r\n') ? '\r\n' : '\n';
    const head = (snapshot ?? '') + (snapshot && !snapshot.endsWith('\n') ? ending : '');
    const offset = head.split('\n').length - 1;
    const text = head + lines.join(ending) + ending;
    const current = await host.read(path);
    const allowed = () => valid() && !!host.allowTaskEdit?.(path, current ?? '');
    if (!allowed() || current !== (action.kind === 'split' ? snapshot : text)
      || lines.some((_, i) => !visibleTask(host, text, offset + i))) throw new WriteConflict();
    await authorize?.(action);
    const next = action.kind === 'split' ? text : snapshot ?? '';
    if (current === null) await host.create(path, next, allowed);
    else if (!await host.replace(path, current, next, allowed)) throw new WriteConflict();
    // An editor replacement alone is not durable. Keep the recovery phase
    // until the overview is saved and every buffer agrees with disk.
    await settle?.();
    const permitted = () => valid() && !!host.allowTaskEdit?.(path, next);
    if (host.saveTask && !await host.saveTask(path, next, permitted, { settle })) throw new WriteConflict();
    return;
  }
  const { patch, kind } = action;
  const { path, line, original, after, append, tag } = patch;
  if (!valid() || !safe(path) || normalizeTag(tag) !== dest.tag || !Number.isSafeInteger(line) || line < 0
    || (kind === 'verify' ? /[\r\n]/u.test(after) || !TASK_LINE.test(after) : append ? (kind === 'start' && path !== dest.overview) || original || !after.startsWith('- [ ] ') || tagged(after, tag) !== after
      || !['', '\n', '\r\n'].includes(append.separator) || !['\n', '\r\n'].includes(append.ending)
      : patch.unchanged ? original !== after || !TASK_LINE.test(original) || /[\r\n]/u.test(original)
      : tagged(original, tag) !== after)) throw new WriteConflict();
  const file = append && (kind === 'start' || kind === 'undo') ? host.taskFile?.(path) : undefined;
  const createdAt = file?.stat.ctime;
  const sameFile = () => file === host.taskFile?.(path) && file?.stat.ctime === createdAt;
  const current = await host.read(path);
  const allowed = () => valid() && !!host.allowTaskEdit?.(path, current ?? '');
  if (!allowed()) throw new WriteConflict();
  const confirm = async (expected: string, verifyOnly = false) => {
    if (!host.saveTask) return;
    if (!verifyOnly) await settle?.();
    const permitted = () => valid() && !!host.allowTaskEdit?.(path, expected);
    if (!await host.saveTask(path, expected, permitted, { verifyOnly, settle }) || !permitted()) throw new WriteConflict();
  };
  if (kind === 'start' && append) {
    if (action.kind !== 'start' || current !== action.snapshot) throw new WriteConflict();
    const next = (current ?? '') + append.separator + after + append.ending;
    if (!visibleTask(host, next, line) || (current?.length ?? -1) !== append.length || next.split(/\r?\n/u)[line] !== after) throw new WriteConflict();
    if (file !== undefined && (file === null) !== (current === null)) throw new WriteConflict();
    const reservation = await authorize?.(action, false, file);
    if (current === null) {
      let created: object | undefined;
      await host.create(path, next, Object.assign(allowed, { created: (value: object) => { created = value; } }));
      if (typeof reservation === 'object' && reservation.bind) {
        const actual = host.taskFile?.(path);
        if (!actual || actual !== created) throw new WriteConflict();
        await reservation.bind(actual);
      }
    } else if (!await host.replace(path, current, next, () => allowed() && sameFile())) throw new WriteConflict();
    return confirm(next);
  }
  const rows = current?.split('\n');
  const row = rows?.[line];
  if (kind === 'check-undo') {
    if (current === null || (append ? revisionOfParts(null, current, current) !== append.before
      : !visibleTask(host, current, line) || row?.replace(/\r$/u, '') !== original)) throw new WriteConflict();
    return confirm(current, true);
  }
  const restoring = action.kind === 'unfile';
  const expected = action.kind === 'check-collection' || action.kind === 'unfile' ? collected(patch, action.output) : kind === 'start' ? original : after;
  const actual = row?.replace(/\r$/u, '');
  const restored = restoring && actual === after && expected !== after;
  const done = !restored && (action.kind === 'check-collection' || action.kind === 'unfile') && action.output.done;
  if (current == null || !visibleTask(host, current, line, done)
    || !rows || row === undefined || (!restored && actual !== expected)
    || (kind !== 'start' && rows.filter(r => r.replace(/\r$/u, '') === actual).length !== 1)) throw new WriteConflict();
  if (kind === 'verify') return action.verifySaved ? confirm(current, true) : undefined;
  if (kind === 'undo' && append) {
    const suffix = append.separator + after + append.ending;
    if (!current.endsWith(suffix) || current.length !== Math.max(append.length, 0) + suffix.length) throw new WriteConflict();
    // A matching open editor can be stale. Only undo on disk and never flush the editor during read-back.
    const next = current.slice(0, -suffix.length);
    const refused = new WriteConflict();
    const guard = Object.assign(() => allowed() && sameFile(), { diskOnly: true, abort(): never { throw refused; } });
    const reservation = await authorize?.(action, false, file);
    try {
      if (!await host.replace(path, current, next, guard)) throw refused;
    } catch (error) {
      if (error === refused && typeof reservation === 'object') await reservation.release?.();
      throw error;
    }
    await settle?.();
    return confirm(next, true);
  }
  if (kind === 'undo' || (kind === 'start' && original !== after)) await authorize?.(action);
  let replacement = kind === 'undo' ? original : after;
  if ('output' in action) {
    const out = action.output;
    const folder = out.path.slice(0, out.path.lastIndexOf('/'));
    if (path === out.path || !safe(out.path) || !out.path.includes('/') || (action.kind === 'collect' && folder !== dest.inbox)
      || !/^Bot-[a-f0-9-]{36}\.md$/u.test(out.path.slice(folder.length + 1))
      || !out.body.trim() || out.sources.some(source => !safe(source))) throw new WriteConflict();
    replacement = collected(patch, out);
    // Save untrusted output literally, including embeds, HTML and code fences.
    const body = out.body.split(/\r\n?|\n/u).map(part => '    ' + part).join('\n');
    const content = host.serialize({ tangrow_sources: out.sources.map(s => '[[' + s.slice(0, -3) + ']]') }, '\n' + body + '\n');
    const canCreate = () => allowed() && !!host.allowTaskEdit?.(out.path, content);
    if (!canCreate()) throw new WriteConflict();
    const existing = await host.read(out.path);
    if (!canCreate()) throw new WriteConflict();
    if (action.kind === 'check-collection') {
      // A restored draft must not turn an unsaved link into a filed result.
      // Recovery checks both files without saving or replaying either change.
      if (existing !== content || (host.saveTask && (!await host.saveTask(out.path, content, canCreate, { verifyOnly: true })
        || !await host.saveTask(path, current, canCreate, { verifyOnly: true }))) || !canCreate()) throw new WriteConflict();
      return;
    }
    if (action.kind === 'check-unfile') {
      if (existing !== null) throw new WriteConflict();
      return;
    }
    if (action.kind === 'unfile') {
      if (existing !== content) throw new WriteConflict();
      const resuming = await authorize?.(action);
      if (restored && !resuming) throw new WriteConflict();
      rows[line] = after + (row.endsWith('\r') ? '\r' : '');
      const next = rows.join('\n');
      // Never leave a link dangling. A changed result or a late conflict
      // keeps the note and lets the user retry after checking both files.
      if (next !== current && !await host.replace(path, current, next, canCreate)) throw new WriteConflict();
      // Updating an open task invalidates the index used by the access guard.
      await settle?.();
      const safeToTrash = () => valid() && !!host.allowTaskEdit?.(path, next) && !!host.allowTaskEdit?.(out.path, content);
      if (host.saveTask && !await host.saveTask(path, next, safeToTrash, { settle })) throw new WriteConflict();
      if (await host.read(path) !== next || !safeToTrash() || !await host.trash(out.path, content, safeToTrash)) throw new WriteConflict();
      return;
    }
    if (existing !== null && existing !== content) throw new WriteConflict();
    // Reserve only a path observed absent. Existing files require the same
    // approval fingerprint, including the complete output and task mutation.
    await authorize?.(action, existing === null);
    if (existing === null) await host.create(out.path, content, canCreate);
    await settle?.();
    if (await host.read(out.path) !== content || !canCreate()
      || (host.saveTask && !await host.saveTask(out.path, content, canCreate, { verifyOnly: true }))) throw new WriteConflict();
  }
  rows[line] = replacement + (row.endsWith('\r') ? '\r' : '');
  const next = rows.join('\n');
  if (!allowed() || (next !== current && !await host.replace(path, current, next, allowed))) throw new WriteConflict();
  await confirm(next, next === current);
}
