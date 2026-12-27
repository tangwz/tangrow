import type { Briefing } from '../briefing';
import type { Preference, Schedule } from '../scheduler';
import { button, check, note, type Action } from './controls';
import type { Translate } from './labels';

export function briefSettings(body: HTMLElement, t: Translate, service: Briefing, review: Action) {
  const settings = service.settings;
  const card = body.createDiv({ cls: 'tangrow-bot-card tangrow-bot-preferences' });
  if (!settings) {
    note(card, t('Your earlier permission only covered questions. Review the sources and opt in to use briefs.'));
    button(card, t('Review and enable daily briefs'), review, true);
    return;
  }
  const proactive = check(card, t('Proactive help'), settings.proactive, value => update({ proactive: value }));
  proactive.setAttribute('role', 'switch');
  const paused = note(card, t('Paused'));
  if (!service.desktop) note(card, t('Proactive help only runs on a computer.'));
  note(card, t('Pause proactive help to stop new automatic requests. A request already sent cannot be recalled. Manual refresh still works.'));
  const daily = check(card, t('Daily brief'), settings.daily, value => update({ daily: value }));
  daily.setAttribute('role', 'switch');
  const label = card.createEl('label', { cls: 'tangrow-bot-setting-row' });
  label.createSpan({ text: t('Prepare each morning at') });
  const time = label.createEl('input', { attr: { type: 'time', required: 'true' } });
  time.addEventListener('change', () => update({ time: time.value }));
  const reminder = note(card, '');
  const usage = body.createDiv({ cls: 'tangrow-bot-card' });
  usage.createEl('h4', { text: t('Daily usage') });
  const total = note(usage, '');
  const tokens = note(usage, '');
  const partial = note(usage, t('Some requests did not report full usage.'));
  const row = usage.createEl('label', { cls: 'tangrow-bot-setting-row' });
  row.createSpan({ text: t('Change limit') });
  const limit = row.createEl('select');
  for (const n of [20, 40, 60]) limit.createEl('option', { value: String(n), text: String(n) });
  limit.addEventListener('change', () => update({ limit: Number(limit.value) as Schedule['limit'] }));
  note(usage, t('Your connection covers the cost. Manual requests do not count toward this limit.'));
  const error = note(card, '');
  error.setAttribute('role', 'alert');
  function update(patch: Preference) {
    try { service.update(patch); error.textContent = ''; }
    catch { error.textContent = t('Could not update Bot. Check local storage and try again.'); }
    refresh(true);
  }
  let savedTime = '';
  function refresh(force = false) {
    const config = service.settings;
    if (!config) return;
    proactive.checked = config.proactive;
    daily.checked = config.daily;
    paused.hidden = config.proactive;
    daily.disabled = !config.proactive || !service.desktop;
    time.disabled = daily.disabled || !config.daily;
    proactive.disabled = !service.desktop;
    if (force || savedTime !== config.time) savedTime = time.value = config.time;
    reminder.textContent = !config.daily ? t('Only automatic briefs are off. Your time is saved.')
      : config.proactive && service.skipping ? t('Next automatic brief is tomorrow.') : '';
    limit.value = String(config.limit);
    const used = service.usage;
    total.textContent = used ? t('Requests today · {count} of {limit}', { count: used.count, limit: config.limit }) : '…';
    tokens.textContent = used?.tokens ? t('Background tokens reported today · {tokens}', { tokens: used.tokens }) : '';
    partial.hidden = !used || used.reported >= used.count;
  }
  refresh();
  return refresh;
}
