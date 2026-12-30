import { Modal, Notice } from 'obsidian';
import { AccessGate } from './access-gate';
import type { QuickKind } from './ai';
import type { DraftSubmission } from './draft-submissions';
import { describeError } from './i18n';
import { dayKey, safeTitle } from './model';
import { renderProjectTypeInput } from './project-type-input';
import { taskText } from './task-tools';
import type { CardSource, SidebarHost } from './types';
import { SidebarUI, icon } from './ui';

export const QUICK_KINDS: { id: QuickKind; label: string; icon: string; hint: string; placeholder: string }[] = [
  { id: 'capture', label: 'Capture', icon: 'inbox', hint: 'Saved to your inbox as it is. Sort it later.', placeholder: 'An idea, a question, a link...' },
  { id: 'note', label: 'Note', icon: 'file-plus-2', hint: 'The first line is the title. Anything below becomes the body.', placeholder: 'Title on the first line\nOptional body below' },
  { id: 'task', label: 'Task', icon: 'square-check-big', hint: 'One task per line.', placeholder: 'Something to do\nAnother thing to do' },
  { id: 'project', label: 'Project', icon: 'folder-plus', hint: 'The first line names the project and its folder. Anything below becomes the body.', placeholder: 'Project name\nOptional body below' },
  { id: 'card', label: 'Card', icon: 'sticky-note', hint: 'Write the title on the first line and develop one idea below.', placeholder: 'Card title\nOptional body below' }
];

export function quickKinds(knowledgeEnabled: boolean): typeof QUICK_KINDS {
  return QUICK_KINDS.filter(({ id }) => knowledgeEnabled || id !== 'card');
}

function offsetDay(days: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return dayKey(date.getTime());
}

export class QuickAddModal extends Modal {
  private readonly ui: SidebarUI;
  private readonly draftId = crypto.randomUUID();
  private gate?: AccessGate;
  private editor?: HTMLTextAreaElement;
  private unsubscribeRecovery?: () => void;
  private recovering = false;
  private captureSubmission?: { text: string; receipt: DraftSubmission };
  private noteSubmission?: { text: string; receipt: DraftSubmission };
  private closed = false;
  private unloading = false;
  private kind: QuickKind;
  private text: string;
  private due = '';
  private target: 'overview' | 'daily' = 'overview';
  private projectFolder = '';
  private projectType = '';
  private projectTypeInput?: HTMLInputElement;
  private projectTypeComposing = false;
  private keepOpen = false;
  private saving = false;
  private pendingSave?: Promise<void>;
  private suggesting?: AbortController;
  private original: string | null = null;
  /** The type and destination options before the pending suggestion, restored by Undo. */
  private originalOptions: { kind: QuickKind; due: string; projectFolder: string } = { kind: 'capture', due: '', projectFolder: '' };
  private reason = '';
  private includeSource = true;
  private markCaptureProcessed = false;

  constructor(private readonly host: SidebarHost, kind: QuickKind = 'capture', text = '', private source?: CardSource, private readonly onDismiss?: () => void) {
    super(host.app);
    this.ui = new SidebarUI(() => this.host.settings.language);
    this.kind = kind === 'card' && !host.settings.knowledgeEnabled ? 'capture' : kind;
    this.text = text;
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass('tangrow-quick-modal');
    this.contentEl.addClass('tangrow-dialog', 'tangrow-quick');
    this.scope.register(['Mod'], 'Enter', (event) => {
      if (event.isComposing || event.keyCode === 229 || this.projectTypeComposing) return;
      void this.save();
      return false;
    });
    quickKinds(this.host.settings.knowledgeEnabled).forEach((entry, index) => this.scope.register(['Mod'], String(index + 1), () => { this.setKind(entry.id); return false; }));
    this.gate = new AccessGate(this.host, this.contentEl, locked => this.protectDraft(locked), () => this.render());
    this.unsubscribeRecovery = this.host.subscribeRecoveryDrafts(() => {
      if (!this.recovering || this.saving || this.host.loadRecoveryDrafts().some(draft => draft.id === this.draftId)) return;
      if (this.editor && !this.editor.readOnly && this.editor.value !== this.text) {
        // An export from another window can finish before the next native input event.
        this.text = this.editor.value;
        this.syncRecovery();
        return;
      }
      this.recovering = false;
      this.captureSubmission = undefined;
      this.noteSubmission = undefined;
      this.text = '';
      if (this.editor) this.editor.value = '';
      if (!this.gate?.locked) this.render();
    });
    this.render();
    this.gate.mount();
    // Obsidian may focus the first tab after onOpen. Restore only the original
    // editor so a type change, access lock or dismissal cancels the handoff.
    const editor = this.editor;
    if (!editor) return;
    const doc = editor.ownerDocument;
    doc.defaultView?.requestAnimationFrame(() => {
      if (editor !== this.editor || !editor.isConnected || editor.readOnly || editor.disabled) return;
      if (doc.activeElement === this.contentEl.querySelector('.tangrow-quick-tab.is-active')) editor.focus();
    });
  }

