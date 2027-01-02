import type { ConflictReader, PlanConflict, TaskCard } from '../../engine/task-review';
import type { Bot } from '../entry';
import type { TaskCards } from '../host';
import { button, check, note } from './controls';
import type { Translate } from './labels';
import { identicalResults, taskDiff, taskPosition } from './task-diff';
import { tomorrowReceipt, undoMessage } from './tomorrow';
export { taskActions } from './task-picker';

export class TaskCardState {
  earlier = false;
  readonly handled = new Map<string, 'skipped' | 'reviewed'>();
}

const sessions = new WeakMap<TaskCards, TaskCardState>();

function taskSession(tasks: TaskCards) {
  let state = sessions.get(tasks);
  if (!state) sessions.set(tasks, state = new TaskCardState());
  return state;
}

function planConflict({ change, reason }: TaskCard['edits'][number]) {
  return reason === 'conflict' && !change.rowRevision && !change.relaySchedule
    && change.edit.kind === 'date' && change.edit.marker === '⏳' && !!change.edit.date;
}

function renderConflict(parent: HTMLElement, t: Translate, id: string, { change }: TaskCard['edits'][number],
  state: TaskCardState, live: PlanConflict | undefined, retry: () => void) {
  const key = JSON.stringify([id, change.id]);
  note(parent, taskPosition(change) + ' · ' + t('When approved'));
  parent.createEl('pre', { cls: 'tangrow-engine-diff', text: change.original });
  const row = parent.createDiv();
  function handled() {
    row.empty();
    note(row, state.handled.get(key) === 'reviewed'
      ? t('Original plan skipped. A new preview used the current task line.')
      : t('Skipped. Check the current task in its note.'));
  }
  if (state.handled.has(key)) { handled(); return; }
  note(row, t('Task changed. The plan was not applied.'));
  const current = row.createDiv();
  const actions = row.createDiv({ cls: 'tangrow-bot-actions' });
  button(actions, t('Skip this task'), () => {
    if (row.inert) return;
    state.handled.set(key, 'skipped');
    handled();
  });
  if (!live) {
    note(current, t('Cannot verify this task. Check the note and access.'));
    button(current, t('Check again'), retry);
    return;
  }
  note(current, t('Current line'));
  current.createEl('pre', { cls: 'tangrow-engine-diff', text: live.current });
  const preview = live.preview;
  if (!preview) { note(current, t('Check the task and dates in the note before scheduling again.')); return; }
  note(current, t('Preview only the plan date. Your edits and deadline stay as written.'));
  const use = button(actions, t('Review current version'), async () => {
    if (row.inert || row.isConnected === false) return;
    row.inert = true;
    state.handled.set(key, 'reviewed');
    try {
      await preview();
      handled();
    } catch {
      state.handled.delete(key);
      use.remove();
      note(current, t('No change prepared. Check the task, date and access.')).setAttribute('role', 'alert');
      button(current, t('Check again'), retry);
    } finally { row.inert = false; }
  });
}

function focusResultTarget(target: HTMLElement) {
  target.focus({ preventScroll: true });
  if (target.tagName === 'BUTTON') target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function focusTaskResult(list: HTMLElement, id: string) {
  const target = Array.from(list.querySelectorAll<HTMLElement>('[data-tangrow-task-result]'))
    .find(el => el.dataset.tangrowTaskResult === id);
  focusResultTarget(target ?? list);
}

interface CardContext {
  list: HTMLElement;
  link(actions: HTMLElement, entry: TaskCard): void;
  status?: HTMLElement;
}

function renderCard(parent: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard, state: TaskCardState,
  context: CardContext, read?: ConflictReader) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  if (entry.tomorrow) return tomorrowReceipt(card, t, tasks, entry, context.status);
  let generation = 0;
  function hide() {
    generation++;
    card.empty();
    note(card, t('Cannot verify this task. Check the note and access.')).setAttribute('role', 'alert');
    button(card, t('Check again'), () => retry(true));
  }
  function retry(requireAll = false) {
    if (card.isConnected === false) return;
    const current = tasks.list().find(item => item.id === entry.id);
    if (!current) return hide();
    void load(current, tasks.conflictReader?.(), requireAll);
  }
  async function load(current: TaskCard, reader?: ConflictReader, requireAll = false) {
    const turn = ++generation;
    const requested = new Set(current.state === 'applied' ? current.edits.filter(planConflict).map(e => e.change.id) : []);
    card.empty();
    if (!requested.size) return fillCard(parent, card, t, tasks, current, state, retry, context);
    // A partial approval can finish before its conflict rows and Undo button are ready.
    if (context.status) {
      card.setAttribute('tabindex', '-1');
      card.setAttribute('data-tangrow-task-result', current.id);
    }
    note(card, t('Checking the task line…')).setAttribute('role', 'status');
    const denied = () => { if (turn === generation) hide(); };
    let group: Awaited<ReturnType<ConflictReader>>;
    try {
      if (reader) group = await reader(current.id, requested, denied);
      else {
        const rows = new Map<string, PlanConflict>();
        for (const changeId of requested) {
          const row = await tasks.conflict(current.id, changeId);
          if (row) rows.set(changeId, row);
        }
        group = { rows, unavailable: new Set() };
      }
    } catch { return denied(); }
    if (turn !== generation || card.isConnected === false) return;
    if (!group || requireAll && group.unavailable.size) return hide();
    card.empty();
    fillCard(parent, card, t, tasks, current, state, retry, context, group);
  }
  void load(entry, read);
}

