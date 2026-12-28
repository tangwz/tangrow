import type { MemoryReceipt } from '../memory';
import { note } from './controls';
import type { Translate } from './labels';

export function memoryReceipt(parent: HTMLElement, { edit, time, laterRule }: MemoryReceipt, language: string | undefined,
  t: Translate, index: number | undefined, failed: boolean) {
  const date = time && new Date(time).toLocaleString(language);
  const title = [edit?.section, date].filter(Boolean).join(' · ');
  const card = parent.createDiv({ cls: 'tangrow-bot-memory-change', attr: { role: 'group', 'aria-label': title, tabindex: '-1' } });
  card.createEl('strong', { text: title });
  if (edit?.original) card.createEl('del', { text: '− ' + edit.original });
  if (edit?.replacement) card.createEl('ins', { text: '+ ' + edit.replacement });
  if (failed) {
    note(card, t('This memory change was not saved. Check the original line before retrying.'));
    return { card, label: t('Retry memory change') };
  }
  if (laterRule) {
    note(card, t('Undo newer rules first to keep the original line numbers.'));
    return;
  }
  const label = index === undefined ? edit?.replacement ? t('Undo edit') : t('Put back')
    : index === 0 ? t('Undo latest memory change') : t('Undo earlier memory change · {number}', { number: index + 1 });
  return { card, label };
}