  onClose(): void {
    // Escape can beat the deadline timer after the device wakes up.
    this.editable();
    if (this.saving && !this.recovering) this.protectDraft(false);
    this.closed = true;
    this.gate?.dispose();
    this.unsubscribeRecovery?.();
    this.suggesting?.abort();
    this.editor = undefined;
    this.projectTypeInput = undefined;
    this.projectTypeComposing = false;
    this.contentEl.empty();
    if (!this.pendingSave) this.onDismiss?.();
  }

  closeForUnload(): Promise<{ id: string; text: string }> | undefined {
    this.unloading = true;
    if (!this.closed) {
      this.protectDraft(false);
      this.close();
    }
    const remaining = () => ({ id: this.draftId, text: this.text });
    return this.pendingSave?.then(remaining, remaining);
  }

  private protectDraft(locked: boolean): void {
    if (!this.editor || this.editor.readOnly) return;
    if (!this.saving) this.text = this.editor.value;
    if (locked) {
      this.editor.readOnly = true;
      this.suggesting?.abort();
    }
    this.recovering = true;
    this.syncRecovery();
  }

  private syncRecovery(): void | Promise<void> {
    if (this.kind !== 'note' || this.noteSubmission?.text !== this.text) this.noteSubmission = undefined;
    const previous = this.captureSubmission;
    if (previous && (this.kind !== 'capture' || previous.text !== this.text)) this.captureSubmission = undefined;
    if (!this.recovering) return;
    if (!this.text) this.recovering = false;
    const receipt = this.captureSubmission?.receipt ?? (previous ? null : undefined);
    return this.host.preserveRecoveryDraft(this.draftId, 'Quick add', this.text, this.saving && !!this.text, receipt, this.noteSubmission?.receipt);
  }

  private editable(): boolean {
    if (this.closed) return false;
    if (this.gate && !this.gate.locked && !this.host.access.canUse()) this.host.access.refresh();
    return !this.gate?.locked;
  }

  private setKind(kind: QuickKind): void {
    if (this.saving || this.projectTypeComposing || !this.editable() || this.kind === kind || (kind === 'card' && !this.host.settings.knowledgeEnabled)) return;
    this.kind = kind;
    this.render();
  }

