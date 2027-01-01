import { AccessGate, showRecoveryDrafts } from './access-gate';
import { Menu, Notice, setIcon, setTooltip } from 'obsidian';
import { captureCalendar, captureDay, captureWeek, groupCapturesByDay, shiftCaptureMonth } from './capture-data';
import { capturePreview } from './capture-preview';
import { CaptureProcessingModal } from './capture-processing-modal';
import { DraftComposition, recomposeHint, tracksComposition } from './draft-composition';
import { describeError, translate } from './i18n';
import type { TranslationValues } from './i18n';
import type { CaptureSummary, SidebarHost } from './types';
import { JOURNAL_PERIODS, journalInterval, type JournalPeriod } from './periodic-notes';
import { SidebarUI, icon } from './ui';
import { tagKey, tagMatches, type TagNode } from './tag-index';
import { TagSuggest } from './tag-suggest';

const PAGE_SIZE = 12;
const PREVIEW_CONCURRENCY = 3;
const PREVIEW_CACHE_SIZE = 200;
const conflictShortcutGraceMs = 500;

type CaptureSurface = 'sidebar' | 'today' | 'window' | 'immersive';
interface PreviewJob { key: string; path: string; targets: Set<HTMLElement> }
const openPanels = new WeakMap<SidebarHost, Set<CapturePanel>>();

export class CapturePanel {
  private readonly instanceId = `tangrow-capture-${crypto.randomUUID()}`;
  private readonly ui = new SidebarUI(() => this.host.settings.language, () => this.host.settings.showComingSoon);
  private conflict?: { id: string; text: string };
  private gate?: AccessGate;
  private root?: HTMLElement;
  private editor?: HTMLTextAreaElement;
  private syncedCapture = '';
  private recoveryArea?: HTMLElement;
  private saveButton?: HTMLButtonElement;
  private count?: HTMLElement;
  private destination?: HTMLElement;
  private monthToggle?: HTMLButtonElement;
  private monthControls?: HTMLElement;
  private calendarTitle?: HTMLElement;
  private monthCount?: HTMLElement;
  private weekdays?: HTMLElement;
  private calendarGrid?: HTMLElement;
  private calendarFooter?: HTMLElement;
  private todayButton?: HTMLButtonElement;
  private journalButton?: HTMLButtonElement;
  private timelineTitle?: HTMLElement;
  private timelineCount?: HTMLElement;
  private statusFilter?: HTMLSelectElement;
  private captureFilter: 'pending' | 'processed' | 'all' = 'pending';
  private timeline?: HTMLElement;
  private tagSection?: HTMLElement;
  private tagFilter: string | null = null;
  private tagSignature = '';
  private tagSuggest?: TagSuggest;
  private longPress?: number;
  private footer?: HTMLElement;
  private allDaysButton?: HTMLButtonElement;
  private periodControls?: HTMLElement;
  private labels: Array<{ element: HTMLElement; source: string; values?: TranslationValues }> = [];
  private buttonLabels = new Map<HTMLButtonElement, { source: string; values?: TranslationValues }>();
  private unsubscribe?: () => void;
  private unsubscribeComposer?: () => void;
  private unsubscribeRecovery?: () => void;
  private removeSaveShortcut?: () => void;
  private selectedDay: string | null = null;
  private monthExpanded = false;
  private focusedDay = captureDay(Date.now());
  private year = new Date().getFullYear();
  private monthIndex = new Date().getMonth();
  private limit = PAGE_SIZE;
  private calendarSignature = '';
  private timelineSignature = '';
  private language = '';
  private submitting = false;
  private composition?: DraftComposition;
  private compositionRevision = 0;
  private conflictShortcutUntil = 0;
  /** The last composition that ended unconfirmed, until a new composition or ordinary input follows it. */
  private cancelled?: DraftComposition;
  private protecting = false;
  private mounted = false;
  private dayButtons = new Map<string, HTMLButtonElement>();
  private previewCache = new Map<string, string | null>();
  private previewJobs = new Map<string, PreviewJob>();
  private previewQueue: PreviewJob[] = [];
  private activeReads = 0;

  constructor(private readonly host: SidebarHost, private readonly surface: CaptureSurface = 'sidebar') {}

  static flushPendingCompositions(host: SidebarHost): void {
    for (const panel of openPanels.get(host) ?? []) panel.composition?.flush();
  }

  showPending(): void {
    this.selectedDay = null;
    this.tagFilter = null;
    this.setCaptureFilter('pending');
  }

  focusComposer(): void { this.editor?.focus(); }

  /** The composer changed size without a window resize, for example a dragged sidebar divider. */
  repositionSuggestions(): void { this.tagSuggest?.reposition(); }

  private setCaptureFilter(filter: typeof this.captureFilter): void {
    this.captureFilter = filter;
    this.limit = PAGE_SIZE;
    if (this.statusFilter) this.statusFilter.value = this.captureFilter;
    this.refresh();
  }

