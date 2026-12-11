// Send preview (docs/AI-ENGINE.md section 9.1): before every run, shows which notes go to which service, how much
// of each is sent, the estimated input tokens, what was sent by title only or left out, and which write targets the
// model sees by path. Nothing is sent until the user confirms.

import { App, Modal, Setting } from 'obsidian';
import { translate } from '../i18n';
import type { Locale } from '../types';
import type { ContextPreview, SendMode } from './context';

const SENT_LABEL: Record<SendMode, string> = { full: 'Full text', section: 'One section', excerpt: 'Excerpt' };

export class SendPreviewModal extends Modal {
  private decided = false;
  private settle: (send: boolean) => void = () => undefined;

  constructor(app: App, private readonly preview: ContextPreview, private readonly service: string, private readonly language: Locale) {
    super(app);
  }

  /** Opens the preview; resolves true when the user chooses to send. */
  ask(): Promise<boolean> {
    return new Promise((resolve) => {
      this.settle = resolve;
      this.open();
    });
  }

  onOpen(): void {
    const t = (text: string, values?: Record<string, string | number>): string => translate(this.language, text, values);
    const { contentEl, preview } = this;
    this.setTitle(t('Send to the model?'));
    contentEl.addClass('tangrow-dialog', 'tangrow-send-preview');
    contentEl.createEl('p', { text: t('Service: {service}', { service: this.service }) });
    contentEl.createEl('p', {
      cls: 'tangrow-muted',
      text: t('About {tokens} input tokens of note data (limit {available}).', { tokens: preview.estimatedTokens, available: preview.available })
    });

    const section = (heading: string, rows: Array<{ text: string; note?: string; warn?: boolean }>): void => {
      if (!rows.length) return;
      contentEl.createEl('h4', { text: heading });
      const list = contentEl.createEl('ul', { cls: 'tangrow-send-preview-list' });
      for (const row of rows) {
        const item = list.createEl('li');
        item.createSpan({ text: row.text });
        if (row.note) item.createSpan({ cls: 'tangrow-muted', text: ` · ${row.note}` });
        if (row.warn) item.createSpan({ cls: 'tangrow-send-preview-warning', text: ` · ${t('Contains text that looks like instructions')}` });
      }
    };
    section(t('Notes sent'), preview.notes.map((note) => ({
      text: note.title, note: `${t(SENT_LABEL[note.sent])} · ${t('{tokens} tokens', { tokens: note.tokens })}`, warn: note.suspicious
    })));
    section(t('Sent by title only'), preview.titleOnly.map((entry) => ({ text: entry.title })));
    section(t('Left out to fit the budget'), preview.trimmed.map((entry) => ({ text: entry.title })));
    section(t('Write targets (path only)'), preview.targets.map((target) => ({ text: target.path })));

    new Setting(contentEl)
      .addButton((button) => button.setButtonText(t('Cancel')).onClick(() => this.finish(false)))
      .addButton((button) => button.setButtonText(t('Send')).setCta().onClick(() => this.finish(true)));
  }

  private finish(send: boolean): void {
    if (this.decided) return;
    this.decided = true;
    this.settle(send);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    // Closing with Esc or the close button never sends.
    if (!this.decided) { this.decided = true; this.settle(false); }
  }
}
