import { taskPreview } from '../../engine/task-patch';
import { dayKey } from '../../model';
import { parseTaskDisplay } from '../../task-display';
import type { TaskEdit, TaskLineRef } from '../../task-edit';
import { DATE_INPUT_MAX, DATE_INPUT_MIN, dateInputValue } from '../../task-lists';
import type { TaskCards, TaskEditRequest } from '../host';
import { button, check, note } from './controls';
import type { Translate } from './labels';
import { identicalResults, taskDiff } from './task-diff';

type Row = Omit<TaskEditRequest, 'edit'>;
const position = (row: Pick<Row, 'path' | 'line'>) => JSON.stringify([row.path, row.line]);
const normalized = (value: string) => value.normalize('NFC').toLowerCase();
const selectionLimit = 50;
const pageSize = 50;
interface FormDraft { more: boolean; search: string; selected: Array<[string, string]>; action: string; date: string }
const formDrafts = new Map<string, FormDraft>();
const draftLimit = 20;
export function forgetTaskForms() { formDrafts.clear(); }
function keepDraft(key: string, draft: FormDraft) {
  formDrafts.delete(key);
  formDrafts.set(key, draft);
  for (const old of formDrafts.keys()) { if (formDrafts.size <= draftLimit) break; formDrafts.delete(old); }
}

export function taskActions(parent: HTMLElement, t: Translate, tasks: TaskCards, item: TaskLineRef & { path: string }, later: string) {
  const menu = parent.createEl('details', { cls: 'tangrow-bot-details tangrow-bot-task-form' });
  menu.createEl('summary', { text: t('Review with Bot') });
  const form = menu.createDiv();
  const key = JSON.stringify([item.path, item.line, item.label, item.status]);
  let initialized = false;
  menu.addEventListener('toggle', () => {
    if (!menu.open) formDrafts.delete(key);
    if (!menu.open || initialized) return;
    const rows = tasks.manualRows();
    const first = rows.find(row => row.path === item.path && row.line === item.line
      && row.label === item.label && row.status === item.status);
    form.empty();
    if (!first) {
      note(form, t('Cannot preview this change. Check the task and access.')).setAttribute('role', 'alert');
      return;
    }
    initialized = true;
    menu.createEl('style', { text: taskStyles });
    editTasks(form, t, tasks, first, rows, later, key);
  });
  if (formDrafts.has(key)) menu.open = true;
}

