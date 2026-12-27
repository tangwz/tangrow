import { untested } from '../connections';
import { distinctFolders, type Review } from '../setup';
import type { Grants } from '../store';
import type { Schedule } from '../scheduler';
import { button, check, disclosure, note, type Action } from './controls';
import type { Translate } from './labels';

export function consent(parent: HTMLElement, t: Translate, review: Review, saved: Grants | null, actions: {
  schedule?: Schedule;
  writing?: boolean;
  submit(grants: Grants, enable: boolean, writing: boolean): Promise<void>;
  cancel: Action;
  refresh: Action;
  settings: Action;
}) {
  const current = saved ? review.connections.find(c => c.id === saved.connection) : review.connections.find(c => c.isDefault);
  const choice: Grants = {
    connection: current?.id ?? '', folders: saved?.folders.filter(path => review.folders.some(f => f.path === path)) ?? [],
    memory: saved?.memory ?? true, log: saved?.log ?? true
  };
  parent.createEl('h3', { text: t('What can Bot send to AI?') });
  note(parent, t('Local preview only. Nothing has been sent.'));
  const recipient = parent.createEl('label', { cls: 'tangrow-bot-field' });
  recipient.createSpan({ text: t('AI connection') });
  const select = recipient.createEl('select', { attr: { 'aria-label': t('AI connection') } });
  select.createEl('option', { value: '', text: t('Choose a connection') });
  for (const item of review.connections) select.createEl('option', { value: item.id, text: untested(item) ? t('{name} · Not tried yet', { name: item.label }) : item.label });
  select.value = choice.connection;
  select.disabled = !review.connections.length;
  const selected = note(parent, '');
  if (!review.connections.length) {
    note(parent, t('No available connection. Enable AI and set up a supported connection first.'));
    const controls = parent.createDiv({ cls: 'tangrow-bot-actions' });
    button(controls, t('Connection settings'), actions.settings);
    button(controls, t('Check again'), actions.refresh);
  }
  const sources = parent.createDiv({ cls: 'tangrow-bot-card' });
  sources.createEl('h4', { text: t('Task lines and project names') });
  note(sources, t('These are separate from ordinary notes, even if you select no folders.'));
  const indexed = review.tasks.filter(task => task.indexed);
  disclosure(sources, t('Task lines ({count})', { count: indexed.length }), indexed.map(item => item.raw), t('No matching tasks.'));
  disclosure(sources, t('Active projects ({count})', { count: review.projects.length }), review.projects.map(p =>
    t('{name} · {count} open · {date}', { name: p.name, count: p.open, date: p.modified ?? t('No recent edits') })), t('No active projects.'));
  const previous = parent.createDiv({ cls: 'tangrow-bot-card' });
  previous.createEl('h4', { text: t('Memory and daily logs') });
  check(previous, t('Allow existing Bot memory'), choice.memory, value => { choice.memory = value; });
  disclosure(previous, t('Preview memory'), review.memory, t('No existing memory.'));
  check(previous, t('Allow facts from Bot logs'), choice.log, value => { choice.log = value; });
  note(previous, t('Bot reads facts under “What happened today”. If you also allow memory and it is available, Bot can read memory entries here and under “Recorded”. Other sections stay private.'));
  disclosure(previous, t('Preview log facts'), review.logDate && review.log.length ? [review.logDate, ...review.log] : [], t('No recent log facts.'));
  note(previous, t('A brief can include relevant memory and up to 60 facts from the latest log before today. Questions and assignments can use older logs.'));
  note(previous, t('Main thread questions include approved memory and can search older log facts. Ordinary conversations skip both. With @ only the confirmed sources are sent.'));
  note(previous, t('Unchecking a source excludes it until you allow it again. The files stay in your vault.'));
  const scope = parent.createDiv({ cls: 'tangrow-bot-card' });
  scope.createEl('h4', { text: t('Ordinary note folders') });
  const summary = note(scope, '');
  summary.setAttribute('aria-live', 'polite');
  const inputs = new Map<string, HTMLInputElement>();
  function summarize() {
    const roots = distinctFolders(choice.folders);
    choice.folders = roots;
    for (const [path, input] of inputs) {
      input.disabled = roots.some(parent => path.startsWith(parent + '/'));
      input.checked = input.disabled || roots.includes(path);
    }
    const count = review.folders.reduce((n, f) => n + (roots.includes(f.path) ? f.count : 0), 0);
    summary.textContent = roots.length
      ? t('Folders ({folders}) · Notes ({count}). Bot can use their text as needed.', { folders: roots.length, count })
      : t('0 folders. Ordinary note text stays private.');
  }
  const folders = scope.createDiv({ cls: 'tangrow-bot-folders' });
  for (const folder of review.folders) {
    const label = t('{folder} · Notes ({count})', { folder: folder.path, count: folder.count });
    inputs.set(folder.path, check(folders, label, false, enabled => {
      choice.folders = enabled ? [...choice.folders, folder.path] : choice.folders.filter(path => path !== folder.path);
      summarize();
    }));
  }
  summarize();
  note(scope, t('Archived and excluded notes and notes that opt out of AI stay excluded.'));
  note(parent, t('Questions can search allowed folders and the conversation’s project, send titles, text and task lines, and read approved memory and log facts. Lookups are read-only. Task changes are local and require confirmation each time.'));
  const briefs = parent.createDiv({ cls: 'tangrow-bot-card' });
  briefs.createEl('h4', { text: t('Daily brief') });
  let enable = !saved || !!actions.schedule;
  if (saved && !enable) {
    note(briefs, t('Your earlier permission only covered questions. Review the sources and opt in to use briefs.'));
    check(briefs, t('Allow daily briefs and automatic preparation'), false, on => { enable = on; });
  }
  note(briefs, t('Even without folders, briefs can send the task lines and project details above. With access to Journal, they can also send yesterday’s three suggestions.'));
  note(briefs, t('On desktop, Bot prepares a brief once a day at 08:30 by default. You can change the time or turn it off.'));
  if (actions.schedule) {
    const config = actions.schedule;
    note(briefs, [t('Current schedule · {time}', { time: config.time }), !config.proactive && t('Paused'),
      !config.daily && t('Only automatic briefs are off. Your time is saved.')].filter(Boolean).join(' · '));
  }
  note(briefs, t('Each brief uses up to one request on your connection. Automatic requests count toward the daily limit on this device in this vault (default 40).'));
  note(briefs, t('Pause proactive help to stop new automatic requests. A request already sent cannot be recalled. Manual refresh still works.'));
  let writing = actions.writing !== undefined && (!saved || actions.writing);
  if (actions.writing !== undefined) {
    const local = parent.createDiv({ cls: 'tangrow-bot-card' });
    local.createEl('h4', { text: t('What Bot writes') });
    note(local, t('I keep what I remember in Bot memory and what I do in daily logs. You can open, edit or delete them anytime.'));
    note(local, t('I only write daily logs, About you and project sections automatically. I always ask before adding to Your rules. I’ll ask before writing anything else.'));
    note(local, t('The choices above control reading. You can turn off automatic writing separately in Bot settings.'));
    if (saved && !actions.writing) check(local, t('Allow Bot to write memory and daily logs'), false, enabled => { writing = enabled; });
  }
  const buttons = parent.createDiv({ cls: 'tangrow-bot-actions' });
  button(buttons, t('Back'), actions.cancel);
  const confirm = button(buttons, saved ? t('Save access') : t('Agree and set up'), async () => {
    confirm.disabled = true;
    try { await actions.submit({ ...choice, folders: [...choice.folders] }, enable, writing); }
    finally { if (confirm.isConnected) changed(); }
  }, true);
  function changed() {
    const connection = review.connections.find(item => item.id === select.value);
    selected.textContent = connection ? t('Selected connection: {name}', { name: connection.label }) : t('Choose an available connection to continue.');
    choice.connection = connection?.id ?? '';
    confirm.disabled = !connection || review.loading;
  }
  select.addEventListener('change', changed);
  changed();
}
