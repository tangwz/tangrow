import { AccessGate } from './access-gate';
import { ItemView, Notice, Platform, Scope, TFile, setTooltip } from 'obsidian';
import { describeError } from './i18n';
import type { WorkspaceLeaf } from 'obsidian';
import type { QuickKind } from './ai';
import { quickKinds } from './quick-add';
import { PERIOD_PROGRESS, PERIOD_STREAK } from './habits';
import { HABIT_GOAL_MAX, type ActionId, type BaseId, type HabitPeriod, type HabitSummary, type Locale, type NoteSummary, type SidebarHost, type Snapshot } from './types';
import { CapturePanel } from './capture-panel';
import { DraftComposition, recomposeHint, tracksComposition } from './draft-composition';
import { AiPanel } from './ai-panel';
import { writingStage } from './card-report-data';
import { readKnowledgeRecord } from './knowledge-index';
import { WorkbenchCards } from './workbench-cards';
import { JOURNAL_LABELS, JOURNAL_PERIODS, JOURNAL_SHORT_LABELS } from './periodic-notes';
import { sortTaskDisplay } from './task-display';
import { renderTaskMetadata } from './task-row';
import { InlineTaskDraft } from './inline-task-draft';
import { ProjectWorkbench, rankWorkbenchProjects } from './project-workbench';
import type { WorkbenchProject } from './project-workbench-data';
import { SidebarUI, icon, nameTooltipButton } from './ui';
import { workbenchDestination, type ProjectTab, type KnowledgeTab, type MoreTab, type WorkbenchEntry, type WorkbenchTab } from './workbench-navigation';

export const VIEW_TYPE = 'tangrow-sidebar';

export function observeStatusBar({ ownerDocument, style }: HTMLElement): ResizeObserver | undefined {
  style.removeProperty('--tangrow-status-bar-height');
  const Observer = ownerDocument.defaultView?.ResizeObserver;
  const statusBar = ownerDocument.querySelector<HTMLElement>('.status-bar');
  if (!statusBar) return;
  const measure = () => style.setProperty('--tangrow-status-bar-height', `${statusBar.getBoundingClientRect().height}px`);
  measure();
  if (!Observer) return;
  const observer = new Observer(measure);
  observer.observe(statusBar);
  return observer;
}

const SECTIONS: { id: WorkbenchTab; label: string; icon: string }[] = [
  { id: 'today', label: 'Today', icon: 'house' },
  { id: 'captures', label: 'Captures', icon: 'inbox' },
  { id: 'knowledge', label: 'Knowledge', icon: 'brain' },
  { id: 'projects', label: 'Projects', icon: 'folder-kanban' },
  { id: 'more', label: 'More', icon: 'ellipsis' }
];

const PROJECT_TABS = { list: 'Projects', areas: 'Areas', drafts: 'Drafts' } as const;
const KNOWLEDGE_TABS: Record<KnowledgeTab, string> = {
  cards: 'Cards', hubs: 'Knowledge hubs', review: 'Card review', materials: 'Knowledge materials'
};
const MORE_TABS: Record<MoreTab, string> = {
  pins: 'Pins', focus: 'Focus', habits: 'Habits', tools: 'File tools', databases: 'Your database views', assistant: 'AI'
};

const BASES: { id: BaseId; label: string; icon: string }[] = [
  { id: 'notes', label: 'All notes', icon: 'files' },
  { id: 'recent', label: 'Recently edited', icon: 'history' },
  { id: 'inbox', label: 'Inbox', icon: 'inbox' },
  { id: 'projects', label: 'Projects', icon: 'folder-kanban' },
  { id: 'areas', label: 'Areas', icon: 'layers' },
  { id: 'resources', label: 'Resources', icon: 'library' },
  { id: 'sources', label: 'Sources', icon: 'link' },
  { id: 'tasks', label: 'Task notes', icon: 'list-checks' },
  { id: 'captures', label: 'Captures', icon: 'message-square' },
  { id: 'pins', label: 'Pinned notes', icon: 'pin' },
  { id: 'drafts', label: 'Writing drafts', icon: 'pen-line' },
  { id: 'focus', label: 'Focus sessions', icon: 'timer' },
  { id: 'habits', label: 'Habit history', icon: 'calendar-check' }
];

function wordCount(text: string, language: Locale): number {
  const segmenter = new Intl.Segmenter(language, { granularity: 'word' });
  return [...segmenter.segment(text)].filter((segment) => segment.isWordLike).length;
}

export class TangrowSidebar extends ItemView {
  private readonly host: SidebarHost;
  private readonly ui: SidebarUI;
  private readonly viewId = `tangrow-${crypto.randomUUID()}`;
  private gate?: AccessGate;
  private trialDeadline?: HTMLElement;
  private unsubscribeAccess?: () => void;
  private isMounted = false;
  private section: WorkbenchTab = 'today';
  private projectTab: ProjectTab = 'list';
  private knowledgeTab: KnowledgeTab = 'cards';
  private moreTab: MoreTab | null = null;
  private workspacePane!: HTMLElement;
  private pane!: HTMLElement;
  private noteLabel!: HTMLElement;
  private navButtons = new Map<WorkbenchTab, HTMLButtonElement>();
  private unsubscribe?: () => void;
  private statusBarObserver?: ResizeObserver;
  private stopWatchingWindow?: () => void;
  private dismissCreateMenu?: (restoreFocus?: boolean) => void;
  private unsubscribeComposer?: () => void;
  private refreshSection: (state: Snapshot) => void = () => undefined;
  private capturePanel?: CapturePanel;
  private readonly aiPanel: AiPanel;
  private readonly workbenchCards: WorkbenchCards;
  private readonly projectWorkbench: ProjectWorkbench;
  private selectedManuscript?: string;
  private readonly taskDraft: InlineTaskDraft;
  private taskInput?: HTMLInputElement;
  private recentOpenedLimit = 8;
  private scratch = '';
  private scratchRevision = 0;
  private scratchSaving = false;
  private scratchEditor?: HTMLTextAreaElement;
  private scratchComposition?: DraftComposition;
  /** The last writing composition that ended unconfirmed, until a new composition or ordinary input follows it. */
  private cancelledScratchComposition?: DraftComposition;
  private scratchTitleInput?: HTMLInputElement;
  private scratchProjectSelect?: HTMLSelectElement;
  private scratchProjectLabel?: HTMLElement;
  private scratchProjectPath = '';
  private scratchProjectOptions = '';
  private scratchPreparedProject?: string | null;
  private studioHeading?: HTMLElement;
  private studioCaption?: HTMLElement;
  private scratchSaveButton?: HTMLButtonElement;
  private scratchCount?: HTMLElement;
  private scratchTitle = '';
  private habitName = '';
  private habitRevision = 0;
  private habitSaving = false;
  private habitInput?: HTMLInputElement;
  private habitAddButton?: HTMLButtonElement;
  /** The goal being edited, kept here because every refresh redraws the cards. */
  private habitGoal: { id: string; period: HabitPeriod | 'day'; count: string } | null = null;
  private focusPreset?: number;
  private customFocusDuration?: string;
  private clock?: HTMLElement;
  private clockStatus?: HTMLElement;
  private clockProgress?: HTMLProgressElement;

  constructor(leaf: WorkspaceLeaf, host: SidebarHost) {
    super(leaf);
    this.host = host;
    this.taskDraft = new InlineTaskDraft(host);
    this.ui = new SidebarUI(() => this.host.settings.language, () => this.host.settings.showComingSoon);
    this.aiPanel = new AiPanel(host, this);
    this.workbenchCards = new WorkbenchCards(host, this.ui, () => {
      if (this.isMounted && (this.section === 'today' || this.section === 'knowledge')) this.refreshSection(this.host.snapshot());
    }, (tab) => this.showKnowledge(tab), () => this.manuscript(this.host.snapshot())?.path, () => this.showProjectTab('manuscripts'), () => {
      this.showWorkbench('captures');
      this.capturePanel?.focusComposer();
    });
    this.projectWorkbench = new ProjectWorkbench(host, this.ui, () => {
      if (this.isMounted && !this.gate?.locked && this.section === 'projects' && this.projectTab !== 'scratchpad' && this.projectTab !== 'manuscripts') this.refreshSection(this.host.snapshot());
    }, (path, fromArea) => this.showProject(path, fromArea), (path) => {
      this.projectWorkbench.showArea(path);
      this.showProjectTab('areas');
    }, () => this.showProjectTab('scratchpad'));
  }

  /** Opens the AI panel with a new conversation about a note or passage; a locked sidebar only opens. */
  askAi(source: import('./engine/chat').ChatSource): void {
    if (this.gate?.locked) return;
    this.aiPanel.startConversation([source]);
    this.showSection('ai');
  }

  /** Opens a workspace from a command or menu item. */
  showSection(entry: WorkbenchEntry): void {
    if (this.gate?.locked) {
      if (entry === 'captures') this.section = 'captures';
      return;
    }
    const destination = workbenchDestination(entry);
    if (destination.tab === 'projects') {
      if (destination.page) this.showProjectTab(destination.page);
      else this.showProject(null);
    } else if (destination.tab === 'more') this.showMore(destination.page ?? null);
    else {
      this.showWorkbench(destination.tab);
      if (destination.tab === 'today' && destination.focus === 'journal' && this.isMounted) {
        this.pane.querySelector<HTMLButtonElement>('[data-tangrow-action="today-journal-daily"]')?.focus({ preventScroll: true });
      }
    }
  }

  showPendingCaptures(): void {
    this.showSection('captures');
    this.capturePanel?.showPending();
  }

  private showWorkbench(section: WorkbenchTab, changed = false): void {
    if (section === 'knowledge' && !this.host.settings.knowledgeEnabled) section = 'today';
    if (this.isMounted && (changed || this.section !== section)) this.selectSection(section);
    else this.section = section;
  }

  private showProjectTab(tab: ProjectTab): void {
    const changed = this.projectTab !== tab;
    this.projectTab = tab;
    this.showWorkbench('projects', changed);
  }

  private showProject(path: string | null, fromArea?: string): void {
    this.projectWorkbench.showProject(path, fromArea);
    this.showProjectTab('list');
  }

  private showKnowledge(tab: KnowledgeTab): void {
    const changed = this.knowledgeTab !== tab;
    this.knowledgeTab = tab;
    this.showWorkbench('knowledge', changed);
  }

