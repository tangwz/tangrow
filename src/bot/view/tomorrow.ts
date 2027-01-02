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

type UndoResult = Awaited<ReturnType<TaskCards['undo']>>;

function conflict(reason: TaskCard['tomorrow']) {
  return reason === 'changed' || reason === 'duplicate';
}

function undoOutcome(reason: TaskCard['tomorrow']) {
  return conflict(reason) || reason === 'expired' || reason === 'unavailable';
}

interface ReceiptState {
  announced?: TaskCard['tomorrow'];
  views: WeakMap<HTMLElement, TaskCard['tomorrow']>;
  pending: number;
}

const receipts = new WeakMap<TaskCards, Map<string, ReceiptState>>();

// All panes share the same receipt, but opening a pane is not a new outcome.
function observeReceipt(tasks: TaskCards, { id, tomorrow }: TaskCard, status: HTMLElement | undefined, t: Translate) {
  let states = receipts.get(tasks);
  if (!states) receipts.set(tasks, states = new Map());
  let state = states.get(id);
  if (!state) states.set(id, state = { views: new WeakMap(), pending: 0 });
  if (status) {
    const previous = state.views.get(status);
    if (state.announced !== tomorrow) state.announced = undefined;
    if (!state.pending && !state.announced && previous && previous !== tomorrow && undoOutcome(tomorrow)) {
      status.textContent = failure(t, tomorrow);
      state.announced = tomorrow;
    }
    state.views.set(status, tomorrow);
  }
  return state;
}

export function undoMessage(t: Translate, result: UndoResult, reason?: TaskCard['tomorrow']) {
  const counts = t('Changes undone: {undone}. Skipped: {skipped}.', { undone: result.undone.length, skipped: result.skipped.length });
  return result.skipped.length && conflict(reason) ? counts + ' ' + failure(t, reason) : counts;
}

export function tomorrowReceipt(card: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard, status?: HTMLElement, focusTarget?: HTMLElement) {
  const { tomorrow, id, undoable } = entry;
  const state = observeReceipt(tasks, entry, status, t);
  if (tomorrow !== 'confirmed' || entry.state === 'undoing') {
    const edited = !undoable && entry.edits[0]?.change;
    const message = failure(t, tomorrow);
    const warning = note(card, edited ? edited.target + ' · ' + t('Line {line} · {title}', { line: edited.line + 1, title: message }) : message);
    // An assertive alert would interrupt the atomic announcement of counts and reason in Orca.
    if (!status || !undoOutcome(tomorrow)) warning.setAttribute('role', 'alert');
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
    if (status) status.textContent = '';
    let result: UndoResult | undefined;
    state.pending++;
    try { result = await tasks.undo(id); }
    catch { /* A rejected undo has no confirmed counts. */ }
    finally { state.pending--; }
    const updated = tasks.list().find(c => c.id === id);
    state.announced = updated?.tomorrow;
    card.empty();
    if (updated) tomorrowReceipt(card, t, tasks, updated, status, focusTarget);
    if (result) {
      if (status) status.textContent = undoMessage(t, result, updated?.tomorrow);
      if (!updated) note(card, failure(t, 'unavailable')).setAttribute('role', 'alert');
      return;
    }
    // Planning failures keep their alert. A previous conflict is not this attempt's result.
    const reason = updated?.tomorrow;
    if (reason && reason !== 'confirmed' && !undoOutcome(reason)) return;
    const message = reason === 'expired' || entry.deadline && Date.now() >= entry.deadline ? failure(t, 'expired')
      : conflict(reason) ? t('Action failed. Check the task and try again.') : failure(t, 'unavailable');
    if (status) status.textContent = message;
    if (reason === 'expired' || reason === 'unavailable') return;
    const warning = note(card, message);
    if (!status) warning.setAttribute('role', 'alert');
  });
}

// A vault change can unmount the question before the click finishes.
export function lastAnswer(parent: HTMLElement, service: FollowUps, t: Translate, entry?: TaskCard, status?: HTMLElement, focusTarget?: HTMLElement) {
  const last = service.actions?.last;
  if (entry && service.tasks) tomorrowReceipt(parent.createDiv({ cls: 'tangrow-bot-card' }), t, service.tasks, entry, status ?? taskStatus(parent), focusTarget);
  else if (last && last.result !== 'applied' && !last.id) note(parent, failure(t, last.result)).setAttribute('role', 'alert');
}

// Index changes repaint the brief independently of the current receipt.
export function briefAnswer(parent: HTMLElement, service: FollowUps, t: Translate, status: HTMLElement) {
  const heading = parent.createEl('h3', { text: t('Results'), attr: { tabindex: '-1' } });
  const answer = parent.createDiv({ attr: { tabindex: '-1', role: 'group' } });
  const doc = parent.ownerDocument;
  let previous: string | undefined;
  let id: string | undefined;
  function update(allowed: boolean, receipt?: TaskCard) {
    const state = allowed ? JSON.stringify([service.actions?.last, receipt]) : '';
    if (state === previous) return;
    const focused = id && doc.activeElement && answer.contains(doc.activeElement);
    const same = receipt && receipt.id === id;
    answer.empty();
    if (allowed) lastAnswer(answer, service, t, receipt, status, answer);
    answer.hidden = !answer.childElementCount;
    answer.setAttribute('aria-label', t(receipt?.state === 'undone' ? 'Undo result' : 'Task edit result'));
    previous = state;
    id = receipt?.id;
    if (focused && (!same || answer.hidden)) heading.focus({ preventScroll: true });
    else if (focused && doc.activeElement !== answer) (answer.querySelector('button') ?? answer).focus({ preventScroll: true });
  }
  return { heading, answer, update };
}
