import { Modal, Setting, type App } from 'obsidian';
import { translate } from '../i18n';
import type { Locale } from '../types';
import type { WikiAssignment } from './tasks/wiki-compile';

const confidenceLabel = {
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence'
} as const;

/** Selects individual source-to-topic assignments before any topic is drafted. */
export class WikiAssignmentModal extends Modal {
  private resolve?: (result: WikiAssignment[] | null) => void;

  constructor(app: App, private readonly assignments: readonly WikiAssignment[], private readonly locale: Locale) {
    super(app);
  }

  ask(): Promise<WikiAssignment[] | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  onOpen(): void {
    const t = (key: string) => translate(this.locale, key);
    this.setTitle(t('Choose materials to compile'));
    const { contentEl } = this;
    contentEl.addClass('tangrow-dialog', 'tangrow-send-preview', 'tangrow-wiki-assignments');
    contentEl.createEl('p', { text: t('Choose which materials to include under each topic. You’ll review the drafted changes before they are written.') });
    const groups = this.assignments.map((assignment) => {
      const heading = contentEl.createEl('h4', { text: assignment.title });
      heading.id = `tangrow-wiki-topic-${crypto.randomUUID()}`;
      const group = contentEl.createDiv({ attr: { role: 'group', 'aria-labelledby': heading.id } });
      group.createEl('p', { cls: 'tangrow-muted', text: `${t(assignment.existing ? 'Existing topic' : 'New topic')} · ${t(confidenceLabel[assignment.confidence])}` });
      group.createEl('p', { cls: 'tangrow-muted', text: assignment.path });
      if (assignment.reason) group.createEl('p', { text: assignment.reason });
      const list = group.createEl('ul', { cls: 'tangrow-send-preview-list' });
      const sources = assignment.sources.map((path) => {
        const label = list.createEl('li').createEl('label', { cls: 'tangrow-send-preview-check' });
        const checkbox = label.createEl('input', { type: 'checkbox' });
        label.createSpan({ text: path });
        return { path, checkbox };
      });
      return { assignment, sources };
    });
    const actions = new Setting(contentEl)
      .addButton((button) => button.setButtonText(t('Cancel')).onClick(() => this.close()));
    actions.addButton((button) => {
      button.setButtonText(t('Continue to send preview')).setCta().setDisabled(true).onClick(() => {
        const confirmed = groups.flatMap(({ assignment, sources }) => {
          const accepted = sources.filter(({ checkbox }) => checkbox.checked).map(({ path }) => path);
          return accepted.length ? [{ ...assignment, sources: accepted }] : [];
        });
        if (!confirmed.length) return;
        this.finish(confirmed);
        this.close();
      });
      for (const { sources } of groups) for (const { checkbox } of sources) {
        checkbox.addEventListener('change', () => {
          button.setDisabled(!groups.some(({ sources }) => sources.some((source) => source.checkbox.checked)));
        });
      }
    });
  }

  private finish(result: WikiAssignment[] | null): void {
    const resolve = this.resolve;
    this.resolve = undefined;
    resolve?.(result);
  }

  onClose(): void {
    this.contentEl.empty();
    this.finish(null);
  }
}
