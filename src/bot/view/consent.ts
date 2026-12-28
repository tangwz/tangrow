import { untested } from '../connections';
import { distinctFolders, type Review, type ReviewScope } from '../setup';
import type { Grants } from '../store';
import { button, check, disclosure, note, type Action } from './controls';
import type { Translate } from './labels';

export function consent(parent: HTMLElement, t: Translate, review: Review, saved: Grants | null, actions: {
  automatic?: boolean;
  pile?: boolean;
  work?: { proactive: boolean; autoTag: boolean };
  follow?: boolean;
  recheck(scope: ReviewScope, show: (review: Review) => void): Promise<void>;
  submit(grants: Grants, automatic: boolean, follow: boolean, pile: boolean, work?: { proactive: boolean; autoTag: boolean }): Promise<void>;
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
  disclosure(sources, t('Task lines ({count})', { count: review.tasks.length }), review.tasks.map(item => item.raw), t('No matching tasks.'));
  disclosure(sources, t('Active projects ({count})', { count: review.projects.length }), review.projects.map(p =>
    t('{name} · {count} open · {date}', { name: p.name, count: p.open, date: p.modified ?? t('No recent edits') })), t('No active projects.'));
  const previous = parent.createDiv({ cls: 'tangrow-bot-card' });
  previous.createEl('h4', { text: t('Memory and daily logs') });
  let checking = false;
  let saving = false;
  check(previous, t('Allow existing Bot memory'), choice.memory, value => { choice.memory = value; recheck(); });
  const memory = previous.createDiv();
  check(previous, t('Allow facts from Bot logs'), choice.log, value => { choice.log = value; recheck(); });
  note(previous, t('Bot reads facts under “What happened today”. If you also allow memory and it is available, Bot can read memory entries here and under “Recorded”. Other sections stay private.'));
  const log = previous.createDiv();
  const status = previous.createDiv({ attr: { role: 'status' } });
  function show(seen: Review) {
    if (choice.memory && seen.memoryPath && !memory.children.length) disclosure(memory, t('Preview memory'), seen.memory, t('No existing memory.'));
    if (choice.log && seen.logPath && !log.children.length) disclosure(log, t('Preview log facts'), seen.logDate && seen.log.length ? [seen.logDate, ...seen.log] : [], t('No recent log facts.'));
  }
  show(review);
  function recheck() {
    syncWriting();
    checking = true;
    changed();
    if (!choice.memory) memory.empty();
    if (!choice.log) log.empty();
    status.textContent = t('Checking local sources…');
    void actions.recheck({ memory: choice.memory, log: choice.log }, seen => {
      checking = false;
      status.empty();
      const added = [memory, log].filter(slot => !slot.children.length);
      show(seen);
      for (const slot of added) slot.querySelectorAll('details').forEach(details => { details.open = true; });
      changed();
    });
  }
  note(previous, t('A brief can include relevant memory and up to 60 facts from the latest log before today. Questions and assignments can use older logs.'));
  note(previous, t('Main thread questions include approved memory and can search older log facts. Ordinary conversations skip both. With @ only the confirmed sources are sent.'));
  note(previous, t('Uncheck a source to exclude it. Select it again for a local preview before saving access. The files stay in your vault.'));
  choice.journal = saved?.journal ?? false;
  check(previous, t('Log confirmed changes and prepared briefs locally. Logs have no undo and never include conversation text.'), choice.journal, value => { choice.journal = value; syncWriting(); });
  note(previous, t('Automatic memory also checks explicit work decisions in your main thread. The log keeps lookup counts, not your questions. Reconfirm to use this scope.'));
  const writing = check(previous, t('Automatically remember explicit work habits and assignment decisions. Up to five a day.'),
    saved?.autoMemory === true, value => { choice.autoMemory = value; });
  function syncWriting() {
    writing.disabled = !choice.memory || !choice.log || !choice.journal;
    if (writing.disabled) writing.checked = false;
    if (writing.checked) choice.autoMemory = true;
    else delete choice.autoMemory;
  }
  syncWriting();
  note(previous, t('Requires access to memory and logs, plus logging. The log records structured values, including replaced values. Briefs can process verified events. Your rules still require confirmation.'));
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
  const work = actions.work && { ...actions.work };
  if (work) {
    check(parent, t('Let the brief select up to three tasks a day. Send material from selected folders for drafts only, up to six requests each.'), work.proactive, value => { work.proactive = value; });
    check(parent, t('Start tasks with the current assignment tag after 60 seconds. Use selected folders only. Without access, ask me first.'), work.autoTag, value => { work.autoTag = value; });
  }
  if (work) note(parent, t('The brief can send up to 20 recent completion statements from allowed captures, journals and project notes. You decide whether to mark anything complete.'));
  let pile = actions.pile ?? false;
  if (actions.pile !== undefined) check(parent, t('Prepare yesterday’s notes automatically on this computer. Send text, titles, project and task information in selected folders to this connection (up to 12 requests a day). Only approved changes are written.'), pile, value => { pile = value; });
  let follow = actions.follow ?? false;
  if (actions.follow !== undefined) {
    check(parent, t('Check tasks locally every 3 hours. Ask up to 5 questions a day without contacting AI.'), follow, value => { follow = value; });
  }
  let automatic = actions.automatic ?? false;
  if (actions.automatic !== undefined) {
    check(parent, t('Allow one automatic brief per day on this computer using the selected connection and sources. This uses your AI quota.'), automatic, value => { automatic = value; });
    note(parent, t('Default time: 08:30. You can change it or pause in Bot settings. If logging is enabled, preparing a brief records a local event.'));
  }
  note(parent, t('Your questions and briefs use your connection. Questions can search allowed folders and the conversation’s project and send titles, text and task lines. Briefs can include task lines, project summaries, approved memory and log facts, and yesterday’s review priorities if Journal is allowed. If logging is enabled, preparing a brief records a local event.'));
  const buttons = parent.createDiv({ cls: 'tangrow-bot-actions' });
  button(buttons, t('Back'), actions.cancel);
  const confirm = button(buttons, saved ? t('Save access') : t('Agree and set up'), async () => {
    if (confirm.disabled) return;
    saving = true;
    confirm.disabled = true;
    try { await actions.submit({ ...choice, folders: [...choice.folders] }, automatic, follow, pile, work && { ...work }); }
    finally { saving = false; changed(); }
  }, true);
  function changed() {
    const connection = review.connections.find(item => item.id === select.value);
    selected.textContent = connection ? t('Selected connection: {name}', { name: connection.label }) : t('Choose an available connection to continue.');
    choice.connection = connection?.id ?? '';
    confirm.disabled = checking || saving || !connection || review.loading;
  }
  select.addEventListener('change', changed);
  changed();
}
