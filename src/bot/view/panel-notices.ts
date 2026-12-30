import type { Bot } from '../entry';
import type { ViewHost } from '../host';
import { note } from './controls';
import type { Translate } from './labels';

/** Candy is only there to be removed. The words are those of the notice at startup. */
export function heldNotice(parent: HTMLElement, bot: Bot, t: Translate) {
  if (bot.held) note(parent, t('Bot is paused because its undo history could not be verified on this device. Everything else works, and the records are kept. Back up your vault and reload Tangrow. If you used Bot on another device, open the latest Tangrow there first.')).setAttribute('role', 'status');
  return bot.held;
}

export function legacyHistory(parent: HTMLElement, host: ViewHost, t: Translate) {
  const history = host.legacyHistory?.();
  if (!history) return;
  const details = parent.createEl('details', { cls: 'tangrow-bot-details' });
  details.createEl('summary', { text: t('Earlier version · {pending} pending, {changes} change records (read-only)', history) });
  note(details, t('Back up the vault including {file}. To review or undo old changes, use the earlier version on a backup on the original device. Do not downgrade this vault.', history));
}
