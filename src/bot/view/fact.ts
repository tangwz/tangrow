import type { Bot } from '../entry';
import { button, note } from './controls';
import type { Translate } from './labels';

export function factNotice(parent: HTMLElement, bot: Bot, t: Translate, result: { id: string; text: string; previous: string | null }) {
  if (!bot.access(false)) return;
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  note(card, t('Remembered · {text}', { text: result.text }));
  if (result.previous) note(card, t('Previously · {text}', { text: result.previous }));
  const undo = button(card, t('Undo'), async () => {
    undo.disabled = true;
    try {
      if (await (await bot.memory.page())?.undo(result.id)) {
        card.empty();
        note(card, t('Memory change undone.'));
        return;
      }
    } catch { /* Report the same neutral error after revocation or conflict. */ }
    note(card, t('Check access and the current note. Nothing else was changed.'));
  });
}