function editTasks(form: HTMLElement, t: Translate, tasks: TaskCards, first: Row, rows: Row[], later: string, key: string) {
  const saved = formDrafts.get(key);
  const selected = new Map([[position(first), first]]);
  const byPosition = new Map(rows.map(row => [position(row), row]));
  for (const [at, original] of saved?.selected ?? []) {
    const row = byPosition.get(at);
    if (row && row.original === original && selected.size < selectionLimit) selected.set(at, row);
  }
  const liveRows = () => new Map(tasks.manualRows().map(item => [position(item), item.original]));
  let refreshList: ((live: Map<string, string>, offset?: number, focus?: boolean) => void) | undefined;
  const lines = new Map<string, Set<number>>();
  for (const { path, line, original } of tasks.taskLines?.() ?? []) {
    const key = JSON.stringify([path, original]);
    lines.set(key, (lines.get(key) ?? new Set()).add(line));
  }
  const repeated = (row: Row, text: string) => [...lines.get(JSON.stringify([row.path, text])) ?? []].some(line => line !== row.line);
  const more = form.createEl('details');
  more.createEl('summary', { text: t('Include other tasks (up to 50)') });
  let loaded = false;
  more.addEventListener('toggle', () => {
    remember();
    if (!more.open || loaded) return;
    loaded = true;
    const candidates = new Map(rows.map(row => [position(row), { row, text: normalized([parseTaskDisplay(row.label).title, row.label, row.path].join('\n')) }]));
    candidates.delete(position(first));
    if (!candidates.size) { note(more, t('No other open tasks are available.')); return; }
    const placeholder = t('Search by task title or note path');
    const search = more.createEl('input', { attr: { type: 'search', placeholder, 'aria-label': placeholder } });
    search.value = saved?.search ?? '';
    searchText = () => search.value;
    const status = more.createDiv({ attr: { role: 'status' } });
    const pages = more.createDiv();
    const previous = button(pages, t('Previous page'), () => { renderPage(start - pageSize, true); });
    const next = button(pages, t('Next page'), () => { renderPage(start + pageSize, true); });
    const list = more.createDiv({ cls: 'tangrow-bot-task-list' });
    const entries = [...candidates];
    let matches = entries;
    let start = 0;
    refreshList = (live, offset, focus) => {
      if (offset === undefined && !matches.some(([key, { row }]) => live.get(key) !== row.original)) return;
      const query = normalized(search.value.trim());
      matches = entries.filter(([key, { row, text }]) => live.get(key) === row.original && text.includes(query));
      start = Math.min(offset ?? start, Math.max(0, Math.floor((matches.length - 1) / pageSize) * pageSize));
      const end = Math.min(start + pageSize, matches.length);
      pages.hidden = matches.length <= pageSize;
      previous.disabled = start === 0;
      next.disabled = end === matches.length;
      if (!matches.length) status.textContent = t('No matching tasks.');
      else if (pages.hidden) status.textContent = search.value.trim() ? t('Matching tasks · {count}', { count: matches.length }) : '';
      else status.textContent = t('Showing {first}–{last} of {count} matches', { first: start + 1, last: end, count: matches.length });
      list.empty();
      list.scrollTop = 0;
      let firstBox: HTMLInputElement | undefined;
      for (const [key, { row }] of matches.slice(start, end)) {
        const box = check(list, row.label + ' · ' + row.path + ' · ' + (row.line + 1), selected.has(key), on => {
          if (!on) selected.delete(key);
          else if (selected.size < selectionLimit) selected.set(key, row);
          else { box.checked = false; error.textContent = t('Select up to 50 tasks.'); return; }
          render();
        });
        firstBox ??= box;
      }
      if (focus) firstBox?.focus();
    };
    search.addEventListener('input', () => { renderPage(0); remember(); });
    renderPage(0);
  });
  const action = form.createEl('select', { attr: { 'aria-label': t('Task change') } });
  const actions: string[] = [];
  for (const [key, text] of [
    ['plan', t('Change plan')], ['due', t('Change deadline')], ['clear-plan', t('Clear plan')], ['clear-due', t('Clear deadline')],
    ['later', t('Move to Later')], ['done', t('Mark complete')]
  ] as const) {
    if (key !== 'later' || later) { action.createEl('option', { text, value: key }); actions.push(key); }
  }
  action.value = saved && actions.includes(saved.action) ? saved.action : 'plan';
  const date = form.createEl('input', { cls: 'tangrow-tasks-date', attr: { type: 'date', min: DATE_INPUT_MIN, max: DATE_INPUT_MAX } });
  date.value = saved?.date ?? dayKey();
  const preview = form.createDiv({ cls: 'tangrow-bot-task-list',
    attr: { role: 'region', 'aria-label': t('Task change preview'), tabindex: '0' } });
  const error = form.createDiv({ attr: { role: 'alert' } });
  let submitted: string | undefined;
  const submit = button(form, '', async () => {
    if (submit.disabled || form.inert || form.isConnected === false) return;
    const requests = render();
    if (submit.disabled) return;
    form.inert = true;
    try {
      await tasks.manualBatch(requests);
      formDrafts.delete(key);
      submitted = JSON.stringify(requests);
      clean = true;
      submit.disabled = true;
    } catch { error.textContent = t('Could not submit task changes. Check the task and access, then try again.'); }
    finally { form.inert = false; }
  });

  function edit(): TaskEdit | undefined {
    switch (action.value) {
      case 'done': return { kind: 'status', done: true };
      case 'later': return { kind: 'tag', tag: later, present: true };
      case 'clear-plan': return { kind: 'date', marker: '⏳', date: null };
      case 'clear-due': return { kind: 'date', marker: '📅', date: null };
      case 'plan':
      case 'due': {
        const day = dateInputValue(date.value, date.validity?.badInput);
        return day ? { kind: 'date', marker: action.value === 'plan' ? '⏳' : '📅', date: day } : undefined;
      }
    }
  }

  let searchText = () => saved?.search ?? '';
  let clean = false;
  function remember() {
    if (clean) formDrafts.delete(key);
    else keepDraft(key, { more: more.open, search: searchText(), selected: [...selected].map(([at, row]) => [at, row.original]), action: action.value, date: date.value });
  }
  function render() {
    const requests = renderPage();
    clean = submitted !== undefined && JSON.stringify(requests) === submitted;
    remember();
    return requests;
  }
  function renderPage(offset?: number, focus?: boolean) {
    date.hidden = action.value !== 'plan' && action.value !== 'due';
    date.setAttribute('aria-label', t(action.value === 'due' ? 'Change deadline' : 'Change plan'));
    const change = edit();
    preview.empty();
    error.textContent = change ? '' : t('Choose a valid date.');
    submit.textContent = t('Review task changes · {count}', { count: selected.size });
    const requests: TaskEditRequest[] = [];
    const patches = [];
    const current = liveRows();
    refreshList?.(current, offset, focus);
    for (const row of selected.values()) {
      if (!change) break;
      const box = preview.createDiv({ cls: 'tangrow-bot-task-row' });
      const live = current.get(position(row)) === row.original;
      const patch = live && taskPreview(row.line, row.original, change);
      if (!patch || typeof patch === 'string') {
        if (live) note(box, row.path + ' · ' + (row.line + 1) + ' · ' + row.original);
        note(box, t(live && patch ? patch : 'Cannot preview this change. Check the task and access.'));
        continue;
      }
      // Never create an identical result. An existing duplicate requires the indexed file digest.
      if ((!row.rowRevision && repeated(row, row.original)) || repeated(row, patch.replacement)) {
        note(box, row.path + ' · ' + (row.line + 1) + ' · ' + row.original);
        note(box, t('The same line appears elsewhere in this note. Make the lines distinct first, or leave this task out.'));
        continue;
      }
      const result = { ...patch, target: row.path };
      taskDiff(box, t, result);
      patches.push(result);
      requests.push({ ...row, edit: patch.edit });
    }
    if (identicalResults(patches)) error.textContent = t('Checked tasks would produce identical lines in one note.');
    submit.disabled = !!error.textContent || requests.length !== selected.size || requests.length > selectionLimit
      || submitted !== undefined && JSON.stringify(requests) === submitted;
    return requests;
  }
  date.addEventListener('input', render);
  date.addEventListener('change', render);
  action.addEventListener('change', render);
  render();
  if (saved?.more) more.open = true;
}