  private showMore(tab: MoreTab | null): void {
    const changed = this.moreTab !== tab;
    this.moreTab = tab;
    this.showWorkbench('more', changed);
  }

  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return 'Tangrow'; }
  getIcon(): string { return 'sprout'; }

  async onOpen(): Promise<void> {
    this.isMounted = true;
    this.gate = new AccessGate(this.host, this.contentEl, locked => this.protectDrafts(locked), () => {
      this.capturePanel?.destroy();
      this.clearStudioControls();
      this.syncStudio();
      this.renderShell();
    });
    this.gate.mount();
    this.unsubscribeAccess = this.host.access.subscribe(event => { if (event === 'change') this.refreshTrialDeadline(); });
    this.syncStudio();
    if (!this.gate.locked) this.renderShell();
    this.unsubscribe = this.host.subscribe(() => { if (!this.gate?.locked) this.refresh(); });
    this.unsubscribeComposer = this.host.subscribeComposer(() => this.syncStudio());
    this.registerInterval(window.setInterval(() => { if (!this.gate?.locked) this.updateClock(); }, 1000));
  }

  // Obsidian calls this when the leaf changes size, including a dragged sidebar divider, which resizes no window.
  onResize(): void { this.capturePanel?.repositionSuggestions(); }

  refreshLanguage(): void {
    if (!this.isMounted) return;
    if (this.gate?.locked) { this.gate.refresh(); return; }
    this.dismissCreateMenu?.(true);
    const active = this.contentEl.ownerDocument.activeElement;
    const inputs = [this.scratchEditor, this.scratchTitleInput, this.habitInput];
    const focusedInput = inputs.findIndex((input) => input === active);
    const selection = focusedInput < 0 ? null : {
      start: inputs[focusedInput]?.selectionStart ?? 0,
      end: inputs[focusedInput]?.selectionEnd ?? 0
    };
    const focusedTab = Array.from(this.navButtons).find(([, control]) => control === active)?.[0];
    const composing = this.scratchComposition?.control.isConnected ?? false;
    const scrollTop = this.contentEl.scrollTop;
    this.preserveFocus(() => {
      this.refreshShellLabels();
      this.refreshNestedLabels();
      if (this.capturePanel) {
        this.capturePanel.refresh();
        this.refresh();
      } else if (this.section === 'projects' && this.projectTab === 'scratchpad') {
        this.refreshStudioLabels();
        this.refresh();
      } else this.selectSection(this.section);
    });
    this.contentEl.scrollTop = scrollTop;
    if (composing) return;
    const replacement = [this.scratchEditor, this.scratchTitleInput, this.habitInput][focusedInput];
    if (selection && replacement?.isConnected) {
      replacement.focus({ preventScroll: true });
      replacement.setSelectionRange(selection.start, selection.end);
    } else if (focusedTab) this.navButtons.get(focusedTab)?.focus({ preventScroll: true });
  }

  private refreshShellLabels(): void {
    const badge = this.contentEl.querySelector<HTMLElement>('.tangrow-local-badge');
    if (badge) {
      badge.textContent = this.ui.t('LOCAL');
      setTooltip(badge, this.ui.t('Your notes and companion data stay in this vault.'));
    }
    this.contentEl.querySelector('.tangrow-nav')?.setAttribute('aria-label', this.ui.t('Companion workspaces'));
    const add = this.contentEl.querySelector<HTMLButtonElement>('.tangrow-header-add');
    if (add) {
      add.setAttribute('aria-label', this.ui.t('New'));
      setTooltip(add, this.ui.t('New'));
    }
    for (const item of SECTIONS) {
      const control = this.navButtons.get(item.id);
      const label = control?.querySelector('.tangrow-nav-label');
      if (label) label.textContent = this.ui.t(item.label);
      if (control) {
        control.setAttribute('aria-label', this.ui.t(item.label));
        setTooltip(control, this.ui.t(item.label));
      }
    }
    this.refreshTrialDeadline();
  }

  private refreshTrialDeadline(): void {
    if (!this.trialDeadline) return;
    const { state, expiresAt } = this.host.access.snapshot();
    this.trialDeadline.hidden = state !== 'trial';
    this.trialDeadline.textContent = state === 'trial' && expiresAt !== null
      ? this.ui.t('Trial ends {date}', { date: new Date(expiresAt).toLocaleString(this.host.settings.language) }) : '';
  }

  private renderShell(): void {
    this.dismissCreateMenu?.();
    this.contentEl.empty();
    this.navButtons.clear();
    this.contentEl.addClass('tangrow-sidebar');
    this.observeStatusBar();
    const header = this.contentEl.createDiv({ cls: 'tangrow-header' });
    const brand = header.createDiv({ cls: 'tangrow-brand' });
    icon(brand, 'sprout');
    brand.createEl('strong', { text: 'Tangrow' });
    const headerTools = header.createDiv({ cls: 'tangrow-header-tools' });
    const badge = headerTools.createSpan({ cls: 'tangrow-local-badge', text: this.ui.t('LOCAL') });
    setTooltip(badge, this.ui.t('Your notes and companion data stay in this vault.'));
    const add = headerTools.createEl('button', {
      cls: 'tangrow-header-add',
      attr: { type: 'button', 'aria-label': this.ui.t('New'), 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': `${this.viewId}-create-menu` }
    });
    icon(add, 'plus').setAttribute('aria-hidden', 'true');
    setTooltip(add, this.ui.t('New'));
    add.addEventListener('click', () => {
      if (this.dismissCreateMenu) this.dismissCreateMenu(true);
      else this.openCreateMenu(add);
    });
    add.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      this.openCreateMenu(add, event.key === 'ArrowUp');
    });
    this.trialDeadline = this.contentEl.createEl('p', { cls: 'tangrow-muted' });
    this.refreshTrialDeadline();
    this.noteLabel = this.contentEl.createDiv({ cls: 'tangrow-context', attr: { 'aria-live': 'polite', hidden: '' } });
    const nav = this.contentEl.createDiv({ cls: 'tangrow-nav', attr: { role: 'tablist', 'aria-label': this.ui.t('Companion workspaces') } });
    for (const item of SECTIONS) {
      const itemButton = nav.createEl('button', {
        cls: 'tangrow-nav-item',
        attr: { type: 'button', role: 'tab', id: `${this.viewId}-tab-${item.id}`, 'aria-controls': `${this.viewId}-pane`, 'aria-selected': 'false', 'aria-label': this.ui.t(item.label) }
      });
      icon(itemButton, item.icon);
      itemButton.createSpan({ cls: 'tangrow-nav-label', text: this.ui.t(item.label) });
      setTooltip(itemButton, this.ui.t(item.label));
      itemButton.addEventListener('click', () => {
        this.showSection(item.id);
      });
      itemButton.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const available = SECTIONS.filter((entry) => !this.navButtons.get(entry.id)?.hidden);
        const index = available.findIndex((entry) => entry.id === item.id);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? available.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + available.length) % available.length;
        const target = available[next];
        if (target) {
          this.showSection(target.id);
          this.navButtons.get(target.id)?.focus({ preventScroll: true });
        }
      });
      this.navButtons.set(item.id, itemButton);
    }
    this.workspacePane = this.contentEl.createDiv({ cls: 'tangrow-workspace-pane', attr: { role: 'tabpanel', id: `${this.viewId}-pane` } });
    this.selectSection(this.section);
  }

  private openCreateMenu(trigger: HTMLButtonElement, selectLast = false): void {
    this.dismissCreateMenu?.();
    const doc = trigger.ownerDocument;
    const win = doc.defaultView ?? window;
    const menu = doc.body.createDiv({
      cls: 'tangrow-create-menu',
      attr: { id: `${this.viewId}-create-menu`, role: 'menu', 'aria-label': this.ui.t('Quick add') }
    });
    // Menu's scope is not public, so keep these shortcuts in our own temporary scope.
    const scope = new Scope();
    const controls: HTMLButtonElement[] = [];
    const choose = (kind: QuickKind) => {
      this.dismissCreateMenu?.(true);
      if (this.host.requireAccess()) this.host.openQuickAdd(kind);
    };
    for (const [index, kind] of quickKinds(this.host.settings.knowledgeEnabled).entries()) {
      const shortcut = `${Platform.isMacOS ? '⌘' : 'Ctrl+'}${index + 1}`;
      const control = menu.createEl('button', {
        cls: 'tangrow-create-menu-item',
        attr: { type: 'button', role: 'menuitem', tabindex: '-1', 'aria-label': this.ui.t(kind.label) }
      });
      icon(control, kind.icon);
      control.createSpan({ cls: 'tangrow-create-menu-label', text: this.ui.t(kind.label) });
      control.createEl('kbd', { cls: 'tangrow-create-menu-shortcut', text: shortcut, attr: { 'aria-hidden': 'true' } });
      control.addEventListener('click', (event) => { event.stopPropagation(); choose(kind.id); });
      controls.push(control);
      scope.register(['Mod'], String(index + 1), (event) => { event.stopPropagation(); choose(kind.id); return false; });
    }
    const focus = (index: number) => controls[(index + controls.length) % controls.length]?.focus({ preventScroll: true });
    for (const [key, step] of [['ArrowDown', 1], ['ArrowUp', -1]] as const) {
      scope.register([], key, () => {
        const index = controls.findIndex((control) => control === doc.activeElement);
        focus(index < 0 ? (step > 0 ? 0 : controls.length - 1) : index + step);
        return false;
      });
    }
    scope.register([], 'Home', () => { focus(0); return false; });
    scope.register([], 'End', () => { focus(controls.length - 1); return false; });
    scope.register([], 'Escape', () => { this.dismissCreateMenu?.(true); return false; });
    for (const modifiers of [[], ['Shift']] as const) {
      scope.register([...modifiers], 'Tab', () => { this.dismissCreateMenu?.(true); });
    }
    const position = () => {
      const anchor = trigger.getBoundingClientRect();
      const bounds = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(anchor.right - bounds.width, win.innerWidth - bounds.width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(anchor.bottom + 4, win.innerHeight - bounds.height - 8))}px`;
    };
    const outsidePointer = (event: PointerEvent) => {
      const path = event.composedPath();
      if (!path.includes(menu) && !path.includes(trigger)) this.dismissCreateMenu?.();
    };
    const outsideFocus = () => {
      if (!menu.contains(doc.activeElement) && doc.activeElement !== trigger) this.dismissCreateMenu?.();
    };
    const blur = () => this.dismissCreateMenu?.();
    this.dismissCreateMenu = (restoreFocus = false) => {
      this.dismissCreateMenu = undefined;
      this.host.app.keymap.popScope(scope);
      doc.removeEventListener('pointerdown', outsidePointer, true);
      doc.removeEventListener('focusin', outsideFocus);
      doc.removeEventListener('scroll', position, true);
      win.removeEventListener('resize', position);
      win.removeEventListener('blur', blur);
      menu.remove();
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
    trigger.setAttribute('aria-expanded', 'true');
    this.host.app.keymap.pushScope(scope);
    doc.addEventListener('pointerdown', outsidePointer, true);
    doc.addEventListener('focusin', outsideFocus);
    doc.addEventListener('scroll', position, true);
    win.addEventListener('resize', position);
    win.addEventListener('blur', blur);
    position();
    focus(selectLast ? controls.length - 1 : 0);
  }

  async onClose(): Promise<void> {
    // The deadline can pass before its timer fires. Lock first so the gate rescues unsaved text, including a writing
    // preedit that closing would otherwise discard, before the controls are torn down.
    if (this.gate && !this.gate.locked && !this.host.access.canUse()) this.host.access.refresh();
    // Settle a composition still in its focus-change grace period while the controls can save it.
    this.scratchComposition?.flush();
    this.unsubscribeAccess?.();
    this.gate?.dispose();
    this.isMounted = false;
    this.stopWatchingWindow?.();
    this.stopWatchingWindow = undefined;
    this.statusBarObserver?.disconnect();
    this.statusBarObserver = undefined;
    this.workbenchCards.pause();
    this.dismissCreateMenu?.();
    this.capturePanel?.destroy();
    this.capturePanel = undefined;
    this.aiPanel.destroy();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeComposer?.();
    this.unsubscribeComposer = undefined;
    this.clearStudioControls();
    this.contentEl.empty();
    this.taskInput = undefined;
    this.navButtons.clear();
  }

  private observeStatusBar(): void {
    // Obsidian moves the same content element between windows without reopening the view.
    this.stopWatchingWindow ??= this.contentEl.onWindowMigrated?.(() => this.observeStatusBar());
    this.statusBarObserver?.disconnect();
    this.statusBarObserver = observeStatusBar(this.contentEl);
  }

  private selectSection(section: WorkbenchTab): void {
    this.dismissCreateMenu?.();
    this.taskInput = undefined;
    this.capturePanel?.destroy();
    this.capturePanel = undefined;
    this.aiPanel.destroy();
    // Settle any just-ended composition while its control is still connected.
    this.clearStudioControls();
    this.section = section;
    for (const [id, item] of this.navButtons) {
      item.classList.toggle('is-active', id === section);
      item.setAttribute('aria-selected', String(id === section));
      item.tabIndex = id === section ? 0 : -1;
    }
    this.workspacePane.setAttribute('aria-labelledby', `${this.viewId}-tab-${section}`);
    this.workspacePane.empty();
    if (section === 'projects') {
      const writing = this.projectTab === 'scratchpad' || this.projectTab === 'manuscripts';
      const active = this.projectTab === 'list' || this.projectTab === 'areas' ? this.projectTab : 'drafts';
      this.renderNestedTabs('Project views', PROJECT_TABS, active, (tab) => this.showProjectTab(tab));
      if (writing) {
        const back = this.workspacePane.createDiv({ cls: 'tangrow-subnav' }).createEl('button', {
          cls: 'tangrow-subnav-item', text: this.ui.t('Back to drafts'), attr: { type: 'button' }
        });
        back.dataset.workbenchLabel = 'Back to drafts';
        back.addEventListener('click', () => {
          this.showProjectTab('drafts');
          this.workspacePane.querySelector<HTMLButtonElement>('.tangrow-subnav button[aria-pressed="true"]')?.focus({ preventScroll: true });
        });
      }
    }
    if (section === 'knowledge') this.renderNestedTabs('Knowledge views', KNOWLEDGE_TABS, this.knowledgeTab, (tab) => this.showKnowledge(tab));
    if (section === 'more' && this.moreTab) this.renderMoreBack(this.moreTab);
    this.pane = this.workspacePane.createDiv({ cls: 'tangrow-pane' });
    this.clock = undefined;
    this.clockStatus = undefined;
    this.clockProgress = undefined;
    this.refreshSection = () => undefined;
    const state = this.host.snapshot(this.leaf);
    switch (section) {
      case 'today': {
        const header = this.pane.createDiv({ cls: 'tangrow-today-header' });
        this.mountCapture(this.pane, 'today');
        const content = this.pane.createDiv({ cls: 'tangrow-today-content' });
        let signature = '';
        let wikiCount = 0;
        let wikiScan = 0;
        this.refreshSection = (snapshot) => {
          const request = ++wikiScan;
          const render = () => {
            const today = new Date();
            const projects = this.host.workbenchProjects();
            const pending = snapshot.captures.filter((capture) => !capture.processed);
            const activity = this.workbenchCards.todayActivity;
            const wiki = this.host.settings.aiEnabled ? { count: wikiCount, ...this.host.wikiStatus() } : null;
            let next = JSON.stringify([snapshot.tasks, pending.length, pending.at(-1)?.created, snapshot.captures.length,
              projects, today.toDateString(), this.taskDraft.saving, this.host.settings.language, this.host.settings.knowledgeEnabled,
              this.host.settings.showComingSoon, activity, this.host.engine.pendingCount(), wiki]);
            ownerBot: next += this.host.assistantEntry?.()?.today?.()?.label ?? '';
            if (next === signature) return;
            signature = next;
            this.preserveFocus(() => this.renderToday(header, content, snapshot, projects, today, wiki));
          };
          render();
          if (!this.host.settings.aiEnabled) return;
          void this.host.wikiPendingCount().then((count) => {
            if (request !== wikiScan || !content.isConnected || wikiCount === count) return;
            wikiCount = count;
            render();
          }).catch((error) => console.error('Tangrow could not count materials for the Wiki', error));
        };
        break;
      }
      case 'captures': this.mountCapture(this.pane); break;
      case 'projects': {
        switch (this.projectTab) {
          case 'list': this.refreshSection = () => this.preserveFocus(() => this.projectWorkbench.render(this.pane)); break;
          case 'areas': this.refreshSection = () => this.preserveFocus(() => this.projectWorkbench.renderAreas(this.pane)); break;
          case 'drafts': {
            const drafts = this.pane.createDiv();
            this.ui.button(this.pane, 'Manuscripts', () => this.showProjectTab('manuscripts'), { icon: 'files', cls: 'tangrow-full-width' });
            this.refreshSection = () => this.preserveFocus(() => this.projectWorkbench.renderDrafts(drafts));
            break;
          }
          case 'scratchpad': this.mountStudio(); break;
          case 'manuscripts': {
            let signature = '';
            let previousPath: string | undefined;
            this.refreshSection = (snapshot) => {
              // The file change and the later metadata update can have the same draft summary.
              const target = this.manuscript(snapshot);
              const relations = target && this.manuscriptRelations(target);
              const next = JSON.stringify([snapshot.drafts, snapshot.active?.path, target?.path, relations]);
              if (next === signature) return;
              signature = next;
              const expanded = target && target.path === previousPath
                ? Array.from(this.pane.querySelectorAll<HTMLDetailsElement>('.tangrow-manuscript-links'), group => group.open)
                : [];
              previousPath = target?.path;
              this.preserveFocus(() => this.renderManuscripts(snapshot, target, relations, expanded));
            };
            break;
          }
        }
        break;
      }
      case 'knowledge': {
        this.refreshSection = () => this.preserveFocus(() => this.workbenchCards.renderKnowledge(this.pane, this.knowledgeTab));
        break;
      }
      case 'more': {
        switch (this.moreTab) {
          case null: {
            let signature = '';
            this.refreshSection = (snapshot) => {
              const next = JSON.stringify([snapshot.supportReady, snapshot.habits.map((habit) => [!habit.goal, habit.completedToday]), this.host.settings.focusMinutes]);
              if (next === signature) return;
              signature = next;
              this.preserveFocus(() => this.renderMoreMenu(snapshot));
            };
            break;
          }
          case 'pins': {
            let signature = '';
            this.refreshSection = (snapshot) => {
              const next = JSON.stringify([snapshot.active?.path, snapshot.activePinned, snapshot.pins, snapshot.recentOpened, this.recentOpenedLimit]);
              if (next === signature) return;
              signature = next;
              this.preserveFocus(() => this.renderPins(snapshot));
            };
            break;
          }
          case 'focus': this.mountFocus(); break;
          case 'habits': this.mountHabits(); break;
          case 'tools': {
            let signature = '';
            this.refreshSection = (snapshot) => {
              const next = JSON.stringify([snapshot.active?.path, snapshot.activePinned, snapshot.widePage, this.host.settings.wideByDefault, snapshot.counts.notes]);
              if (next === signature) return;
              signature = next;
              this.preserveFocus(() => {
                this.pane.empty();
                this.renderCurrentActions(snapshot);
                this.renderWorkspaceActions();
              });
            };
            break;
          }
          case 'databases': {
            let ready: boolean | undefined;
            this.refreshSection = (snapshot) => {
              if (ready === snapshot.supportReady) return;
              ready = snapshot.supportReady;
              this.preserveFocus(() => {
                this.pane.empty();
                this.ui.paragraph(this.pane, 'Views query notes in their current folders.');
                if (!ready) this.ui.button(this.pane, 'Set up Bases', () => this.host.setup(), { icon: 'database' });
                const databases = this.pane.createDiv({ cls: 'tangrow-databases' });
                for (const base of BASES) this.ui.button(databases, base.label, () => this.host.openBase(base.id), { icon: base.icon });
              });
            };
            break;
          }
          case 'assistant': {
            this.aiPanel.mount(this.pane);
            let signature = '';
            this.refreshSection = (snapshot) => {
              // Proposals edited, applied or dismissed elsewhere, and captures that arrive or are filed, change the panel too;
              // so do the connections of the model picker (a tool found or checked, a default or model changed in settings)
              // and the context windows typed there, which the ring reads.
              const captures = snapshot.captures.filter((capture) => !capture.processed && !capture.processing).map((capture) => capture.path);
              const connections = [this.host.chatConnections().map((entry) => [entry.id, entry.state ?? 'ready', !!entry.isDefault, entry.models]), this.host.settings.aiModelWindows];
              const next = JSON.stringify([snapshot.active?.path, this.host.aiReady(), this.host.agentStatus(), this.host.agentBusy(), this.host.agentRun(),
                this.host.engine.revision, this.host.engine.pendingCount(), captures, this.host.engine.usage(), connections]);
              if (signature && next !== signature) this.preserveFocus(() => this.aiPanel.refresh());
              signature = next;
            };
            break;
          }
        }
        break;
      }
    }
    this.refresh(state);
  }

  private renderMoreBack(tab: MoreTab): void {
    const heading = this.workspacePane.createDiv({ cls: 'tangrow-more-heading' });
    const back = this.ui.button(heading, 'Back to More', () => {
      this.showMore(null);
      this.pane.querySelector<HTMLButtonElement>(`[data-tangrow-action="more-${tab}"]`)?.focus({ preventScroll: true });
    }, { icon: 'chevron-left', cls: 'tangrow-text-button' });
    back.dataset.tangrowAction = 'more-back';
    this.ui.sectionHeading(heading, MORE_TABS[tab]);
  }

  private renderMoreMenu(state: Snapshot): void {
    this.pane.empty();
    const menu = this.pane.createDiv({ cls: 'tangrow-more-menu' });
    const group = (label: string) => {
      const section = menu.createEl('section');
      this.ui.sectionHeading(section, label);
      return section;
    };
    const row = (parent: HTMLElement, key: string, label: string, iconName: string, open: () => void | Promise<void>, detail?: string) => {
      const control = this.ui.button(parent, label, open, { icon: iconName, cls: 'tangrow-note-row' });
      control.dataset.tangrowAction = `more-${key}`;
      if (detail) {
        control.createSpan({ cls: 'tangrow-note-folder', text: detail });
        control.setAttribute('aria-label', `${this.ui.t(label)} · ${detail}`);
      }
    };
    const page = (parent: HTMLElement, tab: MoreTab, label: string, iconName: string, detail?: string) => row(parent, tab, label, iconName, () => {
      this.showMore(tab);
      this.workspacePane.querySelector<HTMLButtonElement>('[data-tangrow-action="more-back"]')?.focus({ preventScroll: true });
    }, detail);

    const extras = group('Extras');
    page(extras, 'focus', 'Focus', 'timer', this.ui.t('{count} minutes', { count: this.ui.number(this.host.settings.focusMinutes) }));
    // Today's count covers daily habits; a weekly or longer goal is not due on any one day.
    const daily = state.habits.filter((habit) => !habit.goal);
    const totalHabits = daily.length;
    const done = daily.filter((habit) => habit.completedToday).length;
    page(extras, 'habits', 'Habits', 'repeat', totalHabits ? `${this.ui.number(done)}/${this.ui.number(totalHabits)}` : undefined);
    const browse = group('Browse');
    page(browse, 'pins', 'Pins and recent', 'pin');
    row(browse, 'report', 'Open report', 'chart-no-axes-combined', () => this.host.action('report'));
    row(browse, 'tasks', 'Open tasks', 'list-checks', () => this.host.openTasks());
    page(browse, 'databases', MORE_TABS.databases, 'database', state.supportReady ? undefined : this.ui.t('Not set up'));
    const tools = group('Tools');
    page(tools, 'tools', 'File tools', 'wrench');
    const assistant = this.host.assistantEntry?.();
    if (assistant) row(tools, 'assistant', assistant.label, assistant.icon, () => assistant.open(), assistant.detail);
    else page(tools, 'assistant', MORE_TABS.assistant, 'sparkles');
    row(group('Settings'), 'settings', 'Companion settings', 'settings-2', () => this.host.action('settings'));
  }

  private renderNestedTabs<T extends string>(label: string, tabs: Record<T, string>, active: T, select: (tab: T) => void): void {
    const nav = this.workspacePane.createDiv({ cls: 'tangrow-subnav', attr: { role: 'group', 'aria-label': this.ui.t(label) } });
    nav.dataset.workbenchLabel = label;
    for (const tab of Object.keys(tabs) as T[]) {
      const control = nav.createEl('button', { cls: 'tangrow-subnav-item', text: this.ui.t(tabs[tab]), attr: { type: 'button', 'aria-pressed': String(tab === active) } });
      control.dataset.workbenchLabel = tabs[tab];
      control.addEventListener('click', () => {
        if (tab === active) return;
        select(tab);
        this.workspacePane.querySelector<HTMLButtonElement>('.tangrow-subnav button[aria-pressed="true"]')?.focus({ preventScroll: true });
      });
    }
  }

  private refreshNestedLabels(): void {
    const elements = this.workspacePane.querySelectorAll<HTMLElement>('.tangrow-subnav[data-workbench-label], .tangrow-subnav button[data-workbench-label]');
    for (const element of Array.from(elements)) {
      const key = element.dataset.workbenchLabel;
      if (!key) continue;
      if (element.matches('button')) element.textContent = this.ui.t(key);
      else element.setAttribute('aria-label', this.ui.t(key));
    }
  }

  private refresh(snapshot = this.host.snapshot(this.leaf)): void {
    const enabled = this.host.settings.knowledgeEnabled;
    const knowledgeButton = this.navButtons.get('knowledge');
    if (knowledgeButton) {
      if (knowledgeButton.hidden !== !enabled) this.dismissCreateMenu?.(true);
      knowledgeButton.hidden = !enabled;
      knowledgeButton.parentElement?.classList.toggle('is-knowledge-disabled', !enabled);
    }
    if (!enabled && this.section === 'knowledge') {
      const focusedInWorkbench = this.contentEl.contains(this.contentEl.ownerDocument.activeElement);
      this.selectSection('today');
      if (focusedInWorkbench) this.navButtons.get('today')?.focus({ preventScroll: true });
      return;
    }
    this.noteLabel.empty();
    this.noteLabel.hidden = !snapshot.active;
    if (snapshot.active) {
      icon(this.noteLabel, 'file-text');
      this.noteLabel.createSpan({ text: snapshot.active.name });
      setTooltip(this.noteLabel, snapshot.active.path);
    }
    this.refreshSection(snapshot);
    if (enabled && (this.section === 'today' || this.section === 'knowledge')) this.workbenchCards.refresh(this.section === 'knowledge' && this.knowledgeTab === 'review');
    else this.workbenchCards.pause();
    this.updateClock(snapshot);
  }

  private actionButton(parent: HTMLElement, id: ActionId, label: string, iconName: string, disabled = false, pressed?: boolean): HTMLButtonElement {
    const control = this.ui.button(parent, label, () => this.host.action(id, this.leaf), { icon: iconName, disabled, pressed });
    control.dataset.tangrowAction = id;
    return control;
  }

  private renderToday(
    header: HTMLElement, content: HTMLElement, state: Snapshot, projects: WorkbenchProject[], today: Date,
    wiki: { count: number; running: boolean; tokens: number } | null
  ): void {
    header.empty();
    content.empty();
    const language = this.host.settings.language;
    const hero = header.createDiv({ cls: 'tangrow-today' });
    hero.createDiv({ cls: 'tangrow-today-date', text: today.toLocaleDateString(language, { month: 'long', day: 'numeric' }) });
    hero.createDiv({ cls: 'tangrow-today-weekday', text: today.toLocaleDateString(language, { weekday: 'long' }) });
    const periods = header.createDiv({ cls: 'tangrow-today-periods', attr: { role: 'group', 'aria-label': this.ui.t('Periodic notes') } });
    for (const period of JOURNAL_PERIODS) {
      const open = this.ui.button(periods, JOURNAL_SHORT_LABELS[language][period], () => this.host.openPeriodicNote(period), { level: 'text', title: JOURNAL_LABELS[period] });
      open.dataset.tangrowAction = `today-journal-${period}`;
      open.setAttribute('aria-label', this.ui.t(JOURNAL_LABELS[period]));
    }

    ownerBot: {
      const brief = this.host.assistantEntry?.()?.today?.();
      if (brief) this.ui.userButton(content, brief.label, () => { void brief.open(); }, { level: 'text' });
    }
    const loop = content.createEl('section', { cls: 'tangrow-today-loop' });
    this.ui.sectionHeading(loop, 'Next steps');
    const row = (step: string, title: string, detail: string, open: () => void) => {
      const button = this.ui.userButton(loop, title, open, { cls: 'tangrow-loop-row' });
      const stepLabel = button.createSpan({ cls: 'tangrow-loop-step', text: this.ui.t(step) });
      button.prepend(stepLabel);
      button.createSpan({ cls: 'tangrow-loop-detail', text: detail });
      button.setAttribute('aria-label', `${this.ui.t(step)} · ${title} · ${detail}`);
      button.dataset.tangrowAction = `today-loop-${step}`;
    };
    // A finished draft waits on the user and expires, so it comes before the steps of the loop.
    const proposals = this.host.engine.pendingCount();
    if (proposals) {
      row('Confirm', this.ui.t('Proposals to confirm · {count}', { count: this.ui.number(proposals) }),
        this.ui.t('Check, edit and apply what the organizing tasks suggest.'), () => { void this.host.openEngineReview().catch((error) => new Notice(describeError(this.host.settings.language, error))); });
    }
    const pending = state.captures.filter((capture) => !capture.processed);
    const oldest = pending.at(-1);
    row('Sort', pending.length ? this.ui.t('Captures to process · {count}', { count: this.ui.number(pending.length) })
      : this.ui.t(state.captures.length ? 'All captures processed' : 'Inbox is empty'),
    oldest ? this.ui.t('Oldest capture · {date}', { date: new Date(oldest.created).toLocaleDateString(language, { month: 'short', day: 'numeric' }) })
      : this.ui.t('Write your next capture above.'), () => {
      this.showPendingCaptures();
    });
    if (this.host.settings.knowledgeEnabled) {
      const activity = this.workbenchCards.todayActivity;
      const cardTitle = !activity ? 'Cards' : activity.total ? 'Cards created this week · {count}' : 'No cards yet';
      const cardDetail = !activity ? this.ui.t('Open the Cards view') : activity.total ? activity.unlinked !== null
        ? this.ui.t('Unlinked cards · {count}', { count: this.ui.number(activity.unlinked) }) : this.ui.t('Pending confirmation')
        : this.ui.t(state.captures.length ? 'Distill your first card from a capture.' : 'Start with a capture.');
      row('Distill', this.ui.t(cardTitle, { count: this.ui.number(activity?.newThisWeek ?? 0) }), cardDetail, () => this.showKnowledge('cards'));
      const total = activity?.reviewTotal ?? 0;
      const done = activity?.reviewDone ?? 0;
      const reviewTitle = !activity ? 'Card review' : !total ? 'No review queue yet'
        : done === total ? 'Today’s card review is complete.' : 'Today’s review · {done}/{total}';
      row('Review', this.ui.t(reviewTitle, {
        done: this.ui.number(done), total: this.ui.number(total)
      }), activity?.nextCard ? this.ui.t('Next: {title}', { title: activity.nextCard })
        : this.ui.t(total ? 'A new set will be available tomorrow.' : 'Review starts with cards'), () => this.showKnowledge('review'));
    }
    const activeProjects = projects.filter((project) => project.status !== 'done' && project.status !== 'archived');
    const next = rankWorkbenchProjects(activeProjects, today)[0];
    row('Create', next ? this.ui.t('Move {project} forward', { project: next.project.name }) : this.ui.t('Start your first project'),
      next ? next.nextTask?.title ? this.ui.t('Next: {title}', { title: next.nextTask.title }) : this.ui.t('No open tasks yet')
        : this.ui.t('A project keeps the notes and tasks for an outcome together.'), () => this.showProject(next?.project.path ?? null));
    // The daily review (docs/AI-ENGINE.md 8.1) only shows once AI is connected; it opens the review, never writes.
    if (this.host.aiReady()) {
      row('Close the day', this.ui.t('Start today\'s review'), this.ui.t('AI drafts a review into today\'s journal. Nothing is written until you apply it.'),
        () => { void this.host.runOrganizeTask('daily-review', null).catch((error) => new Notice(describeError(this.host.settings.language, error))); });
    }
    if (wiki && (wiki.count || wiki.running || wiki.tokens)) {
      const title = wiki.running ? this.ui.t('Pause Wiki compilation')
        : wiki.count ? this.ui.t('{count} materials waiting for the Wiki', { count: this.ui.number(wiki.count) })
          : this.ui.t('Compile Wiki');
      const detail = wiki.running
        ? this.ui.t('{count} materials waiting for the Wiki', { count: this.ui.number(wiki.count) })
        : this.ui.t('Wiki usage · {tokens} tokens', { tokens: this.ui.number(wiki.tokens) });
      row('Wiki', title, detail, () => {
        if (wiki.running) this.host.stopWikiCompile();
        else void this.host.runWikiCompile().catch((error) => new Notice(describeError(this.host.settings.language, error)));
      });
    }
    this.renderTaskPreview(content, state, projects, today);
  }

  private isMarkdown(state: Snapshot): boolean {
    return state.active?.path.toLowerCase().endsWith('.md') ?? false;
  }

  private toolGroup(label: string): HTMLElement {
    this.ui.sectionHeading(this.pane, label);
    return this.pane.createDiv({ cls: 'tangrow-tool-list', attr: { role: 'group', 'aria-label': this.ui.t(label) } });
  }

  private renderCurrentActions(state: Snapshot): void {
    const noFile = !state.active;
    const noMarkdown = !this.isMarkdown(state);
    const file = this.toolGroup('Current file');
    if (noFile) this.ui.paragraph(file, 'Open a file to use its tools.');
    this.actionButton(file, 'copy-link', 'Copy file link', 'link', noFile);
    this.actionButton(file, 'copy-path', 'Copy vault path', 'copy', noFile);
    this.actionButton(file, 'file-location', 'Locate this file', 'folder-search', noFile);

    const note = this.toolGroup('Current note');
    this.actionButton(note, 'toggle-pin', state.activePinned ? 'Unpin note' : 'Pin note', 'pin', noMarkdown, state.activePinned);
    this.actionButton(note, 'fold', 'Fold sections', 'fold-vertical', noMarkdown);
    this.actionButton(note, 'unfold', 'Unfold sections', 'unfold-vertical', noMarkdown);
    this.actionButton(note, 'page-width', 'Roomier page', 'move-horizontal', noMarkdown, state.widePage);
    this.actionButton(note, 'cover', 'Set cover', 'image', noMarkdown);
    const titleDate = this.actionButton(note, 'title-date', 'Date note heading', 'calendar-plus', noMarkdown);
    setTooltip(titleDate, this.ui.t("Adds today's date to the first note heading without renaming the file."));
    this.actionButton(note, 'timestamp', 'Insert body timestamp', 'calendar-clock', noMarkdown);
  }

  private renderWorkspaceActions(): void {
    const workspace = this.toolGroup('Workspace');
    this.actionButton(workspace, 'refresh', 'Refresh index', 'refresh-cw');
    this.actionButton(workspace, 'random-note', 'Rediscover a note', 'shuffle', this.host.snapshot().counts.notes === 0);
    this.actionButton(workspace, 'all-width', 'Roomier workspace', 'expand', false, this.host.settings.wideByDefault);
    this.actionButton(workspace, 'file-list', 'File navigation', 'folder-tree');
    this.actionButton(workspace, 'stack-tabs', 'Tab layout', 'panels-top-left');
    this.actionButton(workspace, 'settings', 'Companion settings', 'settings-2');
    this.actionButton(workspace, 'hide-panel', 'Close companion', 'panel-right-close');

    const appearance = this.toolGroup('Appearance');
    this.actionButton(appearance, 'toggle-theme', 'Toggle light / dark', 'sun-moon');
    this.actionButton(appearance, 'appearance', 'Theme & accent settings', 'palette');
  }

  private renderTaskPreview(parent: HTMLElement, state: Snapshot, projects: WorkbenchProject[], today: Date): void {
    const taskSection = parent.createDiv({ cls: 'tangrow-task-preview' });
    const openTasks = state.tasks.filter((entry) => !entry.done);
    const heading = taskSection.createDiv({ cls: 'tangrow-list-heading' });
    heading.createEl('h3', { cls: 'tangrow-section-title', text: this.ui.t('Tasks') });
    const overview = this.ui.userButton(heading, this.ui.t('View all · {count}', { count: this.ui.number(openTasks.length) }), () => this.host.action('task-overview'), { cls: 'tangrow-text-button' });
    overview.dataset.tangrowAction = 'task-overview';
    const form = taskSection.createEl('form', { cls: 'tangrow-task-add' });
    icon(form, 'plus');
    const draft = this.taskDraft;
    const input = this.taskInput = form.createEl('input', { type: 'text', attr: { placeholder: this.ui.t('Add a task and press Enter'), 'aria-label': this.ui.t('New task'), maxlength: '240' } });
    input.value = draft.text;
    input.disabled = draft.saving;
    input.dataset.tangrowAction = 'task-add';
    input.addEventListener('input', () => {
      if (this.taskInput === input && !input.readOnly && !draft.saving) draft.text = input.value;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.taskInput !== input || !draft.text.trim() || draft.saving || input.readOnly) return;
      input.disabled = true;
      void draft.save(text => this.host.addTask(text))
        .catch((error: unknown) => new Notice(describeError(this.host.settings.language, error)))
        .finally(() => {
          if (!this.isMounted || this.gate?.locked || this.section !== 'today') return;
          const active = input.ownerDocument.activeElement;
          const restoreFocus = active === input || active === input.ownerDocument.body;
          this.refreshSection(this.host.snapshot());
          const current = this.pane.querySelector<HTMLInputElement>('.tangrow-task-add input');
          if (!current) return;
          current.disabled = false;
          current.value = draft.text;
          if (restoreFocus) current.focus({ preventScroll: true });
        });
    });
    if (!openTasks.length) {
      this.ui.empty(taskSection, 'A clear task list', 'Open checkboxes from your notes will appear here.', 'list-checks');
      return;
    }
    const list = taskSection.createDiv({ cls: 'tangrow-task-list' });
    for (const { task, display } of sortTaskDisplay(openTasks, today).slice(0, 6)) {
      const label = display.title || this.ui.t('Untitled task');
      const row = list.createDiv({ cls: 'tangrow-task-item' });
      const check = row.createEl('button', { cls: 'tangrow-task-check', attr: { type: 'button' } });
      check.disabled = !!task.labelPending;
      check.dataset.tangrowAction = `task-check-${task.path}:${task.line}`;
      setTooltip(check, this.ui.t(task.labelPending ? 'Open the note to complete this task' : 'Mark done in the note'));
      nameTooltipButton(check, this.ui.t('Complete: {task}', { task: label }));
      check.addEventListener('click', () => {
        if (check.disabled) return;
        check.disabled = true;
        row.addClass('is-completing');
        void this.host.completeTask(task.path, task.line, task.text).catch((error: unknown) => {
          check.disabled = false;
          row.removeClass('is-completing');
          new Notice(describeError(this.host.settings.language, error));
        });
      });
      const open = this.ui.userButton(row, label, () => this.host.openNote(task.path, task.line), { cls: 'tangrow-task-row' });
      open.dataset.tangrowAction = `task-open-${task.path}:${task.line}`;
      setTooltip(open, task.text || task.path);
      renderTaskMetadata(this.ui, open, display, today, this.host.settings.language, { resolveLink: (wiki) => {
        const linkpath = wiki.slice(2, -2).split(/[|#]/, 1)[0]?.trim();
        const target = linkpath && this.host.app.metadataCache.getFirstLinkpathDest(linkpath, task.path);
        const project = target && projects.find((item) => item.notePath === target.path);
        return project ? { text: project.name, iconName: 'folder-kanban' } : undefined;
      } });
    }
  }

  private mountCapture(parent: HTMLElement, surface: 'sidebar' | 'today' = 'sidebar'): void {
    this.capturePanel = new CapturePanel(this.host, surface);
    this.capturePanel.mount(parent);
  }

  private manuscript(state: Snapshot): NoteSummary | undefined {
    return state.drafts.find((draft) => draft.path === this.selectedManuscript);
  }

  private renderManuscripts(state: Snapshot, target: NoteSummary | undefined,
    relations: ReturnType<TangrowSidebar['manuscriptRelations']>, expanded: boolean[]): void {
    this.pane.empty();
    if (state.drafts.length) {
      const label = this.pane.createEl('label', { text: this.ui.t('Writing target'), cls: 'tangrow-workbench-field' });
      const selector = label.createEl('select');
      selector.dataset.tangrowAction = 'writing-target';
      selector.createEl('option', { text: this.ui.t('Choose a manuscript'), value: '' });
      for (const draft of state.drafts) selector.createEl('option', { text: draft.name, value: draft.path, attr: { title: draft.path } });
      selector.value = target?.path ?? '';
      selector.addEventListener('change', () => {
        this.selectedManuscript = selector.value || undefined;
        this.refreshSection(this.host.snapshot(this.leaf));
      });
    }
    if (target) {
      const details = this.pane.createDiv({ cls: 'tangrow-workbench-card' });
      this.ui.sectionHeading(details, 'Continue writing');
      this.ui.userButton(details, target.name, () => this.host.openNote(target.path), { icon: 'file-pen-line', title: target.path, cls: 'tangrow-full-width' });
      this.renderManuscriptRelations(details, relations, expanded);
      if (this.host.settings.knowledgeEnabled && state.active?.path && state.active.path !== target.path && this.isMarkdown(state)) {
        const source = state.active;
        this.ui.button(details, 'Add current note as a manuscript candidate', async () => {
          await this.host.addWritingMaterial(target.path, source.path);
          new Notice(this.ui.t('Added to manuscript candidates.'));
        }, { icon: 'link', cls: 'tangrow-full-width tangrow-text-button' });
      }
    } else if (!state.drafts.length) {
      this.ui.empty(this.pane, 'No manuscripts yet', 'A draft saved from the writing scratchpad appears here.', 'pen-line');
      this.ui.button(this.pane, 'Writing scratchpad', () => this.showProjectTab('scratchpad'), { icon: 'pen-line', cls: 'tangrow-full-width' });
    }
    if (state.drafts.length) this.listHeading(this.pane, 'Drafts to return to', state.counts.drafts, 'drafts');
  }

  private manuscriptRelations(target: NoteSummary) {
    const file = this.host.app.vault.getAbstractFileByPath(target.path);
    if (!(file instanceof TFile)) return;
    const cache = this.host.app.metadataCache.getFileCache(file);
    if (!cache) return null;
    const stage = writingStage({ path: file.path, name: file.basename, created: file.stat.ctime, modified: file.stat.mtime, frontmatter: cache.frontmatter });
    const record = readKnowledgeRecord(this.host.app.metadataCache, file, cache);
    return { stage, materials: record?.materials, body: record?.body };
  }

  private renderManuscriptRelations(parent: HTMLElement, relations: ReturnType<TangrowSidebar['manuscriptRelations']>, expanded: boolean[]): void {
    if (relations === undefined) return;
    if (!relations) {
      this.ui.paragraph(parent, 'Building knowledge links…');
      return;
    }
    const { stage, materials, body } = relations;
    const stageLabel = { outline: 'Outline', drafting: 'Drafting', revising: 'Revising', finished: 'Finished', published: 'Published',
      unset: 'Writing stage not set', unknown: 'Unrecognized writing stage' }[stage];
    this.ui.paragraph(parent, stageLabel);
    if (!materials || !body) return;
    const groups = [['Candidate material', materials], ['Body citations', body]] as const;
    for (const [index, [title, entries]] of groups.entries()) {
      const group = parent.createEl('details', { cls: 'tangrow-manuscript-links' });
      group.open = expanded[index] ?? false;
      group.createEl('summary', { text: `${this.ui.t(title)} · ${this.ui.number(entries.length)}` });
      for (const link of entries) {
        const path = link.path;
        if (!path) {
          group.createEl('p', { text: `${link.raw} · ${this.ui.t('Unavailable')}`, cls: 'tangrow-muted' });
          continue;
        }
        const related = this.host.app.vault.getAbstractFileByPath(path);
        this.ui.userButton(group, related instanceof TFile ? related.basename : path, () => this.host.openNote(path, undefined, link.anchor || undefined),
          { cls: 'tangrow-full-width tangrow-text-button', title: `${path}${link.anchor}` });
      }
    }
  }

  private renderPins(state: Snapshot): void {
    this.pane.empty();
    this.ui.sectionHeading(this.pane, 'Keep it within reach', 'Pin important notes without changing their location.');
    this.ui.button(this.pane, state.activePinned ? 'Unpin current note' : 'Pin current note', () => this.host.action('toggle-pin', this.leaf), {
      icon: state.activePinned ? 'pin-off' : 'pin', cls: 'tangrow-full-width', disabled: !state.active?.path.toLowerCase().endsWith('.md')
    });
    this.listHeading(this.pane, 'Your pinned notes', state.pins.length, 'pins');
    this.noteList(this.pane, state.pins, 'Save your bearings', 'Open a note and pin it to make it easy to find again.', 'pin');
    this.ui.sectionHeading(this.pane, 'Recently opened');
    this.noteList(this.pane, state.recentOpened.slice(0, this.recentOpenedLimit), 'Return to a recent file', 'Files you open will appear here.', 'history');
    if (state.recentOpened.length > this.recentOpenedLimit && this.recentOpenedLimit < 50) this.ui.button(this.pane, 'Show more opened files', () => {
      this.recentOpenedLimit = Math.min(50, this.recentOpenedLimit + 8);
      this.preserveFocus(() => this.renderPins(this.host.snapshot(this.leaf)));
    }, { icon: 'chevrons-down', cls: 'tangrow-full-width' });
  }

  private mountStudio(): void {
    this.syncStudio();
    this.studioHeading = this.pane.createEl('h3', { cls: 'tangrow-section-title', text: this.ui.t('A quiet writing corner') });
    this.studioCaption = this.pane.createEl('p', { cls: 'tangrow-section-caption', text: this.ui.t('Your scratchpad stays here until you turn it into a draft.') });
    const composer = this.pane.createDiv({ cls: 'tangrow-composer' });
    const title = composer.createEl('input', {
      cls: 'tangrow-title-input', type: 'text', attr: { placeholder: this.ui.t('Working title'), 'aria-label': this.ui.t('Draft title') }
    });
    title.value = this.scratchTitle;
    this.scratchTitleInput = title;
    const text = composer.createEl('textarea', {
      cls: 'tangrow-textarea tangrow-writing-area', attr: { placeholder: this.ui.t('Start with a sentence...'), 'aria-label': this.ui.t('Writing scratchpad'), rows: '12' }
    });
    text.value = this.scratch;
    this.scratchEditor = text;
    const project = composer.createEl('label', { cls: 'tangrow-project-type-control' });
    this.scratchProjectLabel = project.createSpan({ text: this.ui.t('Project (optional)') });
    this.scratchProjectSelect = project.createEl('select');
    this.scratchProjectSelect.addEventListener('change', () => {
      this.scratchProjectPath = this.scratchProjectSelect?.value ?? '';
      this.updateStudioControls();
    });
    const footer = composer.createDiv({ cls: 'tangrow-composer-footer' });
    this.scratchCount = footer.createSpan({ cls: 'tangrow-muted' });
    this.scratchSaveButton = this.ui.button(footer, 'Save as draft', async () => {
      if (this.scratchSaving || !this.scratch.trim()) return;
      this.scratchSaving = true;
      this.updateStudioControls();
      try {
        await this.host.submitWritingDraft(this.scratchRevision, { leaf: this.leaf, editor: text }, false, this.scratchProjectSelect?.value || undefined);
        this.scratchProjectPath = '';
      } finally {
        this.scratchSaving = false;
        this.refreshStudioProjects();
        this.updateStudioControls();
      }
    }, { icon: 'file-plus-2', cls: 'mod-cta' });
    for (const [field, control] of [['title', title], ['text', text]] as const) {
      const compositionForControl = () => {
        const composition = this.scratchComposition;
        return composition?.control === control ? composition : undefined;
      };
      const updateField = () => {
        if (!this.host.updateWritingDraft({ [field]: control.value }, this.scratchRevision, this.viewId)) this.syncStudio();
      };
      const suggestRecomposition = () => {
        if (this.isStudioControl(control) && this.host.access.canUse()) new Notice(this.ui.t(recomposeHint));
      };
      control.addEventListener('input', event => {
        if (!this.isStudioControl(control)) return;
        if (compositionForControl()) return;
        if ((event as InputEvent).isComposing && tracksComposition()) return;
        this.cancelledScratchComposition = undefined;
        updateField();
      });
      control.addEventListener('compositionstart', () => {
        // A new composition, even one that starts while the control is read-only, is not the cancelled one ending late.
        this.cancelledScratchComposition = undefined;
        if (!this.isStudioControl(control) || !tracksComposition()) return;
        this.scratchComposition?.flush();
        if (!this.isStudioControl(control)) return;
        if (this.host.beginWritingDraftComposition(this.viewId, this.scratchRevision)) {
          this.scratchComposition?.dispose();
          this.scratchComposition = new DraftComposition(control);
        }
        this.syncStudio();
      });
      control.addEventListener('keydown', event => {
        if (this.isStudioControl(control)) compositionForControl()?.keyDown(event as KeyboardEvent);
      });
      control.addEventListener('compositionend', () => {
        const composition = compositionForControl();
        if (!this.isStudioControl(control)) {
          if (!composition) return;
          // The control stopped being editable mid-composition. Drop the tracking and lease so neither lingers.
          composition.dispose();
          this.scratchComposition = undefined;
          this.host.endWritingDraftComposition(this.viewId);
          return;
        }
        if (!composition && tracksComposition()) {
          const cancelled = this.cancelledScratchComposition;
          if (cancelled?.control === control) {
            // Drop the cancelled text before an access check could lock the view and rescue it.
            const draft = this.host.loadWritingDraft();
            cancelled.revertLateEnd(field === 'text' ? draft.text : draft.title);
            this.syncStudio();
          }
          return;
        }
        if (!this.host.access.canUse()) {
          this.host.access.refresh();
          return;
        }
        if (!composition) {
          // Android keyboards can deliver the final replacement without another input event.
          updateField();
          return;
        }
        composition.settle(confirmed => {
          // Closing, a lock or a new composition took over in the meantime and already released the lease.
          if (this.scratchComposition !== composition) return;
          if (!this.host.access.canUse()) {
            this.host.access.refresh();
            return;
          }
          composition.dispose();
          this.scratchComposition = undefined;
          if (this.isStudioControl(control)) {
            if (confirmed) this.host.updateWritingDraft({ [field]: control.value }, this.scratchRevision, this.viewId);
            else { composition.restore(suggestRecomposition); this.cancelledScratchComposition = composition; }
          }
          this.host.endWritingDraftComposition(this.viewId);
          this.syncStudio();
        });
      });
    }
    this.refreshStudioProjects();
    this.syncStudio();
    const history = this.pane.createDiv();
    this.refreshSection = (state) => {
      this.refreshStudioProjects();
      this.updateStudioControls();
      history.empty();
      this.listHeading(history, 'Drafts to return to', state.counts.drafts, 'drafts');
      this.noteList(history, state.drafts.slice(0, 12), 'Give an idea a little room', 'Drafts you save from the studio will appear here.', 'pen-line');
    };
  }

  private clearStudioControls(): void {
    this.scratchComposition?.flush();
    if (this.host.loadWritingDraft().editingView === this.viewId) {
      const control = this.scratchComposition?.control;
      if (control && control === this.scratchEditor) {
        this.host.updateWritingDraft({ title: this.scratchTitleInput?.value ?? this.scratchTitle }, this.scratchRevision, this.viewId);
      } else if (control && control === this.scratchTitleInput) {
        this.host.updateWritingDraft({ text: this.scratchEditor?.value ?? this.scratch }, this.scratchRevision, this.viewId);
      }
      this.host.endWritingDraftComposition(this.viewId);
    }
    this.scratchEditor = undefined;
    this.scratchComposition?.dispose();
    this.scratchComposition = undefined;
    this.cancelledScratchComposition = undefined;
    this.scratchTitleInput = undefined;
    this.scratchProjectSelect = undefined;
    this.scratchProjectLabel = undefined;
    this.scratchProjectOptions = '';
    this.scratchSaveButton = undefined;
    this.scratchCount = undefined;
    this.studioHeading = undefined;
    this.studioCaption = undefined;
  }

  private protectDrafts(locked: boolean): void {
    this.dismissCreateMenu?.();
    if (locked) this.workbenchCards.pause();
    this.capturePanel?.protectDraft(locked);
    if (this.taskInput?.isConnected && !this.taskInput.readOnly && !this.taskDraft.saving) this.taskDraft.text = this.taskInput.value;
    if (locked) {
      if (this.taskInput) this.taskInput.readOnly = true;
      this.taskDraft.protect();
    }
    this.projectWorkbench.protectTaskDrafts(locked);
    const editor = this.scratchEditor;
    const title = this.scratchTitleInput;
    if (!editor || !title) return;
    if (!editor.readOnly || this.host.loadWritingDraft().editingView === this.viewId) {
      this.scratchComposition?.restoreIfEscaped();
      this.host.updateWritingDraft({ text: editor.value, title: title.value }, this.scratchRevision, this.viewId);
      this.scratchComposition?.dispose();
      this.scratchComposition = undefined;
      this.host.endWritingDraftComposition(this.viewId);
    }
    if (locked) editor.readOnly = title.readOnly = true;
  }

  flushWritingDraft(): void { this.clearStudioControls(); }

  private refreshStudioLabels(): void {
    if (this.studioHeading) this.studioHeading.textContent = this.ui.t('A quiet writing corner');
    if (this.studioCaption) this.studioCaption.textContent = this.ui.t('Your scratchpad stays here until you turn it into a draft.');
    if (this.scratchTitleInput) {
      this.scratchTitleInput.placeholder = this.ui.t('Working title');
      this.scratchTitleInput.setAttribute('aria-label', this.ui.t('Draft title'));
    }
    if (this.scratchEditor) {
      this.scratchEditor.placeholder = this.ui.t('Start with a sentence...');
      this.scratchEditor.setAttribute('aria-label', this.ui.t('Writing scratchpad'));
    }
    this.refreshStudioProjects();
    this.updateStudioControls();
  }

  private isStudioControl(control: HTMLInputElement | HTMLTextAreaElement): boolean {
    return !this.gate?.locked && this.isMounted && control.isConnected && !control.readOnly &&
      (control === this.scratchEditor || control === this.scratchTitleInput);
  }

  private syncStudio(): void {
    const draft = this.host.loadWritingDraft();
    this.scratch = draft.text;
    this.scratchTitle = draft.title;
    this.scratchRevision = draft.revision;
    const readOnly = !!this.gate?.locked || draft.editingView !== undefined && draft.editingView !== this.viewId;
    for (const [control, value] of [[this.scratchEditor, draft.text], [this.scratchTitleInput, draft.title]] as const) {
      if (!control?.isConnected) continue;
      control.readOnly = readOnly;
      // IME can update the control before its input event reaches the shared draft.
      if (draft.editingView === this.viewId || control.value === value) continue;
      const focused = control.ownerDocument.activeElement === control;
      const start = control.selectionStart ?? 0;
      const end = control.selectionEnd ?? start;
      const direction = control.selectionDirection ?? undefined;
      const scrollTop = control.scrollTop;
      control.value = value;
      if (focused) control.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length), direction);
      control.scrollTop = scrollTop;
    }
    this.updateStudioControls();
  }

  private mountFocus(): void {
    this.ui.sectionHeading(this.pane, 'One thing at a time', 'Choose a session length. Completed sessions become local records.');
    const session = this.pane.createDiv();
    let signature: string | null = null;
    this.refreshSection = (state) => {
      const next = JSON.stringify([state.focus?.id, state.focus?.endsAt, state.focus?.remainingMs, state.counts.focusMinutes, this.host.settings.focusMinutes]);
      if (next === signature) return;
      signature = next;
      const restoreCustomFocus = session.ownerDocument.activeElement?.id === `${this.viewId}-focus-minutes`;
      session.empty();
      const card = session.createDiv({ cls: 'tangrow-focus-card' });
      card.createSpan({ cls: 'tangrow-eyebrow', text: this.ui.t(state.focus ? 'CURRENT SESSION' : 'A FRESH START') });
      this.clock = card.createDiv({ cls: 'tangrow-clock', attr: { role: 'timer', 'aria-label': this.ui.t('Focus time remaining') } });
      this.clockStatus = card.createDiv({ cls: 'tangrow-muted' });
      this.clockProgress = card.createEl('progress', { cls: 'tangrow-focus-progress', attr: { max: '1', value: '0', 'aria-label': this.ui.t('Focus session progress') } });
      if (state.focus?.filePath) {
        const path = state.focus.filePath;
        this.ui.userButton(card, path.split('/').pop()?.replace(/\.md$/, '') ?? path, () => this.host.openNote(path), { icon: 'file-text', cls: 'tangrow-focus-note' });
      }
      const controls = session.createDiv({ cls: 'tangrow-focus-controls' });
      if (!state.focus) {
        this.mountFocusDurations(controls, restoreCustomFocus);
      } else {
        const actions = controls.createDiv({ cls: 'tangrow-focus-active-actions' });
        this.ui.button(actions, 'Finish & record', () => this.host.finishFocus(), { icon: 'check', cls: 'mod-cta' });
        if (state.focus.endsAt === null) this.ui.button(actions, 'Resume', () => this.host.resumeFocus(), { icon: 'play' });
        else this.ui.button(actions, 'Pause', () => this.host.pauseFocus(), { icon: 'pause' });
        this.ui.button(actions, 'Discard session', () => this.host.cancelFocus(), { icon: 'x', cls: 'tangrow-text-button' });
      }
      const total = session.createDiv({ cls: 'tangrow-focus-total' });
      icon(total, 'timer');
      total.createSpan({ text: this.ui.t('{count} minutes recorded', { count: this.ui.number(state.counts.focusMinutes) }) });
      this.ui.button(session, 'Browse focus history', () => this.host.openBase('focus'), { icon: 'table', cls: 'tangrow-full-width' });
      this.ui.paragraph(session, 'The timer can recover after restart. Only time spent running counts toward a record.');
      this.updateClock(state);
    };
  }

  private mountFocusDurations(controls: HTMLElement, restoreFocus: boolean): void {
    const options = controls.createDiv({ cls: 'tangrow-minute-presets', attr: { role: 'group', 'aria-label': this.ui.t('Session length') } });
    const defaultMinutes = this.host.settings.focusMinutes;
    const minutes = [...new Set([15, 25, 45, defaultMinutes])].sort((left, right) => left - right);
    const presets = new Map<number, HTMLButtonElement>();
    for (const value of minutes) {
      const count = this.ui.number(value);
      const button = this.ui.userButton(options, this.ui.t('{count}m', { count }), () => {
        this.focusPreset = value === defaultMinutes ? undefined : value;
        this.customFocusDuration = undefined;
        renderCustom(false);
        sync();
      }, { cls: 'tangrow-preset' });
      button.setAttribute('aria-label', this.ui.t(value === defaultMinutes ? 'Default duration: {count} minutes' : '{count} minutes', { count }));
      presets.set(value, button);
    }
    const custom = options.createDiv({ cls: 'tangrow-focus-custom' });
    const errorId = `${this.viewId}-focus-duration-error`;
    const error = controls.createEl('p', { cls: 'tangrow-input-error', attr: { id: errorId, role: 'status' } });
    const start = this.ui.button(controls, 'Begin focus', () => {
      const duration = this.focusDuration();
      if (duration !== null) return this.host.startFocus(duration, this.leaf);
    }, { icon: 'play', cls: 'mod-cta tangrow-full-width' });
    const startLabel = start.lastElementChild;
    let input: HTMLInputElement | undefined;

    const sync = (): void => {
      const duration = this.focusDuration();
      for (const [value, button] of presets) button.setAttribute('aria-pressed', String(this.customFocusDuration === undefined && duration === value));
      const label = duration === null ? this.ui.t('Begin focus') : this.ui.t('Start {count} min', { count: this.ui.number(duration) });
      start.setAttribute('aria-label', label);
      if (startLabel) startLabel.textContent = label;
      start.disabled = duration === null;
      input?.setAttribute('aria-invalid', String(duration === null));
      error.textContent = duration === null ? this.ui.t('Focus duration must be a whole number between 1 and 240 minutes.') : '';
      this.updateClock();
    };
    const renderCustom = (focus: boolean): void => {
      custom.empty();
      input = undefined;
      if (this.customFocusDuration === undefined) {
        const button = this.ui.button(custom, 'Custom', () => {
          this.customFocusDuration = String(this.focusDuration() ?? defaultMinutes);
          renderCustom(true);
          sync();
        }, { cls: 'tangrow-preset' });
        if (focus) button.focus({ preventScroll: true });
        return;
      }
      const field = input = custom.createEl('input', { type: 'number', attr: {
        id: `${this.viewId}-focus-minutes`, min: '1', max: '240', step: '1', inputmode: 'numeric',
        'aria-label': this.ui.t('Custom minutes'), 'aria-describedby': errorId
      } });
      field.value = this.customFocusDuration;
      field.addEventListener('input', () => { this.customFocusDuration = field.value; sync(); });
      field.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Enter') { event.preventDefault(); start.click(); }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.customFocusDuration = undefined;
          renderCustom(true);
          sync();
        }
      });
      if (focus) field.focus({ preventScroll: true });
    };
    renderCustom(restoreFocus);
    sync();
  }

  private focusDuration(): number | null {
    if (this.customFocusDuration === undefined) return this.focusPreset ?? this.host.settings.focusMinutes;
    const minutes = Number(this.customFocusDuration);
    return Number.isInteger(minutes) && minutes >= 1 && minutes <= 240 ? minutes : null;
  }

  private updateClock(state = this.host.snapshot()): void {
    if (!this.clock) return;
    const duration = this.focusDuration();
    const remaining = state.focus ? state.focusRemainingMs : (duration ?? 0) * 60_000;
    const seconds = Math.max(0, Math.ceil(remaining / 1000));
    this.clock.textContent = !state.focus && duration === null
      ? '--:--' : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
    if (this.clockStatus) this.clockStatus.textContent = this.ui.t(!state.focus ? 'Ready when you are' : state.focus.endsAt === null ? 'Paused · take your time' : 'Focusing · keep going');
    if (this.clockProgress) this.clockProgress.value = state.focus ? Math.min(1, Math.max(0, 1 - remaining / state.focus.durationMs)) : 0;
  }

  private mountHabits(): void {
    this.ui.sectionHeading(this.pane, 'Small things, repeated', 'One check-in per habit per day. The last two weeks tell the story.');
    const form = this.pane.createEl('form', { cls: 'tangrow-habit-form' });
    const input = form.createEl('input', { type: 'text', attr: { placeholder: this.ui.t('Name a small habit'), 'aria-label': this.ui.t('New habit'), maxlength: '80' } });
    input.value = this.habitName;
    this.habitInput = input;
    this.habitAddButton = this.ui.button(form, 'Add habit', async () => {
      if (this.habitSaving) return;
      const name = this.habitName.trim();
      if (!name) return;
      const revision = this.habitRevision;
      this.habitSaving = true;
      this.updateHabitControls();
      try {
        await this.host.addHabit(name);
        if (this.isMounted && this.habitRevision === revision) {
          this.habitName = '';
          this.habitRevision++;
          if (this.habitInput?.isConnected) this.habitInput.value = '';
        }
        if (input.isConnected) input.focus();
      } finally {
        this.habitSaving = false;
        this.updateHabitControls();
      }
    }, { icon: 'plus' });
    input.addEventListener('input', () => { this.habitName = input.value; this.habitRevision++; this.updateHabitControls(); });
    form.addEventListener('submit', (event) => { event.preventDefault(); this.habitAddButton?.click(); });
    this.updateHabitControls();
    const list = this.pane.createDiv({ cls: 'tangrow-habit-list' });
    this.refreshSection = (state) => this.preserveFocus(() => {
      list.empty();
      if (!state.habits.length) this.ui.empty(list, 'Start with something small', 'Try reading a page, taking a walk, or writing one paragraph.', 'calendar-check');
      for (const habit of state.habits) {
        const card = list.createDiv({ cls: 'tangrow-habit-card' });
        const heading = card.createDiv({ cls: 'tangrow-habit-heading' });
        const copy = heading.createDiv();
        copy.createEl('strong', { text: habit.name });
        copy.createDiv({ cls: 'tangrow-muted', text: this.habitStatus(habit) });
        const check = this.ui.button(heading, habit.completedToday ? 'Done today' : 'Check in', () => this.host.checkHabit(habit.id), {
          icon: habit.completedToday ? 'circle-check' : 'circle', disabled: habit.completedToday,
          cls: habit.completedToday ? 'tangrow-checked' : ''
        });
        check.dataset.tangrowAction = `habit-check-${habit.id}`;
        const days = card.createDiv({ cls: 'tangrow-habit-days', attr: { role: 'img', 'aria-label': this.ui.t('{name}: {count} check-ins in the last {days} days', { name: habit.name, count: this.ui.number(habit.days.filter(Boolean).length), days: this.ui.number(habit.days.length) }) } });
        for (const [index, completed] of habit.days.entries()) {
          const date = new Date();
          date.setDate(date.getDate() - (habit.days.length - index - 1));
          const day = days.createSpan({ cls: `tangrow-habit-day${completed ? ' is-complete' : ''}` });
          setTooltip(day, this.ui.t('{date}: {status}', { date: date.toLocaleDateString(this.host.settings.language), status: this.ui.t(completed ? 'checked in' : 'no check-in') }));
        }
        if (this.habitGoal?.id === habit.id) this.renderHabitGoal(card, habit);
        const footer = card.createDiv({ cls: 'tangrow-habit-footer' });
        footer.createSpan({ cls: 'tangrow-muted', text: this.ui.t('14 days · oldest to newest') });
        const actions = footer.createDiv({ cls: 'tangrow-habit-actions' });
        const edit = this.ui.button(actions, 'Goal', () => {
          this.habitGoal = this.habitGoal?.id === habit.id ? null : { id: habit.id, period: habit.goal?.period ?? 'day', count: String(habit.goal?.count ?? 3) };
          this.refreshSection?.(this.host.snapshot());
        }, { icon: 'target', cls: 'tangrow-text-button', title: 'Choose daily check-ins or a weekly, monthly or yearly count.' });
        edit.dataset.tangrowAction = `habit-goal-${habit.id}`;
        edit.setAttribute('aria-expanded', String(this.habitGoal?.id === habit.id));
        this.ui.button(actions, 'Archive', () => this.host.archiveHabit(habit.id), { icon: 'archive', cls: 'tangrow-text-button', title: 'Hide this habit. Existing check-in records are retained.' });
      }
      this.ui.button(list, 'Browse habit history', () => this.host.openBase('habits'), { icon: 'table', cls: 'tangrow-full-width' });
    });
  }

  private habitStatus(habit: HabitSummary): string {
    const count = { count: this.ui.number(habit.streak) };
    if (!habit.goal || !habit.progress) return this.ui.t(habit.streak === 1 ? '{count} day in a row' : '{count} days in a row', count);
    const { done, target } = habit.progress;
    const text = this.ui.t(PERIOD_PROGRESS[habit.goal.period], { done: this.ui.number(done), target: this.ui.number(target) });
    return habit.streak ? `${text} · ${this.ui.t(PERIOD_STREAK[habit.goal.period][habit.streak === 1 ? 0 : 1], count)}` : text;
  }

  private renderHabitGoal(card: HTMLElement, habit: HabitSummary): void {
    const draft = this.habitGoal!;
    const form = card.createEl('form', { cls: 'tangrow-habit-goal' });
    const period = form.createEl('select', { cls: 'dropdown', attr: { 'aria-label': this.ui.t('Goal for {name}', { name: habit.name }) } });
    for (const [value, label] of [['day', 'Every day'], ['week', 'Each week'], ['month', 'Each month'], ['year', 'Each year']] as const) {
      period.createEl('option', { value, text: this.ui.t(label) });
    }
    period.value = draft.period;
    period.dataset.tangrowAction = `habit-period-${habit.id}`;
    const count = form.createEl('input', { type: 'number', attr: { min: '1', step: '1', 'aria-label': this.ui.t('Check-ins in each period') } });
    count.value = draft.count;
    count.dataset.tangrowAction = `habit-count-${habit.id}`;
    const unit = form.createSpan({ cls: 'tangrow-muted', text: this.ui.t('times') });
    const sync = (): void => {
      count.hidden = unit.hidden = draft.period === 'day';
      if (draft.period !== 'day') count.max = String(HABIT_GOAL_MAX[draft.period]);
    };
    sync();
    period.addEventListener('change', () => { draft.period = period.value as typeof draft.period; sync(); });
    count.addEventListener('input', () => { draft.count = count.value; });
    const save = this.ui.button(form, 'Save goal', async () => {
      await this.host.setHabitGoal(habit.id, draft.period === 'day' ? null : { period: draft.period, count: Number(draft.count) });
      if (this.habitGoal === draft) this.habitGoal = null;
      if (this.isMounted) this.refreshSection?.(this.host.snapshot());
    });
    form.addEventListener('submit', (event) => { event.preventDefault(); save.click(); });
  }

  private preserveFocus(render: () => void): void {
    const active = this.contentEl.ownerDocument.activeElement as HTMLElement | null;
    const hadFocus = active !== null && this.pane.contains(active);
    const action = active?.dataset.tangrowAction;
    const label = active?.getAttribute('aria-label');
    const selector = 'button, select, input[data-tangrow-action]';
    const previousButtons = Array.from(this.pane.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(selector));
    const previousIndex = previousButtons.findIndex((entry) => entry === active);
    const activeSearch = active?.tagName === 'INPUT' && (active as HTMLInputElement).type === 'search' ? active as HTMLInputElement : null;
    const selection = activeSearch && [activeSearch.selectionStart, activeSearch.selectionEnd] as const;
    render();
    if (!hadFocus) return;
    const buttons = Array.from(this.pane.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>(selector));
    const replacement = buttons.find((entry) => action ? entry.dataset.tangrowAction === action : label && entry.getAttribute('aria-label') === label)
      ?? buttons[Math.min(previousIndex, buttons.length - 1)];
    if (replacement && !replacement.disabled) {
      replacement.focus({ preventScroll: true });
      if (selection && replacement.tagName === 'INPUT' && (replacement as HTMLInputElement).type === 'search') {
        (replacement as HTMLInputElement).setSelectionRange(selection[0], selection[1]);
      }
    }
  }

  private updateStudioControls(): void {
    const draft = this.host.loadWritingDraft();
    const disabled = !!this.gate?.locked || this.scratchSaving || draft.editingView !== undefined;
    if (this.scratchProjectSelect) {
      if (draft.preparedProjectPath !== this.scratchPreparedProject) this.refreshStudioProjects();
      this.scratchProjectSelect.disabled = disabled || draft.preparedProjectPath !== undefined;
    }
    if (this.scratchSaveButton) {
      this.scratchSaveButton.disabled = disabled || !this.scratch.trim();
      const label = this.ui.t(this.scratchProjectSelect?.value ? 'Save as manuscript' : 'Save as draft');
      this.scratchSaveButton.setAttribute('aria-label', label);
      const text = this.scratchSaveButton.querySelector('span:not(.tangrow-icon)');
      if (text) text.textContent = label;
    }
    if (this.scratchCount) this.scratchCount.textContent = this.ui.t('{count} words · saved locally', { count: this.ui.number(wordCount(this.scratch, this.host.settings.language)) });
  }

  private refreshStudioProjects(): void {
    const select = this.scratchProjectSelect;
    if (!select) return;
    if (this.scratchProjectLabel) this.scratchProjectLabel.textContent = this.ui.t('Project (optional)');
    const prepared = this.host.loadWritingDraft().preparedProjectPath;
    this.scratchPreparedProject = prepared;
    const choices = this.host.workbenchProjects().filter((project) => project.notePath && project.status !== 'archived');
    const options = [{ path: '', name: this.ui.t('None, keep as a draft') }, ...choices];
    if (prepared && !choices.some((project) => project.path === prepared)) options.push({ path: prepared, name: prepared });
    const signature = JSON.stringify(options.map(({ path, name }) => [path, name]));
    if (signature !== this.scratchProjectOptions) {
      this.scratchProjectOptions = signature;
      select.empty();
      for (const { path, name } of options) select.createEl('option', { text: name, attr: { value: path } });
    }
    select.value = (prepared === undefined ? this.scratchProjectPath : prepared) ?? '';
    if (select.value === '') this.scratchProjectPath = '';
  }

  private updateHabitControls(): void {
    if (this.habitAddButton) this.habitAddButton.disabled = this.habitSaving || !this.habitName.trim();
  }

  private listHeading(parent: HTMLElement, title: string, count: number, base: BaseId): void {
    const heading = parent.createDiv({ cls: 'tangrow-list-heading' });
    heading.createEl('h3', { cls: 'tangrow-section-title', text: this.ui.t(title) });
    this.ui.userButton(heading, this.ui.t('View all · {count}', { count: this.ui.number(count) }), () => this.host.openBase(base), { cls: 'tangrow-text-button' });
  }

  private noteList(parent: HTMLElement, notes: NoteSummary[], emptyTitle: string, emptyDetail: string, iconName: string): void {
    if (!notes.length) { this.ui.empty(parent, emptyTitle, emptyDetail, iconName); return; }
    const list = parent.createDiv({ cls: 'tangrow-note-list' });
    for (const note of notes) {
      const row = this.ui.userButton(list, note.name, () => this.host.openNote(note.path), { icon: iconName, cls: 'tangrow-note-row' });
      row.createSpan({ cls: 'tangrow-note-folder', text: note.folder || '/' });
      setTooltip(row, note.path);
    }
  }

}
