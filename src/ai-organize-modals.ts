// Dialogs for organizing from an answer (docs/AI-WORKSPACE.md 4.1, 4.5): agreeing to send more than the conversation
// already sent, and choosing what to work on when the answer's evidence does not settle it.

import { Modal, Setting, SuggestModal, type App } from 'obsidian';
import type { ScopeItem } from './chat-organize';

type Translate = (source: string, values?: Record<string, string | number>) => string;

function noteName(path: string): string { return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, ''); }

/** One line per item of the wider scope. */
export function scopeItemText(item: ScopeItem, t: Translate): string {
  if (item.kind === 'full') return t('The full text of “{name}”', { name: noteName(item.path) });
  if (item.kind === 'section') return t('The section “{section}” of “{name}”', { section: item.section, name: noteName(item.path) });
  if (item.kind === 'similar-cards') return t('Excerpts of similar cards (up to 8)');
  return t('Titles of existing topic pages, and the managed sections of the pages to update');
}

/**
 * Lists what this action would send that the conversation has not sent yet. Resolves true only on "Continue";
 * cancelling, Esc or closing sends nothing.
 */
export class ScopeConsentModal extends Modal {
  private decided = false;
  private settle: (agreed: boolean) => void = () => undefined;

  constructor(app: App, private readonly items: readonly ScopeItem[], private readonly t: Translate) { super(app); }

  /** A run stopped meanwhile (from another window, say) closes the dialog; one stopped already never opens it. */
  ask(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const stop = (): void => this.finish(false);
      signal?.addEventListener('abort', stop, { once: true });
      this.settle = (agreed) => { signal?.removeEventListener('abort', stop); resolve(agreed); };
      this.open();
    });
  }

  onOpen(): void {
    const { contentEl, t } = this;
    this.setTitle(t('Send more than this conversation?'));
    contentEl.addClass('tangrow-dialog', 'tangrow-scope-consent');
    contentEl.createEl('p', { text: t('This action also sends what the conversation has not sent so far:') });
    const list = contentEl.createEl('ul', { cls: 'tangrow-send-preview-list' });
    for (const item of this.items) list.createEl('li', { text: scopeItemText(item, t) });
    contentEl.createEl('p', { cls: 'tangrow-muted', text: t('The answer goes along only as a hint of what to focus on. If you cancel, nothing is sent and you can keep asking.') });
    new Setting(contentEl)
      .addButton((button) => button.setButtonText(t('Cancel')).onClick(() => this.finish(false)))
      .addButton((button) => button.setButtonText(t('Continue')).setCta().onClick(() => this.finish(true)));
  }

  private finish(agreed: boolean): void {
    if (this.decided) return;
    this.decided = true;
    this.settle(agreed);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.decided) { this.decided = true; this.settle(false); }
  }
}

/** Picks one entry (a material, or the note or passage to distill); resolves null when closed without a choice. */
export class PickModal<T extends { name: string; detail?: string }> extends SuggestModal<T> {
  private chosen: T | null = null;
  private settle: (choice: T | null) => void = () => undefined;

  constructor(app: App, private readonly search: (query: string) => T[], placeholder: string) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  pick(): Promise<T | null> {
    return new Promise((resolve) => {
      this.settle = resolve;
      this.open();
    });
  }

  getSuggestions(query: string): T[] { return this.search(query); }

  renderSuggestion(item: T, el: HTMLElement): void {
    el.createDiv({ text: item.name });
    if (item.detail) el.createEl('small', { cls: 'tangrow-muted', text: item.detail });
  }

  onChooseSuggestion(item: T): void { this.chosen = item; }

  onClose(): void {
    // Obsidian calls onChooseSuggestion after closing; settle on the next tick so the choice is seen.
    globalThis.setTimeout(() => this.settle(this.chosen), 0);
  }
}
