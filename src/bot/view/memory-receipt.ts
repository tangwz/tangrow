import type { MemoryReceipt } from '../host';
import type { MemoryPage } from '../memory';
import { check, note } from './controls';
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

type Draft = Pick<MemoryReceipt, 'id' | 'saved'> & { key?: string; value: string; file: object | null | undefined };

/** A failed edit belongs to its row. The new preference field uses an undefined key. */
export function memoryRetries() {
  const drafts = new Map<string | undefined, Draft>();
  const cards = new Map<string, HTMLElement>();
  function matching(id: string, file: Draft['file']) {
    for (const draft of drafts.values()) if (draft.id === id && draft.file === file) return draft;
  }
  function *settled(file: Draft['file']) {
    for (const draft of drafts.values()) {
      if (draft.file !== file || !draft.saved?.()) continue;
      cards.get(draft.id)?.remove();
      cards.delete(draft.id);
      drafts.delete(draft.key);
      yield draft;
    }
  }
  return { cards, drafts, matching, settled };
}

type ProjectLink = NonNullable<ReturnType<MemoryPage['disconnects']['get']>>;

// Both entry points preview the same scope and leave ID removal opt-in.
export function unlinkPreview(card: HTMLElement, title: string, link: ProjectLink, t: Translate) {
  card.createEl('strong', { text: title });
  let restore = !link.linked;
  if (link.linked) {
    note(card, t('Bot will stop using this section and its matching log entries. The heading and memory entries stay in the note.'));
    note(card, link.synced ? t('This change syncs with the memory note.') : t('This affects only the current session.'));
    if (link.restore) check(card, t('Also remove the project ID added to {path}', { path: link.restore }),
      false, checked => { restore = checked; });
  } else if (link.restore) {
    note(card, t('Remove the added project ID and restore {path} without linking any memory.', { path: link.restore }));
  }
  return {
    label: link.linked ? t('Confirm unlink') : t('Confirm ID removal'),
    async apply() {
      const removeId = restore;
      const result = await link.disconnect(removeId).catch(() => 'check');
      if (result === 'check') return t('Check the project note and Bot memory to see what changed.');
      if (result === 'retained') return t('Project memory unlinked. The project ID was kept.');
      if (!result) return;
      if (!link.linked) return t('Project note restored.');
      return removeId ? t('Project memory unlinked and project note restored.') : t('Project memory unlinked.');
    }
  };
}