const taskStyles = `
.tangrow-bot-task-form,
.tangrow-bot-task-row { min-width: 0; overflow-wrap: anywhere; }
.tangrow-bot-task-form > div { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 8px; }
.tangrow-bot-task-form :is(select, input:not([type="checkbox"]), button.tangrow-bot-action) {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  height: auto;
  min-height: 30px;
  font-size: var(--font-ui-small);
}
.tangrow-bot-task-form button.tangrow-bot-action { white-space: normal; overflow-wrap: anywhere; }
.tangrow-bot-task-form :is(button, input, summary, select, [tabindex]):focus-visible { outline: 2px solid var(--interactive-accent); outline-offset: 1px; }
.tangrow-bot-task-form [role="alert"]:empty { display: none; }
.tangrow-bot-task-form .tangrow-bot-note { margin: 4px 0; color: var(--text-muted); }
.tangrow-bot-task-form [role="alert"] { color: var(--text-error); }
.tangrow-bot-task-form .tangrow-bot-check span { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.tangrow-bot-task-form .tangrow-bot-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 2px;
  cursor: pointer;
}
.tangrow-bot-task-list { max-height: 16em; overflow-y: auto; padding: 3px; }
.tangrow-bot-task-row { margin-block: 8px; }
.tangrow-bot-task-row + .tangrow-bot-task-row,
.tangrow-bot-task-list .tangrow-bot-check + .tangrow-bot-check {
  border-top: 1px solid var(--background-modifier-border);
  padding-top: 8px;
}
.tangrow-bot-task-row .tangrow-engine-diff { white-space: pre-wrap; overflow-wrap: anywhere; }
`;
