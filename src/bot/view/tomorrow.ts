import { parseTaskDisplay } from '../../task-display';
import type { TaskCard } from '../../engine/task-review';
import type { TaskCards } from '../host';
import type { FollowUps } from '../follow-up';
import { button, note } from './controls';
import type { Translate } from './labels';

export function planText(t: Translate, path: string, line: number, from: string | undefined, day: string | undefined, due?: string) {
  const label = t('Line {line} · {title}', { line: line + 1, title: '⏳ ' + (from ?? t('Unscheduled')) + ' → ' + (day ?? t('Unscheduled')) });
  return [path, label, t('Deadline stays {due}.', { due: due ?? t('No deadline') }),
    day && due && day > due && t('Later than the deadline. It will still be overdue.')].filter(Boolean).join(' · ');
}

export function failure(t: Translate, result: TaskCard['tomorrow']) {
  switch (result) {
    case 'history': return t('Tangrow could not read your organizing history. Organizing and Bot are paused. Your records are preserved. Reload Tangrow after syncing or updating the plugin.');
    case 'unchanged': return t('The plan was not changed. Check the task, unsaved edits and access.');
    case 'changed': return t('This task has changed. Undo left it untouched.');
    case 'duplicate': return t('More than one task matches. Nothing was undone.');
    case 'expired': return t('The 7-day undo period has expired.');
    case 'unavailable': return t('Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.');
    default: return t('Could not confirm the change. Check the note before trying again.');
  }
}

export function taskStatus(parent: HTMLElement) {
  return parent.createDiv({
    cls: 'tangrow-bot-task-status', attr: { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }
  });
}

function conflict(reason: TaskCard['tomorrow']) {
  return reason === 'changed' || reason === 'duplicate';
}

export function undoMessage(t: Translate, result: Awaited<ReturnType<TaskCards['undo']>>, reason?: TaskCard['tomorrow']) {
  const counts = t('Changes undone: {undone}. Skipped: {skipped}.', { undone: result.undone.length, skipped: result.skipped.length });
  return result.skipped.length && conflict(reason) ? counts + ' ' + failure(t, reason) : counts;
}

export function tomorrowReceipt(card: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard, status?: HTMLElement) {
  const { tomorrow, id, undoable } = entry;
  if (tomorrow !== 'confirmed' || entry.state === 'undoing') {
    const edited = !undoable && entry.edits[0]?.change;
    const message = failure(t, tomorrow);
    const warning = note(card, edited ? edited.target + ' · ' + t('Line {line} · {title}', { line: edited.line + 1, title: message }) : message);
    // An assertive alert would interrupt the atomic announcement of counts and reason in Orca.
    if (!status || !conflict(tomorrow)) warning.setAttribute('role', 'alert');
    if (!undoable) return;
  }
  const { change, restored } = entry.edits[0]!;
  const date = (day: Date | null) => day?.toISOString().slice(0, 10);
  const before = parseTaskDisplay(change.original);
  const from = date(before.scheduled);
  const to = date(parseTaskDisplay(change.replacement).scheduled);
  note(card, [t(restored ? 'Undo result' : 'Task edit result'),
    planText(t, change.target, change.line, restored ? to : from, restored ? from : to, date(before.due)),
    undoable && t('Undo within 7 days on this device.')].filter(Boolean).join(' · '));
  if (!undoable) return;
  const undo = button(card, t('Undo'), async () => {
    if (undo.disabled || card.isConnected === false) return;
    undo.disabled = true;
    if (status) status.textContent = '';
    const result = await tasks.undo(id).catch(() => undefined);
    const updated = tasks.list().find(c => c.id === id);
    if (status && result) status.textContent = undoMessage(t, result, updated?.tomorrow);
    card.empty();
    if (updated) tomorrowReceipt(card, t, tasks, updated, status);
    if (!updated || !result && updated.undoable && (updated.tomorrow === 'confirmed' || conflict(updated.tomorrow)))
      note(card, failure(t, entry.deadline && Date.now() >= entry.deadline ? 'expired' : 'unavailable')).setAttribute('role', 'alert');
  });
}

// A vault change can unmount the question before the click finishes.
export function lastAnswer(parent: HTMLElement, service: FollowUps, t: Translate, entry?: TaskCard, status?: HTMLElement) {
  const last = service.actions?.last;
  if (entry && service.tasks) tomorrowReceipt(parent.createDiv({ cls: 'tangrow-bot-card' }), t, service.tasks, entry, status ?? taskStatus(parent));
  else if (last && last.result !== 'applied' && !last.id) note(parent, failure(t, last.result)).setAttribute('role', 'alert');
}
