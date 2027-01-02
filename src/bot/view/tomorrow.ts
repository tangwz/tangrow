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

export function tomorrowReceipt(card: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard, focusTarget?: HTMLElement) {
  const { tomorrow, id, undoable } = entry;
  if (tomorrow !== 'confirmed' || entry.state === 'undoing') {
    const edited = !undoable && entry.edits[0]?.change;
    const message = failure(t, tomorrow);
    note(card, edited ? edited.target + ' · ' + t('Line {line} · {title}', { line: edited.line + 1, title: message }) : message).setAttribute('role', 'alert');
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
    if (undo.ownerDocument?.activeElement === undo) focusTarget?.focus({ preventScroll: true });
    undo.disabled = true;
    const failed = await tasks.undo(id).then(() => false, () => true);
    const updated = tasks.list().find(c => c.id === id);
    card.empty();
    if (updated) tomorrowReceipt(card, t, tasks, updated, focusTarget);
    if (!updated || failed && updated.undoable && updated.tomorrow === 'confirmed')
      note(card, failure(t, entry.deadline && Date.now() >= entry.deadline ? 'expired' : 'unavailable')).setAttribute('role', 'alert');
  });
}

// A vault change can unmount the question before the click finishes.
export function lastAnswer(parent: HTMLElement, service: FollowUps, t: Translate, entry?: TaskCard, focusTarget?: HTMLElement) {
  const last = service.actions?.last;
  if (entry && service.tasks) tomorrowReceipt(parent.createDiv({ cls: 'tangrow-bot-card' }), t, service.tasks, entry, focusTarget);
  else if (last && last.result !== 'applied' && !last.id) note(parent, failure(t, last.result)).setAttribute('role', 'alert');
}

// Index changes repaint the brief independently of the current receipt.
export function briefAnswer(parent: HTMLElement, service: FollowUps, t: Translate) {
  const heading = parent.createEl('h3', { text: t('Results'), attr: { tabindex: '-1' } });
  const answer = parent.createDiv({ attr: { tabindex: '-1', role: 'group' } });
  const doc = parent.ownerDocument;
  let previous: string | undefined;
  let id: string | undefined;
  function update(allowed: boolean, receipt?: TaskCard) {
    const state = allowed ? JSON.stringify([service.actions?.last, receipt]) : '';
    if (state === previous) return;
    const focused = doc.activeElement && answer.contains(doc.activeElement);
    const same = receipt && receipt.id === id;
    answer.empty();
    if (allowed) lastAnswer(answer, service, t, receipt, answer);
    answer.hidden = !answer.childElementCount;
    answer.setAttribute('aria-label', t(receipt?.state === 'undone' ? 'Undo result' : 'Task edit result'));
    previous = state;
    id = receipt?.id;
    if (focused && (!same || answer.hidden)) heading.focus({ preventScroll: true });
    else if (focused && doc.activeElement !== answer) (answer.querySelector('button') ?? answer).focus({ preventScroll: true });
  }
  return { heading, answer, update };
}