  private lines(): string[] { return this.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean); }

  private problem(): string | null {
    const lines = this.lines();
    if (!lines.length) return '';
    try {
      if (this.kind === 'task') lines.forEach((line) => taskText(line));
      else if (this.kind !== 'capture') safeTitle(lines[0] ?? '');
    } catch (error) { return describeError(this.host.settings.language, error); }
    return null;
  }

  private destination(): string {
    const settings = this.host.settings;
    const first = this.lines()[0] ?? '';
    if (this.kind === 'task') return this.ui.t('Destination: {path}', { path: this.target === 'daily' ? this.ui.t("Today's journal") : settings.taskOverviewPath });
    if (this.kind === 'card') return this.ui.t('Destination: {path}', { path: settings.cardFolder });
    if (this.kind !== 'project') return this.ui.t('Destination: {path}', { path: settings.inboxFolder });
    if (this.projectFolder) return this.ui.t('Destination: {path}', { path: this.projectFolder });
    let title = '';
    try { title = safeTitle(first); } catch { /* The validation line explains the problem. */ }
    return title ? this.ui.t('New project folder: {path}', { path: `${settings.projectFolder}/${title}` }) : this.ui.t('Enter a title to preview the new project folder.');
  }

  private render(): void {
    if (this.closed || this.gate?.locked) return;
    this.syncRecovery();
    const kinds = quickKinds(this.host.settings.knowledgeEnabled);
    const entry = kinds.find((item) => item.id === this.kind) ?? kinds[0]!;
    this.setTitle(this.ui.t('Quick add'));
    this.projectTypeInput = undefined;
    this.projectTypeComposing = false;
    this.contentEl.empty();
    const tabs = this.contentEl.createDiv({ cls: 'tangrow-quick-tabs', attr: { role: 'tablist', 'aria-label': this.ui.t('What to add') } });
    kinds.forEach((item, index) => {
      const tab = tabs.createEl('button', { cls: `tangrow-quick-tab${item.id === this.kind ? ' is-active' : ''}`, attr: { type: 'button', role: 'tab', 'aria-selected': String(item.id === this.kind), title: `${this.ui.t(item.label)} · ⌘/Ctrl+${index + 1}` } });
      tab.tabIndex = item.id === this.kind ? 0 : -1;
      icon(tab, item.icon);
      tab.createSpan({ text: this.ui.t(item.label) });
      tab.addEventListener('click', () => this.setKind(item.id));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const next = kinds[(index + (event.key === 'ArrowRight' ? 1 : kinds.length - 1)) % kinds.length]!;
        this.setKind(next.id);
        this.contentEl.querySelector<HTMLElement>('.tangrow-quick-tab.is-active')?.focus();
      });
    });

    const editor = this.editor = this.contentEl.createEl('textarea', { cls: 'tangrow-quick-input', attr: { rows: '5', placeholder: this.ui.t(entry.placeholder), 'aria-label': this.ui.t(entry.label) } });
    editor.value = this.text;
    editor.disabled = this.saving;
    this.contentEl.createEl('p', { cls: 'tangrow-muted tangrow-quick-hint', text: this.ui.t(entry.hint) });

    const options = this.contentEl.createDiv({ cls: 'tangrow-quick-options' });
    if (this.kind === 'card' && this.source?.captureFile) {
      options.createEl('p', { cls: 'tangrow-destination', text: this.ui.t('Source capture: {path}', { path: this.source.path }) });
      if (this.source.capturePending) {
        const row = options.createEl('label', { cls: 'tangrow-quick-row' });
        const finish = row.createEl('input', { type: 'checkbox' });
        finish.checked = this.markCaptureProcessed;
        finish.disabled = this.saving;
        finish.addEventListener('change', () => { this.markCaptureProcessed = finish.checked; });
        row.createSpan({ text: this.ui.t('Also mark this capture processed') });
      }
    } else if (this.kind === 'card' && this.source) {
      const row = options.createEl('label', { cls: 'tangrow-quick-row' });
      const source = row.createEl('input', { type: 'checkbox' });
      source.checked = this.includeSource;
      source.addEventListener('change', () => { this.includeSource = source.checked; });
      row.createSpan({ text: this.ui.t('Keep source link to {path}', { path: `${this.source.path}${this.source.anchor ?? ''}` }) });
    }
    if (this.kind === 'task') {
      const dueRow = options.createDiv({ cls: 'tangrow-quick-row' });
      dueRow.createSpan({ cls: 'tangrow-quick-label', text: this.ui.t('Due') });
      const chips = dueRow.createDiv({ cls: 'tangrow-chips' });
      const date = dueRow.createEl('input', { type: 'date', attr: { 'aria-label': this.ui.t('Due date') } });
      date.value = this.due;
      const choices: [string, string][] = [['No date', ''], ['Today', offsetDay(0)], ['Tomorrow', offsetDay(1)], ['Next week', offsetDay(7)]];
      const chipButtons = choices.map(([label, value]) => {
        const chip = chips.createEl('button', { cls: 'tangrow-chip', text: this.ui.t(label), attr: { type: 'button', 'aria-pressed': String(this.due === value) } });
        chip.addEventListener('click', () => { this.due = value; date.value = value; sync(); });
        return [chip, value] as const;
      });
      const sync = (): void => {
        this.suggesting?.abort();
        chipButtons.forEach(([chip, value]) => chip.setAttribute('aria-pressed', String(this.due === value)));
      };
      date.addEventListener('change', () => { this.due = date.value; sync(); });
      const targetRow = options.createDiv({ cls: 'tangrow-quick-row' });
      targetRow.createSpan({ cls: 'tangrow-quick-label', text: this.ui.t('Add to') });
      const targets = targetRow.createDiv({ cls: 'tangrow-chips' });
      for (const [label, value] of [['Task overview', 'overview'], ["Today's journal", 'daily']] as const) {
        const chip = targets.createEl('button', { cls: 'tangrow-chip', text: this.ui.t(label), attr: { type: 'button', 'aria-pressed': String(this.target === value) } });
        chip.addEventListener('click', () => { this.target = value; this.render(); });
      }
    }
    if (this.kind === 'project') {
      const row = options.createDiv({ cls: 'tangrow-quick-row' });
      row.createSpan({ cls: 'tangrow-quick-label', text: this.ui.t('Project location') });
      const select = row.createEl('select', { attr: { 'aria-label': this.ui.t('Project location') } });
      select.createEl('option', { text: this.ui.t('Create a project folder'), value: '' });
      const root = this.host.settings.projectFolder;
      for (const folder of this.host.snapshot().projectFolders.filter((path) => path.startsWith(`${root}/`))) {
        select.createEl('option', { text: this.ui.t('Existing project: {folder}', { folder: folder.slice(root.length + 1) }), value: folder });
      }
      select.value = this.projectFolder;
      if (select.value !== this.projectFolder) this.projectFolder = '';
      const typeField = options.createDiv({ cls: 'tangrow-quick-project-type' });
      const input = this.projectTypeInput = renderProjectTypeInput(typeField, this.ui,
        this.host.workbenchProjectTypes().map(({ name }) => name), this.projectType, (value) => {
          if (this.projectTypeInput !== input || this.saving || this.projectTypeComposing) return;
          this.projectType = value;
          this.suggesting?.abort();
        });
      input.addEventListener('compositionstart', () => {
        if (this.projectTypeInput !== input || this.saving) return;
        this.projectTypeComposing = true;
        this.suggesting?.abort();
      });
      input.addEventListener('compositionend', () => {
        if (this.projectTypeInput !== input || !this.projectTypeComposing) return;
        this.projectTypeComposing = false;
        if (!this.saving) this.projectType = input.value;
      });
      typeField.hidden = !!this.projectFolder;
      select.addEventListener('change', () => {
        this.projectFolder = select.value;
        typeField.hidden = !!this.projectFolder;
        update();
      });
    }

    const suggestion = this.contentEl.createDiv({ cls: 'tangrow-quick-suggestion', attr: { 'aria-live': 'polite' } });
    const destination = this.contentEl.createEl('p', { cls: 'tangrow-destination', attr: { 'aria-live': 'polite' } });
    const validation = this.contentEl.createDiv({ cls: 'tangrow-input-error', attr: { 'aria-live': 'polite' } });
    const footer = this.contentEl.createDiv({ cls: 'tangrow-quick-footer' });
    const left = footer.createDiv({ cls: 'tangrow-quick-footer-side' });
    const sort = this.kind !== 'card' && this.host.aiReady() ? this.ui.button(left, 'Sort with AI', () => this.suggest(), { icon: 'sparkles', title: 'Suggests a type, title and date. Nothing is saved until you confirm.' }) : null;
    const keep = left.createEl('label', { cls: 'tangrow-quick-keep' });
    const keepBox = keep.createEl('input', { type: 'checkbox' });
    keepBox.checked = this.keepOpen;
    keepBox.addEventListener('change', () => { this.keepOpen = keepBox.checked; });
    keep.createSpan({ text: this.ui.t('Keep open') });
    const right = footer.createDiv({ cls: 'tangrow-quick-footer-side' });
    right.createSpan({ cls: 'tangrow-muted tangrow-quick-shortcut', text: '⌘/Ctrl + Enter' });
    const save = this.ui.button(right, 'Save', () => this.save(), { icon: 'check', cls: 'mod-cta' });

    const update = (): void => {
      // Rendering a new type or changing the text or destination supersedes its pending suggestion.
      this.suggesting?.abort();
      const problem = this.problem();
      validation.textContent = problem ?? '';
      save.disabled = this.saving || problem !== null;
      if (sort) sort.disabled = this.saving || !this.text.trim();
      destination.textContent = this.destination();
      suggestion.empty();
      if (this.reason) {
        icon(suggestion, 'sparkles');
        suggestion.createSpan({ text: this.reason });
        if (this.original !== null) this.ui.button(suggestion, 'Undo', () => {
          this.text = this.original ?? this.text;
          this.original = null;
          this.reason = '';
          ({ kind: this.kind, due: this.due, projectFolder: this.projectFolder } = this.originalOptions);
          this.render();
        }, { cls: 'tangrow-text-button' });
      }
    };
    editor.addEventListener('compositionstart', () => this.suggesting?.abort());
    editor.addEventListener('input', () => {
      if (editor !== this.editor || this.saving || editor.readOnly) return;
      this.text = editor.value;
      this.syncRecovery();
      update();
    });
    update();
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
  }

  private async suggest(): Promise<void> {
    const source = this.text;
    if (!source.trim() || (this.suggesting && !this.suggesting.signal.aborted) || !this.editable() || !this.host.requireAccess()) return;
    const controller = this.suggesting = new AbortController();
    try {
      // Release the sort button on cancellation even if the provider takes longer to finish.
      const cancelled = new Promise<null>(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
      const result = await Promise.race([this.host.suggestCapture(source, controller.signal), cancelled]);
      if (!result || controller.signal.aborted || this.saving || !this.editable() || this.text !== source || this.editor?.value !== source) return;
      this.suggesting = undefined;
      this.original = source;
      this.originalOptions = { kind: this.kind, due: this.due, projectFolder: this.projectFolder };
      this.reason = result.reason || this.ui.t('Suggestion ready. Review it before saving.');
      this.kind = result.kind;
      if (result.kind === 'task') { this.text = result.title || source; this.due = result.due ?? ''; }
      else if (result.kind === 'note' || result.kind === 'project') this.text = result.title ? `${result.title}\n${source}` : source;
      if (result.kind === 'project') this.projectFolder = '';
      this.render();
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally { if (this.suggesting === controller) this.suggesting = undefined; }
  }

  private save(): Promise<void> {
    if (this.pendingSave) return this.pendingSave;
    this.pendingSave = this.saveCurrent().finally(() => {
      this.pendingSave = undefined;
      this.saving = false;
      if (this.closed) this.onDismiss?.();
    });
    return this.pendingSave;
  }

  private async saveCurrent(): Promise<void> {
    if (this.saving || this.projectTypeComposing || !this.editable() || !this.host.requireAccess()) return;
    if (this.recovering && this.host.loadRecoveryDrafts().some(draft => draft.id === this.draftId && draft.saving)) return;
    if (this.editor) this.text = this.editor.value;
    if (this.problem() !== null) return;
    const lines = this.lines();
    const first = lines[0] ?? '';
    const body = this.text.slice(this.text.indexOf(first) + first.length).trim();
    this.saving = true;
    this.suggesting?.abort();
    let receipt: DraftSubmission | undefined;
    if (this.kind === 'capture') {
      receipt = this.captureSubmission?.text === this.text ? this.captureSubmission.receipt : { id: crypto.randomUUID(), path: null };
      this.captureSubmission = { text: this.text, receipt };
      this.recovering = true;
    } else if (this.kind === 'note' && this.noteSubmission?.text !== this.text) {
      this.noteSubmission = { text: this.text, receipt: { id: crypto.randomUUID(), path: null } };
    }
    const recovery = this.syncRecovery();
    this.contentEl.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement>('button, textarea, input, select').forEach((control) => { control.disabled = true; });
    if (this.projectTypeInput) this.projectTypeInput.disabled = true;
    try {
      if (receipt) {
        await recovery;
        await this.host.capture(this.text, receipt);
      } else if (this.kind === 'task') {
        // Remove each saved line so a failure part-way leaves only the unsaved tasks.
        // Every line of one submission gets the date and destination chosen when Save was pressed.
        const options = { due: this.due || undefined, target: this.target };
        for (const line of lines) {
          if (this.unloading) return;
          await this.host.addTask(line, options);
          this.text = this.text.split(/\r?\n/).filter((entry, index, all) => entry.trim() !== line || all.findIndex((other) => other.trim() === line) !== index).join('\n');
          if (this.editor) this.editor.value = this.text;
          await this.syncRecovery();
        }
      } else if (this.kind === 'project') {
        await this.host.createNote('project', first, this.projectFolder || undefined, body, this.projectFolder ? undefined : this.projectType.trim() || undefined);
      }
      else if (this.kind === 'card') {
        const source = this.source && { ...this.source, includeLink: this.includeSource,
          markCaptureProcessed: !!this.source.captureFile && this.source.capturePending === true && this.markCaptureProcessed };
        await this.host.createCard(first, body, source);
      } else {
        await this.host.createNoteWithBody(first, body, this.noteSubmission?.receipt);
      }
      this.text = '';
      if (this.editor) this.editor.value = '';
      this.original = null;
      this.reason = '';
      this.saving = false;
      await this.syncRecovery();
      this.source = undefined;
      this.markCaptureProcessed = false;
      if (this.editable()) {
        if (this.keepOpen) this.render();
        else this.close();
      }
    } catch (error) {
      this.saving = false;
      await this.syncRecovery();
      new Notice(describeError(this.host.settings.language, error));
      if (this.editable()) this.render();
    }
  }
}