  mount(container: HTMLElement): void {
    if (this.mounted) this.destroy();
    const compact = this.surface === 'today';
    this.mounted = true;
    const panels = openPanels.get(this.host) ?? new Set<CapturePanel>();
    panels.add(this);
    openPanels.set(this.host, panels);
    this.root = container.createDiv({ cls: compact ? 'tangrow-capture-panel tangrow-capture-today' : 'tangrow-capture-panel' });
    if (this.surface === 'window' || this.surface === 'immersive') {
      this.gate = new AccessGate(this.host, this.root, locked => this.protectDraft(locked), () => {
        if (this.editor) {
          this.editor.readOnly = false;
          this.syncedCapture = this.editor.value;
        }
        this.refreshRecoveryDrafts();
        this.refresh();
      });
    }
    this.labels = [];
    this.buttonLabels.clear();
    if (!compact) {
      this.label(this.root, 'h3', 'Capture a thought', 'tangrow-section-title');
      this.label(this.root, 'p', 'A small note in your existing inbox, ready to organize when you are.', 'tangrow-section-caption');
    }
    const composer = this.root.createDiv({ cls: 'tangrow-composer' });
    const editor = this.editor = composer.createEl('textarea', { cls: 'tangrow-textarea', attr: { rows: compact ? '1' : '6' } });
    editor.value = this.syncedCapture = this.host.loadComposer().capture;
    this.tagSuggest = new TagSuggest(editor, () => this.host.tagTree('all'), this.ui, 'inline', undefined,
      () => this.composition?.control === editor);
    const canEdit = () => this.mounted && this.editor === editor && editor.isConnected && !editor.readOnly && !this.protecting;
    const suggestRecomposition = () => {
      if (canEdit() && this.host.access.canUse()) new Notice(this.t(recomposeHint));
    };
    editor.addEventListener('compositionstart', () => {
      // A new composition, even one that starts while the control is read-only, is not the cancelled one ending late.
      this.cancelled = undefined;
      if (!canEdit() || !tracksComposition()) return;
      this.composition?.flush();
      if (!canEdit()) return;
      this.composition?.dispose();
      this.composition = new DraftComposition(editor);
      this.compositionRevision = this.host.loadCaptureRevision();
      this.conflictShortcutUntil = 0;
      this.updateComposerControls();
    });
    editor.addEventListener('compositionend', () => {
      const composition = this.composition;
      if (composition?.control !== editor) {
        const cancelled = this.cancelled;
        if (cancelled?.control === editor) {
          // Drop the cancelled text before a rescue could snapshot it. Draft protection owns a read-only buffer.
          if (canEdit()) {
            cancelled.revertLateEnd(this.host.loadComposer().capture);
            this.tagSuggest?.hide();
            this.syncComposer();
          }
          return;
        }
        if (!canEdit() || this.rescueIfAccessEnded()) return;
        // An untracked composition (Android, or one that began while the control was read-only) is ordinary input.
        this.host.saveComposer({ capture: editor.value });
        this.syncComposer();
        return;
      }
      const finish = (confirmed: boolean) => {
        if (this.composition !== composition) return;
        if (!this.protecting && !editor.readOnly && this.rescueIfAccessEnded()) return;
        this.composition = undefined;
        composition.dispose();
        if (this.protecting || editor.readOnly) {
          // Draft protection owns the buffer until its snapshot is complete.
          this.updateComposerControls();
          return;
        }
        if (confirmed && this.compositionRevision !== this.host.loadCaptureRevision()) {
          // The composition belongs to an older draft. Keep its text available for recovery.
          // Candidate selection can settle on keyup, before a following save shortcut.
          this.conflictShortcutUntil = performance.now() + conflictShortcutGraceMs;
          if (editor.value && editor.value !== this.syncedCapture && editor.value !== this.host.loadComposer().capture) {
            this.preserveConflict(editor.value);
            new Notice(this.t('Capture changed in another view. Your text is available as a recovery draft.'));
          }
          this.syncComposer(true);
          return;
        }
        if (confirmed) this.host.saveComposer({ capture: editor.value });
        else {
          composition.restore(suggestRecomposition);
          // Options built from the cancelled text no longer match the field (#135).
          this.tagSuggest?.hide();
          this.cancelled = composition;
        }
        this.syncComposer();
        // Completion waited for the composition to settle. Kept text, such as a picked 照, can complete a tag now.
        if (confirmed) this.tagSuggest?.refresh();
      };
      if (!canEdit()) finish(false);
      else if (!this.rescueIfAccessEnded()) composition.settle(finish);
    });
    editor.addEventListener('input', event => {
      if (!canEdit() || this.composition) return;
      if ((event as InputEvent).isComposing && tracksComposition()) return;
      this.cancelled = undefined;
      if (editor.value !== this.syncedCapture) this.conflictShortcutUntil = 0;
      this.host.saveComposer({ capture: editor.value });
      this.updateComposerControls();
    });
    editor.addEventListener('keydown', event => {
      if (!canEdit()) return;
      this.composition?.keyDown(event);
    });
    const owner = editor.ownerDocument.defaultView ?? window;
    const saveOnKeyDown = (event: KeyboardEvent) => {
      if (event.target !== editor || !(event.metaKey || event.ctrlKey) || event.key !== 'Enter' || event.isComposing || !canEdit()) return;
      if (this.composition?.flush() === false || this.composition || !canEdit() || this.rescueIfAccessEnded()) return;
      event.preventDefault();
      event.stopPropagation();
      if (performance.now() >= this.conflictShortcutUntil) this.saveButton?.click();
    };
    owner.addEventListener('keydown', saveOnKeyDown, true);
    this.removeSaveShortcut = () => owner.removeEventListener('keydown', saveOnKeyDown, true);
    if (this.surface === 'sidebar') {
      composer.addClass('tangrow-composer-with-popout');
      this.button(composer, 'Open capture window', () => this.host.openCaptureWindow(), 'external-link', 'tangrow-capture-icon-button tangrow-capture-popout');
    }
    const composerFooter = composer.createDiv({ cls: 'tangrow-composer-footer' });
    if (compact) this.destination = composerFooter.createSpan({ cls: 'tangrow-destination' });
    else this.count = composerFooter.createSpan({ cls: 'tangrow-muted' });
    if (this.surface === 'sidebar' || this.surface === 'window') {
      this.button(composerFooter, 'Immersive capture', () => this.host.openImmersiveCapture(), 'expand', 'tangrow-capture-icon-button');
    }
    this.saveButton = this.button(composerFooter, 'Save capture', () => this.submit(), 'arrow-up-right', 'mod-cta');
    if (!compact) this.destination = this.root.createEl('p', { cls: 'tangrow-destination' });
    this.recoveryArea = this.root.createDiv();
    this.unsubscribeRecovery = this.host.subscribeRecoveryDrafts(() => this.refreshRecoveryDrafts());
    if (compact || this.surface === 'immersive') {
      if (this.surface === 'immersive') {
        this.root.addClass('tangrow-capture-composer-only');
        this.label(this.root, 'p', 'Drafts sync automatically. Mod+Enter saves; Esc returns to your workspace.', 'tangrow-muted tangrow-immersive-hint');
      }
      this.unsubscribe = this.host.subscribe(() => this.refresh());
      this.unsubscribeComposer = this.host.subscribeComposer(() => this.syncComposer());
      this.language = '';
      this.gate?.mount();
      this.refresh();
      return;
    }
    const calendar = this.root.createEl('section', { cls: 'tangrow-capture-calendar' });
    if (this.surface === 'sidebar') {
      this.monthToggle = calendar.createEl('button', {
        cls: 'tangrow-button tangrow-text-button tangrow-capture-month-toggle',
        attr: { type: 'button', 'aria-controls': `${this.instanceId}-month-controls ${this.instanceId}-days` }
      });
      this.monthToggle.addEventListener('click', () => {
        if (this.showWeek) this.focusCalendarDate(new Date(this.selectedDay ? `${this.selectedDay}T12:00:00` : Date.now()));
        this.monthExpanded = !this.monthExpanded;
        this.refresh();
      });
    }
    this.monthControls = calendar.createDiv({ attr: { id: `${this.instanceId}-month-controls` } });
    const calendarHeader = this.monthControls.createDiv({ cls: 'tangrow-capture-calendar-heading' });
    this.button(calendarHeader, 'Previous month', () => this.moveMonth(-1), 'chevron-left', 'tangrow-capture-icon-button');
    this.calendarTitle = calendarHeader.createEl('h3', { attr: { id: `${this.instanceId}-month`, 'aria-live': 'polite' } });
    this.button(calendarHeader, 'Next month', () => this.moveMonth(1), 'chevron-right', 'tangrow-capture-icon-button');
    if (this.surface === 'window') {
      this.periodControls = this.monthControls.createDiv({ cls: 'tangrow-period-controls', attr: { role: 'group' } });
    }
    this.weekdays = calendar.createDiv({ cls: 'tangrow-capture-weekdays', attr: { 'aria-hidden': 'true' } });
    this.calendarGrid = calendar.createDiv({ cls: 'tangrow-capture-days', attr: { id: `${this.instanceId}-days`, role: 'group' } });
    const calendarFooter = this.calendarFooter = calendar.createDiv({ cls: 'tangrow-capture-calendar-footer' });
    this.monthCount = calendarFooter.createSpan({ cls: 'tangrow-muted' });
    const calendarActions = calendarFooter.createDiv({ cls: 'tangrow-capture-calendar-actions' });
    this.todayButton = this.button(calendarActions, 'Today', () => this.selectToday(), undefined, 'tangrow-text-button');
    this.allDaysButton = this.button(calendarActions, 'All days', () => {
      this.selectedDay = null;
      this.limit = PAGE_SIZE;
      this.refresh();
      if (this.showWeek) {
        const control = this.dayButtons.get(this.focusedDay) ?? this.dayButtons.get(captureDay(Date.now()));
        control?.focus({ preventScroll: true });
      }
    }, undefined, 'tangrow-text-button');
    if (this.surface === 'sidebar') this.journalButton = this.button(calendarActions, 'Journal for this day', () => {
      if (this.selectedDay) return this.host.openPeriodicNote('daily', this.selectedDay);
    }, 'book-open', 'tangrow-text-button');
    else this.root.prepend(calendar);

    if (this.surface === 'sidebar') this.tagSection = this.root.createEl('section', { cls: 'tangrow-tag-tree' });
    const timelineHeader = this.root.createDiv({ cls: 'tangrow-capture-timeline-heading' });
    this.timelineTitle = this.label(timelineHeader, 'h3', 'Capture timeline', 'tangrow-section-title');
    this.statusFilter = this.root.createEl('select', { cls: 'tangrow-capture-filter' });
    for (const value of ['pending', 'processed', 'all']) this.statusFilter.createEl('option', { value });
    this.statusFilter.value = this.captureFilter;
    this.statusFilter.addEventListener('change', () => {
      this.setCaptureFilter(this.statusFilter!.value as typeof this.captureFilter);
    });
    this.timelineCount = timelineHeader.createSpan({ cls: 'tangrow-muted', attr: { 'aria-live': 'polite' } });
    this.timeline = this.root.createDiv({ cls: 'tangrow-capture-timeline' });
    this.footer = this.root.createDiv({ cls: 'tangrow-capture-pagination' });
    this.button(this.root, 'Browse capture database', () => this.host.openBase('captures'), 'table', 'tangrow-full-width');
    this.unsubscribe = this.host.subscribe(() => this.refresh());
    this.unsubscribeComposer = this.host.subscribeComposer(() => this.syncComposer());
    this.calendarSignature = '';
    this.timelineSignature = '';
    this.tagSignature = '';
    this.language = '';
    this.gate?.mount();
    this.refresh();
  }

