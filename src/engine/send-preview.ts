// Send preview (docs/AI-ENGINE.md section 9.1): before every run, shows which notes go to which service, how much
// of each is sent, the estimated input tokens, what was sent by title only or left out, and which write targets the
// model sees by path. Notes that are not required can be unchecked; the host then selects the context again
// without them (src/engine/launch.ts). Nothing is sent until the user confirms.

import { TASK_LINES_ROLE } from './context-rules';
import { App, Modal, Setting } from 'obsidian';
import { translate } from '../i18n';
import type { Locale } from '../types';
import type { ContextPreview, SendMode } from './context';

/** The user's answer: send with these notes left out, or do not send. */
export type PreviewAnswer = { send: false } | { send: true; omit: Set<string> };

interface CheckBox { checked: boolean; disabled: boolean; value: string }

const SENT_LABEL: Record<SendMode, string> = { full: 'Full text', section: 'One section', excerpt: 'Excerpt' };

export class SendPreviewModal extends Modal {
  private decided = false;
  private settle: (answer: PreviewAnswer) => void = () => undefined;
  private boxes: CheckBox[] = [];

  /**
   * `history` is set when earlier turns of a conversation go out with this one (docs/AI-WORKSPACE.md 4.1): it names
   * the notes those answers drew on, so a new connection or scope discloses them too.
   */
  constructor(app: App, private readonly preview: ContextPreview, private readonly service: string, private readonly language: Locale, private readonly history?: readonly string[]) {
    super(app);
  }

  /**
   * Opens the preview; resolves with the notes to leave out when the user chooses to send. A stop through `signal`
   * (the run was stopped, from this window or another) closes it without sending.
   */
  ask(signal?: AbortSignal): Promise<PreviewAnswer> {
    if (signal?.aborted) return Promise.resolve({ send: false });
    return new Promise((resolve) => {
      const stop = (): void => this.finish(false);
      signal?.addEventListener('abort', stop, { once: true });
      this.settle = (answer) => { signal?.removeEventListener('abort', stop); resolve(answer); };
      this.open();
    });
  }

  onOpen(): void {
    this.boxes = [];
    const t = (text: string, values?: Record<string, string | number>): string => translate(this.language, text, values);
    const { contentEl, preview } = this;
    this.setTitle(t('Send to the model?'));
    contentEl.addClass('tangrow-dialog', 'tangrow-send-preview');
    contentEl.createEl('p', { text: t('Service: {service}', { service: this.service }) });
    contentEl.createEl('p', {
      cls: 'tangrow-muted',
      // A conversation has no budget of its own (docs/AI-WORKSPACE.md decision 5), so no limit is shown.
      text: Number.isFinite(preview.available)
        ? t('About {tokens} input tokens of note data (limit {available}).', { tokens: preview.estimatedTokens, available: preview.available })
        : t('About {tokens} input tokens of note data.', { tokens: preview.estimatedTokens })
    });

    const section = (heading: string, rows: Array<{ text: string; note?: string; warn?: boolean; check?: { path: string; checked: boolean; required: boolean } }>): void => {
      if (!rows.length) return;
      contentEl.createEl('h4', { text: heading });
      const list = contentEl.createEl('ul', { cls: 'tangrow-send-preview-list' });
      for (const row of rows) {
        const item = list.createEl('li');
        if (row.check) {
          const label = item.createEl('label', { cls: 'tangrow-send-preview-check' });
          const box = label.createEl('input', { attr: { type: 'checkbox' } }) as unknown as CheckBox;
          box.value = row.check.path;
          box.checked = row.check.checked;
          box.disabled = row.check.required;
          this.boxes.push(box);
          label.createSpan({ text: row.text });
        } else item.createSpan({ text: row.text });
        if (row.note) item.createSpan({ cls: 'tangrow-muted', text: ` · ${row.note}` });
        if (row.warn) item.createSpan({ cls: 'tangrow-send-preview-warning', text: ` · ${t('Contains text that looks like instructions')}` });
      }
    };
    // Notes that only contribute quoted lines (due tasks) are listed too, so they can be left out like any other.
    const listed = new Set(preview.notes.map((note) => note.path));
    const quoted = preview.blocks.flatMap((block) => (block.sources ?? []).filter((source) => !listed.has(source.path) && listed.add(source.path)));
    if (preview.notes.some((note) => !note.required) || preview.omitted.length || quoted.length) {
      contentEl.createEl('p', { cls: 'tangrow-muted', text: t('Uncheck notes you do not want to send. The context is selected again without them.') });
    }
    if (this.history) contentEl.createEl('p', { cls: 'tangrow-muted', text: t('Earlier questions and answers in this conversation are sent too.') });
    section(t('Earlier answers in this conversation, which draw on'), (this.history ?? []).map((title) => ({ text: title })));
    section(t('Notes sent'), preview.notes.map((note) => ({
      text: note.title,
      // Task-line notes send only some of their task lines (docs/AI-ENGINE.md 8.7–8.10), not a section.
      note: `${t(note.role === TASK_LINES_ROLE ? 'Task lines only' : SENT_LABEL[note.sent])} · ${t('{tokens} tokens', { tokens: note.tokens })}${note.required ? ` · ${t('Required')}` : ''}`,
      warn: note.suspicious, check: { path: note.path, checked: true, required: !!note.required }
    })));
    // An answer sent along as a hint (docs/AI-WORKSPACE.md 4.5) is listed, so the preview names everything that goes.
    const hint = preview.blocks.find((block) => block.id === 'focus-hint');
    section(t('Also sent'), hint ? [{ text: t('The conversation answer, as a hint of what to focus on (not material)'), note: t('{tokens} tokens', { tokens: hint.tokens }) }] : []);
    section(t('Tasks taken from (only the task lines are sent)'), quoted.map((source) => ({ text: source.title, warn: !!source.suspicious, check: { path: source.path, checked: true, required: false } })));
    section(t('Left out by you'), preview.omitted.map((entry) => ({ text: entry.title, check: { path: entry.path, checked: false, required: false } })));
    section(t('Sent by title only'), [...preview.titleOnly.map((entry) => entry.title), ...preview.catalogueTitles ?? []].map((title) => ({ text: title })));
    section(t('Left out to fit the budget'), preview.trimmed.map((entry) => ({ text: entry.title })));
    const isWikiLink = (role: string) => role === 'wiki-related' || role === 'wiki-citation';
    section(t('Write targets (path only)'), preview.targets.filter((target) => !isWikiLink(target.role)).map((target) => ({ text: target.path })));
    section(t('Link targets (path only)'), preview.targets.filter((target) => isWikiLink(target.role)).map((target) => ({ text: target.path })));

    new Setting(contentEl)
      .addButton((button) => button.setButtonText(t('Cancel')).onClick(() => this.finish(false)))
      .addButton((button) => button.setButtonText(t('Send')).setCta().onClick(() => this.finish(true)));
  }

  /** Paths whose box is unchecked; required notes are never left out. */
  private omitted(): Set<string> {
    return new Set(this.boxes.filter((box) => !box.checked && !box.disabled).map((box) => box.value));
  }

  private finish(send: boolean): void {
    if (this.decided) return;
    this.decided = true;
    this.settle(send ? { send: true, omit: this.omitted() } : { send: false });
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    // Closing with Esc or the close button never sends.
    if (!this.decided) { this.decided = true; this.settle({ send: false }); }
  }
}
