import { taskSummary } from '../../task-summary';
import { duplicateTaskResults, TASK_DUPLICATE } from '../../engine/task-changes';
import type { TaskRequest, EditTaskChange } from '../../engine/types';
import type { TaskOperations, TaskTarget, ViewHost } from '../host';
import { button, check, note } from './controls';
import type { Translate } from './labels';

export function preparePlan(tasks: TaskOperations, day: string, rows: TaskTarget[], live?: (TaskTarget | undefined)[]) {
  const requests: TaskRequest[] = [];
  const changes: EditTaskChange[] = [];
  const conflicts: { before: TaskTarget; now?: TaskTarget }[] = [];
  for (const [index, row] of rows.entries()) {
    const current = live ? live[index] : tasks.target(row.target, row.line);
    const request: TaskRequest = { ...row, action: { kind: 'plan', date: day } };
    const change = tasks.preview(request);
    if (!change || !current || current.before !== row.before) {
      conflicts.push({ before: row, now: current });
      continue;
    }
    requests.push(request);
    changes.push(change);
  }
  return { requests, changes, conflicts };
}

export async function submitPlan(tasks: TaskOperations, day: string, rows: TaskTarget[], active: () => boolean) {
  if (day !== tasks.today() || !active() || !rows.length || rows.length > 50) throw new Error('Invalid selection');
  const live = await tasks.planTargets?.(rows, day);
  if (day !== tasks.today() || !active()) throw new Error('Selection expired');
  const plan = preparePlan(tasks, day, rows, live);
  const { changes, requests, conflicts } = plan;
  if (!changes.length) return { conflicts, ids: [] };
  if (duplicateTaskResults(changes).size) throw new Error(TASK_DUPLICATE);
  const proposal = await tasks.submit(requests);
  const ids = proposal.changes.flatMap(change => change.kind === 'edit-task' && changes.some(row =>
    change.line === row.line && change.target === row.target && change.before === row.before && change.after === row.after
    && change.action.kind === 'plan' && change.action.date === day) ? [change.id] : []);
  if (ids.length !== changes.length || ids.length !== proposal.changes.length || !active() || day !== tasks.today()) {
    throw new Error('Review changed');
  }
  await tasks.apply(proposal, ids);
  return { conflicts, ids };
}

export function planCard(parent: HTMLElement, tasks: TaskOperations, day: string, rows: TaskTarget[],
  ui: ViewHost, t: Translate, active: () => boolean, close: () => void, nested = false) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card tangrow-bot-plan' });
  if (nested) note(card, t('Check the current task before applying.'));
  const title = card.createEl('h4');
  const selected = new Set<TaskTarget>();
  const status = card.createDiv({ attr: { role: 'status' } });
  const list = card.createDiv();
  const changes = new Map<TaskTarget, EditTaskChange>();
  for (const row of rows) {
    const change = tasks.preview({ ...row, action: { kind: 'plan', date: day } });
    if (!change) continue;
    changes.set(row, change);
    const item = list.createDiv({ cls: 'tangrow-bot-task-diff' });
    const label = t('{file} · Line {n}', { file: row.target, n: row.line + 1 });
    if (selected.size < 50) selected.add(row);
    check(item, label, selected.has(row), value => {
      if (value) selected.add(row);
      else selected.delete(row);
      sync();
    });
    item.createEl('del', { text: row.before });
    item.createEl('ins', { text: change.after });
    item.createEl('strong', { text: taskSummary(change, day, ui.language()) });
  }
  note(card, t('I’ll only change the plan dates of checked tasks. Deadlines stay the same.'));
  note(card, t('Only the lines shown will change. Other text stays as it is. Undo on this device for 7 days, up to 200 groups.'));
  const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
  button(actions, t('Cancel'), close);
  const apply = button(actions, t('Apply'), run, true);
  function sync() {
    title.textContent = t('Plan {count} for today', { count: selected.size });
    const duplicate = duplicateTaskResults([...selected].map(row => changes.get(row)!)).size;
    status.textContent = duplicate ? t(TASK_DUPLICATE) : selected.size > 50 ? t('Choose at most 50 tasks.')
      : !changes.size ? t('The task is no longer available.') : !selected.size ? t('Select at least one task.') : '';
    apply.disabled = !!status.textContent;
  }
  function error() {
    note(card, t('Could not finish. Check the original lines, permissions and open editors before trying again.')).setAttribute('role', 'alert');
  }
  async function run() {
    if (card.inert || !card.isConnected || apply.disabled) return;
    card.inert = true;
    status.textContent = t('Checking the task lines…');
    try {
      const { ids, conflicts } = await submitPlan(tasks, day, [...selected], () => active() && card.isConnected);
      if (!card.isConnected) return;
      card.empty();
      if (ids.length) {
        const receipt = tasks.receipts().find(({ record }) => ids.every(id => record.items[id]));
        const done = receipt?.record.changes.filter(change => receipt.record.items[change.id]?.status === 'done') ?? [];
        if (done.length) card.createEl('strong', { text: t('Planned {count} tasks for today.', { count: done.length }) });
        for (const change of done) {
          if (change.kind !== 'edit-task') continue;
          note(card, change.after);
          note(card, taskSummary(change, day, ui.language(), true));
        }
        if (done.length < ids.length) note(card, t('Review changes in the main thread.'));
        if (receipt?.undoable) {
          const outcome = card.createDiv({ attr: { role: 'status' } });
          const undo = button(outcome, t('Undo'), async () => {
            if (card.inert || !card.isConnected || !active()) return;
            card.inert = true;
            try {
              await tasks.undo(receipt.record.id);
              const record = tasks.receipts().find(item => item.record.id === receipt.record.id)?.record;
              undo.remove();
              note(outcome, record && ids.every(id => record.items[id]?.undo === 'done') ? t('Undone') : t('Review changes in the main thread.'));
            } catch { error(); }
            finally { card.inert = false; }
          });
        }
      }
      const skipped = conflicts.length ? note(card, t('I left {count} changed tasks alone.', { count: conflicts.length })) : undefined;
      for (const { before, now } of conflicts) {
        const box = card.createDiv({ cls: 'tangrow-bot-task-diff' });
        if (!now) { note(box, t('The task is no longer available.')); continue; }
        note(box, t('When I looked'));
        box.createEl('code', { text: before.before });
        note(box, t('Now'));
        box.createEl('code', { text: now.before });
        note(box, t('Only the plan date changes. Your edits stay as written.'));
        const actions = box.createDiv({ cls: 'tangrow-bot-actions' });
        button(actions, t('Leave unplanned'), () => { box.remove(); skipped?.remove(); });
        if (tasks.preview({ ...now, action: { kind: 'plan', date: day } })) {
          button(actions, t('Use current version'), () => {
            skipped?.remove();
            box.empty();
            planCard(box, tasks, day, [now], ui, t, active, () => box.remove(), true);
          });
        }
      }
      if (!nested) button(card, t('Return to brief'), close);
    } catch {
      status.textContent = '';
      error();
    } finally { card.inert = false; }
  }
  sync();
  card.setAttribute('tabindex', '-1');
  card.focus();
}
