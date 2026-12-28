import type { App } from 'obsidian';
import type * as Dates from '../task-lists';
import { taskDescription, type TaskEdit } from '../task-edit';
import { taskPatch } from './task-patch';
import type { EditTaskChange } from './types';
import type { EngineRuntime } from './runtime';

/** Only a local, manual task proposal can change actions. No model or vault write. */
export function editTaskDialog(Modal: typeof import('obsidian').Modal, Notice: typeof import('obsidian').Notice,
  dates: typeof Dates, app: App, engine: EngineRuntime, id: string, change: EditTaskChange, later: string, t: (s: string) => string) {
  const { dateInputValue, DATE_INPUT_MIN, DATE_INPUT_MAX } = dates;
  const draft = engine.beginTaskEdit?.(id, change.id);
  const failed = t('No change prepared. Check the task, date and access.');
  if (!draft) { new Notice(failed); return; }
  let saving = false;
  const dialog = new Modal(app);
  dialog.onClose = () => { if (!saving) draft.close(); };
  dialog.setTitle(t('Edit task'));
  const root = dialog.contentEl;
  const action = root.createEl('select', { attr: { 'aria-label': t('Edit task') } });
  for (const [key, label] of Object.entries({ '⏳': 'Change plan', '📅': 'Change deadline', done: 'Mark complete', later: 'Move to Later' })) {
    if (key !== 'later' || later) action.createEl('option', { value: key, text: t(label) });
  }
  const date = root.createEl('input', { type: 'date', attr: { min: DATE_INPUT_MIN, max: DATE_INPUT_MAX } });
  action.value = change.edit.kind === 'date' ? change.edit.marker : change.edit.kind === 'tag' ? 'later' : 'done';
  if (change.edit.kind === 'date') date.value = change.edit.date ?? '';
  const info = root.createEl('p', { attr: { 'aria-live': 'polite' } });
  const diff = root.createEl('pre', { cls: 'tangrow-engine-diff' });
  const done = root.createEl('button', { text: t('Done'), cls: 'mod-cta' });
  root.createEl('button', { text: t('Cancel') }).onclick = () => dialog.close();
  function preview() {
    const marker = action.value;
    date.hidden = marker !== '⏳' && marker !== '📅';
    const day = dateInputValue(date.value);
    const edit: TaskEdit | undefined = marker === 'done' ? { kind: 'status', done: true }
      : marker === 'later' ? { kind: 'tag', tag: later, present: true }
      : day && (marker === '⏳' || marker === '📅') ? { kind: 'date', marker, date: day } : undefined;
    const patch = edit && taskPatch(change.line, change.original, { ...edit, precise: true });
    info.textContent = patch ? taskDescription({ ...change, ...patch }, t) : t('Unchanged');
    diff.textContent = change.original + (patch ? '\n' + patch.replacement : '');
    done.disabled = saving || !patch;
    return patch?.edit;
  }
  date.oninput = action.onchange = preview;
  done.onclick = async () => {
    const edit = preview();
    if (!edit || saving) return;
    saving = done.disabled = true;
    try { await draft.save(edit); dialog.close(); }
    catch { new Notice(failed); }
    finally {
      saving = false;
      if (!root.isConnected) draft.close();
      else preview();
    }
  };
  preview();
  dialog.open();
}