  refresh(): void {
    if (!this.mounted || !this.root) return;
    if (this.gate?.locked) { this.gate.refresh(); return; }
    this.labels = this.labels.filter(({ element }) => this.root?.contains(element));
    for (const control of this.buttonLabels.keys()) if (!this.root.contains(control)) this.buttonLabels.delete(control);
    const languageChanged = this.language !== this.host.settings.language;
    const scrollParent = languageChanged ? this.root.closest<HTMLElement>('.tangrow-sidebar, .tangrow-capture-window') : null;
    const scrollTop = scrollParent?.scrollTop;
    this.language = this.host.settings.language;
    if (languageChanged) {
      this.refreshRecoveryDrafts();
      for (const { element, source, values } of this.labels) element.textContent = this.t(source, values);
      this.root.setAttribute('aria-label', this.t('Quick capture'));
      this.editor?.setAttribute('placeholder', this.t(this.surface === 'today' ? 'Capture a thought…' : 'An idea, a question, a link...'));
      this.statusFilter?.setAttribute('aria-label', this.t('Capture status'));
      const labels = { pending: 'Pending captures', processed: 'Processed captures', all: 'All captures' };
      for (const option of Array.from(this.statusFilter?.options ?? [])) option.textContent = this.t(labels[option.value as keyof typeof labels]);
      this.editor?.setAttribute('aria-label', this.t('Quick capture'));
      this.calendarGrid?.setAttribute('aria-label', this.t('Capture days'));
      this.timeline?.setAttribute('aria-labelledby', `${this.instanceId}-timeline`);
      this.timelineTitle?.setAttribute('id', `${this.instanceId}-timeline`);
      this.renderWeekdays();
    }
    if (this.destination) this.destination.textContent = this.t('Destination: {path}', { path: this.host.settings.inboxFolder });
    this.syncComposer();
    if (this.surface === 'today' || this.surface === 'immersive') return;
    const captures = this.host.snapshot().captures;
    const fingerprint = captures.map((capture) => [capture.path, capture.created, capture.modified, capture.name, capture.processed, capture.processing]);
    const calendarSignature = JSON.stringify([this.language, this.year, this.monthIndex, this.monthExpanded, this.selectedDay, this.focusedDay, captureDay(Date.now()), fingerprint]);
    const timelineSignature = JSON.stringify([this.language, this.host.settings.showComingSoon, this.host.settings.supportFolder, this.host.settings.archiveFolder, this.host.settings.reportExcludedFolders, this.host.settings.aiExcludedFolders, this.selectedDay, this.captureFilter, this.tagFilter, this.limit, fingerprint, captures.map((capture) => capture.tags ?? [])]);
    if (this.tagSection) {
      const tree = this.host.tagTree('captures');
      const tagSignature = JSON.stringify([this.language, this.tagFilter, this.host.tagPreferences(), tree]);
      if (tagSignature !== this.tagSignature) {
        this.tagSignature = tagSignature;
        this.renderTagTree(tree);
      }
    }
    if (calendarSignature !== this.calendarSignature) {
      this.calendarSignature = calendarSignature;
      this.renderCalendar(captures);
    }
    if (timelineSignature !== this.timelineSignature) {
      this.timelineSignature = timelineSignature;
      this.renderTimeline(captures);
      this.labels = this.labels.filter(({ element }) => this.root?.contains(element));
      for (const control of this.buttonLabels.keys()) if (!this.root.contains(control)) this.buttonLabels.delete(control);
    }
    if (scrollParent && scrollTop !== undefined) scrollParent.scrollTop = scrollTop;
  }

