import { taskSummary, unchangedDateSummary } from '../../task-summary';
import { duplicateTaskResults, TASK_DUPLICATE } from '../../engine/task-changes';
import { changeExpiry, PROPOSAL_TTL_MS, refreshAtExpiry, RETRY_EXPIRED, retryExpired, TASK_EXPIRED } from '../../engine/expiry';
import { parseTaskDisplay } from '../../task-display';
import { indexedTaskLabel } from '../../task-tools';
import type { TaskRequest, EditTaskChange, Proposal } from '../../engine/types';
import type { TaskOperations, TaskStart, TaskTarget, ViewHost } from '../host';
import type { Translate } from './labels';
import { button, check, note } from './controls';

const key = (task: TaskTarget) => JSON.stringify([task.target, task.line]);

export class TaskCards {
  private readonly log: HTMLElement;
  private readonly editor: HTMLElement;
  private readonly status: HTMLElement;
  private busy = false;
  private cancelTimer?: () => void;
  private destroyed = false;
  private revision = -1;
  private day = '';
  private more = false;
  followingQuestion = false;

  constructor(private root: HTMLElement, private tasks: TaskOperations, private ui: ViewHost, private t: Translate) {
    this.log = root.createDiv({ cls: 'tangrow-bot-task-history' });
    this.editor = root.createDiv();
    this.status = root.createDiv({ cls: 'tangrow-bot-note', attr: { role: 'status', 'aria-live': 'polite' } });
    this.refresh();
  }

  attach(feed: HTMLElement) { feed.appendChild(this.root); }

  destroy() {
    this.destroyed = true;
    this.cancelTimer?.();
  }

  private async run(action: () => Promise<void>) {
    if (this.destroyed || this.busy || !this.root.isConnected) return;
    this.followingQuestion = false;
    this.busy = true;
    this.editor.inert = true;
    this.log.inert = true;
    this.status.textContent = this.t('Checking the task lines…');
    this.root.setAttribute('aria-busy', 'true');
    try {
      await action();
      this.status.textContent = '';
    } catch (error) {
      this.status.textContent = this.t(error instanceof Error && (error.message === RETRY_EXPIRED || error.message === TASK_EXPIRED) ? error.message
        : 'Could not finish. Check the original lines, permissions and open editors before trying again.');
    } finally {
      this.busy = false;
      this.editor.inert = false;
      this.log.inert = false;
      this.root.removeAttribute('aria-busy');
      if (!this.destroyed && this.root.isConnected) {
        this.refresh(true);
        if (!this.followingQuestion) this.root.scrollIntoView({ block: 'end' });
      }
    }
  }

  private diff(parent: HTMLElement, change: EditTaskChange) {
    const item = parent.createDiv({ cls: 'tangrow-bot-task-diff' });
    note(item, this.t('{file} · Line {n}', { file: change.target, n: change.line + 1 }));
    item.createEl('del', { text: change.before });
    item.createEl('ins', { text: change.after });
    item.createEl('strong', { text: taskSummary(change, this.tasks.today(), this.ui.language()) });
  }

  private scope(parent: HTMLElement) {
    note(parent, this.t('Only the lines shown will change. Other text stays as it is. Undo on this device for 7 days, up to 200 groups.'));
  }

  private card(proposal: Proposal, ids: string[], editing = false) {
    const day = this.tasks.today();
    const card = this.log.createDiv({ cls: 'tangrow-bot-card tangrow-bot-approval' });
    card.createEl('strong', { text: this.t('Change {count} task lines', { count: ids.length }) });
    for (const change of proposal.changes) if (change.kind === 'edit-task' && ids.includes(change.id)) this.diff(card, change);
    this.scope(card);
    const duplicates = duplicateTaskResults(proposal.changes, new Set(ids));
    if (duplicates.size) note(card, this.t(TASK_DUPLICATE));
    if (editing) note(card, this.t('Finish or cancel the task edit in review before continuing.'));
    const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
    button(actions, this.t('Expand review'), () => this.run(() => this.tasks.review(proposal.id)));
    button(actions, this.t('Allow once'), () => this.run(async () => {
      if (day === this.tasks.today()) await this.tasks.apply(proposal, ids);
    }), true).disabled = editing || !ids.length || duplicates.size > 0;
    this.log.createDiv({ cls: 'tangrow-bot-bubble tangrow-bot-guarantee', text: this.t('I’ll only write to your vault when you confirm.') });
  }

