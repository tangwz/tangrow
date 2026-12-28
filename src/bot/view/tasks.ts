import { dayKey } from '../../model';
import { parseTaskDisplay } from '../../task-display';
import { taskDescription, type TaskEdit, type TaskLineRef } from '../../task-edit';
import { DATE_INPUT_MAX, DATE_INPUT_MIN, dateInputValue } from '../../task-lists';
import type { TaskCards } from '../host';
import { button, check, note } from './controls';
import type { Translate } from './labels';

export function taskActions(parent: HTMLElement, t: Translate, tasks: TaskCards, item: TaskLineRef & { path: string }, later: string) {
  const menu = parent.createEl('details', { cls: 'tangrow-bot-details' });
  menu.createEl('summary', { text: t('Review with Bot') });
  const error = menu.createDiv({ attr: { role: 'alert' } });
  const actions = menu.createDiv({ cls: 'tangrow-tasks-field' });
  const selected = new Set<ReturnType<NonNullable<TaskCards['manualRows']>>[number]>();
  if (tasks.manualRows && tasks.manualBatch) {
    const more = menu.createEl('details');
    more.createEl('summary', { text: t('Include other tasks (up to 50)') });
    more.addEventListener('toggle', () => {
      if (!more.open || more.childElementCount > 1) return;
      const list = more.createDiv();
      for (const row of tasks.manualRows!()) {
        if (row.path === item.path && row.line === item.line) continue;
        const box = check(list, row.path + ' · ' + (row.line + 1) + ' · ' + row.label, false, on => {
          if (!on) selected.delete(row);
          else if (selected.size < 49) selected.add(row);
          else { box.checked = false; error.textContent = t('Select up to 50 tasks.'); }
        });
      }
    });
  }
  let busy = false;
  function offer(text: string, edit: () => TaskEdit | undefined) {
    const action = button(actions, text, async () => {
      if (busy) return;
      const next = edit();
      if (!next) { error.textContent = t('Choose a valid date.'); return; }
      action.disabled = busy = true;
      try {
        if (tasks.manualRows && tasks.manualBatch) {
          const first = tasks.manualRows().find(row => row.path === item.path && row.line === item.line
            && row.label === item.label && row.status === item.status);
          if (!first) throw new Error();
          await tasks.manualBatch([first, ...selected].map(row => ({ ...row, edit: next })));
        } else await tasks.submit({ ...item, edit: next });
      }
      catch { error.textContent = t('No change prepared. Check the task, date and access.'); }
      finally { action.disabled = busy = false; }
    });
  }
  for (const marker of ['⏳', '📅'] as const) {
    const label = t(marker === '⏳' ? 'Change plan' : 'Change deadline');
    const input = actions.createEl('input', { type: 'date', cls: 'tangrow-tasks-date', attr: { 'aria-label': label } });
    input.min = DATE_INPUT_MIN;
    input.max = DATE_INPUT_MAX;
    offer(label, () => {
      const date = dateInputValue(input.value);
      return date ? { kind: 'date', marker, date } : undefined;
    });
    offer(t(marker === '⏳' ? 'Clear plan' : 'Clear deadline'), () => ({ kind: 'date', marker, date: null }));
  }
  if (later) offer(t('Move to Later'), () => ({ kind: 'tag', tag: later, present: true }));
  offer(t('Mark complete'), () => ({ kind: 'status', done: true }));
}

export function renderTaskCards(parent: HTMLElement, t: Translate, tasks: TaskCards, cards = tasks.list()) {
  for (const { id, state, edits, undoable, reviewing, project } of cards) {
    const card = parent.createDiv({ cls: 'tangrow-bot-card' });
    const pending = state === 'pending';
    if (project) {
      card.createEl('strong', { text: t(pending ? 'Review project completion' : state === 'expired' ? 'Expired'
        : state === 'undone' ? 'Undo result' : 'Project status result') });
      note(card, project.target);
      if (project.paused || project.skipped) note(card, t('Skipped. Check the project note.'));
      else note(card, t(state === 'undone' ? 'Restored the previous status.' : 'Set tangrow_status to done. No files move.'));
    } else card.createEl('strong', { text: pending ? t('Task edits to review · {count}', { count: edits.length })
      : t(state === 'expired' ? 'Expired' : state === 'undoing' ? 'Undo in progress' : state === 'undone' ? 'Undo result' : 'Task edit result') });
    for (const { change, paused, skipped, restored: alreadyRestored } of edits) {
      const info = paused || skipped || alreadyRestored || state === 'undone' ? change.target + ' · ' + (change.line + 1) : taskDescription(change, t);
      const due = change.edit.kind === 'date' && !paused && !skipped && !alreadyRestored && state !== 'undone'
        ? parseTaskDisplay(change.replacement).due?.toISOString().slice(0, 10) : undefined;
      note(card, info + (due && due < dayKey(Date.now()) ? ' · ' + t('Still overdue') : ''));
      const restored = alreadyRestored || (state === 'undone' && !paused && !skipped);
      const [before, after] = restored ? [change.replacement, change.original] : [change.original, change.replacement];
      card.createEl('pre', { cls: 'tangrow-engine-diff', text: '− ' + before + '\n+ ' + after });
      if (paused || skipped) note(card, t('Skipped. Check the current task in its note.'));
    }
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    const run = async (action: () => Promise<unknown>) => {
      try { await action(); }
      catch { note(parent, t('Action failed. Check the task and try again.')).setAttribute('role', 'alert'); }
    };
    if (pending) {
      note(card, t('Nothing is written until you approve. Undo within 7 days, up to 200 groups.'));
      button(actions, t('Expand review'), () => run(() => tasks.review(id)));
      if (!reviewing) button(actions, t(edits.some(({ change }) => change.edit.kind === 'status' && change.edit.done)
        ? 'Confirm completion' : 'Allow once'), () => run(() => tasks.apply(id, new Set(project ? [project.changeId] : edits.map(e => e.change.id)))), true);
    }
    if (pending || state === 'expired') button(actions, t('Cancel'), () => run(() => tasks.dismiss(id)));
    if (undoable) {
      button(actions, t('Undo'), () => run(() => tasks.undo(id)));
      note(card, t('Undo before switching to a release build. It may discard this undo record.'));
    }
  }
}
