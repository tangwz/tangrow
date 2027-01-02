import { untested } from '../connections';
import type { Review, ReviewScope } from '../setup';
import { consentFolders } from './consent-folders';
import type { Grants } from '../store';
import { button, check, disclosure, note, type Action } from './controls';
import type { Translate } from './labels';

export function consent(parent: HTMLElement, t: Translate, review: Review, saved: Grants | null, actions: {
  automatic?: boolean;
  limit: number;
  pile?: boolean;
  work?: { proactive: boolean; autoTag: boolean };
  follow?: boolean;
  recheck(scope: ReviewScope, show: (review: Review) => void): Promise<void>;
  submit(grants: Grants, automatic: boolean, follow: boolean, pile: boolean, work?: { proactive: boolean; autoTag: boolean }): Promise<void>;
  cancel: Action;
  refresh: Action;
  settings: Action;
  customAddressChanged: boolean;
}) {
  const current = saved ? review.connections.find(c => c.id === saved.connection) : review.connections.find(c => c.isDefault);
  const choice: Grants = {
    connection: current?.id ?? '', folders: saved?.folders.filter(path => review.folders.some(f => f.path === path)) ?? [],
    memory: saved?.memory ?? true, log: saved?.log ?? true
  };
  parent = parent.createDiv({ cls: 'tangrow-bot-consent' });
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
  selected.setAttribute('role', 'status');
  const addressCheck = actions.customAddressChanged ? parent.createDiv() : undefined;
  if (addressCheck) button(addressCheck, t('Connection settings'), actions.settings);
  if (!review.connections.length) {
    note(parent, t('No available connection. Enable AI and set up a supported connection first.'));
    const controls = parent.createDiv({ cls: 'tangrow-bot-actions' });
    button(controls, t('Connection settings'), actions.settings);
    button(controls, t('Check again'), actions.refresh);
  }
  const scope = parent.createEl('details', { cls: 'tangrow-bot-details' });
  let wantsDrafts = !!actions.work?.proactive;
  let wantsPile = !!actions.pile;
  const daily = actions.automatic !== undefined && check(parent, t('Help me every day'), false, on => {
    wantsDrafts = wantsPile = on;
    for (const item of workers) item.checked = on && !item.disabled;
    synchronize();
  });
  const explanation = note(parent, '');
  explanation.setAttribute('aria-live', 'polite');
  const adjustments = parent.createEl('details', { cls: 'tangrow-bot-details' });
  adjustments.createEl('summary', { text: t('Adjust individually') });
  const switches = adjustments.createDiv();
  const previous = adjustments.createDiv();
  note(parent, t('Possible sources, even without folders'));
  const sources = parent.createDiv({ cls: 'tangrow-bot-preview-sources' });
  disclosure(sources, t('Task lines ({count})', { count: review.tasks.length }), review.tasks.map(item => item.raw), t('No matching tasks.'));
  disclosure(sources, t('Active projects ({count})', { count: review.projects.length }), review.projects.map(p =>
    t('{name} · {count} open · {date}', { name: p.name, count: p.open, date: p.modified ?? t('No recent edits') })), t('No active projects.'));
  note(adjustments, t('These are separate from ordinary notes, even if you select no folders.'));
  note(adjustments, t('Read access does not approve task edits. Only your separate approval can change a task line.'));
  previous.createEl('h4', { text: t('Memory and daily logs') });
  let checking = false;
  let saving = false;
  check(previous, t('Allow existing Bot memory'), choice.memory, value => { choice.memory = value; recheck(memory); });
  const memory = sources.createDiv();
  check(previous, t('Allow facts from Bot logs'), choice.log, value => { choice.log = value; recheck(log); });
  note(previous, t('Bot reads facts under “What happened today”. If you also allow memory and it is available, Bot can read memory entries here and under “Recorded”. Other sections stay private.'));
  const log = sources.createDiv();
  const status = parent.createDiv({ attr: { role: 'status' } });
  function show(seen: Review, expand?: HTMLElement) {
    memory.empty();
    log.empty();
    const off = t('Access is off. Use Adjust individually to preview this source.');
    const m = disclosure(memory, choice.memory ? t('Memory ({count})', { count: seen.memory.length }) : t('Memory · Off'),
      choice.memory ? seen.memory : [], choice.memory ? t('No existing memory.') : off);
    const l = disclosure(log, choice.log ? t('Log facts ({count})', { count: seen.log.length }) : t('Log facts · Off'),
      choice.log && seen.logDate && seen.log.length ? [seen.logDate, ...seen.log] : [], choice.log ? t('No recent log facts.') : off);
    if (expand === memory && choice.memory) m.open = true;
    if (expand === log && choice.log) l.open = true;
  }
  show(review);
  function recheck(source: HTMLElement) {
    syncWriting();
    checking = true;
    changed();
    // The log may also depend on memory access. Do not leave stale lines in
    // the DOM during either read or reuse them on reauthorization.
    memory.empty();
    log.empty();
    status.textContent = t('Checking local sources…');
    void actions.recheck({ memory: choice.memory, log: choice.log }, seen => {
      checking = false;
      status.empty();
      show(seen, source);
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
  const automatic = actions.automatic === undefined ? undefined : check(switches,
    t('Allow one automatic brief per day on this computer using the selected connection and sources. Both the first attempt and a possible retry can use your AI quota.'),
    actions.automatic, synchronize);
  if (automatic) note(switches, t('Default time: 08:30. You can change it or pause in Bot settings. If logging is enabled, preparing a brief records a local event.'));
  const follow = actions.follow === undefined ? undefined : check(switches,
    t('Check tasks locally every 3 hours. Ask up to 5 questions a day without contacting AI.'), actions.follow, synchronize);
  const proactive = actions.work && check(switches,
    t('Let the brief select up to three tasks a day. Send material from selected folders for drafts only, up to six requests each.'),
    actions.work.proactive, on => { wantsDrafts = on; synchronize(); });
  if (proactive) note(switches, t('The brief can send up to 20 recent completion statements from allowed captures, journals and project notes. You decide whether to mark anything complete.'));
  const pile = actions.pile === undefined ? undefined : check(switches,
    t('Prepare yesterday’s notes automatically on this computer. Send text, titles, project and task information in selected folders to this connection (up to 12 requests a day). Only approved changes are written.'),
    actions.pile, on => { wantsPile = on; synchronize(); });
  const autoTag = actions.work && check(switches,
    t('Start tasks with the current assignment tag after 60 seconds. Use selected folders only. Without access, ask me first.'),
    actions.work.autoTag, () => {});
  const workers = [automatic, follow, proactive, pile].filter((item): item is HTMLInputElement => !!item);
  const enabled = (input?: HTMLInputElement) => !!input?.checked && !input.disabled;
  function synchronize() {
    const folders = choice.backgroundFolders ?? choice.folders;
    function restrict(input: HTMLInputElement | undefined, paths: string[], wanted: boolean) {
      if (!input) return;
      input.disabled = !paths.length;
      input.checked = !input.disabled && wanted;
    }
    restrict(proactive, folders, wantsDrafts);
    restrict(pile, choice.organizingFolders ?? folders, wantsPile);
    if (!daily) { explanation.hidden = true; return; }
    const available = workers.filter(item => !item.disabled);
    daily.checked = available.every(enabled);
    daily.indeterminate = !daily.checked && available.some(enabled);
    explanation.textContent = t('Briefs and local follow-ups. With approved folders, also drafts and organizing. Up to {limit} background requests per day on this device.', { limit: actions.limit });
  }
  consentFolders(scope, adjustments, t, review, saved, choice, synchronize);
  note(adjustments, t('Your questions and briefs use your connection. Questions can search allowed folders and the conversation’s project and send titles, text and task lines. Briefs can include task lines, project summaries, approved memory and log facts, and yesterday’s review priorities if Journal is allowed. If logging is enabled, preparing a brief records a local event.'));
  const buttons = parent.createDiv({ cls: 'tangrow-bot-actions' });
  button(buttons, t('Back'), actions.cancel);
  const confirm = button(buttons, saved ? t('Save access') : t('Agree and set up'), async () => {
    if (confirm.disabled) return;
    saving = true;
    confirm.disabled = true;
    try {
      await actions.submit({ ...choice, folders: [...choice.folders] }, enabled(automatic), enabled(follow), enabled(pile),
        actions.work && { proactive: enabled(proactive), autoTag: enabled(autoTag) });
    }
    finally { saving = false; changed(); }
  }, true);
  function changed() {
    const connection = review.connections.find(item => item.id === select.value);
    const checkAddress = actions.customAddressChanged && connection?.id === 'custom';
    selected.hidden = !checkAddress && !!connection && connection.label.length <= 16;
    selected.textContent = connection ? t('Selected connection: {name}', { name: connection.label }) : t('Choose an available connection to continue.');
    if (checkAddress) selected.textContent += ' ' + t('The custom API base URL has changed. Before saving access, check the full address, including the path, in Tangrow settings under AI → Connections.');
    if (addressCheck) addressCheck.hidden = !checkAddress;
    choice.connection = connection?.id ?? '';
    confirm.disabled = checking || saving || !connection || review.loading;
  }
  select.addEventListener('change', changed);
  changed();
}
