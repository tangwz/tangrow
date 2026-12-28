import { dayKey } from '../../model';
import { parseTaskDisplay } from '../../task-display';
import { taskDescription, type TaskEdit } from '../../task-edit';
import { note } from './controls';
import type { Translate } from './labels';

type Patch = { target: string; line: number; original: string; replacement: string; edit: TaskEdit };

export function taskPosition(row: Pick<Patch, 'target' | 'line'>) {
  return row.target + ' · ' + (row.line + 1);
}

export function taskSummary(row: Patch, t: Translate) {
  const dates = row.edit.kind === 'date' ? parseTaskDisplay(row.replacement) : undefined;
  const overdue = dates?.due && (!dates.scheduled || dates.scheduled <= dates.due)
    && dates.due.toISOString().slice(0, 10) < dayKey(Date.now());
  return taskDescription(row, t) + (overdue ? ' · ' + t('Still overdue') : '');
}

export function taskDiff(parent: HTMLElement, t: Translate, row: Patch, state: 'planned' | 'restored' | 'paused' = 'planned') {
  note(parent, state === 'planned' ? taskSummary(row, t) : taskPosition(row));
  const [before, after] = state === 'restored' ? [row.replacement, row.original] : [row.original, row.replacement];
  parent.createEl('pre', { cls: 'tangrow-engine-diff', text: '− ' + before + '\n+ ' + after });
}

export function identicalResults(changes: Pick<Patch, 'target' | 'replacement'>[]) {
  return changes.length !== new Set(changes.map(row => JSON.stringify([row.target, row.replacement]))).size;
}
