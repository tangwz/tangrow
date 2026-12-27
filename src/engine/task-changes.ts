import { editTaskLine, normalizeTag, type TaskAction } from '../task-edit';
import { TASK_LINE } from '../task-tools';
import type { Change, EditTaskChange, EngineHost } from './types';

export const TASK_EDIT_ID = 'bot-task-edit';
export const TASK_CHANGED = 'This task changed in its note. Open the note to review it.';

export const TASK_DUPLICATE = 'Checked tasks would produce identical lines in one note. Edit them or select just one of each duplicate.';

export function duplicateTaskResults(changes: readonly (Change | null)[], selected?: ReadonlySet<string>) {
  const first = new Map<string, string>();
  const duplicates = new Set<string>();
  for (const change of changes) {
    if (change?.kind !== 'edit-task' || selected && !selected.has(change.id)) continue;
    const key = JSON.stringify([change.target, change.after]);
    const id = first.get(key);
    if (id === undefined) first.set(key, change.id);
    else { duplicates.add(id); duplicates.add(change.id); }
  }
  return duplicates;
}

export function readAction(value: unknown): TaskAction | null {
  if (!value || typeof value !== 'object' || !('kind' in value)) return null;
  if (value.kind === 'complete') return { kind: 'complete' };
  if (value.kind === 'later' && 'tag' in value && typeof value.tag === 'string') {
    try { return { kind: 'later', tag: normalizeTag(value.tag) }; } catch { return null; }
  }
  if ((value.kind === 'plan' || value.kind === 'due') && 'date' in value && typeof value.date === 'string') {
    return { kind: value.kind, date: value.date };
  }
  return null;
}

export function changedTask(before: string, action: TaskAction): string | null {
  if (/[\r\n]/u.test(before)) return null;
  const match = TASK_LINE.exec(before);
  if (!match || ![' ', '/'].includes(match[2]!) || !match[4]?.trim()) return null;
  const edit = action.kind === 'complete' ? { kind: 'status', done: true } as const
    : action.kind === 'later' ? { kind: 'tag', present: true, tag: action.tag, precise: true } as const
    : { kind: 'date', date: action.date, marker: action.kind === 'plan' ? '⏳' : '📅', precise: true } as const;
  try {
    const after = editTaskLine(before, { line: 0, status: match[2]!, label: match[4] }, edit).content;
    return before !== after ? after : null;
  } catch { return null; }
}

export function replaceTaskLine(content: string, change: EditTaskChange, undo = false): string | null {
  const { line, before, after } = change;
  if (changedTask(before, change.action) !== after) return null;
  const lines = content.split('\n');
  const end = lines[line]?.endsWith('\r') ? '\r' : '';
  if (lines[line] !== (undo ? after : before) + end) return null;
  if (lines.some((raw, i) => {
    if (i === line) return false;
    const text = raw.replace(/\r$/u, '');
    return text === before || text === after;
  })) return null;
  lines[line] = (undo ? before : after) + end;
  return lines.join('\n');
}

export function taskWrite(host: EngineHost, change: EditTaskChange, content: string, undo = false, writeAllowed?: () => boolean) {
  const next = replaceTaskLine(content, change, undo);
  if (next === null || !host.taskAllowed?.(change, content, undo) || !host.replaceTask) return null;
  return { next, write: () => host.replaceTask!(change, content, next, undo, writeAllowed) };
}
