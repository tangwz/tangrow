import { editTaskLine, normalizeTag, type TaskEdit } from '../task-edit';
import { TASK_TOKENS } from '../task-display';
import { revisionOfParts } from './revision';
import { TASK_LINE } from '../task-tools';
import { taskLines } from './context-rules';
import type { ChangeSetRecord, EditTaskChange, EngineHost } from './types';

/** Recompute on load too. Neither a stored replacement nor a model can supply arbitrary prose. */
export function taskPatch(line: unknown, original: unknown, input: unknown) {
  const patch = taskUpdate(line, original, input);
  return patch && patch.replacement !== patch.original ? patch : null;
}

export function taskPreview(line: number, original: string, edit: TaskEdit) {
  const patch = taskUpdate(line, original, { ...edit, precise: true });
  if (!patch) return null;
  if (patch.original !== patch.replacement) return patch;
  if (edit.kind !== 'date') return 'No change for this task. Choose another date, action or task.';
  if (edit.date !== null) return edit.marker === '⏳'
    ? 'The planned date is the same as the original.' : 'The deadline is the same as the original.';
  for (const token of original.matchAll(TASK_TOKENS)) {
    if (token.groups?.dateMarker === edit.marker) return null;
  }
  return edit.marker === '⏳' ? 'There is no planned date to clear.' : 'There is no deadline to clear.';
}

function taskUpdate(line: unknown, original: unknown, input: unknown) {
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 0 ||
    typeof original !== 'string' || /[\r\n]/u.test(original) || !input || typeof input !== 'object') return null;
  const match = TASK_LINE.exec(original);
  if (!match) return null;
  const value = input as Record<string, unknown>;
  let edit: TaskEdit;
  try {
    if (value.kind === 'date' && (value.marker === '⏳' || value.marker === '📅')
      && (value.date === null || typeof value.date === 'string')) {
      edit = { kind: 'date', marker: value.marker, date: value.date };
    } else if (value.kind === 'tag' && typeof value.present === 'boolean' && typeof value.tag === 'string') {
      edit = { kind: 'tag', tag: normalizeTag(value.tag), present: value.present };
    } else if (value.kind === 'status' && typeof value.done === 'boolean') {
      edit = { kind: 'status', done: value.done };
    } else if (value.kind === 'link' && typeof value.path === 'string') {
      edit = { kind: 'link', path: value.path };
    } else return null;
    ownerBot: if (value.precise === true && (edit.kind === 'date' || edit.kind === 'tag')) edit.precise = true;
    const ref = { line: 0, status: match[2]!, label: match[4] ?? '' };
    const replacement = editTaskLine(original, ref, edit).content;
    if (!TASK_LINE.exec(replacement)?.[4]?.trim()) return null;
    return { line, original, edit, replacement };
  } catch { return null; }
}

// For repeated rows the line number only identifies the chosen occurrence
// inside the exact file the user saw. Keep its digest, never surrounding prose.
export function duplicateTaskRevisions(lines: ReadonlyMap<number, string>, content: string) {
  const first = new Map<string, number>();
  const revisions = new Map<number, string>();
  let digest: string | undefined;
  for (const [line, text] of lines) {
    const other = first.get(text);
    if (other === undefined) first.set(text, line);
    else {
      digest ??= revisionOfParts(null, content, content);
      revisions.set(other, digest).set(line, digest);
    }
  }
  return revisions.size ? revisions : undefined;
}

/** Preserve mixed newlines. An unambiguous task can still survive unrelated edits. */
export function patchedContent(host: Pick<EngineHost, 'split'>, current: string, change: EditTaskChange,
  undo = false, batch?: ChangeSetRecord) {
  const lines = current.split('\n');
  const line = lines[change.line];
  if (line === undefined || line.replace(/\r$/u, '') !== (undo ? change.replacement : change.original)) return null;
  ownerBot: if (lines.some((raw, index) => {
    const text = raw.replace(/\r$/u, '');
    return index !== change.line && (text === change.replacement || (!change.rowRevision && text === change.original));
  })) return null;
  const { body } = host.split(current);
  const offset = lines.length - body.split('\n').length;
  if (!taskLines(body).some(task => task.line === change.line - offset + 1)) return null;
  lines[change.line] = (undo ? change.original : change.replacement) + (line.endsWith('\r') ? '\r' : '');
  const next = lines.join('\n');
  ownerBot: if (change.rowRevision) {
    // For verification only, reverse this row and already applied siblings
    // from this approval. Never carry an external edit into the reviewed file.
    lines[change.line] = change.original + (line.endsWith('\r') ? '\r' : '');
    for (const peer of batch?.changes ?? []) {
      if (peer.kind !== 'edit-task' || peer.target !== change.target || peer.line === change.line) continue;
      const item = batch?.items[peer.id];
      const raw = lines[peer.line];
      if (item?.status === 'done' && !item.undo && raw?.replace(/\r$/u, '') === peer.replacement) {
        lines[peer.line] = peer.original + (raw.endsWith('\r') ? '\r' : '');
      }
    }
    const reviewed = lines.join('\n');
    if (revisionOfParts(null, reviewed, reviewed) !== change.rowRevision) return null;
  }
  return next;
}