  destroy(): void {
    if (this.mounted && this.editor && !this.editor.readOnly) this.rescueIfAccessEnded();
    // A composition that just ended may still be waiting out the focus-change grace period. Settle it while mounted.
    this.composition?.flush();
    openPanels.get(this.host)?.delete(this);
    this.gate?.dispose();
    this.gate = undefined;
    this.mounted = false;
    this.composition?.dispose();
    this.composition = undefined;
    this.conflictShortcutUntil = 0;
    this.cancelled = undefined;
    this.unsubscribe?.();
    this.unsubscribeComposer?.();
    this.unsubscribeRecovery?.();
    this.removeSaveShortcut?.();
    this.removeSaveShortcut = undefined;
    this.unsubscribe = undefined;
    this.unsubscribeComposer = undefined;
    this.unsubscribeRecovery = undefined;
    this.previewQueue = [];
    this.previewJobs.clear();
    this.dayButtons.clear();
    this.tagSuggest?.dispose();
    this.tagSuggest = undefined;
    window.clearTimeout(this.longPress);
    this.tagSection = undefined;
    this.root?.remove();
    this.root = undefined;
    this.editor = undefined;
    this.recoveryArea = undefined;
    this.monthToggle = undefined;
    this.monthControls = undefined;
    this.calendarFooter = undefined;
    this.todayButton = undefined;
    this.journalButton = undefined;
    this.periodControls = undefined;
    this.statusFilter = undefined;
    this.labels = [];
    this.buttonLabels.clear();
  }

  private t(source: string, values?: TranslationValues): string {
    return translate(this.host.settings.language, source, values);
  }

  private number(value: number): string { return value.toLocaleString(this.host.settings.language); }

  private label(parent: HTMLElement, tag: 'h3' | 'p' | 'span', source: string, cls: string, values?: TranslationValues): HTMLElement {
    const element = parent.createEl(tag, { text: this.t(source, values), cls });
    this.labels.push({ element, source, values });
    return element;
  }

  private button(parent: HTMLElement, source: string, handler: () => void | Promise<void>, iconName?: string, cls = '', values?: TranslationValues): HTMLButtonElement {
    const control = parent.createEl('button', { cls: `tangrow-button ${cls}`, attr: { type: 'button', 'aria-label': this.t(source, values) } });
    if (iconName) {
      const icon = control.createSpan({ cls: 'tangrow-icon' });
      setIcon(icon, iconName);
    }
    this.label(control, 'span', source, 'tangrow-capture-button-label', values);
    this.buttonLabels.set(control, { source, values });
    control.addEventListener('click', () => {
      if (control.disabled || control.getAttribute('aria-busy') === 'true') return;
      control.setAttribute('aria-busy', 'true');
      void Promise.resolve().then(handler).catch((error: unknown) => new Notice(describeError(this.host.settings.language, error))).finally(() => control.removeAttribute('aria-busy'));
    });
    return control;
  }

  private rescueIfAccessEnded(): boolean {
    if (this.host.access.canUse()) return false;
    // Rescue the live buffers before composition or teardown can discard them ahead of the deadline timer.
    this.host.access.refresh();
    if (this.editor && !this.editor.readOnly) this.protectDraft(true);
    return true;
  }

  protectDraft(locked: boolean): void {
    const editors = Array.from(openPanels.get(this.host) ?? []).flatMap(panel =>
      panel.editor && !panel.editor.readOnly ? [{ panel, editor: panel.editor }] : []);
    if (!editors.length) return;
    // Snapshot every window before changing readOnly or notifying a shared composer listener.
    const buffers = new Map<string, CapturePanel>();
    const currentBuffers = new Set<string>();
    const shared = this.host.loadComposer().capture;
    const revision = this.host.loadCaptureRevision();
    for (const { panel, editor } of editors) {
      panel.composition?.restoreIfEscaped();
      const stale = panel.composition ? panel.compositionRevision !== revision : panel.syncedCapture !== shared;
      if (stale && editor.value === panel.syncedCapture) continue;
      if (!stale) currentBuffers.add(editor.value);
      if (editor.value && !buffers.has(editor.value)) buffers.set(editor.value, panel);
    }
    // A composing view can outlive the window that committed or cleared the newer shared draft.
    let primary = shared;
    if (currentBuffers.size && (!shared || !currentBuffers.has(shared))) {
      primary = [...currentBuffers].find(Boolean) ?? '';
    }
    for (const { panel } of editors) panel.protecting = true;
    try {
      if (locked) {
        for (const { panel, editor } of editors) {
          editor.readOnly = true;
          panel.composition?.dispose();
          panel.composition = undefined;
        }
      }
      if (primary !== shared) this.host.saveComposer({ capture: primary });
      for (const [text, panel] of buffers) {
        if (text === primary) continue;
        panel.preserveConflict(text);
      }
    } finally {
      for (const { panel } of editors) {
        panel.protecting = false;
        panel.refreshRecoveryDrafts();
      }
    }
  }