function fillCard(parent: HTMLElement, card: HTMLElement, t: Translate, tasks: TaskCards, entry: TaskCard,
  state: TaskCardState, retry: () => void, { link, status, list }: CardContext, group?: Awaited<ReturnType<ConflictReader>>) {
  const { id, edits, undoable, reviewing, project } = entry;
  const pending = entry.state === 'pending';
  let selected = new Set(entry.selected ?? (project ? [project.changeId] : []));
  if (project) {
    card.createEl('strong', { text: t(pending ? 'Review project completion' : entry.state === 'expired' ? 'Expired'
      : entry.state === 'undone' ? 'Undo result' : 'Project status result') });
    note(card, project.target);
    if (project.paused || project.skipped) note(card, t('Skipped. Check the project note.'));
    else note(card, t(entry.state === 'undone' ? 'Restored the previous status.' : 'Set tangrow_status to done. No files move.'));
  } else card.createEl('strong', { text: pending ? t('Task edits to review · {count}', { count: edits.length })
    : t(entry.state === 'expired' ? 'Expired' : entry.state === 'undoing' ? 'Undo in progress' : entry.state === 'undone' ? 'Undo result' : 'Task edit result') });
  const error = () => note(card.isConnected === false ? parent : card, t('Action failed. Check the task and try again.')).setAttribute('role', 'alert');
  const undo = entry.state === 'undoing' || entry.state === 'undone';
  let approvalConflicts = 0;
  for (const item of edits) {
    const { change, paused, skipped, reason } = item;
    if (undo && paused && reason === 'conflict') {
      approvalConflicts++;
      continue;
    }
    const row = card.createDiv({ cls: 'tangrow-bot-task-row' });
    if (group?.unavailable.has(change.target) || change.edit.kind === 'link' && group?.unavailable.has(change.edit.path)) {
      note(row, t('Cannot verify this task. Check the note and access.'));
      button(row, t('Check again'), retry);
      continue;
    }
    if (pending) {
      const box = check(row, t('Include this task'), selected.has(change.id), on => {
        const next = new Set(selected);
        if (on) next.add(change.id);
        else next.delete(change.id);
        if (card.inert || card.isConnected === false || !tasks.check(id, selected, next)) {
          box.checked = !on;
          error();
          return;
        }
        selected = next;
        sync();
      });
      box.setAttribute('data-tangrow-task-change', change.id);
      box.setAttribute('aria-label', t('Include this task') + ' · ' + taskPosition(change) + ' · ' + change.original);
      box.disabled = !!reviewing;
    }
    if (entry.state === 'applied' && planConflict(item)) {
      renderConflict(row, t, id, item, state, group?.rows.get(change.id), retry);
      continue;
    }
    const restored = item.restored || (entry.state === 'undone' && !paused && !skipped);
    const unverified = paused && undo;
    if (!unverified) taskDiff(row, t, change, restored ? 'restored' : paused || skipped ? 'paused' : 'planned');
    if (reason === 'error') note(row, t('Write failed. This task was not updated.')).setAttribute('role', 'alert');
    else if (change.rowRevision && paused && reason === 'conflict')
      note(row, t('The note changed. Select the task line again and review a new preview.'));
    else if (unverified) note(row, t('This change was not applied at approval.'));
    else if (skipped) note(row, t('Undo skipped. Check the current task in its note.'));
    else if (paused) note(row, t('Skipped. Check the current task in its note.'));
  }
  if (approvalConflicts) note(card, t(approvalConflicts < edits.length
    ? 'Other changes not applied due to conflicts at approval: {count}.'
    : 'Changes not applied due to conflicts at approval: {count}.', { count: approvalConflicts }));
  // Inert cards lose focus before the engine can publish its first revision.
  const run = async (action: () => Promise<unknown>, keepFocus = false) => {
    if (card.inert || card.isConnected === false) return;
    if (keepFocus) list.focus({ preventScroll: true });
    card.inert = true;
    try { await action(); }
    catch { error(); }
    finally { card.inert = false; }
  };
  const report = (trigger: HTMLButtonElement, operation: () => Promise<{ result: string; message: string }>) => {
    const focused = !!status && list.ownerDocument?.activeElement === trigger;
    return run(async () => {
      if (status) status.textContent = '';
      const { result, message } = await operation();
      if (focused && list.ownerDocument.activeElement === list) focusTaskResult(list, result);
      if (status) status.textContent = message;
    }, focused);
  };
  if (pending) note(card, t('Nothing is written until you approve. Undo within 7 days, up to 200 groups.'));
  if (entry.retryable) note(card, t('Only failed writes will be retried. Other tasks stay unchanged.'));
  const summary = pending && !project ? note(card, '') : undefined;
  summary?.setAttribute('role', 'status');
  const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
  link(actions, entry);
  let apply: HTMLButtonElement | undefined;
  function sync() {
    if (!apply) return;
    const changes = edits.filter(e => selected.has(e.change.id)).map(e => e.change);
    const duplicate = identicalResults(changes);
    if (summary) summary.textContent = duplicate ? t('Checked tasks would produce identical lines in one note.')
      : selected.size ? t('Only checked tasks will change · {count}', { count: selected.size }) : t('Select at least one task.');
    apply.disabled = !selected.size || duplicate;
    apply.textContent = t(changes.some(change => change.edit.kind === 'status' && change.edit.done) ? 'Confirm completion' : 'Allow once');
  }
  if (pending) {
    button(actions, t('Expand review'), () => run(() => tasks.review(id)));
    if (!reviewing) {
      apply = button(actions, t('Allow once'), () => report(apply!, async () => {
        const { changeSetId, summary } = await tasks.apply(id, new Set(selected));
        return { result: changeSetId, message: t('Changes applied: {done}. Not applied: {paused}.',
          { done: summary.done.length, paused: summary.paused.length }) };
      }), true);
      sync();
    }
  }
  if (pending || entry.state === 'expired') button(actions, t('Cancel'), () => run(() => tasks.dismiss(id)));
  if (entry.retryable) button(actions, t('Retry failed changes'), () => run(() => tasks.retry(id)));
  if ((entry.state === 'applied' || entry.state === 'undone') && !undoable && status) {
    card.setAttribute('tabindex', '-1');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', t(entry.state === 'undone' ? 'Undo result' : project ? 'Project status result' : 'Task edit result'));
    card.setAttribute('data-tangrow-task-result', id);
  }
  if (undoable) {
    const undo = button(actions, t('Undo'), () => report(undo, async () => {
      const result = await tasks.undo(id);
      return { result: id, message: undoMessage(t, result) };
    }));
    undo.setAttribute('data-tangrow-task-result', id);
    if (status && group) {
      card.removeAttribute('data-tangrow-task-result');
      if (card.ownerDocument.activeElement === card) focusResultTarget(undo);
    }
    note(card, t('Undo records stay on this device for up to 7 days. Return to this build to undo.'));
  }
}

