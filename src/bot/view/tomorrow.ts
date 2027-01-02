import { parseTaskDisplay } from '../../task-display';
import { TASK_LINE } from '../../task-tools';
import type { TaskLineRef } from '../../task-edit';
import type { TaskCard } from '../../engine/task-review';
import type { TaskCards } from '../host';
import type { FollowUps } from '../follow-up';
import { button, note } from './controls';
import { briefUndo } from './brief-undo';
import type { Translate } from './labels';

export function planText(t: Translate, path: string, line: number, from: string | undefined, day: string | undefined, due?: string) {
  const label = t('Line {line} · {title}', { line: line + 1, title: '⏳ ' + (from ?? t('Unscheduled')) + ' → ' + (day ?? t('Unscheduled')) });
  return [path, label, t('Deadline stays {due}.', { due: due ?? t('No deadline') }),
    day && due && day > due && t('Later than the deadline. It will still be overdue.')].filter(Boolean).join(' · ');
}

export function failure(t: Translate, result: TaskCard['tomorrow']) {
  switch (result) {
    case 'history': return t('Tangrow could not read your organizing history. Organizing and Bot are paused. Your records are preserved. Reload Tangrow after syncing or updating the plugin.');
    case 'unchanged': return t('The plan was not changed. Check the task, unsaved edits and access, then try again.');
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
  progress?: HTMLElement[];
}

const receipts = new WeakMap<TaskCards, Map<string, ReceiptState>>();

const accessWarnings = new WeakMap<HTMLElement, ChildNode>();

// All panes share the same receipt, but opening a pane is not a new outcome.
function observeReceipt(tasks: TaskCards, { id, tomorrow }: TaskCard, status: HTMLElement | undefined, t: Translate) {
  let states = receipts.get(tasks);
  if (!states) receipts.set(tasks, states = new Map());
  let state = states.get(id);
  if (!state) states.set(id, state = { views: new WeakMap(), pending: 0 });
  if (status) {
    const previous = state.views.get(status);
    if (state.announced !== tomorrow) state.announced = undefined;
    // A hidden pane may refresh before the visible task detail. It must not claim the announcement.
    if (!state.pending && !state.announced && previous && previous !== tomorrow && undoOutcome(tomorrow)
      && status.isConnected !== false && !status.ownerDocument?.hidden
      && !status.closest?.('[inert], [aria-hidden="true"], .workspace-split.is-collapsed')
      && status.checkVisibility?.({ visibilityProperty: true }) !== false) {
      status.textContent = failure(t, tomorrow);
      if (tomorrow === 'unavailable' && status.firstChild) accessWarnings.set(status, status.firstChild);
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

export function tomorrowReceipt(card: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard, status?: HTMLElement, detail?: DetailTask, focusTarget?: HTMLElement) {
  const { tomorrow, id, undoable } = entry;
  const state = observeReceipt(tasks, entry, status, t);
  if (tomorrow === 'confirmed' && entry.state === 'undoing') {
    // The stored checkpoint also survives a failed readback and a restart.
    if (state.pending) (state.progress ??= []).push(note(card, t('Undo in progress')));
    else {
      const warning = note(card, failure(t, 'unverified'));
      if (!state.announced) warning.setAttribute('role', 'alert');
      state.announced = tomorrow;
    }
    return;
  }
  if (tomorrow !== 'confirmed') {
    const edited = !undoable && entry.edits[0]?.change;
    const message = failure(t, tomorrow);
    const warning = note(card, edited ? edited.target + ' · ' + t('Line {line} · {title}', { line: (detail?.line ?? edited.line) + 1, title: message }) : message);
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
    planText(t, change.target, detail?.line ?? change.line, restored ? to : from, restored ? from : to, date(before.due)),
    undoable && t('Undo within 7 days on this device.')].filter(Boolean).join(' · '));
  if (!undoable) return;
  const undo = button(card, t('Undo'), async () => {
    if (undo.disabled || card.isConnected === false) return;
    if (undo.ownerDocument?.activeElement === undo) focusTarget?.focus({ preventScroll: true });
    undo.disabled = true;
    if (detail && !matchesDetail(tasks, entry.edits[0], detail)) {
      card.empty();
      note(card, failure(t, 'changed')).setAttribute('role', 'alert');
      return;
    }
    const owner = briefUndo(status);
    if (status) status.textContent = '';
    let result: UndoResult | undefined;
    state.pending++;
    try { result = await tasks.undo(id); }
    catch { /* A rejected undo has no confirmed counts. */ }
    finally { state.pending--; }
    const updated = tasks.list().find(c => c.id === id);
    const unverified = updated?.state === 'undoing' && updated.tomorrow === 'confirmed';
    if (!state.pending) {
      if (unverified) for (const progress of state.progress ?? []) progress.textContent = failure(t, 'unverified');
      state.progress = undefined;
    }
    state.announced = updated?.tomorrow;
    if (owner && owner !== briefUndo(status)) return;
    card.empty();
    if (updated) tomorrowReceipt(card, t, tasks, updated, status, detail, focusTarget);
    if (result) {
      if (status) status.textContent = undoMessage(t, result, updated?.tomorrow);
      if (!updated) note(card, failure(t, 'unavailable')).setAttribute('role', 'alert');
      return;
    }
    if (unverified) {
      if (status) status.textContent = failure(t, 'unverified');
      return;
    }
    // Planning failures keep their alert. A previous conflict is not this attempt's result.
    const reason = updated?.tomorrow;
    if (reason && reason !== 'confirmed' && !undoOutcome(reason)) return;
    const expired = reason === 'expired' || entry.deadline && Date.now() >= entry.deadline;
    const message = expired ? failure(t, 'expired')
      : conflict(reason) ? t('Action failed. Check the task and try again.') : failure(t, 'unavailable');
    if (status) status.textContent = message;
    if (expired && owner) {
      owner.expired = message;
      owner.render();
    }
    if (reason === 'expired' || reason === 'unavailable') return;
    const warning = note(card, message);
    if (!status) warning.setAttribute('role', 'alert');
  });
}

// A vault change can unmount the question before the click finishes.
export function lastAnswer(parent: HTMLElement, service: FollowUps, t: Translate, entry?: TaskCard, status?: HTMLElement, focusTarget?: HTMLElement) {
  const last = service.actions?.last;
  if (entry && service.tasks) tomorrowReceipt(parent.createDiv({ cls: 'tangrow-bot-card' }), t, service.tasks, entry, status ?? taskStatus(parent), undefined, focusTarget);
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

type DetailTask = TaskLineRef & { path: string };
type DetailEdit = TaskCard['edits'][number];
interface ShownDetail {
  id: string;
  item: DetailTask;
  expired?: DetailEdit;
  unchanged?: () => boolean | undefined;
}
const shownDetails = new WeakMap<HTMLElement, ShownDetail>();

function matchesDetail(tasks: TaskCards, edit: DetailEdit | undefined, item: DetailTask): boolean | undefined {
  if (!edit || edit.change.target !== item.path) return false;
  const { original, replacement } = edit.change;
  const current = edit.restored ? original : replacement;
  const match = TASK_LINE.exec(current);
  if (!match || match[2] !== item.status || match[4] !== item.label) return false;
  // Undo follows a unique full Markdown line, not the label or its former position.
  const lines = tasks.taskLines?.(item.path);
  if (!lines?.length) return undefined;
  const rows = lines.filter(row => row.path === item.path
    && (row.original === original || row.original === replacement));
  return rows.length === 1 && rows[0]!.line === item.line && rows[0]!.original === current;
}

export function detailAnswer(parent: HTMLElement, service: FollowUps, t: Translate, item: DetailTask,
  status?: HTMLElement, error?: HTMLElement) {
  const tasks = service.tasks;
  const entry = service.actions.receipt(tasks);
  const shown = status && shownDetails.get(status);
  if (status) shownDetails.delete(status);
  if (!tasks) return;
  // A rejected write may have no receipt, and a paused edit never installed its replacement.
  const last = service.actions.last;
  if (last?.failed && last.result !== 'applied') {
    const failed = last.failed();
    if (!failed || failed.path !== item.path || failed.line !== item.line) return;
    const rows = tasks.taskLines?.(item.path).filter(row => row.path === item.path
      && (row.original === failed.original || row.original === failed.replacement));
    if (rows?.length !== 1 || rows[0]!.line !== item.line) return;
    const match = TASK_LINE.exec(rows[0]!.original);
    if (match && match[2] === item.status && match[4] === item.label) {
      (error ?? note(parent, '')).textContent = failure(t, last.result);
    }
    return;
  }
  const same = shown && shown.item.path === item.path && shown.item.line === item.line
    && shown.item.status === item.status && shown.item.label === item.label;
  if (!entry) {
    // History can prune an expired receipt on the next refresh. Keep only its warning in this detail.
    if (status && same && shown.expired && service.actions.last?.id === shown.id) {
      const current = matchesDetail(tasks, shown.expired, item);
      if (current !== false) shownDetails.set(status, shown);
      if (current) note(parent, item.path + ' · ' + t('Line {line} · {title}', { line: item.line + 1, title: failure(t, 'expired') }));
    }
    return;
  }
  const edit = entry.edits[0];
  const matches = matchesDetail(tasks, edit, item);
  if (!matches) {
    if (status && same && shown.id === entry.id) {
      // A missing index preserves only announcement eligibility, never Undo.
      if (matches === undefined) shownDetails.set(status, shown);
      else if (!edit && entry.tomorrow === 'unavailable') {
        const unchanged = shown.unchanged?.();
        if (unchanged !== false) shownDetails.set(status, shown);
        if (!unchanged) return;
        note(parent, failure(t, 'unavailable'));
        observeReceipt(tasks, entry, status, t);
      }
    }
    return;
  }
  // Orca can suppress an identical live-region value on the next exclusion.
  // Only retire our own text node, never a later result with the same wording.
  if (status && entry.tomorrow === 'confirmed') {
    const warning = accessWarnings.get(status);
    if (warning && status.firstChild === warning && status.lastChild === warning) status.textContent = '';
    accessWarnings.delete(status);
  }
  if (status) shownDetails.set(status, { id: entry.id, item, unchanged: tasks.taskSnapshot?.(item.path),
    expired: entry.tomorrow === 'expired' ? edit : undefined });
  tomorrowReceipt(parent.createDiv({ cls: 'tangrow-bot-card' }), t, tasks, entry, status, item);
}