  private preserveConflict(text: string): void {
    if (this.conflict?.text !== text) this.conflict = { id: crypto.randomUUID(), text };
    this.host.preserveRecoveryDraft(this.conflict.id, 'Quick capture', text);
  }

  private syncComposer(force = false): void {
    if (!this.mounted || !this.editor || this.protecting) return;
    if (this.editor.readOnly) return;
    if (this.composition) { this.updateComposerControls(); return; }
    const value = this.host.loadComposer().capture;
    if (value === this.editor.value) this.syncedCapture = value;
    else if (force || this.syncedCapture === this.editor.value) {
      const focused = this.editor.ownerDocument.activeElement === this.editor;
      const start = this.editor.selectionStart;
      const end = this.editor.selectionEnd;
      const direction = this.editor.selectionDirection;
      const scroll = this.editor.scrollTop;
      // Options built for the replaced text would write into the new draft (#131).
      this.tagSuggest?.hide();
      this.editor.value = this.syncedCapture = value;
      if (focused) this.editor.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length), direction);
      this.editor.scrollTop = scroll;
    }
    this.updateComposerControls();
  }

  private refreshRecoveryDrafts(): void {
    if (!this.recoveryArea) return;
    const drafts = this.editor?.readOnly ? [] : this.host.loadRecoveryDrafts();
    this.recoveryArea.empty();
    this.recoveryArea.hidden = !drafts.length;
    if (drafts.length) showRecoveryDrafts(this.recoveryArea, this.ui, this.host, drafts);
  }

  private updateComposerControls(): void {
    const text = this.host.loadComposer().capture;
    if (this.surface === 'today') this.root?.setAttribute('data-has-draft', String(Boolean(text.trim())));
    if (this.count) this.count.textContent = text.length ? this.t('{count} characters', { count: this.number(Array.from(text).length) }) : this.t('Saved as Markdown');
    if (this.saveButton) {
      this.saveButton.disabled = this.submitting || !!this.composition || !text.trim();
      this.saveButton.setAttribute('aria-label', this.t(this.submitting ? 'Saving capture...' : 'Save capture'));
      const label = this.saveButton.querySelector('.tangrow-capture-button-label');
      if (label) label.textContent = this.t(this.submitting ? 'Saving capture...' : 'Save capture');
    }
    for (const [control, { source, values }] of this.buttonLabels) {
      if (control !== this.saveButton) control.setAttribute('aria-label', this.t(source, values));
    }
  }

  private async submit(): Promise<void> {
    if (this.submitting || this.composition || !this.host.loadComposer().capture.trim()) return;
    this.submitting = true;
    this.updateComposerControls();
    const editor = this.editor;
    try {
      await this.host.submitCaptureDraft();
      this.syncComposer();
      const active = editor?.ownerDocument.activeElement;
      if (this.mounted && editor?.isConnected && (active === editor || active === this.saveButton)) editor.focus({ preventScroll: true });
    } finally {
      this.submitting = false;
      if (this.mounted) this.updateComposerControls();
    }
  }

  private renderWeekdays(): void {
    if (!this.weekdays) return;
    this.weekdays.empty();
    for (let index = 0; index < 7; index++) {
      const day = new Date(2024, 0, index + 1, 12);
      this.weekdays.createSpan({ text: day.toLocaleDateString(this.host.settings.language, { weekday: 'short' }) });
    }
  }

  private get showWeek(): boolean { return this.surface === 'sidebar' && !this.monthExpanded; }

  private renderCalendar(captures: CaptureSummary[]): void {
    if (!this.calendarGrid || !this.calendarTitle) return;
    const week = this.showWeek;
    const cells = week ? captureWeek(captures) : captureCalendar(captures, this.year, this.monthIndex);
    if (this.monthToggle) {
      this.monthToggle.empty();
      this.monthToggle.createSpan({ text: this.t(week ? 'This week' : 'Hide month') });
      setIcon(this.monthToggle.createSpan({ cls: 'tangrow-icon', attr: { 'aria-hidden': 'true' } }), week ? 'chevron-down' : 'chevron-up');
      this.monthToggle.setAttribute('aria-expanded', String(!week));
    }
    if (this.monthControls) this.monthControls.hidden = week;
    if (this.calendarFooter) this.calendarFooter.hidden = week && this.selectedDay === null;
    if (this.todayButton) this.todayButton.hidden = week;
    if (this.journalButton) this.journalButton.hidden = this.selectedDay === null;
    if (this.monthCount) this.monthCount.hidden = week;
    if (week) this.calendarGrid.removeAttribute('aria-labelledby');
    else {
      this.calendarGrid.setAttribute('aria-labelledby', `${this.instanceId}-month`);
      this.calendarTitle.textContent = new Date(this.year, this.monthIndex, 1, 12).toLocaleDateString(this.host.settings.language, { year: 'numeric', month: 'long' });
      this.renderPeriodControls();
      if (this.monthCount) this.monthCount.textContent = this.t('{count} captures this month', { count: this.number(cells.filter((cell) => cell.inMonth).reduce((sum, cell) => sum + cell.count, 0)) });
    }
    if (this.allDaysButton) this.allDaysButton.setAttribute('aria-pressed', String(this.selectedDay === null));
    const active = this.calendarGrid.ownerDocument.activeElement as HTMLElement | null;
    const activeDay = this.calendarGrid.contains(active) ? active?.dataset.captureDate : undefined;
    this.calendarGrid.empty();
    this.dayButtons.clear();
    const defaultCell = week ? cells.find((cell) => cell.today) : cells.find((cell) => cell.inMonth);
    const focusDate = cells.some((cell) => cell.date === this.focusedDay) ? this.focusedDay : defaultCell?.date;
    for (const cell of cells) {
      const date = new Date(`${cell.date}T12:00:00`);
      const fullDate = date.toLocaleDateString(this.host.settings.language, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
      const label = this.t('{date}: {count} captures', { date: fullDate, count: this.number(cell.count) });
      const control = this.calendarGrid.createEl('button', {
        cls: `tangrow-capture-day${cell.inMonth ? '' : ' is-other-month'}${cell.today ? ' is-today' : ''}${this.selectedDay === cell.date ? ' is-selected' : ''}`,
        attr: { type: 'button', 'aria-label': label, 'aria-pressed': String(this.selectedDay === cell.date) }
      });
      control.dataset.captureDate = cell.date;
      control.tabIndex = cell.date === focusDate ? 0 : -1;
      if (cell.today) control.setAttribute('aria-current', 'date');
      control.createSpan({ cls: 'tangrow-capture-day-number', text: this.number(cell.day) });
      if (cell.count) control.createSpan({ cls: 'tangrow-capture-day-count', text: this.number(cell.count) });
      setTooltip(control, label);
      control.addEventListener('click', () => this.selectDay(cell.date));
      control.addEventListener('keydown', (event) => this.navigateCalendar(event, cell.date));
      this.dayButtons.set(cell.date, control);
    }
    if (activeDay) this.dayButtons.get(activeDay)?.focus({ preventScroll: true });
  }

  private selectDay(date: string): void {
    this.selectedDay = date;
    this.focusCalendarDate(new Date(`${date}T12:00:00`));
    this.limit = PAGE_SIZE;
    this.refresh();
    this.dayButtons.get(date)?.focus({ preventScroll: true });
  }

  private focusCalendarDate(date: Date): void {
    this.focusedDay = captureDay(date.getTime());
    this.year = date.getFullYear();
    this.monthIndex = date.getMonth();
  }

  private selectToday(): void { this.selectDay(captureDay(Date.now())); }

  private journalDay(): string {
    const selected = this.selectedDay ?? captureDay(Date.now());
    const prefix = `${this.year}-${String(this.monthIndex + 1).padStart(2, '0')}-`;
    return selected.startsWith(prefix) ? selected : `${prefix}01`;
  }

  private renderPeriodControls(): void {
    if (!this.periodControls) return;
    const day = this.journalDay();
    const interval = journalInterval('daily', day);
    const selected = interval.date;
    const values: Record<JournalPeriod, string> = {
      daily: selected.toLocaleDateString(this.host.settings.language, { month: 'short', day: 'numeric' }),
      weekly: this.t('W{week}', { week: interval.week }),
      monthly: selected.toLocaleDateString(this.host.settings.language, { month: 'short' }),
      quarterly: `Q${interval.quarter}`, yearly: String(selected.getFullYear())
    };
    const sources: Record<JournalPeriod, string> = {
      daily: 'Open daily note for {period}', weekly: 'Open weekly note for {period}', monthly: 'Open monthly note for {period}',
      quarterly: 'Open quarterly note for {period}', yearly: 'Open yearly note for {period}'
    };
    this.periodControls.empty();
    this.periodControls.setAttribute('aria-label', this.t('Periodic notes'));
    for (const period of [...JOURNAL_PERIODS].reverse()) {
      const title = journalInterval(period, day).title;
      const button = this.button(this.periodControls, sources[period], () => this.host.openPeriodicNote(period, day), undefined, 'tangrow-period-button', { period: title });
      button.querySelector('span')!.textContent = values[period];
      setTooltip(button, this.t(sources[period], { period: title }));
    }
  }

  private moveMonth(offset: number): void {
    const next = shiftCaptureMonth(this.year, this.monthIndex, offset);
    this.year = next.year;
    this.monthIndex = next.monthIndex;
    this.selectedDay = `${this.year}-${String(this.monthIndex + 1).padStart(2, '0')}-01`;
    this.focusedDay = this.selectedDay;
    this.limit = PAGE_SIZE;
    this.refresh();
  }

  private navigateCalendar(event: KeyboardEvent, date: string): void {
    if (this.showWeek && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key)) return;
    const movement: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    const next = new Date(`${date}T12:00:00`);
    const weekday = (next.getDay() + 6) % 7;
    if (Object.hasOwn(movement, event.key)) next.setDate(next.getDate() + (movement[event.key] ?? 0));
    else if (event.key === 'Home') next.setDate(next.getDate() - weekday);
    else if (event.key === 'End') next.setDate(next.getDate() + 6 - weekday);
    else if (event.key === 'PageUp' || event.key === 'PageDown') {
      const month = shiftCaptureMonth(next.getFullYear(), next.getMonth(), event.key === 'PageUp' ? -1 : 1);
      const day = Math.min(next.getDate(), new Date(month.year, month.monthIndex + 1, 0).getDate());
      next.setFullYear(month.year, month.monthIndex, day);
    } else return;
    event.preventDefault();
    if (this.showWeek && !this.dayButtons.has(captureDay(next.getTime()))) return;
    this.focusCalendarDate(next);
    this.refresh();
    this.dayButtons.get(this.focusedDay)?.focus({ preventScroll: true });
  }

  private setTagFilter(tag: string | null): void {
    this.tagFilter = tag;
    this.limit = PAGE_SIZE;
    this.refresh();
  }

  /** Tags used in captures, nested by `/`. Counts include descendants; pinned tags come first. */
  private renderTagTree(tree: TagNode[]): void {
    const section = this.tagSection;
    if (!section) return;
    const hadFocus = section.contains(section.ownerDocument.activeElement) ? (section.ownerDocument.activeElement as HTMLElement).dataset.tag : undefined;
    section.empty();
    section.hidden = tree.length === 0;
    if (!tree.length) return;
    const prefs = this.host.tagPreferences();
    const pinned = new Set(prefs.pinned);
    const expanded = new Set(prefs.expanded);
    const heading = section.createEl('button', { cls: 'tangrow-tag-tree-heading', attr: { type: 'button', 'aria-expanded': String(!prefs.collapsed) } });
    setIcon(heading.createSpan({ cls: 'tangrow-icon', attr: { 'aria-hidden': 'true' } }), prefs.collapsed ? 'chevron-right' : 'chevron-down');
    heading.createSpan({ text: this.t('Tags') });
    heading.addEventListener('click', () => this.host.updateTagPreferences({ collapsed: !prefs.collapsed }));
    if (prefs.collapsed) return;
    const list = section.createEl('ul', { cls: 'tangrow-tag-tree-list', attr: { role: 'tree', 'aria-label': this.t('Tags') } });
    const top = [...tree].sort((a, b) => Number(pinned.has(tagKey(b.name))) - Number(pinned.has(tagKey(a.name))));
    const filterKey = this.tagFilter ? tagKey(this.tagFilter) : null;
    const node = (parent: HTMLElement, entry: TagNode, depth: number) => {
      const key = tagKey(entry.name);
      const open = expanded.has(key) || Boolean(filterKey?.startsWith(`${key}/`));
      const item = parent.createEl('li', { attr: { role: 'treeitem', 'aria-level': String(depth + 1) } });
      if (entry.children.length) item.setAttribute('aria-expanded', String(open));
      const row = item.createDiv({ cls: 'tangrow-tag-tree-row' });
      row.style.setProperty('--tangrow-tag-depth', String(depth));
      if (entry.children.length) {
        const toggle = row.createEl('button', { cls: 'tangrow-tag-tree-toggle', attr: { type: 'button', 'aria-label': this.t(open ? 'Collapse {name}' : 'Expand {name}', { name: `#${entry.name}` }) } });
        setIcon(toggle, open ? 'chevron-down' : 'chevron-right');
        toggle.addEventListener('click', () => {
          const next = new Set(expanded);
          if (open) next.delete(key); else next.add(key);
          this.host.updateTagPreferences({ expanded: [...next] });
        });
      } else row.createSpan({ cls: 'tangrow-tag-tree-toggle' });
      const label = row.createEl('button', { cls: 'tangrow-tag-tree-label', attr: { type: 'button', 'aria-pressed': String(filterKey === key) } });
      label.dataset.tag = entry.name;
      if (depth === 0 && pinned.has(key)) icon(label, 'pin');
      label.createSpan({ text: `#${entry.segment}` });
      label.createSpan({ cls: 'tangrow-muted', text: this.number(entry.count) });
      // The click a touch screen sends after a long press belongs to the menu it opened, not to the filter.
      let longPressed = false;
      label.addEventListener('click', () => {
        if (longPressed) { longPressed = false; return; }
        this.setTagFilter(filterKey === key ? null : entry.name);
      });
      label.addEventListener('contextmenu', (event) => { event.preventDefault(); this.tagMenu(entry.name, depth === 0, pinned.has(key), event); });
      // Long press opens the same menu on touch screens.
      label.addEventListener('touchstart', (event) => {
        window.clearTimeout(this.longPress);
        longPressed = false;
        const touch = event.touches[0];
        this.longPress = window.setTimeout(() => {
          longPressed = true;
          this.tagMenu(entry.name, depth === 0, pinned.has(key), touch ? { x: touch.clientX, y: touch.clientY } : undefined);
        }, 550);
      }, { passive: true });
      for (const type of ['touchend', 'touchmove', 'touchcancel'] as const) label.addEventListener(type, () => window.clearTimeout(this.longPress), { passive: true });
      if (open && entry.children.length) {
        const children = item.createEl('ul', { attr: { role: 'group' } });
        for (const child of entry.children) node(children, child, depth + 1);
      }
    };
    for (const entry of top) node(list, entry, 0);
    if (hadFocus) section.querySelector<HTMLElement>(`[data-tag="${CSS.escape(hadFocus)}"]`)?.focus({ preventScroll: true });
  }

  private tagMenu(tag: string, topLevel: boolean, isPinned: boolean, at?: MouseEvent | { x: number; y: number }): void {
    const menu = new Menu();
    if (topLevel) menu.addItem((item) => item.setTitle(this.t(isPinned ? 'Unpin' : 'Pin')).setIcon(isPinned ? 'pin-off' : 'pin').onClick(() => {
      const pinned = this.host.tagPreferences().pinned.filter((entry) => entry !== tagKey(tag));
      this.host.updateTagPreferences({ pinned: isPinned ? pinned : [...pinned, tagKey(tag)] });
    }));
    menu.addItem((item) => item.setTitle(this.t('Filter in tasks')).setIcon('list-checks').onClick(() => { void this.host.openTasks({ tag }); }));
    menu.addItem((item) => item.setTitle(this.t('Search in Obsidian')).setIcon('search').onClick(() => { void this.host.searchTag(tag); }));
    if (at instanceof MouseEvent) menu.showAtMouseEvent(at);
    else if (at) menu.showAtPosition(at);
  }

  private renderTimeline(captures: CaptureSummary[]): void {
    if (!this.timeline || !this.timelineCount || !this.footer) return;
    const filtered = captures.filter((capture) => (!this.selectedDay || captureDay(capture.created) === this.selectedDay)
      && (this.captureFilter === 'all' || Boolean(capture.processed) === (this.captureFilter === 'processed'))
      && (!this.tagFilter || tagMatches(capture.tags ?? [], this.tagFilter)));
    const formattedDay = this.selectedDay ? new Date(`${this.selectedDay}T12:00:00`).toLocaleDateString(this.host.settings.language, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
    const countLabel = this.captureFilter === 'pending' ? 'Pending captures · {count}' : this.captureFilter === 'processed' ? 'Processed captures · {count}' : 'All captures · {count}';
    this.timelineCount.textContent = this.selectedDay ? this.t('{date}: {count} captures', { date: formattedDay, count: this.number(filtered.length) }) : this.t(countLabel, { count: this.number(filtered.length) });
    const active = this.timeline.ownerDocument.activeElement as HTMLElement | null;
    const activePath = this.timeline.contains(active) ? active?.dataset.captureSource : undefined;
    this.timeline.empty();
    this.footer.empty();
    if (this.tagFilter) {
      const chip = this.timeline.createDiv({ cls: 'tangrow-tag-filter' });
      chip.createSpan({ text: `#${this.tagFilter}` });
      this.button(chip, 'Clear tag filter', () => this.setTagFilter(null), 'x', 'tangrow-capture-icon-button');
    }
    if (!filtered.length) {
      const hasCaptures = captures.length > 0;
      if (hasCaptures && this.captureFilter === 'pending' && this.selectedDay === null) {
        this.ui.empty(this.timeline, 'Nothing left to process', 'New thoughts go in the box above. Processed captures keep their original text.', 'check', [{
          label: this.t('See {count} processed', { count: this.number(captures.length) }),
          onClick: () => {
            this.setCaptureFilter('processed');
            this.statusFilter?.focus({ preventScroll: true });
          }
        }]);
        return;
      }
      const title = hasCaptures ? 'No captures match this filter' : this.selectedDay ? 'No captures on this day' : 'Your first thought starts here';
      const detail = hasCaptures ? 'Choose another status or date to browse your captures.' : this.selectedDay ? 'Choose another day, or save a new thought above.' : 'Saved captures will appear by their creation date.';
      this.ui.empty(this.timeline, title, detail, 'inbox');
      return;
    }
    const visible = groupCapturesByDay(filtered).flatMap((group) => group.captures).slice(0, this.limit);
    let entryIndex = 0;
    for (const group of groupCapturesByDay(visible)) {
      const day = this.timeline.createEl('section', { cls: 'tangrow-capture-timeline-day' });
      day.createEl('h4', { text: new Date(`${group.date}T12:00:00`).toLocaleDateString(this.host.settings.language, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }) });
      for (const capture of group.captures) {
        const article = day.createEl('article', { cls: 'tangrow-capture-entry' });
        const heading = article.createDiv({ cls: 'tangrow-capture-entry-heading' });
        const date = new Date(capture.created);
        heading.createEl('time', { text: date.toLocaleTimeString(this.host.settings.language, { hour: '2-digit', minute: '2-digit' }), attr: { datetime: date.toISOString(), 'aria-label': date.toLocaleString(this.host.settings.language) } });
        const open = this.button(heading, 'Open source note', () => this.host.openNote(capture.path), 'arrow-up-right', 'tangrow-text-button tangrow-capture-open-source');
        open.dataset.captureSource = capture.path;
        setTooltip(open, capture.path);
        const entryId = `${this.instanceId}-entry-${entryIndex++}`;
        const sourceLabel = open.querySelector<HTMLElement>('.tangrow-capture-button-label');
        sourceLabel?.setAttribute('id', `${entryId}-action`);
        article.createEl('strong', { cls: 'tangrow-capture-entry-title', text: capture.name, attr: { id: `${entryId}-title` } });
        if (sourceLabel) open.setAttribute('aria-labelledby', `${entryId}-action ${entryId}-title`);
        const preview = article.createEl('p', { cls: 'tangrow-capture-snippet', text: this.t('Loading preview...') });
        this.loadPreview(capture, preview);
        const actions = article.createDiv({ cls: 'tangrow-capture-entry-actions' });
        if (capture.processed) {
          actions.createSpan({ cls: 'tangrow-muted', text: this.t('Processed') });
          const pending = this.button(actions, 'Move back to pending', async () => { await this.host.processCapture(capture.path, { action: 'pending' }); }, 'undo-2', 'tangrow-text-button');
          setTooltip(pending, this.t('Saved results are kept.'));
        } else {
          this.button(actions, capture.processing ? 'Continue processing' : 'Process capture', async () => {
            if (capture.processing) await this.host.processCapture(capture.path, { action: 'resume' });
            else new CaptureProcessingModal(this.host, capture).open();
          }, 'check-check', 'tangrow-text-button');
          // Organizing tasks (docs/AI-ENGINE.md 8.2, 8.3): suggestions only, applied in the review.
          if (!capture.processing && this.host.aiExcluded(capture.path)) {
            const excluded = actions.createSpan({ cls: 'tangrow-muted', text: this.t('Excluded from AI') });
            setTooltip(excluded, this.t('This note is excluded from AI features.'));
          } else if (!capture.processing) {
            const organize = this.button(actions, 'Organize', async () => { await this.host.runOrganizeTask('para-file', capture.path); }, 'sparkles', 'tangrow-text-button');
            setTooltip(organize, this.t('AI suggests where this capture goes. Nothing is written until you confirm.'));
            const distill = this.button(actions, 'Distill into cards', async () => { await this.host.runOrganizeTask('distill-cards', capture.path); }, 'layers', 'tangrow-text-button');
            setTooltip(distill, this.t('AI drafts cards from this capture. Nothing is written until you confirm.'));
          }
        }
      }
    }
    this.footer.createSpan({ cls: 'tangrow-muted', text: this.t('Showing {shown} of {total} captures', { shown: this.number(visible.length), total: this.number(filtered.length) }) });
    if (visible.length < filtered.length) {
      const count = Math.min(PAGE_SIZE, filtered.length - visible.length);
      this.button(this.footer, 'Load {count} more', () => {
        const previousLimit = this.limit;
        this.limit += PAGE_SIZE;
        this.refresh();
        this.timeline?.querySelectorAll<HTMLButtonElement>('button[data-capture-source]')[previousLimit]?.focus();
      }, 'chevrons-down', 'tangrow-full-width', { count: this.number(count) });
    }
    if (activePath) Array.from(this.timeline.querySelectorAll<HTMLButtonElement>('button[data-capture-source]')).find((control) => control.dataset.captureSource === activePath)?.focus({ preventScroll: true });
  }

  private loadPreview(capture: CaptureSummary, target: HTMLElement): void {
    const key = `${capture.path}\u0000${capture.modified}`;
    if (this.previewCache.has(key)) {
      const value = this.previewCache.get(key);
      target.textContent = value === null ? this.t('Preview unavailable') : value || this.t('No text preview');
      return;
    }
    const pending = this.previewJobs.get(key);
    if (pending) { pending.targets.add(target); return; }
    const job: PreviewJob = { key, path: capture.path, targets: new Set([target]) };
    this.previewJobs.set(key, job);
    this.previewQueue.push(job);
    this.pumpPreviews();
  }

  private pumpPreviews(): void {
    while (this.mounted && this.activeReads < PREVIEW_CONCURRENCY && this.previewQueue.length) {
      const job = this.previewQueue.shift();
      if (!job) break;
      job.targets = new Set(Array.from(job.targets).filter((target) => this.root?.contains(target)));
      if (!job.targets.size) { this.previewJobs.delete(job.key); continue; }
      this.activeReads++;
      void this.host.readCapture(job.path).then((content) => {
        const value = capturePreview(content);
        this.previewCache.set(job.key, value);
        for (const target of job.targets) if (this.mounted && this.root?.contains(target)) target.textContent = value || this.t('No text preview');
      }).catch(() => {
        this.previewCache.set(job.key, null);
        for (const target of job.targets) if (this.mounted && this.root?.contains(target)) target.textContent = this.t('Preview unavailable');
      }).finally(() => {
        this.activeReads--;
        if (this.previewJobs.get(job.key) === job) this.previewJobs.delete(job.key);
        while (this.previewCache.size > PREVIEW_CACHE_SIZE) {
          const oldest = this.previewCache.keys().next().value;
          if (oldest === undefined) break;
          this.previewCache.delete(oldest);
        }
        this.pumpPreviews();
      });
    }
  }
}
