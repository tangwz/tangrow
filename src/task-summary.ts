import { translate } from './i18n';
import { parseTaskDisplay } from './task-display';
import { editTaskLabel, type TaskAction } from './task-edit';
import { openTaskLabel } from './task-tools';
import type { EditTaskChange } from './engine/types';
import type { Locale } from './types';

export function taskSummary(change: EditTaskChange, today: string, locale: Locale, applied = false) {
  return summary(change.after, today, locale, change.action, applied);
}

export function unchangedDateSummary(before: string, kind: string, date: string, today: string, locale: Locale) {
  if (kind !== 'plan' && kind !== 'due') return;
  const label = openTaskLabel(before);
  if (!label) return;
  try {
    const next = editTaskLabel(label, { kind: 'date', marker: kind === 'plan' ? '⏳' : '📅', date, precise: true });
    if (next === label) return summary(before, today, locale);
  } catch { return; }
}

function summary(after: string, today: string, locale: Locale, action?: TaskAction, applied = false) {
  const t = (key: string, values?: Record<string, string>) => translate(locale, key, values);
  const display = parseTaskDisplay(after);
  const due = display.due?.toISOString().slice(0, 10);
  const plan = display.scheduled?.toISOString().slice(0, 10);
  const parts = [];
  if (action?.kind === 'plan') parts.push(t(applied ? 'Plan set to {date}' : 'Plan for {date}', { date: action.date }));
  if (action?.kind === 'due') parts.push(t(applied ? 'Due date set to {date}' : 'Set due date to {date}', { date: action.date }));
  if (action?.kind === 'later') parts.push(t(applied ? 'Moved to Later · #{tag}' : 'Move to Later · #{tag}', { tag: action.tag }));
  if (action?.kind === 'complete') parts.push(t(applied ? 'Marked complete' : 'Mark complete'));
  if (action?.kind !== 'plan') parts.push(t('Plan unchanged · {date}', { date: plan ?? t('Not scheduled') }));
  if (action?.kind !== 'due') parts.push(t('Due date unchanged · {date}', { date: due ?? t('No due date') }));
  if (due && action?.kind !== 'complete' && (due < today || plan && plan > due)) {
    const start = new Date(Date.parse(due) + 86400000).toISOString().slice(0, 10);
    parts.push(t(due < today ? 'Still overdue since {date}' : 'Still overdue starting {date}', { date: start }));
  }
  return parts.join(' · ');
}
