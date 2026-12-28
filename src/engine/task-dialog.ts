import type { App } from 'obsidian';
import type * as Dates from '../task-lists';
import { taskDescription, type TaskEdit } from '../task-edit';
import { taskPreview } from './task-patch';
import type { EditTaskChange } from './types';
import type { EngineRuntime } from './runtime';

/** Only a local, manual task proposal can change actions. No model or vault write. */
export function editTaskDialog(Modal: typeof import('obsidian').Modal, Notice: typeof import('obsidian').Notice,
  dates: typeof Dates, app: App, engine: EngineRuntime, id: string, change: EditTaskChange, later: string, t: (s: string) => string) {
  const { dateInputValue, DATE_INPUT_MIN, DATE_INPUT_MAX } = dates;
  const draft = engine.beginTaskEdit?.(id, change.id);
  const unavailable = t('Cannot preview this change. Check the task and access.');
  if (!draft) { new Notice(unavailable); return; }
  let saving = false;
  const dialog = new Modal(app);
  dialog.onClose = () => { if (!saving) draft.close(); };
  dialog.setTitle(t('Edit task'));
  const root = dialog.contentEl;
  const action = root.createEl('select', { attr: { 'aria-label': t('Edit task') } });
  for (const [key, label] of Object.entries({ '⏳': 'Change plan', '📅': 'Change deadline',
    'clear-plan': 'Clear plan', 'clear-due': 'Clear deadline', done: 'Mark complete', later: 'Move to Later' })) {
    if (key !== 'later' || later) action.createEl('option', { value: key, text: t(label) });
  }
  const date = root.createEl('input', { type: 'date', attr: { min: DATE_INPUT_MIN, max: DATE_INPUT_MAX } });
  if (change.edit.kind === 'date') {
    action.value = change.edit.date ? change.edit.marker : change.edit.marker === '⏳' ? 'clear-plan' : 'clear-due';
    date.value = change.edit.date ?? '';
  } else action.value = change.edit.kind === 'tag' ? 'later' : 'done';
  const info = root.createEl('p', { attr: { 'aria-live': 'polite' } });
  const diff = root.createEl('pre', { cls: 'tangrow-engine-diff' });
  const done = root.createEl('button', { text: t('Done'), cls: 'mod-cta' });
  root.createEl('button', { text: t('Cancel') }).onclick = () => dialog.close();
  let revision = 0;
  function current() {
    const entry = engine.proposal(id);
    if (entry && !engine.expired(entry) && entry.proposal.changes.some(c => c.id === change.id)) return entry.proposal;
  }
  function preview() {
    const turn = ++revision;
    const marker = action.value;
    date.hidden = marker !== '⏳' && marker !== '📅';
    date.setAttribute('aria-label', t(marker === '📅' ? 'Change deadline' : 'Change plan'));
    const day = dateInputValue(date.value, date.validity?.badInput);
    const edit: TaskEdit | undefined = marker === 'done' ? { kind: 'status', done: true }
      : marker === 'later' ? { kind: 'tag', tag: later, present: true }
      : marker === 'clear-plan' ? { kind: 'date', marker: '⏳', date: null }
      : marker === 'clear-due' ? { kind: 'date', marker: '📅', date: null }
      : day && (marker === '⏳' || marker === '📅') ? { kind: 'date', marker, date: day } : undefined;
    const proposal = current();
    const patch = edit && proposal && taskPreview(change.line, change.original, edit);
    if (!patch || typeof patch === 'string') {
      done.disabled = true;
      diff.textContent = proposal ? change.original : '';
      info.textContent = !edit ? t('Choose a valid date.') : unavailable;
      if (proposal && patch) {
        info.textContent = t('Checking the task line…');
        void engine.staleTargets({ ...proposal, changes: [change] }).then(stale => {
          if (turn === revision) info.textContent = !stale.size && current() ? t(patch) : unavailable;
        }).catch(() => { if (turn === revision) info.textContent = unavailable; });
      }
      return;
    }
    info.textContent = taskDescription({ ...change, ...patch }, t);
    diff.textContent = change.original + '\n' + patch.replacement;
    done.disabled = saving;
    return patch.edit;
  }
  date.oninput = action.onchange = preview;
  done.onclick = async () => {
    const edit = preview();
    if (!edit || saving) return;
    saving = done.disabled = true;
    try { await draft.save(edit); dialog.close(); }
    catch { new Notice(t('Could not save the task edit. Check the task and access, then try again.')); }
    finally {
      saving = false;
      if (!root.isConnected) draft.close();
      else preview();
    }
  };
  preview();
  dialog.open();
}
