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
}

export function note(parent: HTMLElement, text: string) {
  return parent.createEl('p', { cls: 'tangrow-bot-note', text });
}

/** A brief belongs to the access it was prepared with, so wider access ends it. Say so before the choice. */
export function accessEffects(parent: HTMLElement, bot: Pick<import('../entry').Bot, 'briefs'>, t: import('./labels').Translate) {
  if (bot.briefs.page(false)) note(parent, t('Today’s brief will close. You can prepare a new one.'));
  if (bot.briefs.consentChoice) note(parent, t('Automatic briefs and follow-ups will turn off until you review read access again.'));
}
