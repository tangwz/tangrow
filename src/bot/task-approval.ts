import { parseTaskDisplay } from '../task-display';
import { TASK_LINE } from '../task-tools';
import type { BotHost, BotIndex, TaskEditRequest } from './host';
import { ordinaryNotes } from './setup';

export interface BriefTaskRow { key: string; raw: string; rowRevision?: string }

export function manualTaskRows(index: BotIndex | undefined) {
  if (!index?.ready) return [];
  const notes = ordinaryNotes(index);
  return index.tasks.flatMap(task => {
    if (task.done || task.labelPending || !notes.has(task.path)) return [];
    const original = index.original(task);
    const match = original && TASK_LINE.exec(original);
    if (!original || !match || ![' ', '/'].includes(match[2]!)) return [];
    return [{ path: task.path, line: task.line, label: match[4] ?? '', status: match[2]!, original,
      rowRevision: index.duplicateRevision?.(task) }];
  });
}

/**
 * Called on an explicit click with briefPage(...).planToday. Resolve keys against the
 * live index rather than accepting a destination from a model. The engine independently
 * compares the full row in the editor at submission, approval and undo.
 */
export async function planToday(host: BotHost, day: string, rows: readonly BriefTaskRow[], consent: string): Promise<string | null> {
  const cards = host.ui?.tasks;
  if (!cards || day !== host.today()) return null;
  const index = host.index();
  if (!index.ready) return null;
  const notes = ordinaryNotes(index);
  const live = new Map(index.tasks.map(task => [JSON.stringify([task.path, task.line]), task]));
  const seen = new Set<string>();
  const requests: TaskEditRequest[] = [];
  for (const { key, raw, rowRevision } of rows) {
    const task = live.get(key);
    if (!task || seen.has(key) || task.done || task.labelPending || !notes.has(task.path)
      || index.original(task) !== raw || /[\r\n]/u.test(raw)) return null;
    if (rowRevision && index.duplicateRevision?.(task) !== rowRevision) return null;
    seen.add(key);
    const match = TASK_LINE.exec(raw);
    if (!match || ![' ', '/'].includes(match[2]!)) return null;
    const label = match[4] ?? '';
    if (parseTaskDisplay(label).scheduled?.toISOString().slice(0, 10) === day) continue;
    requests.push({ path: task.path, line: task.line, original: raw, status: match[2]!, label, ...(rowRevision ? { rowRevision } : {}),
      edit: { kind: 'date', marker: '⏳', date: day } });
  }
  return requests.length ? cards.submitBatch(requests, consent) : null;
}
