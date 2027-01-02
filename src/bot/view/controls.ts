export type Action = () => void | Promise<void>;

export function button(parent: HTMLElement, text: string, run: Action, primary = false) {
  const el = parent.createEl('button', {
    text, cls: primary ? 'tangrow-bot-action is-primary' : 'tangrow-bot-action', attr: { type: 'button' }
  });
  el.addEventListener('click', () => { void run(); });
  return el;
}

export function check(parent: HTMLElement, text: string, checked: boolean, change: (next: boolean) => void) {
  const label = parent.createEl('label', { cls: 'tangrow-bot-check' });
  const input = label.createEl('input', { attr: { type: 'checkbox' } });
  input.checked = checked;
  label.createSpan({ text });
  input.addEventListener('change', () => change(input.checked));
  return input;
}

export function disclosure(parent: HTMLElement, title: string, lines: string[], empty: string) {
  const details = parent.createEl('details', { cls: 'tangrow-bot-details' });
  details.createEl('summary', { text: title });
  if (lines.length) {
    const list = details.createEl('ul');
    for (const text of lines) list.createEl('li', { text });
  } else details.createEl('p', { text: empty });
  return details;
}

export function note(parent: HTMLElement, text: string) {
  return parent.createEl('p', { cls: 'tangrow-bot-note', text });
}

export function overviewUndoNote(parent: HTMLElement, patch: import('../../engine/assignment').AssignmentPatch, t: import('./labels').Translate) {
  if (patch.append?.length === -1) note(parent, t('Undo removes only this task and keeps the empty overview file.'));
}

export function accessEffects(parent: HTMLElement, bot: Pick<import('../entry').Bot, 'briefs'>, t: import('./labels').Translate) {
  note(parent, t('Always allow saves these folders for questions and assignments. Background settings stay as they are.'));
  const input = check(parent, t('With Always allow, also let briefs and background work read these folders'), false, () => {
    if (warning) warning.hidden = !input.checked;
  });
  const warning = bot.briefs.page(false) ? note(parent, t('Today’s brief will close. You can prepare a new one.')) : undefined;
  if (warning) warning.hidden = true;
  return input;
}

export function assignmentAccess(term: HTMLElement, bot: Pick<import('../entry').Bot, 'briefs'>, t: import('./labels').Translate) {
  const group = crypto.randomUUID();
  let always = false;
  for (const [text, save] of [[t('Just this once'), false], [t('Always allow'), true]] as const) {
    const label = term.createEl('label', { cls: 'tangrow-bot-check' });
    const radio = label.createEl('input', { attr: { type: 'radio', name: group } });
    radio.checked = !save;
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      always = save;
      if (!save && background.checked) background.click();
      background.disabled = !save;
    });
    label.createSpan({ text });
  }
  const background = accessEffects(term, bot, t);
  background.disabled = true;
  return {
    get mode(): 'always' | 'once' { return always ? 'always' : 'once'; },
    get background() { return always && background.checked; }
  };
}

export function folderReceipt(parent: HTMLElement, bot: import('../entry').Bot, t: import('./labels').Translate, refresh: Action) {
  const receipt = bot.questions?.folderChange;
  if (!receipt) return;
  const format = (paths: string[]) => paths.join(' · ') || t('0 folders. Ordinary note text stays private.');
  const row = note(parent, t('Undo the latest folder change across questions and assignments. Restore lookup to {lookup} and background to {background}.',
    { lookup: format(receipt.previous), background: format(receipt.background) }));
  if (receipt.organizing) note(parent, t('Organizing only · {folders}', { folders: format(receipt.organizing) }));
  button(row, t('Change back'), () => {
    try { if (bot.questions.undo(receipt)) return refresh(); } catch { /* Keep the stale receipt inert. */ }
    row.textContent = t('Sources or connection changed. Review them before confirming.');
    row.setAttribute('role', 'alert');
  });
}