  refresh(force = false) {
    if (this.destroyed || this.busy || !force && this.tasks.revision() === this.revision && this.day === this.tasks.today()) return;
    this.revision = this.tasks.revision();
    this.day = this.tasks.today();
    this.cancelTimer?.();
    const now = Date.now();
    this.log.empty();
    const receipts = this.tasks.receipts();
    if (receipts.length > 3) button(this.log, this.more ? this.t('Show recent changes') : this.t('Show earlier changes'), () => {
      this.more = !this.more;
      this.refresh(true);
    });
    let expiry = Infinity;
    for (const { record, undoable, retryable } of receipts.slice(0, this.more ? undefined : 3).reverse()) {
      const row = this.log.createDiv({ cls: 'tangrow-bot-bubble tangrow-bot-receipt' });
      row.createEl('strong', { text: this.t('Task changes') });
      for (const change of record.changes) {
        if (change.kind !== 'edit-task') continue;
        const item = record.items[change.id]!;
        const label = this.t('{file} · Line {n}', { file: change.target, n: change.line + 1 });
        const title = parseTaskDisplay(indexedTaskLabel(change.before) ?? change.before).title;
        note(row, label + ' · ' + title);
        const status = item.undo === 'done' ? this.t('Undone') : item.undo === 'skipped' ? this.t('Left unchanged during undo. Check the note.')
          : item.undo === 'pending' || item.undo === 'writing' ? this.t('Undo paused. Wait for indexing to finish and save any edits, then try undo again.')
          : item.status === 'paused' ? this.t('Paused. Check the original task and open editors.')
          : item.status !== 'done' || record.state === 'undoing' ? this.t('Interrupted. Check the changes before continuing.')
          : taskSummary(change, this.tasks.today(), this.ui.language(), true);
        row.createDiv({ text: status });
      }
      const until = changeExpiry(record);
      if (now < until && (undoable || retryable)) expiry = Math.min(expiry, until);
      if (undoable && now < until) {
        button(row, this.t('Undo'), () => this.run(() => this.tasks.undo(record.id)));
      }
      if (retryExpired(record, now)) note(row, this.t(RETRY_EXPIRED));
      else if (retryable && now < until) {
        for (const change of record.changes) {
          if (change.kind === 'edit-task' && record.items[change.id]?.pause === 'error') this.diff(row, change);
        }
        this.scope(row);
        button(row, this.t('Retry failed changes'), () => this.run(() => this.tasks.retry(record.id)));
      }
    }
    for (const { proposal, ids, editing } of this.tasks.pending()) {
      const until = Date.parse(proposal.createdAt) + PROPOSAL_TTL_MS + 1;
      if (until > now) expiry = Math.min(expiry, until);
      this.card(proposal, ids, editing);
    }
    this.cancelTimer = refreshAtExpiry(this.root, expiry, () => this.refresh(true));
  }