export function scheduleTaskExpiry(parent: HTMLElement, cards: TaskCard[], refresh: () => void) {
  const win = parent.ownerDocument?.defaultView;
  if (!win) return;
  const now = Date.now();
  const brief = cards.some(card => (card.state === 'pending' || card.state === 'applied')
    && card.edits.some(({ change }) => change.briefConsent));
  const midnight = brief ? new Date(now).setHours(24, 0, 0, 0) : Infinity;
  const next = Math.min(midnight, ...cards.flatMap(c => c.deadline && c.deadline > now ? [c.deadline] : []));
  if (!Number.isFinite(next)) return;
  const timer = win.setTimeout(refresh, Math.min(next - now, 2147483647));
  return () => win.clearTimeout(timer);
}

export function renderTaskCards(parent: HTMLElement, t: Translate, tasks: TaskCards,
  cards = tasks.list(), state = taskSession(tasks), navigation?: { brief?: Bot['taskBrief']; bot: Pick<Bot, 'taskBrief'>; see(): void },
  status?: HTMLElement) {
  const read = tasks.conflictReader?.();
  const brief = navigation?.brief ?? navigation?.bot.taskBrief;
  function applied(card: TaskCard) {
    return brief && card.proposalId && brief.proposals.has(card.proposalId) && card.state === 'applied'
      && card.edits.some(({ change, paused, skipped, restored }) => !paused && !skipped && !restored
        && change.briefConsent === brief.consent && change.edit.kind === 'date'
        && change.edit.marker === '⏳' && change.edit.date === brief.day);
  }
  function link(actions: HTMLElement, entry: TaskCard) {
    if (!navigation || !applied(entry)) return;
    const back = button(actions, t('Back to brief'), () => {
      if (back.isConnected === false || navigation.bot.taskBrief !== brief) return;
      if (tasks.list().some(card => card.id === entry.id && applied(card))) navigation.see();
    });
  }
  const context = { link, status, list: parent };
  const earlier = new Set(cards.filter(card => !card.project && !card.retryable
    && (card.state === 'applied' || card.state === 'undone')
    && card.edits.every(item => !item.paused && !item.skipped
      || item.reason === 'conflict' && state.handled.has(JSON.stringify([card.id, item.change.id])))).slice(0, -3));
  if (earlier.size) {
    const details = parent.createEl('details', { cls: 'tangrow-bot-details' });
    details.createEl('summary', { text: t('Earlier task results · {count}', { count: earlier.size }) });
    const list = details.createDiv();
    const toggle = () => {
      state.earlier = details.open;
      if (!details.open) list.empty();
      else if (!list.childElementCount) for (const card of earlier) renderCard(list, t, tasks, card, state, context, read);
    };
    details.open = state.earlier;
    if (details.open) toggle();
    details.addEventListener('toggle', toggle);
  }
  for (const card of cards) if (!earlier.has(card)) renderCard(parent, t, tasks, card, state, context, read);
}