  begin({ task, kind }: TaskStart) {
    if (this.busy) return;
    this.followingQuestion = false;
    const { t, tasks } = this;
    this.editor.empty();
    this.status.textContent = '';
    const card = this.editor.createDiv({ cls: 'tangrow-bot-card tangrow-bot-task-form' });
    card.createEl('strong', { text: t('Review task changes') });
    const field = kind === 'plan' || kind === 'due' ? card.createEl('label', { cls: 'tangrow-bot-field', text: t(kind === 'plan' ? 'Plan date' : 'Due date') }) : null;
    const date = field ? field.createEl('input', {
      attr: { type: 'date', min: '0001-01-01', max: '9999-12-31' }
    }) : null;
    if (date) date.value = new Date(Date.parse(tasks.today()) + 86400000).toISOString().slice(0, 10);
    const selected = new Map([[key(task), task]]);
    const picker = card.createEl('details', { cls: 'tangrow-bot-details' });
    picker.createEl('summary', { text: t('Change more tasks together') });
    let loaded = false;
    picker.addEventListener('toggle', () => {
      if (!picker.open || loaded) return;
      loaded = true;
      const candidates = tasks.targets().filter(other => key(other) !== key(task));
      if (!candidates.length) { note(picker, t('No other open tasks are available.')); return; }
      const search = picker.createEl('input', { attr: { type: 'search', placeholder: t('Find a task'), 'aria-label': t('Find a task') } });
      const list = picker.createDiv({ cls: 'tangrow-bot-task-list' });
      const filter = () => {
        list.empty();
        const query = search.value.trim().toLowerCase();
        for (const other of candidates) {
          const label = t('{file} · Line {n}', { file: other.target, n: other.line + 1 }) + ' · ' + other.before;
          if (!label.toLowerCase().includes(query)) continue;
          if (list.childElementCount >= 50) { note(list, t('Showing 50 matches. Refine your search to see more.')); break; }
          check(list, label, selected.has(key(other)), on => {
            if (on) selected.set(key(other), other);
            else selected.delete(key(other));
            render();
          });
        }
        if (!list.childElementCount) note(list, t('No matching tasks.'));
      };
      search.addEventListener('input', filter);
      filter();
    });
    const preview = card.createDiv();
    const render = () => {
      preview.empty();
      const action = kind === 'later' ? { kind, tag: tasks.laterTag() } as const
        : kind === 'complete' ? { kind } as const : { kind, date: date!.value } as const;
      const requests: TaskRequest[] = Array.from(selected.values(), row => ({ ...row, action }));
      const changes = requests.map(request => tasks.preview(request));
      const single = changes.length === 1;
      for (let i = 0; i < changes.length; i++) {
        const change = changes[i];
        if (change) { this.diff(preview, change); continue; }
        const { target, line, before } = requests[i]!;
        const unchanged = date && unchangedDateSummary(before, kind, date.value, tasks.today(), this.ui.language());
        if (!unchanged) {
          note(preview, t('No valid change for {task}. Choose another date or task.', { task: before }));
          continue;
        }
        const item = preview.createDiv({ cls: 'tangrow-bot-task-diff' });
        note(item, t('{file} · Line {n}', { file: target, n: line + 1 }));
        item.createEl('code', { text: before });
        item.createEl('strong', { text: unchanged });
        note(item, t('The date is unchanged. Choose another date to continue.')).setAttribute('role', 'status');
      }
      if (duplicateTaskResults(changes).size) note(preview, t(TASK_DUPLICATE));
      if (single) {
        this.scope(preview);
        note(preview, t('I’ll only write to your vault when you confirm.'));
      } else note(preview, changes.length > 50 ? t('Choose at most 50 tasks.') : t('Review the approval card before writing.'));
      const actions = preview.createDiv({ cls: 'tangrow-bot-actions' });
      button(actions, t('Cancel'), () => this.editor.empty());
      const confirm = single ? t(kind === 'plan' ? 'Set plan date' : kind === 'due' ? 'Set due date'
        : kind === 'later' ? 'Move to Later' : 'Mark complete') : t('Preview {count} changes', { count: changes.length });
      const day = tasks.today();
      const submit = button(actions, confirm, () => this.run(async () => {
        if (submit.disabled || day !== tasks.today()) { render(); return; }
        const proposal = await tasks.submit(requests);
        this.editor.empty();
        const change = proposal.changes[0];
        if (single && proposal.changes.length === 1 && change?.kind === 'edit-task' && change.after === changes[0]?.after
          && change.before === task.before && change.target === task.target && change.line === task.line) {
          await tasks.apply(proposal, [change.id]);
        }
      }), true);
      submit.disabled = changes.some(change => !change) || changes.length > 50;
    };
    date?.addEventListener('input', render);
    render();
    card.setAttribute('tabindex', '-1');
    (date ?? card).focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
  }
}
