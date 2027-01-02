import { Menu, Notice, Scope, type ItemView, type KeymapEventHandler } from 'obsidian';
import { CLAUDIAN_ID, WORKFLOWS, type Workflow } from './claudian';
import { READ_ONLY_TASKS, remainingWorkflows } from './engine/actions';
import { describeError } from './i18n';
import type { CaptureSummary, SidebarHost } from './types';
import type { NoteFocus } from './main';
import { SidebarUI, icon } from './ui';
import { CHANGE_KIND_LABELS, TASK_LABELS, linkageNotes } from './engine/review-view';
import { initialSelection, reviewItems, selectionScale, toggleSelection, type ReviewItem } from './engine/review-model';
import type { StoredProposal } from './engine/runs';
import { REPORT_SECTION_LABELS, reportMarkdown, type RunReport } from './engine/run-report';
import type { ChatTurn } from './chat-conversation';
import { chatSourceLabels, matchesSearch, noteName as sessionNoteName, orderSessions, type ChatSession, type RunSpec } from './chat-sessions';
import type { ChatAnchor } from './chat-store';
import { changeDetail, proposedText, type ChatRun, type RunChangeLine, type RunChangeSet, type RunResult } from './chat-runs';
import { commandAction, filterCommands, findCommand, suggestCommand, suggestedActions, TEXT_TASKS, type PanelCommand } from './ai-commands';
import { renderChatTurn, renderSafeReply, turnElapsed } from './ai-chat-view';
import { estimateTokens } from './engine/context';
import { ModelBar } from './ai-model-bar';
import { CHAT_TOO_LONG, type ChatSource, type Evidence } from './engine/chat';
import { answerHint, distillAddedScope, distillScope, wikiAddedScope, wikiScope, type AnswerAction, type DistillSource, type NotMaterial, type ScopeItem } from './chat-organize';
import { PickModal, ScopeConsentModal } from './ai-organize-modals';
import { MAX_WIKI_MATERIALS } from './engine/tasks/wiki-compile';

/** Why an answer's evidence note was not compiled, as the run block names it. */
const NOT_MATERIAL_LABELS: Record<NotMaterial, string> = {
  wiki: 'Wiki page', hub: 'hub', card: 'card', excluded: 'excluded from AI', missing: 'no longer exists', other: 'not Wiki material'
};

type ComposerMenu = { kind: 'command'; items: PanelCommand[]; index: number }
  /** What a `/` task works on, when nothing fitting is open (docs/AI-WORKSPACE.md 3.5). */
  | { kind: 'target'; items: Array<{ path: string; name: string }>; index: number; start: number }
  /** Notes to add as conversation sources. */
  | { kind: 'source'; items: Array<{ path: string; name: string }>; index: number; start: number };

/** The feed in order: the conversation's turns and its organizing runs (docs/AI-WORKSPACE.md 3.6). */
type FeedEntry = { kind: 'run'; run: ChatRun; at: number } | { kind: 'turn'; turn: ChatTurn; at: number };

/** What a `/` task works on: a note (maybe a passage of it), a capture, a project note, or nothing in particular. */
interface RunTarget {
  path: string | null;
  name: string;
  focus?: { focus?: string; section?: string };
  anchor?: ChatAnchor | null;
}

/** The command in the composer: unknown (with the likely one), or a task with its object, or what it still needs. */
type CommandState =
  | { kind: 'unknown'; name: string; suggestion?: PanelCommand }
  | { kind: 'command'; command: PanelCommand; text: string; target: RunTarget | null; capture: boolean; missing?: 'note' | 'card' | 'project'; problem?: string };

const ANCHOR_ICONS: Record<string, string> = { note: 'file-text', selection: 'text-select', topic: 'book-open', card: 'sticky-note' };
/** Tasks that work on a period: what their run block names as the object. */
const PERIOD_NAMES: Record<string, string> = { 'daily-review': 'Today', 'weekly-review': 'This week', 'monthly-review': 'This month' };
const PICK_LABELS = { note: 'Pick a note', card: 'Pick a card', project: 'Pick a project' } as const;
const MISSING_ERRORS = { note: 'Pick a note to work on first.', card: 'Pick a card to work on first.', project: 'Pick a project to work on first.' } as const;

function noteName(path: string): string { return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/u, ''); }
function seconds(ms: number): string { return `${Math.max(0, Math.round(ms / 1000))}s`; }

/** Time spent generating up to `at`: earlier requests plus the current one, never the time a dialog waited for the user. */
function generationTime(run: { spent?: number; generating?: number }, at: number): number {
  return (run.spent ?? 0) + (run.generating !== undefined ? at - run.generating : 0);
}
function compactTokens(value: number): string { return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value); }
/** The start of a text saved as a capture, as the run block names it before the capture exists. */
function preview(text: string): string {
  const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
  return chars.length > 20 ? `${chars.slice(0, 20).join('')}…` : chars.join('');
}

/** "just now", "5 min ago", "3 h ago", "yesterday", or the date. */
export function activityTime(at: number, now: number, t: (source: string, values?: Record<string, string | number>) => string, language: string): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return t('just now');
  if (minutes < 60) return t('{count} min ago', { count: minutes });
  const then = new Date(at);
  const today = new Date(now);
  const day = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(today) - day(then)) / 86_400_000);
  if (days === 0) return t('{count} h ago', { count: Math.floor(minutes / 60) });
  if (days === 1) return t('yesterday');
  return then.toLocaleDateString(language, then.getFullYear() === today.getFullYear() ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

interface ClearMain {
  title: string;
  failure: string;
  partial: string;
  check(remove: boolean): Promise<boolean>;
}

export interface ConversationActions {
  hasMain?(): boolean;
  reviewMain?(): ClearMain | undefined;
  sessions(parent: HTMLElement): void;
  warning(): string;
  lookup?(parent: HTMLElement, open: () => {
    id: string; title: string; selected: string[]; draft: string; anchor?: string; sent(question: string): void;
  }): void;
}

/**
 * The AI panel (docs/AI-WORKSPACE.md 3): one area, the conversation. Questions and organizing runs started here are
 * blocks of the open conversation, kept with it; every organizing task is in the composer's `/` menu, and an empty
 * conversation suggests at most three that fit what is open. Runs use the organizing engine; nothing is written
 * until the user applies. Claudian workflows, their replies, skills and the agent guide sit under "More".
 */
export class AiPanel {
  private readonly ui: SidebarUI;
  private root?: HTMLElement;
  private top?: HTMLElement;
  private sessionList?: { box: HTMLElement; rows: HTMLElement; search: HTMLInputElement; heading: HTMLElement };
  private feed?: HTMLElement;
  private composer?: { input: HTMLTextAreaElement; chips: HTMLElement; menu: HTMLElement; send: HTMLButtonElement; error: HTMLElement; scope: HTMLElement; notes: HTMLElement; busy: HTMLElement };
  /** Model, thinking level and context use under the input (docs/AI-WORKSPACE.md 4.6). */
  private modelBar?: ModelBar;
  /** Unsent composer text per conversation, kept when the panel is unmounted or another conversation is opened. */
  private readonly drafts = new Map<string, string>();
  /** Conversations this panel started; until stored, the list shows those with unsent text, sources or runs. */
  private readonly mine = new Set<string>();
  private more?: HTMLElement;
  private sending = false;
  /** The conversation this panel shows (docs/AI-WORKSPACE.md 3.2); each window's panel has its own. */
  private sessionId: string | null = null;
  /** The conversation list under the title: open, its search text, and the note it is narrowed to. */
  private list: { open: boolean; query: string; note: string | null } = { open: false, query: '', note: null };
  private renaming = false;
  private renameInput?: HTMLInputElement;
  private confirmingClear?: { main?: ClearMain; titles: Map<string, string>; unreadable: ReadonlySet<string>; changed: boolean; busy: boolean };
  private unsubscribe?: () => void;
  /** Evidence lists the user opened, per conversation, so they stay open when the feed is drawn again. */
  private readonly openEvidence = new Map<string, Set<string>>();
  private readonly turnElapsed = new Map<number, HTMLElement>();
  /**
   * Per conversation, kept with its draft: the object picked for a `/` task (with @ or the picker), and a default
   * object the user removed from one (the inbox is sorted instead, or another one is picked).
   */
  private readonly pickedBy = new Map<string, { task: string; target: RunTarget }>();
  private readonly dismissedBy = new Map<string, { task: string; path: string | null }>();
  /** Text typed before choosing a task that takes none: it comes back to the composer once the task starts. */
  private readonly heldBy = new Map<string, string>();
  /** Conversations whose typed /file capture is still being saved: their run joins them once it is. */
  private readonly submitting = new Set<string>();
  private get picked(): { task: string; target: RunTarget } | null { return this.pickedBy.get(this.session.id) ?? null; }
  private set picked(value: { task: string; target: RunTarget } | null) { if (value) this.pickedBy.set(this.session.id, value); else this.pickedBy.delete(this.session.id); }
  private get dismissed(): { task: string; path: string | null } | null { return this.dismissedBy.get(this.session.id) ?? null; }
  private set dismissed(value: { task: string; path: string | null } | null) { if (value) this.dismissedBy.set(this.session.id, value); else this.dismissedBy.delete(this.session.id); }
  /** Composer text before the "/" button opened the menu, put back if it is closed without a choice. */
  private slashFrom: string | null = null;
  /** The run whose proposal has the focus, where the DOM cannot tell (⌘↵ applies only there). */
  private reviewFocus: string | null = null;
  private menu: ComposerMenu | null = null;
  /** What an answer action could not work on, shown under that answer (docs/AI-WORKSPACE.md 4.5). */
  private answerNote: { session: string; turn: number; action: AnswerAction; excluded: Array<{ path: string; reason: NotMaterial }> } | null = null;
  private history: string[] = [];
  private ticker: ReturnType<typeof globalThis.setInterval> | null = null;
  private readonly elapsed = new Map<string, HTMLElement>();
  private keys: KeymapEventHandler[] = [];

  constructor(private readonly host: SidebarHost, private readonly view: ItemView,
    private readonly extras?: ConversationActions) {
    this.ui = new SidebarUI(() => this.host.settings.language);
  }

  private get sessions() { return this.host.chatSessions; }

  /** The open conversation; a new empty one if none is open or the open one was deleted (here or in another window). */
  private get session(): ChatSession {
    const current = this.sessionId === null ? undefined : this.sessions.get(this.sessionId);
    if (current) return current;
    const created = this.sessions.create();
    this.sessionId = created.id;
    this.mine.add(created.id);
    if (this.root) this.sessions.view(this, created);
    // The open one was deleted (maybe in another window): its unsent text must not go to the new one.
    if (this.composer) this.composer.input.value = '';
    return created;
  }

  private get draft(): string { return this.drafts.get(this.session.id) ?? ''; }
  private set draft(value: string) {
    if (value) this.drafts.set(this.session.id, value); else this.drafts.delete(this.session.id);
  }

  /** Re-renders the top bar, the list, the feed and "More"; the composer keeps its text and focus. */
  refresh(): void {
    if (!this.root) return;
    // Rebuilding empties the feed for a moment; a layout read then would clamp the sidebar's scroll to the top.
    this.keepScroll(() => {
      this.syncComposer();
      this.renderTop();
      this.renderSessionRows();
      this.renderFeed();
      this.renderMore();
      this.modelBar?.render();
      this.modelBar?.refreshSources();
    });
    this.syncTicker();
  }

  mount(container: HTMLElement): void {
    this.host.discoverLocalAgents?.();
    const root = container.createDiv({ cls: 'tangrow-ai-panel' });
    this.root = root;
    root.addEventListener('keydown', (event) => this.onPanelKey(event as KeyboardEvent));
    // Obsidian's keymap takes ⌘↵ and ⌘K before they reach the page, so they go through the view's scope. ⌘↵ applies
    // only the proposal that has the focus, never one from the chat input (docs/AI-WORKSPACE.md 3.5).
    const scope = this.view.scope ?? (this.view.scope = new Scope(this.host.app.scope));
    this.keys = [
      scope.register(['Mod'], 'Enter', () => (this.shown() && this.applyFocused() ? false : undefined)),
      scope.register(['Mod'], 'k', () => { if (!this.shown()) return undefined; this.composer?.input.focus(); return false; })
    ];
    this.top = root.createDiv({ cls: 'tangrow-ai-top' });
    this.renderSessionList(root);
    this.feed = root.createDiv({ cls: 'tangrow-ai-feed', attr: { 'aria-live': 'polite' } });
    // The composer comes last so that, pinned to the bottom, nothing of the panel sits below it.
    this.more = root.createDiv({ cls: 'tangrow-ai-more' });
    this.renderComposer(root);
    this.sessions.view(this, this.session);
    this.unsubscribe = this.sessions.subscribe(() => this.refresh());
    void this.sessions.load();
    this.refresh();
  }

  /**
   * Leaving the panel stops nothing: turns and runs belong to their conversation, which every window shares, and
   * they show generating again (with Stop) when the panel comes back.
   */
  destroy(): void {
    this.closeMenu();
    this.composer = undefined;
    this.reviewFocus = null;
    for (const key of this.keys) this.view.scope?.unregister(key);
    this.keys = [];
    this.stopTicker();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.modelBar?.dispose();
    this.modelBar = undefined;
    if (this.root) this.sessions.view(this, null);
    this.renaming = false;
    this.renameInput = undefined;
    this.confirmingClear = undefined;
    this.root?.remove();
    this.root = undefined;
    this.top = undefined;
    this.sessionList = undefined;
  }

  private t(source: string, values?: Record<string, string | number>): string { return this.ui.t(source, values); }

  // Top bar and conversation list (docs/AI-WORKSPACE.md 3.1, 3.2) -----------------------------------------------

  private sessionTitle(session: ChatSession): string { return session.title ?? this.t('New conversation'); }

  /** Title ▾ (the list), rename, ＋ (new conversation), proposals to confirm (hidden at 0), and ⋯. */
  private renderTop(returnFromSearch = false): void {
    const bar = this.top;
    if (!bar) return;
    // An answer arriving while the title is being edited must not reset what the user is typing.
    if (this.renaming && this.renameInput) return;
    // History can refresh just after Escape and replace the focused list button again.
    const active = bar.ownerDocument?.activeElement;
    const focusTitle = returnFromSearch || (active && bar.contains(active) && active.getAttribute('aria-haspopup') === 'listbox');
    bar.empty();
    const session = this.session;
    if (this.renaming) this.renderRename(bar, session);
    else {
      const title = bar.createEl('button', { cls: 'tangrow-button tangrow-button-text tangrow-ai-title', attr: { type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': String(this.list.open), 'aria-label': this.t('Conversations · {title}', { title: this.sessionTitle(session) }) } });
      title.createSpan({ cls: 'tangrow-ai-title-text', text: this.sessionTitle(session) });
      icon(title, 'chevron-down');
      title.addEventListener('click', () => this.toggleList());
      if (focusTitle) title.focus({ preventScroll: true });
      if (session.stored) this.ui.button(bar, 'Rename conversation', () => { this.renaming = true; this.renderTop(); }, { level: 'text', icon: 'pencil', cls: 'tangrow-ai-icon-button' });
    }
    this.ui.button(bar, 'New conversation', () => this.startConversation([]), { level: 'text', icon: 'plus', cls: 'tangrow-ai-icon-button tangrow-ai-new', disabled: this.blank(session) });
    const pending = this.host.engine.pendingCount();
    if (pending) this.ui.userButton(bar, this.t('{count} to confirm', { count: pending }), () => this.host.openEngineReview(), { level: 'text', cls: 'tangrow-ai-pending' });
    const more = this.ui.button(bar, 'More actions', () => undefined, { level: 'text', icon: 'more-horizontal', cls: 'tangrow-ai-icon-button tangrow-ai-actions' });
    more.addEventListener('click', (event) => this.openActions(event as MouseEvent));
  }

  private blank(session: ChatSession): boolean {
    return !session.stored && !session.turns.length && !session.sources.length && !session.runs.length;
  }

  private renderRename(bar: HTMLElement, session: ChatSession): void {
    const input = bar.createEl('input', { cls: 'tangrow-ai-title-input', attr: { type: 'text', 'aria-label': this.t('Conversation title'), maxlength: '80' } });
    input.value = session.title ?? '';
    this.renameInput = input;
    let done = false;
    const finish = (save: boolean): void => {
      if (done) return;
      done = true;
      this.renaming = false;
      this.renameInput = undefined;
      if (save) this.sessions.rename(session, input.value);
      this.renderTop();
      this.renderSessionRows();
    };
    input.addEventListener('keydown', (event) => {
      const key = event as KeyboardEvent;
      if (key.isComposing || key.keyCode === 229) return;
      if (key.key === 'Enter') { key.preventDefault(); finish(true); }
      else if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    globalThis.setTimeout?.(() => { input.focus(); input.select?.(); }, 0);
  }

  /** ⋯: run records, delete this conversation, clear all conversations (asks first). */
  private openActions(event: MouseEvent): void {
    const session = this.session;
    const menu = new Menu();
    menu.addItem((item) => item.setTitle(this.t('Run records')).setIcon('history').onClick(() => { void this.host.openEngineReview(); }));
    if (session.stored) menu.addItem((item) => item.setTitle(this.t('Delete this conversation')).setIcon('trash-2').onClick(() => { void this.deleteSession(session); }));
    if ((this.sessions.list().length || this.sessions.unreadable.size) && !this.confirmingClear?.busy) menu.addItem((item) => item.setTitle(this.t('Clear all conversations')).setIcon('trash').onClick(() => this.confirmClear()));
    ownerBot: if (this.extras?.hasMain?.() && !this.sessions.list().length && !this.sessions.unreadable.size && !this.confirmingClear?.busy) {
      menu.addItem(item => item.setTitle(this.t('Clear all conversations')).setIcon('trash').onClick(() => this.confirmClear()));
    }
    menu.showAtMouseEvent(event);
  }

  /** Says it is deleted only once the record is gone from this device; otherwise it stays, to try again. */
  private async deleteSession(session: ChatSession): Promise<void> {
    try { await this.sessions.remove(session); }
    catch (error) { new Notice(describeError(this.host.settings.language, error)); return; }
    this.drafts.delete(session.id);
    this.openEvidence.delete(session.id);
    this.pickedBy.delete(session.id);
    this.dismissedBy.delete(session.id);
    this.heldBy.delete(session.id);
    new Notice(this.t('Conversation deleted.'));
  }

  showConversations(): void { this.toggleList(true); }

  private renderSessionList(root: HTMLElement): void {
    const box = root.createDiv({ cls: 'tangrow-ai-sessions' });
    box.hidden = !this.list.open;
    this.extras?.sessions(box);
    const heading = box.createDiv({ cls: 'tangrow-ai-sessions-heading' });
    const label = box.createEl('label', { cls: 'tangrow-ai-search-label', text: this.t('Search titles, questions and notes') });
    const search = label.createEl('input', { cls: 'tangrow-ai-sessions-search', attr: { type: 'search', 'aria-label': this.t('Search conversations') } });
    search.value = this.list.query;
    search.addEventListener('input', () => { this.list.query = search.value; this.renderSessionRows(); });
    search.addEventListener('keydown', (event) => {
      const key = event as KeyboardEvent;
      if (key.isComposing || key.keyCode === 229) return;
      if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); this.toggleList(false); }
    });
    const rows = box.createDiv({ cls: 'tangrow-ai-session-rows', attr: { role: 'listbox', 'aria-label': this.t('Conversations') } });
    this.sessionList = { box, rows, search, heading };
  }

  /** Opens or closes the list; `note` narrows it to the conversations about that note. */
  private toggleList(open = !this.list.open, note: string | null = null): void {
    if (open) void this.sessions.refreshHistory();
    this.list = { open, query: open ? this.list.query : '', note: open ? note : null };
    const list = this.sessionList;
    const returnFromSearch = !open && list && list.search.ownerDocument?.activeElement === list.search;
    if (list) {
      list.box.hidden = !open;
      list.search.value = this.list.query;
      if (open) list.search.focus();
    }
    this.renderTop(returnFromSearch);
    this.renderSessionRows();
  }

  /**
   * One row per conversation: title, anchor icon and name with "+N" other notes, last activity, and at most one mark
   * (generating, or new answer). Related to the open note first, then newest first; no numbers.
   */
  private renderSessionRows(questions?: ReadonlyMap<string, string>): void {
    const list = this.sessionList;
    if (!list) return;
    list.box.hidden = !this.list.open;
    list.rows.empty();
    list.heading.empty();
    if (!this.list.open) return;
    const note = this.host.noteFocus(this.view.leaf)?.path ?? null;
    const narrowed = this.list.note;
    if (narrowed) {
      list.heading.createSpan({ text: this.t('Conversations about {name}', { name: sessionNoteName(narrowed) }) });
      this.ui.button(list.heading, 'Show all', () => { this.list.note = null; this.renderSessionRows(); }, { level: 'text' });
    }
    // Conversations with only sources or unsent text (no question or run yet) are not stored, but stay reachable here.
    const taskOnly = [...this.mine].map((id) => this.sessions.get(id))
      .filter((session): session is ChatSession => !!session && !session.stored && (!this.blank(session) || !!this.drafts.get(session.id)?.trim()));
    const stored = [...this.sessions.list(), ...taskOnly].filter((session) => !narrowed || session.involves(narrowed));
    const query = this.list.query;
    if (!questions && query.trim()) {
      void this.sessions.searchQuestions()?.then(result => {
        if (this.sessionList === list && this.list.open && this.list.query === query) this.renderSessionRows(result);
      });
    }
    const shown = orderSessions(stored, note).filter((session) => matchesSearch(session, query, questions?.get(session.id)));
    if (!shown.length) {
      list.rows.createDiv({ cls: 'tangrow-muted tangrow-ai-sessions-empty', text: this.t(stored.length ? 'No conversations match.' : 'No conversations yet.') });
      return;
    }
    const now = Date.now();
    const generating = this.sessions.busy?.session;
    for (const session of shown) {
      const row = list.rows.createEl('button', { cls: 'tangrow-ai-session', attr: { type: 'button', role: 'option', 'aria-selected': String(session.id === this.sessionId) } });
      const line = row.createDiv({ cls: 'tangrow-ai-session-title' });
      line.createSpan({ cls: 'tangrow-ai-session-name', text: this.sessionTitle(session) });
      const mark = generating === session ? this.t('Generating') : session.unread ? this.t('New answer') : '';
      if (mark) line.createSpan({ cls: 'tangrow-ai-session-mark', text: mark, attr: { 'data-mark': generating === session ? 'generating' : 'unread' } });
      const meta = row.createDiv({ cls: 'tangrow-ai-session-meta' });
      const where = this.anchorLabel(session);
      if (session.anchor) icon(meta, this.sessions.anchorMissing(session) ? 'file-x' : ANCHOR_ICONS[session.anchor.kind] ?? 'file-text');
      meta.createSpan({ cls: 'tangrow-ai-session-anchor', text: where });
      meta.createSpan({ cls: 'tangrow-ai-session-time', text: activityTime(session.updated, now, this.t.bind(this), this.host.settings.language) });
      row.setAttribute('aria-label', [this.sessionTitle(session), mark, where, activityTime(session.updated, now, this.t.bind(this), this.host.settings.language)].filter(Boolean).join(' · '));
      row.addEventListener('click', () => this.openSession(session));
    }
  }

  /** "Anchor +1", "The original note was deleted +1", or the note count of a conversation without an anchor. */
  private anchorLabel(session: ChatSession): string {
    const others = session.otherNotes().length;
    if (!session.anchor) return others ? this.t('{count} notes', { count: others }) : this.t('No notes');
    const name = this.sessions.anchorMissing(session) ? this.t('The original note was deleted') : sessionNoteName(session.anchor.path);
    return others ? `${name} +${others}` : name;
  }

  /** Shows another conversation; one generating elsewhere keeps generating. */
  private openSession(session: ChatSession): void {
    const previous = this.sessionId === null ? undefined : this.sessions.get(this.sessionId);
    this.list = { open: false, query: '', note: null };
    this.renaming = false;
    this.confirmingClear = undefined;
    if (previous !== session) {
      // Leaving with the task menu open and no task chosen: the conversation keeps the text it had before "/".
      const before = this.slashFrom;
      if (previous && before !== null && (this.drafts.get(previous.id) ?? '').replace(/^\/\S* ?/u, '') === before) {
        if (before) this.drafts.set(previous.id, before); else this.drafts.delete(previous.id);
      }
      this.sessionId = session.id;
      if (this.composer) this.composer.error.textContent = '';
      if (previous && this.blank(previous) && !this.drafts.get(previous.id)?.trim() && !this.submitting.has(previous.id)) this.sessions.discard(previous);
      // Before the panel is mounted ("Ask AI" opens the panel after this), it shows nothing yet.
      if (this.root) this.sessions.view(this, session);
    }
    if (this.composer) this.composer.input.value = this.draft;
    this.resetMenu();
    this.refresh();
    this.syncComposer();
    this.revealLatest();
  }

    // Feed ---------------------------------------------------------------------------------------------------------

  /** Redraws the feed; a proposal that had the focus gets it back, so ⌘↵ still applies it. */
  private renderFeed(): void {
    const doc = this.root?.ownerDocument;
    // Only focus inside this panel's feed comes back: another panel showing the same conversation keeps its own.
    const focused = doc?.activeElement as HTMLElement | null | undefined;
    const active = focused && this.feed?.contains?.(focused) ? focused : null;
    const review = active?.closest?.('[data-review]')?.getAttribute('data-review') ?? null;
    const change = active?.getAttribute?.('data-change') ?? null;
    this.keepScroll(() => this.drawFeed());
    if (!review || !this.feed) return;
    const box = Array.from(this.feed.querySelectorAll?.('[data-review]') ?? []).find((element) => element.getAttribute('data-review') === review) as HTMLElement | undefined;
    if (!box) return;
    const target = change ? Array.from(box.querySelectorAll('[data-change]')).find((element) => element.getAttribute('data-change') === change) as HTMLElement | undefined : undefined;
    (target ?? box).focus({ preventScroll: true });
  }

  private drawFeed(): void {
    const feed = this.feed;
    if (!feed) return;
    feed.empty();
    this.elapsed.clear();
    this.turnElapsed.clear();
    this.renderStorageProblem(feed);
    if (this.confirmingClear && !this.confirmingClear.busy) this.renderClearConfirmation(feed);
    const entries = this.entries();
    // Earlier answers and results stay readable and copyable without a connection.
    if (!this.host.aiReady() && !this.chatReady()) this.renderConnect(feed);
    else if (!entries.length && this.host.aiReady()) { this.renderSuggestions(feed); return; }
    for (const entry of entries) {
      if (entry.kind === 'run') this.renderRun(feed, entry.run);
      else this.renderTurn(feed, entry.turn);
    }
  }

  /** The open conversation's turns and runs, in the order they began. */
  private entries(): FeedEntry[] {
    const session = this.session;
    const entries: FeedEntry[] = [
      ...session.turns.map((turn): FeedEntry => ({ kind: 'turn', turn, at: turn.started })),
      ...session.runs.map((run): FeedEntry => ({ kind: 'run', run, at: run.started }))
    ];
    return entries.sort((a, b) => a.at - b.at);
  }

  /** Conversations may not be kept on this device; the panel works on, and says so. */
  private renderStorageProblem(feed: HTMLElement): void {
    const problem = this.sessions.problem;
    if (!problem) return;
    feed.createDiv({ cls: 'tangrow-ai-storage tangrow-muted', attr: { role: 'status' }, text: this.t(problem === 'load'
      ? 'Saved conversations could not be read on this device. New conversations may not be kept after Obsidian closes.'
      : 'This conversation could not be saved on this device. It is kept until Obsidian closes.') });
  }

  private confirmClear(changed = false): void {
    const titles = new Map(orderSessions(this.sessions.list(), null).map(session => [session.id, this.sessionTitle(session)]));
    const { unreadable } = this.sessions;
    this.confirmingClear = titles.size || unreadable.size ? { titles, unreadable, changed, busy: false } : undefined;
    ownerBot: {
      const main = this.extras?.reviewMain?.();
      if (main) this.confirmingClear = { main, titles, unreadable, changed, busy: false };
    }
    this.renderFeed();
    if (this.feed) this.feed.scrollTop = 0;
  }

  /** "Clear all conversations" asks once more, saying how many go and that notes and proposals stay. */
  private renderClearConfirmation(feed: HTMLElement): void {
    const confirmation = this.confirmingClear!;
    const hidden = confirmation.unreadable.size;
    const count = confirmation.titles.size + hidden;
    const box = feed.createDiv({ cls: 'tangrow-ai-confirm', attr: { role: 'alertdialog', 'aria-label': this.t('Clear all conversations') } });
    if (confirmation.changed) box.createEl('p', { text: this.t('The conversation list changed. Review the updated list before deleting.') });
    box.createEl('p', { text: this.t('Delete all {count} conversations on this device? This cannot be undone. Notes, proposals and change records are not affected.', { count }) });
    ownerBot: if (confirmation.main && box.lastElementChild) {
      box.lastElementChild.textContent = this.t('Delete all {count} conversations on this device? This cannot be undone. Notes, proposals and change records are not affected.', { count: count + 1 });
    }
    if (hidden) box.createEl('p', { text: this.t('This includes saved conversations that this version cannot read and does not list: {count}.', { count: hidden }) });
    const list = box.createEl('ul', { cls: 'tangrow-ai-clear-list' });
    ownerBot: if (confirmation.main) list.createEl('li', { text: confirmation.main.title });
    for (const title of confirmation.titles.values()) list.createEl('li', { text: title });
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Delete all', async () => {
      if (this.confirmingClear !== confirmation || confirmation.busy) return;
      confirmation.busy = true;
      this.renderFeed();
      const removed = new Set([...confirmation.titles.keys(), ...confirmation.unreadable]);
      // Conversations not yet stored stay, with their unsent text.
      try {
        ownerBot: if (confirmation.main) {
          const valid = await confirmation.main.check(false);
          if (this.confirmingClear !== confirmation) return;
          if (!valid) {
            new Notice(confirmation.main.failure);
            this.confirmClear(true);
            return;
          }
        }
        if (await this.sessions.clear(removed) === 'changed') {
          if (this.confirmingClear === confirmation) this.confirmClear(true);
          return;
        }
        // The stores are independent. Only report success once both commit.
        ownerBot: if (confirmation.main && (this.confirmingClear !== confirmation || !await confirmation.main.check(true))) {
          new Notice(removed.size ? confirmation.main.partial : confirmation.main.failure);
          return;
        }
      } finally {
        if (this.confirmingClear === confirmation) this.confirmingClear = undefined;
        for (const id of removed) {
          if (this.sessions.get(id)) continue;
          this.drafts.delete(id); this.openEvidence.delete(id); this.pickedBy.delete(id); this.dismissedBy.delete(id); this.heldBy.delete(id);
        }
      }
      new Notice(this.t(this.sessions.list().length ? 'The selected conversations were deleted.' : 'All conversations deleted.'));
    }, { level: 'primary', icon: 'trash', cls: 'mod-warning' });
    this.ui.button(actions, 'Cancel', () => {
      if (this.confirmingClear !== confirmation || confirmation.busy) return;
      this.confirmingClear = undefined;
      this.renderFeed();
    }, { level: 'text' });
  }

  private renderConnect(feed: HTMLElement): void {
    const card = feed.createDiv({ cls: 'tangrow-ai-connect' });
    icon(card, 'plug');
    card.createEl('strong', { text: this.t('Connect AI') });
    this.ui.paragraph(card, this.host.settings.aiEnabled
      ? 'Choose a model service in AI settings, then test the connection. Runs here only ever write what you apply.'
      : 'Turn on AI features and connect a model service in AI settings. Runs here only ever write what you apply.');
    this.ui.button(card, 'Open AI settings', () => this.host.action('settings'), { icon: 'settings-2', level: 'primary' });
  }

  /**
   * An empty conversation: at most three actions for what is open (docs/AI-WORKSPACE.md 3.3), each the same as its
   * `/` command. Everything else is in the `/` menu.
   */
  private renderSuggestions(feed: HTMLElement): void {
    const box = feed.createDiv({ cls: 'tangrow-ai-suggestions' });
    box.createEl('strong', { text: this.t('Ask AI, or let it sort things out') });
    this.ui.paragraph(box, 'Ask anything below. Add notes with @ or Add source to ask about them; answers show where they come from. Type / for every organizing task; /file text saves a capture and files it.');
    const list = box.createDiv({ cls: 'tangrow-ai-suggestion-list' });
    const open = this.openNote();
    // An excluded note gets no actions that would send it, only the reason; the empty-panel actions still show.
    if (open?.excluded) box.createEl('p', { cls: 'tangrow-muted tangrow-ai-note', text: this.t('{name} is excluded from AI, so it cannot be asked about or organized here.', { name: open.name }) });
    const note = open?.excluded ? null : open;
    const recent = orderSessions(this.sessions.list(), null).find((session) => session.id !== this.sessionId);
    const busy = this.busy();
    for (const item of suggestedActions(note, { runnable: this.host.organizeTasks(), recent: !!recent })) {
      if (item.kind === 'continue' && recent) {
        this.ui.userButton(list, this.t('Continue · {title}', { title: this.sessionTitle(recent) }), () => this.openSession(recent), { icon: 'message-circle', cls: 'tangrow-ai-suggestion' });
      } else if (item.kind === 'ask' && note) {
        this.ui.userButton(list, this.t(item.label), () => this.askAbout(note), { icon: 'message-circle-question', cls: 'tangrow-ai-suggestion', title: note.path });
      } else if (item.kind === 'task') {
        const action = commandAction(item.task);
        const target = this.defaultTarget(item.task);
        if (!action || !target) continue;
        const label = item.task === 'para-file' && target.path !== null ? this.t('File this capture · {name}', { name: target.name })
          : target.name ? `${this.t(action.label)} · ${target.name}` : this.t(action.label);
        const button = this.ui.userButton(list, label, () => {
          // What is open may have changed since the panel was drawn, so the object is read again on click.
          const now = this.defaultTarget(item.task);
          if (now) void this.start(item.task, now);
        }, { icon: action.icon, cls: 'tangrow-ai-suggestion', title: this.t(action.hint), disabled: busy });
        button.setAttribute('aria-label', label);
      }
    }
  }

  /** "Ask about this …": the open note, or its selected passage, becomes a source; nothing is sent yet. */
  private askAbout(note: NoteFocus): void {
    const session = this.session;
    session.addSource({ path: note.path, name: note.name, ...(note.focus ? { focus: note.focus } : {}), ...(note.section ? { section: note.section } : {}) });
    this.sessions.changed(session);
    this.composer?.input.focus();
  }

  private runKey(run: ChatRun): string { return `${this.session.id}:${run.id}`; }

  private renderRun(feed: HTMLElement, run: ChatRun): void {
    const block = feed.createDiv({ cls: 'tangrow-ai-run' });
    block.setAttribute('data-state', run.state);
    const steps = block.createDiv({ cls: 'tangrow-ai-steps' });
    const line = (mark: '›' | '✓' | '●' | '✕', text: string, tone: string) => {
      const row = steps.createDiv({ cls: 'tangrow-ai-step' });
      row.setAttribute('data-tone', tone);
      row.createSpan({ cls: 'tangrow-ai-mark', text: mark, attr: { 'aria-hidden': 'true' } });
      return row.createSpan({ text });
    };
    const head = line('›', `${this.t(TASK_LABELS[run.task] ?? run.task)}  ${run.path ? '@' : ''}${run.name}`.trimEnd(), 'muted');
    if (run.path) head.setAttribute('title', run.path);
    if (run.fromTurn !== undefined) {
      const turn = this.session.turns.find((entry) => entry.id === run.fromTurn);
      line('›', turn ? this.t('From the answer to “{question}” · the answer is only a hint', { question: preview(turn.question) }) : this.t('From an answer · the answer is only a hint'), 'muted');
      if (run.scope?.length) line('›', this.t('This run only: {list}', { list: run.scope.map(noteName).join(' · ') }), 'muted');
      if (run.excluded?.length) line('›', this.t('Not material: {list}', { list: this.excludedList(run.excluded) }), 'muted');
      if (run.deferred) line('›', this.t('This run compiles the first {max}; ask again to go on with the other {count}.', { max: MAX_WIKI_MATERIALS, count: run.deferred }), 'muted');
    }
    if (run.notes !== undefined) line('✓', this.t('Read {count} notes · about {tokens} tokens', { count: run.notes, tokens: compactTokens(run.tokens ?? 0) }), 'done');
    else if (run.state === 'context') line('●', this.t('Choosing notes to send…'), 'active');
    if (run.state === 'context') return;
    if (run.state === 'generating') {
      const text = line('●', '', 'active');
      this.elapsed.set(this.runKey(run), text);
      this.updateElapsed(run, text);
      this.ui.button(steps.lastElementChild as HTMLElement ?? steps, 'Stop', () => this.sessions.stopRun(run), { level: 'text', cls: 'tangrow-ai-stop', icon: 'square' });
      return;
    }
    if (run.state === 'waiting') {
      line('●', this.t('Waiting for your choice…'), 'active');
      this.ui.button(steps.lastElementChild as HTMLElement ?? steps, 'Stop', () => this.sessions.stopRun(run), { level: 'text', cls: 'tangrow-ai-stop', icon: 'square' });
      return;
    }
    const took = run.ended !== undefined && (run.generating !== undefined || run.spent !== undefined) ? ` · ${seconds(generationTime(run, run.ended))}` : '';
    if (run.state === 'cancelled' || run.state === 'stopped' || run.state === 'error') {
      if (run.state === 'cancelled') line('✕', this.t('Cancelled. Nothing was sent.'), 'muted');
      else if (run.state === 'stopped') line('✕', this.t(run.capture ? 'Stopped. The capture is saved; Retry files it.' : 'Stopped. Nothing was written.'), 'muted');
      else line('✕', run.error ?? this.t('Tangrow could not complete this action.'), 'error');
      this.renderRetry(block, run);
      return;
    }
    if (run.state === 'empty') {
      const message = run.task === 'distill-cards' ? 'Done{took} · no card drafts available for review'
        : READ_ONLY_TASKS.has(run.task) ? 'Done{took} · the model found nothing to report' : 'Done{took} · the model suggested no changes';
      line('✓', this.t(message, { took }), 'done');
      return;
    }
    // "Done" alone reads as if the notes had changed already (docs/AI-WORKSPACE.md 3.6).
    line('✓', this.t(this.unwritten(run) ? 'Draft ready{took} · changes not written yet' : 'Done{took}', { took }), 'done');
    if (run.proposalId) this.renderProposal(block, run);
  }

  /** The run's proposal still has changes to confirm, and nothing from it was written so far. */
  private unwritten(run: ChatRun): boolean {
    const stored = run.proposalId ? this.host.engine.proposal(run.proposalId) : undefined;
    return !!stored?.proposal.changes.length && !this.host.engine.expired(stored) && !run.outcome?.sets.length;
  }

  /**
   * A run that did not finish can run again on the same object. After `/file text` that is the capture it saved:
   * the retry files it again instead of saving another (docs/AI-WORKSPACE.md 3.5). A passage is not stored, so a
   * run on one can be retried only until Obsidian closes.
   */
  private renderRetry(block: HTMLElement, run: ChatRun): void {
    if (run.passage && !run.focus?.focus) return;
    const actions = block.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    // A run from an answer goes again from the same answer, with the same scope and the same question first.
    const from = run.fromTurn !== undefined ? this.session.turns.find((turn) => turn.id === run.fromTurn && turn.state === 'answered') : undefined;
    if (run.fromTurn !== undefined) {
      if (!from) return;
      const session = this.session;
      this.ui.button(actions, 'Retry', () => {
        if (this.organizeDisabled()) return;
        if (run.task === 'wiki-compile') void this.compileFrom(session, from, run.scope ?? [], (run.excluded ?? []) as Array<{ path: string; reason: NotMaterial }>);
        else if (run.path) void this.distillFrom(session, from, { path: run.path, title: run.focus?.focus !== undefined ? noteName(run.path) : run.name, ...(run.focus?.focus !== undefined ? { focus: run.focus.focus, ...(run.focus.section ? { section: run.focus.section } : {}) } : {}) });
      }, { level: 'text', icon: 'rotate-ccw', disabled: this.organizeDisabled() });
      return;
    }
    this.ui.button(actions, 'Retry', () => {
      void this.start(run.task, { path: run.path, name: run.name, ...(run.focus ? { focus: run.focus } : {}) }, { ...(run.capture ? { capture: run.capture } : {}), ...(run.followUpOf ? { followUpOf: run.followUpOf } : {}) });
    }, { level: 'text', icon: 'rotate-ccw', disabled: this.busy() || !this.host.aiReady() });
  }

  private updateElapsed(run: ChatRun, element: HTMLElement): void {
    element.textContent = this.t('Generating · {service} · {elapsed}', { service: run.service ?? '', elapsed: seconds(generationTime(run, Date.now())) });
  }

  /**
   * The proposal in its run block (docs/AI-WORKSPACE.md 3.6). What it shows follows the run records: changes still
   * to confirm are checkable here as in the review; applied, undone, dismissed and expired show as such, wherever
   * that happened. Once the proposal is gone, the block keeps what it proposed.
   */
  private renderProposal(block: HTMLElement, run: ChatRun): void {
    const engine = this.host.engine;
    const stored = engine.proposal(run.proposalId!);
    const outcome = run.outcome;
    const result = run.result;
    const box = block.createDiv({ cls: 'tangrow-ai-proposal' });
    for (const set of outcome?.sets ?? []) this.renderSet(box, set);
    if (result?.report) this.renderReport(box, run, result.report);
    const expired = stored ? engine.expired(stored) : !!outcome?.expired;
    if (stored && stored.proposal.changes.length && !expired) this.renderChanges(box, run, stored);
    else if (result && !result.report && result.changes.length) {
      const applied = outcome?.sets.length ?? 0;
      if (expired) this.ui.paragraph(box, 'This proposal has expired. Run the task again.', 'tangrow-muted tangrow-ai-note');
      else if (outcome?.dismissed) this.ui.paragraph(box, applied ? 'The rest was dismissed.' : 'Dismissed. Nothing was written.', 'tangrow-muted tangrow-ai-note');
      // What was proposed stays readable after it was applied, dismissed or expired.
      this.renderProposed(box, result);
    } else if (!stored && !result && !outcome?.sets.length) this.ui.paragraph(box, 'This proposal was handled elsewhere.');
    // Suggested next steps the records no longer hold stay readable; only live ones can still be run.
    if (!stored?.followUps?.length) {
      for (const followUp of result?.followUps ?? []) {
        this.ui.paragraph(box, this.t('Next: {task} · {name}', { task: this.t(TASK_LABELS[followUp.task] ?? followUp.task), name: noteName(followUp.path) }), 'tangrow-muted tangrow-ai-note');
      }
    }
    if (stored?.followUps?.length) {
      const follow = box.createDiv({ cls: 'tangrow-ai-followups' });
      for (const followUp of stored.followUps) {
        this.ui.userButton(follow, this.t('Next: {task} · {name}', { task: this.t(TASK_LABELS[followUp.task] ?? followUp.task), name: noteName(followUp.path) }),
          () => { void this.start(followUp.task, { path: followUp.path, name: noteName(followUp.path) }, { followUpOf: stored.proposal.id }); },
          { icon: 'arrow-right', level: 'text', disabled: this.busy() || expired });
      }
    }
  }

  /** One change set made from the proposal: what it wrote, and undo while it can be undone on this device. */
  private renderSet(box: HTMLElement, set: RunChangeSet): void {
    const engine = this.host.engine;
    const row = box.createDiv({ cls: 'tangrow-ai-applied' });
    if (set.undone) {
      // Items edited after they were written are left alone by undo; say so instead of claiming a full restore.
      row.textContent = set.skipped
        ? this.t('Undone, except {count} edited after writing (left as they are).', { count: set.skipped })
        : this.t('Undone. The notes are back as they were.');
      if (set.skippedItems?.length) {
        const list = box.createEl('ul', { cls: 'tangrow-ai-skipped' });
        for (const item of set.skippedItems) {
          const entry = list.createEl('li');
          this.ui.userButton(entry, `${this.t(CHANGE_KIND_LABELS[item.kind])} · ${noteName(item.target)}`, () => this.host.openNote(item.target), { level: 'text', icon: 'file-text', title: item.target });
        }
      }
      return;
    }
    row.createSpan({ text: this.t(set.paused ? 'Applied {done} · {paused} paused' : 'Applied {done}', { done: set.done, paused: set.paused }) });
    // What the set wrote, to open (docs/AI-WORKSPACE.md 4.5: "Open result", then "Undo this apply").
    const targets = set.targets ?? [];
    if (targets.length === 1) this.ui.button(row, 'Open the result', () => this.host.openNote(targets[0]!), { level: 'text', icon: 'file-text' });
    else for (const path of targets.slice(0, 8)) {
      this.ui.userButton(row, this.t('Open {name}', { name: noteName(path) }), () => this.host.openNote(path), { level: 'text', icon: 'file-text', title: path });
    }
    const entry = engine.changeSet(set.id);
    if (entry && engine.undoable(entry)) {
      this.ui.button(row, 'Undo this apply', async () => {
        try { await engine.undo(set.id); } catch (error) { new Notice(describeError(this.host.settings.language, error)); }
        this.sessions.syncRuns();
        this.renderFeed();
      }, { level: 'text', icon: 'undo-2' });
    }
    if (set.paused) this.ui.button(row, 'See paused items', () => this.host.openEngineReview(), { level: 'text' });
  }

  /** What a proposal that is no longer open proposed, read-only. */
  private renderProposed(box: HTMLElement, result: RunResult): void {
    box.createDiv({ cls: 'tangrow-ai-scale', text: this.t('Create {created} · modify {modified}', { created: result.created, modified: result.modified }) });
    const list = box.createDiv({ cls: 'tangrow-ai-changes tangrow-muted' });
    for (const change of result.changes) this.renderChangeLine(list.createDiv({ cls: 'tangrow-ai-change' }), change, false);
  }

  /**
   * A read-only result (docs/AI-ENGINE.md 8.6): sections of plain-text items, each with the notes it rests on. It
   * stays with the conversation, so it can be asked about; nothing to apply, it can be copied as Markdown.
   */
  private renderReport(box: HTMLElement, run: ChatRun, report: RunReport): void {
    const result = box.createDiv({ cls: 'tangrow-ai-report' });
    for (const section of report.sections) {
      result.createDiv({ cls: 'tangrow-ai-group', text: this.t(REPORT_SECTION_LABELS[section.id]) });
      const list = result.createEl('ul', { cls: 'tangrow-ai-report-list' });
      for (const item of section.items) {
        const row = list.createEl('li', { cls: 'tangrow-ai-report-item' });
        row.createDiv({ cls: 'tangrow-ai-report-text', text: item.text });
        if (item.reason) row.createDiv({ cls: 'tangrow-ai-change-reason', text: item.reason });
        if (!item.notes.length) continue;
        const notes = row.createDiv({ cls: 'tangrow-ai-report-notes' });
        for (const path of item.notes) {
          this.ui.userButton(notes, noteName(path), () => this.host.openNote(path), { level: 'text', icon: 'file-text', cls: 'tangrow-ai-report-note', title: path });
        }
      }
    }
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Copy as Markdown', async () => {
      const title = this.t(TASK_LABELS[run.task] ?? run.task);
      await navigator.clipboard.writeText(reportMarkdown(report, title, (source) => this.t(source)));
      new Notice(this.t('Copied.'));
    }, { level: 'text', icon: 'copy' });
    this.ui.paragraph(box, 'Read-only: nothing in your notes was changed.', 'tangrow-muted tangrow-ai-note');
  }

  /**
   * Changes still to confirm, by risk group with checkboxes, then apply or the full review. The list is a review
   * area of its own: ⌘↵ applies it only while the focus is in it.
   */
  private renderChanges(box: HTMLElement, run: ChatRun, stored: StoredProposal): void {
    const engine = this.host.engine;
    const key = this.runKey(run);
    const area = box.createDiv({ cls: 'tangrow-ai-review', attr: { tabindex: '0', role: 'group', 'data-review': key, 'aria-label': this.t('Proposal · {task}', { task: this.t(TASK_LABELS[run.task] ?? run.task) }) } });
    area.addEventListener('focusin', () => { this.reviewFocus = key; });
    const items = reviewItems({ proposal: stored.proposal, sources: stored.sources, ...(stored.todayJournal ? { todayJournal: stored.todayJournal } : {}), ...(stored.hints ? { hints: stored.hints } : {}) });
    const present = new Set(items.map((item) => item.change.id));
    // The same checked items as in the review and every other window (docs/AI-WORKSPACE.md 4.5).
    const selected = this.checked(stored, items);
    const scale = selectionScale(stored.proposal.changes, new Set(present));
    area.createDiv({ cls: 'tangrow-ai-scale', text: this.t('Create {created} · modify {modified}', { created: scale.created, modified: scale.modified }) });
    // Organizing uses the default connection, which may differ from the model shown under the input.
    if (run.service) area.createDiv({ cls: 'tangrow-muted tangrow-ai-note', text: this.t('Service: {service}', { service: run.service }) });
    const list = area.createDiv({ cls: 'tangrow-ai-changes' });
    let judging = false;
    for (const item of items) {
      if (item.group === 'judge' && !judging) {
        judging = true;
        list.createDiv({ cls: 'tangrow-ai-group', text: this.t('Needs your call') });
      }
      this.renderChange(list, item, selected.has(item.change.id), linkageNotes(items, item, selected.has(item.change.id), (text, values) => this.t(text, values)), (on) => {
        engine.check(stored.proposal.id, toggleSelection(items, this.checked(stored, items), item.change.id, on));
        this.renderFeed();
      });
    }
    const actions = area.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Apply checked ⌘↵', () => this.apply(run), { level: 'primary', icon: 'check', disabled: !selected.size })
      .setAttribute('aria-label', this.t('Apply checked'));
    // Linked items are counted here, so the number matches what applying writes.
    actions.createSpan({ cls: 'tangrow-muted tangrow-ai-count', text: this.t('Writes {count} items', { count: selected.size }) });
    this.ui.button(actions, 'Review in full', () => this.host.openEngineReview(stored.proposal.id), { level: 'text', icon: 'maximize-2' });
    this.ui.button(actions, 'Dismiss', async () => {
      try { await engine.dismiss(stored.proposal.id); } catch (error) { new Notice(describeError(this.host.settings.language, error)); }
      this.sessions.syncRuns();
      this.renderFeed();
      this.renderTop();
    }, { level: 'text', icon: 'x' });
  }

  private renderChange(list: HTMLElement, item: ReviewItem, checked: boolean, notes: readonly string[], toggle: (on: boolean) => void): void {
    const row = list.createEl('label', { cls: 'tangrow-ai-change' });
    const box = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': `${this.t(CHANGE_KIND_LABELS[item.change.kind])} · ${noteName(item.change.target)}`, 'data-change': item.change.id } });
    box.checked = checked;
    box.addEventListener('change', () => toggle(box.checked));
    const detail = changeDetail(item.change);
    this.renderChangeLine(row, { id: item.change.id, kind: item.change.kind, target: item.change.target, ...(detail ? { detail } : {}), ...(item.change.reason ? { reason: item.change.reason } : {}) }, item.suspicious, notes);
    const text = proposedText(item.change);
    // Beside the label, so selecting the text does not toggle the checkbox.
    if (text) list.createDiv({ cls: 'tangrow-ai-change-body', text: text.more ? `${text.text}\n${this.t('… The rest is in Review in full.')}` : text.text });
  }

  private renderChangeLine(row: HTMLElement, change: RunChangeLine, suspicious: boolean, notes: readonly string[] = []): void {
    const copy = row.createDiv({ cls: 'tangrow-ai-change-copy' });
    const title = copy.createDiv({ cls: 'tangrow-ai-change-title' });
    title.createSpan({ cls: 'tangrow-ai-change-kind', text: this.t(CHANGE_KIND_LABELS[change.kind]) });
    title.createSpan({ text: noteName(change.target), attr: { title: change.target } });
    if (suspicious) title.createSpan({ cls: 'tangrow-ai-change-flag', text: this.t('Check the source') });
    if (change.edited) title.createSpan({ cls: 'tangrow-ai-change-flag', text: this.t('Edited by you') });
    if (change.detail) copy.createDiv({ cls: 'tangrow-ai-change-detail', text: change.detail, attr: { title: change.detail } });
    if (change.reason) copy.createDiv({ cls: 'tangrow-ai-change-reason', text: change.reason });
    // What checking or unchecking this item also does to the others.
    for (const note of notes) copy.createDiv({ cls: 'tangrow-ai-change-needs', text: note });
  }

  /** The proposal's checked items, shared with the review: what the user changed, else the risk defaults. */
  private checked(stored: StoredProposal, items: readonly ReviewItem[] = reviewItems({ proposal: stored.proposal, sources: stored.sources, ...(stored.todayJournal ? { todayJournal: stored.todayJournal } : {}), ...(stored.hints ? { hints: stored.hints } : {}) })): Set<string> {
    const present = new Set(items.map((item) => item.change.id));
    return new Set([...this.host.engine.checkedItems(stored.proposal.id) ?? initialSelection(items)].filter((id) => present.has(id)));
  }

  private async apply(run: ChatRun): Promise<void> {
    const id = run.proposalId;
    const stored = id ? this.host.engine.proposal(id) : undefined;
    const selected = stored ? this.checked(stored) : null;
    if (!id || !selected?.size) return;
    try {
      // Edits saved in the review land before the content is fixed.
      await this.host.engine.whenIdle();
      await this.host.engine.apply(id, selected);
    } catch (error) { new Notice(describeError(this.host.settings.language, error)); }
    this.sessions.syncRuns();
    this.renderFeed();
  }

  // Runs ---------------------------------------------------------------------------------------------------------

  /** The task's name in a conversation title: filing one capture is "PARA filing", the inbox as a whole "Sort the inbox". */
  private runLabel(task: string, target: RunTarget): string {
    if (task === 'para-file' && target.path !== null) return this.t(TASK_LABELS['para-file']!);
    return this.t(commandAction(task)?.label ?? TASK_LABELS[task] ?? task);
  }

  /**
   * Runs a task as a block of the open conversation (docs/AI-WORKSPACE.md 3.6). An empty conversation is named
   * "Task · object" and anchored on the object; sorting the whole inbox names how many items it covers.
   */
  private async start(task: string, target: RunTarget, extra: { capture?: string; followUpOf?: string } = {}, session: ChatSession = this.session): Promise<void> {
    if (this.busy()) return;
    const label = this.runLabel(task, target);
    const spec: RunSpec = {
      task, path: target.path, name: target.name, title: target.name ? `${label} · ${target.name}` : label, anchor: target.anchor ?? null,
      ...(target.focus ? { focus: target.focus } : {}), ...extra,
      ...(task === 'para-file' && target.path === null ? { countedTitle: (count: number) => `${label} · ${this.t('{count} items', { count })}` } : {})
    };
    this.menu = null;
    this.renderMenu();
    const run = this.sessions.runTask(session, spec, () => { if (this.root && this.sessionId === session.id) this.revealLatest(); });
    this.revealLatest();
    await run;
  }

  /** The ticker runs while the open conversation's run or turn is generating. */
  private syncTicker(): void {
    const busy = this.sessions.busy;
    if (busy?.session.id === this.sessionId && (busy.run?.state === 'generating' || busy.turn?.state === 'generating')) this.startTicker();
    else this.stopTicker();
  }

  private startTicker(): void {
    if (this.ticker !== null) return;
    this.ticker = globalThis.setInterval(() => {
      const busy = this.sessions.busy;
      if (!busy || busy.session.id !== this.sessionId) return;
      if (busy.run) {
        const element = this.elapsed.get(this.runKey(busy.run));
        if (element && busy.run.state === 'generating') this.updateElapsed(busy.run, element);
      }
      const line = busy.turn ? this.turnElapsed.get(busy.turn.id) : undefined;
      if (busy.turn && line) line.textContent = this.t('Generating · {elapsed}', { elapsed: turnElapsed(busy.turn, Date.now()) });
    }, 1000);
  }

  private stopTicker(): void {
    if (this.ticker !== null) globalThis.clearInterval(this.ticker);
    this.ticker = null;
  }

  // Composer -----------------------------------------------------------------------------------------------------

  private renderComposer(root: HTMLElement): void {
    const box = root.createDiv({ cls: 'tangrow-ai-composer' });
    // Native Tab scrolling does not account for the sticky header or the resizable composer.
    root.addEventListener('focusin', () => {
      const target = root.ownerDocument.activeElement;
      if (!target?.matches(':focus-visible') || box.contains(target) || this.top?.contains(target)) return;
      const scroller = this.scroller();
      if (!scroller || !this.top) return;
      const rect = target.getBoundingClientRect();
      const top = this.top.getBoundingClientRect().bottom + 4;
      const bottom = box.getBoundingClientRect().top - 4;
      if (rect.top < top) scroller.scrollTop += rect.top - top;
      else if (rect.bottom > bottom) scroller.scrollTop += rect.bottom - bottom;
    });
    const menu = box.createDiv({ cls: 'tangrow-ai-menu', attr: { role: 'listbox', 'aria-label': this.t('Suggestions') } });
    menu.hidden = true;
    const busy = box.createDiv({ cls: 'tangrow-ai-busy', attr: { role: 'status' } });
    const notes = box.createDiv({ cls: 'tangrow-ai-note-sessions' });
    const chips = box.createDiv({ cls: 'tangrow-ai-chips' });
    const scope = box.createDiv({ cls: 'tangrow-ai-scope tangrow-muted', attr: { role: 'status' } });
    if (this.extras) box.createDiv({ cls: 'tangrow-muted', text: this.extras.warning() });
    const input = box.createEl('textarea', {
      cls: 'tangrow-ai-input',
      attr: { rows: '2', 'aria-label': this.t('Message to AI'), placeholder: this.t('Ask anything · / tasks · @ add notes') }
    });
    const popover = box.createDiv({ cls: 'tangrow-ai-model-popover' });
    popover.hidden = true;
    // Model ▾ · Thinking · ◔ 12% | Send (docs/AI-WORKSPACE.md 3.1).
    const footer = box.createDiv({ cls: 'tangrow-ai-composer-footer' });
    const toolbar = footer.createDiv({ cls: 'tangrow-ai-model-bar' });
    const send = this.ui.button(footer, 'Send', () => this.submit(), { level: 'primary', icon: 'arrow-up', cls: 'tangrow-ai-send' });
    const hint = box.createDiv({ cls: 'tangrow-ai-context-hint', attr: { role: 'status' } });
    const error = box.createDiv({ cls: 'tangrow-ai-composer-error', attr: { role: 'status' } });
    this.composer = { input, chips, menu, send, error, scope, notes, busy };
    this.modelBar?.dispose();
    this.modelBar = new ModelBar({
      host: this.host, ui: this.ui, sessions: this.sessions, session: () => this.session,
      question: () => (input.value.startsWith('/') ? '' : input.value), changed: () => this.syncComposer()
    }, toolbar, popover, hint);
    input.value = this.draft;
    input.addEventListener('input', () => {
      // Leaving the command (clearing the /) puts the text set aside back instead.
      const held = this.heldBy.get(this.session.id);
      if (held !== undefined && !input.value.startsWith('/')) {
        this.heldBy.delete(this.session.id);
        input.value = input.value.trim() ? `${held}\n${input.value}` : held;
      }
      const command = input.value.startsWith('/') || this.draft.startsWith('/');
      this.draft = input.value;
      error.textContent = '';
      this.updateMenu();
      this.modelBar?.render();
      // The command card follows what is typed after `/`; conversation sources show otherwise.
      if (command) this.syncComposer();
    });
    input.addEventListener('keydown', (event) => this.onInputKey(event as KeyboardEvent));
    // Typing here is never a review: ⌘↵ does not apply a proposal from the chat input (docs/AI-WORKSPACE.md 3.5).
    input.addEventListener('focus', () => { this.reviewFocus = null; });
    this.syncComposer();
  }

  /**
   * Whether the open conversation can ask: AI is on and it has a model (its own, the last one chosen, or the default
   * connection's). Not the same as `aiReady()`, which checks the default connection that organizing tasks use: a
   * conversation on another working service can still ask while that default needs a key.
   */
  private chatReady(): boolean {
    return this.host.settings.aiEnabled && !!this.host.resolveChatChoice(this.session.choice(), this.sessions.lastChoice);
  }

  private syncComposer(): void {
    const composer = this.composer;
    if (!composer) return;
    const ready = this.host.aiReady() || this.chatReady();
    composer.input.disabled = !ready;
    composer.send.disabled = !ready || this.busy();
    composer.chips.empty();
    composer.scope.empty();
    this.modelBar?.render();
    this.renderBusy(composer.busy);
    this.renderNoteSessions(composer.notes);
    // A `/task` shows the task, what it works on and whether a capture is saved first; anything else is a question
    // about the conversation's sources.
    const state = this.commandState();
    if (state) this.renderCommand(composer.chips, state);
    else this.renderSources(composer.chips, composer.scope);
    const slash = this.ui.userButton(composer.chips, '/', () => this.openCommandMenu(), { level: 'text', cls: 'tangrow-ai-slash', title: this.t('Organizing tasks') });
    slash.setAttribute('aria-label', this.t('Open the task menu'));
    slash.disabled = !ready;
  }

  /** The `/` in the composer: the command menu over what is typed, which becomes the text of the chosen task. */
  private openCommandMenu(): void {
    const input = this.composer?.input;
    if (!input || input.disabled) return;
    if (!input.value.startsWith('/')) {
      this.slashFrom = input.value;
      input.value = input.value.trim() ? `/ ${input.value}` : '/';
    }
    input.selectionStart = input.selectionEnd = 1;
    this.draft = input.value;
    input.focus();
    this.updateMenu();
  }

  /** The command typed in the composer, if the text starts with `/` and a name. */
  private commandState(): CommandState | null {
    const value = (this.composer?.input.value ?? this.draft).trim();
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(value);
    if (!match) return null;
    const runnable = this.host.organizeTasks();
    const command = findCommand(match[1]!, runnable);
    if (!command) {
      const suggestion = suggestCommand(match[1]!, runnable);
      return { kind: 'unknown', name: match[1]!, ...(suggestion ? { suggestion } : {}) };
    }
    const text = (match[2] ?? '').trim();
    return { kind: 'command', command, text, ...this.commandTarget(command.task, text) };
  }

  /**
   * What a typed task will work on: text after the command is saved as a capture first (for the tasks that take
   * text); otherwise the object picked with @ or the picker, else what is open. Missing says what to pick.
   */
  private commandTarget(task: string, text: string): { target: RunTarget | null; capture: boolean; missing?: 'note' | 'card' | 'project'; problem?: string } {
    const action = commandAction(task);
    if (text) {
      if (!TEXT_TASKS.has(task)) return { target: null, capture: false, problem: 'This task takes no text. Remove the text after the command.' };
      return { target: task === 'daily-review' ? { path: null, name: this.t('Today') } : { path: null, name: preview(text) }, capture: true };
    }
    if (this.picked?.task === task) return { target: this.picked.target, capture: false };
    const target = this.defaultTarget(task, this.dismissed?.task === task ? this.dismissed.path : undefined);
    if (target || !action || action.target === 'inbox' || action.target === 'none') return { target, capture: false };
    return { target: null, capture: false, missing: action.target };
  }

  /**
   * What a task works on when nothing was picked: the open capture (or else the whole inbox), the open note and its
   * selection, the open card, the project of the open note, or the period. `skip` is a default the user removed.
   */
  private defaultTarget(task: string, skip?: string | null): RunTarget | null {
    const action = commandAction(task);
    if (!action) return null;
    if (action.target === 'none') return { path: null, name: PERIOD_NAMES[task] ? this.t(PERIOD_NAMES[task]) : '' };
    if (action.target === 'inbox') {
      const capture = this.activeCapture();
      return capture && capture.path !== skip ? { path: capture.path, name: capture.name, anchor: { path: capture.path, kind: 'note' } } : { path: null, name: this.t('Inbox') };
    }
    const note = this.openNote();
    if (!note || note.path === skip) return null;
    // A project task works on the project's own note; anything else would send this excluded note (#323).
    if (note.excluded && action.target !== 'project') return null;
    if (action.target === 'card') return note.kind === 'card' ? { path: note.path, name: note.name, anchor: { path: note.path, kind: 'card' } } : null;
    // The project's own note, so a retry runs on the same project even if this note moves to another one.
    if (action.target === 'project') return note.project && note.project.path !== skip ? { path: note.project.path, name: note.project.name, anchor: { path: note.project.path, kind: 'note' } } : null;
    if (note.focus) {
      return { path: note.path, name: this.t('{name} · selection', { name: note.name }), focus: { focus: note.focus, ...(note.section ? { section: note.section } : {}) }, anchor: { path: note.path, kind: 'selection' } };
    }
    return { path: note.path, name: note.name, anchor: { path: note.path, kind: note.kind === 'wiki' ? 'topic' : note.kind === 'card' ? 'card' : 'note' } };
  }

  /** The open Markdown note, with its selection; not a Bases file or another kind of view. */
  private openNote(): NoteFocus | null {
    const note = this.host.noteFocus(this.view.leaf);
    return note && note.path.toLowerCase().endsWith('.md') ? note : null;
  }

  /**
   * The command card above the input (docs/AI-WORKSPACE.md 3.5): the task, its object (removable) and whether a
   * capture is saved first; a picker when the object is missing; for an unknown command, the likely one.
   */
  private renderCommand(box: HTMLElement, state: CommandState): void {
    const card = box.createDiv({ cls: 'tangrow-ai-command', attr: { role: 'status' } });
    if (state.kind === 'unknown') {
      card.createDiv({ cls: 'tangrow-ai-command-title', text: this.t('Unknown command /{name}.', { name: state.name }) });
      const row = card.createDiv({ cls: 'tangrow-ai-command-row' });
      const suggestion = state.suggestion;
      if (suggestion) {
        const name = this.commandName(suggestion);
        this.ui.userButton(row, this.t('Use /{name}', { name }), () => this.replaceCommand(name), { level: 'text', icon: 'corner-down-left' });
      }
      row.createSpan({ cls: 'tangrow-muted', text: this.t('Type / to see all tasks.') });
      return;
    }
    const action = commandAction(state.command.task)!;
    const title = card.createDiv({ cls: 'tangrow-ai-command-title' });
    icon(title, action.icon);
    title.createEl('strong', { text: this.t(action.label) });
    const target = state.target;
    if (target?.name) {
      const chip = title.createSpan({ cls: 'tangrow-ai-chip', text: target.name, attr: { title: target.path ?? target.name } });
      if (!state.capture && (target.path !== null || this.picked?.task === state.command.task)) {
        this.ui.button(chip, 'Remove', () => this.dropTarget(state.command.task, target), { level: 'text', icon: 'x', cls: 'tangrow-ai-chip-remove' })
          .setAttribute('aria-label', this.t('Remove {name}', { name: target.name }));
      }
    }
    if (state.problem) { card.createDiv({ cls: 'tangrow-ai-command-problem', text: this.t(state.problem) }); return; }
    if (state.capture) {
      card.createDiv({ cls: 'tangrow-muted', text: this.t(state.command.task === 'daily-review'
        ? 'Saves the text as 1 capture first; the review includes it.'
        : 'Saves the text as 1 capture first, then runs on it.') });
    } else if (state.missing) {
      const row = card.createDiv({ cls: 'tangrow-ai-command-row' });
      row.createSpan({ text: this.t(PICK_LABELS[state.missing]) });
      for (const candidate of this.targetCandidates(state.missing, '', 5)) {
        this.ui.userButton(row, candidate.name, () => this.pickTarget(state.command.task, state.missing!, candidate), { level: 'text', cls: 'tangrow-ai-command-pick', title: candidate.path });
      }
      row.createSpan({ cls: 'tangrow-muted', text: this.t('or type @ to search') });
    } else card.createDiv({ cls: 'tangrow-muted', text: this.t(action.hint) });
  }

  /** The command as the user's language writes it. */
  private commandName(command: PanelCommand): string { return this.host.settings.language === 'zh-CN' ? command.zh : command.en; }

  private replaceCommand(name: string): void {
    const input = this.composer?.input;
    if (!input) return;
    const rest = input.value.replace(/^\s*\/\S*\s*/u, '');
    input.value = `/${name} ${rest}`;
    this.draft = input.value;
    this.resetMenu();
    if (this.composer) this.composer.error.textContent = '';
    this.syncComposer();
    input.focus();
  }

  /** Removes the object: a picked one goes back to the default; a default one is left out (the inbox, or pick another). */
  private dropTarget(task: string, target: RunTarget): void {
    if (this.picked?.task === task) this.picked = null;
    else this.dismissed = { task, path: target.path };
    this.syncComposer();
  }

  private pickTarget(task: string, kind: 'inbox' | 'note' | 'card' | 'project', picked: { path: string; name: string }): void {
    this.picked = { task, target: { path: picked.path, name: picked.name, anchor: { path: picked.path, kind: kind === 'card' ? 'card' : 'note' } } };
    // The task is chosen once its object is: Enter now runs it instead of choosing the command again.
    this.resetMenu();
    if (this.composer) this.composer.error.textContent = '';
    this.syncComposer();
    this.composer?.input.focus();
  }

  /** What a task can work on, for the picker and @: pending captures, notes, cards or projects. */
  private targetCandidates(kind: 'inbox' | 'note' | 'card' | 'project', query: string, limit: number): Array<{ path: string; name: string }> {
    if (kind === 'inbox') return this.pendingCaptures().filter((capture) => capture.name.toLowerCase().includes(query.toLowerCase()) && !this.host.aiExcluded(capture.path)).slice(0, limit);
    return this.host.searchTaskTargets?.(kind, query, limit) ?? (kind === 'note' ? this.host.searchNotes(query, limit) : []);
  }

  /**
   * The conversation's sources, each removable; the open note as a suggestion until added; "Add source"; and above
   * the input what a follow-up will send without a new preview (docs/AI-WORKSPACE.md 4.1).
   */
  private renderSources(chips: HTMLElement, scope: HTMLElement): void {
    const conversation = this.session;
    if (this.sessions.locked(conversation)) {
      scope.textContent = this.t('A source is now excluded from AI. Start a new conversation to keep asking.');
      return;
    }
    const labels = chatSourceLabels(conversation.sources);
    for (const source of conversation.sources) {
      const passage = source.focus !== undefined || !!source.excerpt;
      const name = labels.get(source.path) ?? source.name;
      const label = passage ? this.t('{name} · selection', { name }) : name;
      const chip = chips.createSpan({ cls: 'tangrow-ai-chip', attr: { title: source.focus ?? (source.excerpt ? `${source.excerpt.head}…${source.excerpt.tail}` : source.path) } });
      chip.addClass('tangrow-ai-source-chip');
      chip.createSpan({ cls: 'tangrow-ai-chip-label', text: label });
      this.ui.button(chip, 'Remove', () => { conversation.removeSource(source.path); this.sessions.changed(conversation); }, { level: 'text', icon: 'x', cls: 'tangrow-ai-chip-remove' })
        .setAttribute('aria-label', this.t('Remove {name}', { name: label }));
    }
    const note = this.host.noteFocus(this.view.leaf);
    if (note && !note.excluded && !conversation.has(note.path) && note.path.toLowerCase().endsWith('.md')) {
      const suggestion: ChatSource = { path: note.path, name: note.name, ...(note.focus ? { focus: note.focus } : {}), ...(note.section ? { section: note.section } : {}) };
      const label = note.focus ? this.t('{name} · selection', { name: note.name }) : note.name;
      this.ui.userButton(chips, this.t('Add {name}', { name: label }), () => { conversation.addSource(suggestion); this.sessions.changed(conversation); },
        { level: 'text', icon: 'plus', cls: 'tangrow-ai-chip-suggestion', title: note.path });
    }
    if (!conversation.sources.some(source => source.focus !== undefined || source.excerpt)) {
      this.extras?.lookup?.(chips, () => {
        const draft = this.draft;
        const title = this.sessionTitle(conversation);
        return {
          id: conversation.id, get title() { return conversation.title ?? title; }, draft,
          selected: conversation.sources.map(source => source.path), anchor: conversation.anchor?.path,
          sent: question => {
            if (this.sessions.get(conversation.id) !== conversation) return;
            if (draft.trim() !== question || this.drafts.get(conversation.id) !== draft) return;
            this.drafts.delete(conversation.id);
            if (this.sessionId === conversation.id && this.composer?.input.value === draft) this.composer.input.value = '';
          }
        };
      });
    }
    this.ui.button(chips, 'Add source', () => this.openSourceMenu(), { level: 'text', icon: 'at-sign', cls: 'tangrow-ai-add-source' });
    // Earlier questions, answers and run results go out with every turn, also once the last source is removed: they
    // can repeat note text, so the line says so even when no note is attached.
    const history = conversation.history();
    const withoutSources = !conversation.sources.length && history.length > 0;
    if (withoutSources || conversation.followUpWithoutPreview(this.host.chatServiceLabel(this.modelBar?.choice() ?? null))) {
      const tokens = (withoutSources ? 0 : conversation.sourceTokens) + estimateTokens(history.map((entry) => `${entry.question}\n${entry.answer}`).join('\n'));
      const parts = conversation.sources.map((source) => {
        const name = labels.get(source.path) ?? source.name;
        return this.t(source.focus !== undefined || source.excerpt ? '{name} selection' : '{name} full text', { name });
      });
      if (history.length) parts.push(this.t('earlier turns'));
      scope.textContent = this.t('Will send: {list} · about {tokens}', { list: parts.join(this.t(', ')), tokens: compactTokens(tokens) });
    }
  }

  /** Another conversation is generating or running a task: only one request runs at a time, so the user can wait or stop it. */
  private renderBusy(box: HTMLElement): void {
    box.empty();
    const busy = this.sessions.busy;
    if (!busy || busy.session.id === this.sessionId) return;
    const other = busy.session;
    box.createSpan({ cls: 'tangrow-muted', text: this.t('“{title}” is generating', { title: this.sessionTitle(other) }) });
    this.ui.button(box, 'Open it', () => this.openSession(other), { level: 'text' });
    this.ui.button(box, 'Stop it', () => { if (busy.turn) this.sessions.stop(busy.turn); else if (busy.run) this.sessions.stopRun(busy.run); }, { level: 'text', icon: 'square' });
  }

  /** "This note has N conversations" when the open note is the anchor or a source of conversations besides this one. */
  private renderNoteSessions(box: HTMLElement): void {
    box.empty();
    const note = this.host.noteFocus(this.view.leaf);
    if (!note) return;
    const related = this.sessions.list().filter((session) => session.involves(note.path));
    if (!related.some((session) => session.id !== this.sessionId)) return;
    this.ui.userButton(box, this.t(related.length === 1 ? 'This note has 1 conversation' : 'This note has {count} conversations', { count: related.length }),
      () => this.toggleList(true, note.path), { level: 'text', icon: 'messages-square', cls: 'tangrow-ai-note-sessions-button', title: note.path });
  }

  /** "Add source": puts `@` at the caret so the note menu opens there. */
  private openSourceMenu(): void {
    const input = this.composer?.input;
    if (!input || input.disabled) return;
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const insert = before && !/\s$/u.test(before) ? ' @' : '@';
    input.value = `${before}${insert}${input.value.slice(caret)}`;
    input.selectionStart = input.selectionEnd = caret + insert.length;
    this.draft = input.value;
    input.focus();
    this.updateMenu();
  }

  /** Busy with a run or a turn (in any conversation, any window) or saving a capture: one foreground request at a time. */
  private busy(): boolean { return Boolean(this.sessions.busy) || this.sending; }

  /**
   * Starts a new conversation (＋, or "Ask AI" in the editor with the note or passage as its source and anchor). The
   * previous one stays in the list; text typed into an empty one moves along.
   */
  startConversation(sources: ChatSource[]): void {
    const previous = this.session;
    // A conversation still saving its /file capture keeps its command: the run joins it once the capture is saved.
    const moving = this.blank(previous) && !this.submitting.has(previous.id);
    const carried = moving ? this.draft : '';
    // A question set aside for a no-text task moves along with the draft that holds the command.
    const held = moving ? this.heldBy.get(previous.id) : undefined;
    const session = this.sessions.create(sources);
    this.mine.add(session.id);
    if (carried) {
      this.drafts.set(session.id, carried);
      this.drafts.delete(previous.id);
    }
    if (held !== undefined) {
      this.heldBy.set(session.id, held);
      this.heldBy.delete(previous.id);
    }
    // So does the object picked for the command (or the default object removed from it): the task works on the same note.
    const picked = moving ? this.pickedBy.get(previous.id) : undefined;
    if (picked) { this.pickedBy.set(session.id, picked); this.pickedBy.delete(previous.id); }
    const dismissed = moving ? this.dismissedBy.get(previous.id) : undefined;
    if (dismissed) { this.dismissedBy.set(session.id, dismissed); this.dismissedBy.delete(previous.id); }
    this.openSession(session);
    this.composer?.input.focus();
  }

  private pendingCaptures(): CaptureSummary[] {
    return this.host.snapshot(this.view.leaf).captures.filter((capture) => !capture.processed && !capture.processing).sort((a, b) => b.created - a.created);
  }

  /** The open note, when it is a capture still waiting to be sorted. */
  private activeCapture(): { path: string; name: string } | null {
    const note = this.openNote();
    return note && !note.excluded && this.pendingCaptures().some((capture) => capture.path === note.path) ? { path: note.path, name: note.name } : null;
  }

  private updateMenu(): void {
    const composer = this.composer;
    if (!composer) return;
    const value = composer.input.value;
    const caret = composer.input.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const command = /^\/(\S*)$/u.exec(before);
    const mention = /(^|\s)@([^\s@]*)$/u.exec(before);
    const state = value.startsWith('/') ? this.commandState() : null;
    if (command) {
      // Every organizing task, filtered by command or task name in either language (docs/AI-WORKSPACE.md 3.3).
      this.menu = { kind: 'command', items: filterCommands(command[1]!, this.host.organizeTasks()), index: 0 };
    } else if (mention && state?.kind === 'command' && /^\/\S+\s+@[^\s@]*$/u.test(before)) {
      // Right after a `/task`, @ picks what it works on; an @ later in the task's text is just text.
      const kind = commandAction(state.command.task)?.target;
      const items = kind && kind !== 'none' ? this.targetCandidates(kind, mention[2]!, 8) : [];
      this.menu = items.length ? { kind: 'target', items, index: 0, start: before.length - mention[2]!.length - 1 } : null;
    } else if (mention && !value.startsWith('/') && !this.sessions.locked(this.session)) {
      // In a question, @ adds a note as a source (docs/AI-WORKSPACE.md 4.1).
      const items = this.host.searchNotes(mention[2]!, 8);
      this.menu = items.length ? { kind: 'source', items, index: 0, start: before.length - mention[2]!.length - 1 } : null;
    } else this.menu = null;
    this.renderMenu();
  }

  private renderMenu(): void {
    const composer = this.composer;
    if (!composer) return;
    const menu = this.menu;
    composer.menu.empty();
    composer.menu.hidden = !menu;
    if (!menu) return;
    if (!menu.items.length) {
      composer.menu.createDiv({ cls: 'tangrow-muted tangrow-ai-menu-empty', text: this.t('No matching task.') });
      return;
    }
    const labels = menu.kind === 'command'
      ? menu.items.map((entry) => `/${this.commandName(entry)} · ${this.t(commandAction(entry.task)?.label ?? entry.task)}`)
      : menu.items.map((note) => `@${note.name}`);
    labels.forEach((label, index) => {
      const hint = menu.kind === 'command' ? this.t(commandAction(menu.items[index]!.task)?.hint ?? '') : (menu.items[index] as { path: string }).path;
      const option = this.ui.userButton(composer.menu, label, () => this.choose(index), { level: 'text', cls: 'tangrow-ai-menu-item', title: hint });
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === menu.index));
    });
  }

  private choose(index: number): void {
    const composer = this.composer;
    const menu = this.menu;
    if (!composer || !menu) return;
    const input = composer.input;
    if (menu.kind === 'command') {
      const entry = menu.items[index];
      if (!entry) return;
      // Text typed before the menu opened becomes the task's text; the card then shows what will run.
      const rest = input.value.replace(/^\/\S*\s*/u, '');
      // A task that takes no text sets the typed text aside instead of refusing to run with it.
      const hold = !TEXT_TASKS.has(entry.task) && rest.trim() ? rest : null;
      // Text set aside earlier stays set aside when the user switches to another task; later text joins it.
      if (hold !== null) {
        const earlier = this.heldBy.get(this.session.id);
        this.heldBy.set(this.session.id, earlier && earlier !== hold ? `${earlier}\n${hold}` : hold);
      }
      input.value = `/${this.commandName(entry)} ${hold === null ? rest : ''}`;
      this.draft = input.value;
      this.picked = null;
      this.dismissed = null;
      composer.error.textContent = '';
      this.syncComposer();
    } else {
      const picked = menu.items[index];
      if (!picked) return;
      const caret = input.selectionStart ?? input.value.length;
      // Only the mention goes, with one of the spaces around it; line breaks and indentation elsewhere stay.
      const before = input.value.slice(0, menu.start);
      const after = input.value.slice(caret);
      input.value = /[ \t]$/u.test(before) && /^[ \t]/u.test(after) ? `${before}${after.slice(1)}` : `${before}${after}`;
      this.draft = input.value;
      if (menu.kind === 'target') {
        const state = this.commandState();
        const kind = state?.kind === 'command' ? commandAction(state.command.task)?.target : undefined;
        if (state?.kind === 'command' && kind && kind !== 'none') {
          this.pickTarget(state.command.task, kind, picked);
          this.renderTop();
          return;
        }
      } else {
        this.session.addSource({ path: picked.path, name: picked.name });
        this.sessions.changed(this.session);
      }
      this.syncComposer();
      this.renderTop();
    }
    this.resetMenu();
    input.focus();
  }

  private closeMenu(): void {
    const input = this.composer?.input;
    // The "/" button put the menu over the text typed before; closing it without a choice gives that text back.
    // A name typed to filter the menu counts as part of the overlay too.
    if (input && this.slashFrom !== null && input.value.startsWith('/') && input.value.replace(/^\/\S* ?/u, '') === this.slashFrom) {
      input.value = this.slashFrom;
      this.draft = input.value;
      this.syncComposer();
    }
    this.resetMenu();
  }

  private resetMenu(): void {
    this.slashFrom = null;
    this.menu = null;
    this.renderMenu();
  }

  private onInputKey(event: KeyboardEvent): void {
    const input = this.composer?.input;
    if (!input || event.currentTarget !== input) return;
    // Keys that finish an IME composition belong to the input method, not to the composer.
    if (event.isComposing || event.keyCode === 229) return;
    const menu = this.menu;
    if (menu) {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.closeMenu(); return; }
      if (menu.items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        menu.index = (menu.index + (event.key === 'ArrowDown' ? 1 : menu.items.length - 1)) % menu.items.length;
        this.renderMenu();
        return;
      }
      if (menu.items.length && (event.key === 'Enter' || event.key === 'Tab')) { event.preventDefault(); this.choose(menu.index); return; }
    }
    if (event.key === 'ArrowUp' && !input.value && this.history.length) {
      event.preventDefault();
      input.value = this.history[this.history.length - 1]!;
      this.draft = input.value;
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      void this.submit();
    }
  }

  /** Esc stops the open conversation's run or turn; ⌘K and ⌘↵ arrive through the view's scope (see mount). */
  private onPanelKey(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && this.modelBar?.close()) { event.preventDefault(); return; }
    const busy = this.sessions.busy;
    const here = busy?.session.id === this.sessionId ? busy : null;
    if (event.key === 'Escape' && here?.run) { event.preventDefault(); this.sessions.stopRun(here.run); }
    else if (event.key === 'Escape' && this.list.open) { event.preventDefault(); this.toggleList(false); }
    else if (event.key === 'Escape' && here?.turn) { event.preventDefault(); this.sessions.stop(here.turn); }
  }

  /** The AI page is the one showing in the sidebar. */
  private shown(): boolean {
    return Boolean(this.root && this.root.isConnected !== false && !this.root.closest?.('[hidden]'));
  }

  /** The run whose proposal has the focus now: the DOM's focus where there is one, else the last area focused. */
  private focusedReview(): string | null {
    const doc = this.root?.ownerDocument;
    if (doc && 'activeElement' in doc) {
      const active = doc.activeElement as HTMLElement | null;
      if (!active || !this.root?.contains?.(active)) return null;
      return active.closest?.('[data-review]')?.getAttribute('data-review') ?? null;
    }
    return this.reviewFocus;
  }

  /**
   * ⌘↵: applies the checked items of the proposal whose review area has the focus; false when none has it (in the
   * chat input, for one), so the key does nothing there (docs/AI-WORKSPACE.md 3.5).
   */
  private applyFocused(): boolean {
    const key = this.focusedReview();
    const run = key ? this.session.runs.find((entry) => this.runKey(entry) === key) : undefined;
    if (!run?.proposalId) return false;
    const engine = this.host.engine;
    const stored = engine.proposal(run.proposalId);
    if (!stored || !stored.proposal.changes.length || engine.expired(stored) || !this.checked(stored).size) return false;
    void this.apply(run);
    return true;
  }

  /**
   * Plain text is a question in the current conversation (docs/AI-WORKSPACE.md 3.5, decision 1). `/task` runs on its
   * object, or on the text after it saved as a new capture first: `/file text` keeps a thought and files it. The text
   * stays in the composer until the capture is saved; a retry of that run uses the same capture.
   */
  private async submit(): Promise<void> {
    const composer = this.composer;
    if (!composer) return;
    const typed = composer.input.value.trim();
    // A question needs the conversation's model; a `/task` needs the default connection, which organizing uses.
    if (!(typed.startsWith('/') ? this.host.aiReady() : this.chatReady())) {
      if (typed.startsWith('/') && this.chatReady()) composer.error.textContent = this.t('Tasks use the default connection. Set it up in AI settings first.');
      return;
    }
    if (this.busy()) {
      const other = this.sessions.busy;
      if (other && other.session.id !== this.sessionId) composer.error.textContent = this.t('“{title}” is generating. Wait for it or stop it.', { title: this.sessionTitle(other.session) });
      return;
    }
    const raw = composer.input.value.trim();
    if (!raw) return;
    const state = raw.startsWith('/') ? this.commandState() : null;
    if (!state) {
      // Text that starts with / is a command being written, never a question, so it cannot go out unpreviewed.
      if (raw.startsWith('/')) { composer.error.textContent = this.t('Unknown command. Type / to see the tasks.'); return; }
      await this.ask(raw);
      return;
    }
    if (state.kind === 'unknown') {
      composer.error.textContent = state.suggestion
        ? this.t('Unknown command /{name}. Did you mean /{suggestion}?', { name: state.name, suggestion: this.commandName(state.suggestion) })
        : this.t('Unknown command. Type / to see the tasks.');
      return;
    }
    if (state.problem) { composer.error.textContent = this.t(state.problem); return; }
    if (!state.target) { composer.error.textContent = this.t(MISSING_ERRORS[state.missing ?? 'note']); return; }
    const task = state.command.task;
    let target = state.target;
    let capture: string | undefined;
    const submitted = composer.input.value;
    // The run joins the conversation it was typed in, even if another one is opened while the capture is saved.
    const session = this.session;
    // The object chosen for this command; one picked for a new command typed while the capture is saved stays.
    const picked = this.pickedBy.get(session.id);
    const dismissed = this.dismissedBy.get(session.id);
    this.sending = true;
    this.syncComposer();
    try {
      if (state.capture) {
        this.submitting.add(session.id);
        try { capture = await this.host.captureText(state.text); } finally { this.submitting.delete(session.id); }
        if (task !== 'daily-review') target = { path: capture, name: noteName(capture), anchor: { path: capture, kind: 'note' } };
      }
      this.history.push(raw);
      // Typing that continued while the capture was saved is not part of it, so it stays in the composer. The panel
      // may have been remounted meanwhile, so the kept draft and the current field are both checked.
      if (this.drafts.get(session.id) === submitted) this.drafts.delete(session.id);
      const current = this.composer?.input ?? composer.input;
      if (this.sessionId === session.id && current.value === submitted) current.value = '';
      if (this.pickedBy.get(session.id) === picked) this.pickedBy.delete(session.id);
      if (this.dismissedBy.get(session.id) === dismissed) this.dismissedBy.delete(session.id);
      const held = this.heldBy.get(session.id);
      if (held !== undefined) {
        this.heldBy.delete(session.id);
        // Text typed meanwhile stays; the question set aside comes back before it.
        const typed = this.drafts.get(session.id) ?? '';
        const merged = typed.trim() ? `${held}\n${typed}` : held;
        this.drafts.set(session.id, merged);
        if (this.sessionId === session.id) current.value = merged;
      }
    } catch (error) {
      composer.error.textContent = describeError(this.host.settings.language, error);
      return;
    } finally {
      this.sending = false;
      this.syncComposer();
    }
    // Another window may have started a request while the capture was saved: say where the capture is.
    if (capture && this.sessions.busy) { composer.error.textContent = this.t('The capture is saved, but another request is running. When it finishes, pick it with @ and run the task again.'); return; }
    await this.start(task, target, capture && task !== 'daily-review' ? { capture } : {}, session);
  }

  // Conversation (docs/AI-WORKSPACE.md 4) -----------------------------------------------------------------------

  /**
   * Asks the current conversation. The question moves into the feed; if no answer comes (cancelled, stopped,
   * failed) it returns to an empty composer. Needs access; existing turns stay readable and copyable without it.
   */
  private async ask(question: string): Promise<void> {
    const composer = this.composer;
    if (!composer) return;
    if (!this.host.access.canUse()) { composer.error.textContent = this.t('Activate Tangrow to use this feature.'); return; }
    const session = this.session;
    if (this.sessions.locked(session)) { composer.error.textContent = this.t('A source is now excluded from AI. Start a new conversation to keep asking.'); return; }
    if (this.sessions.busy || this.sending) return;
    // Over the model's window nothing is sent and the question stays in the composer (docs/AI-WORKSPACE.md 4.6).
    const bar = this.modelBar;
    if (!bar) return;
    this.sending = true;
    let usage;
    try { usage = await bar.check(); } finally { this.sending = false; }
    // The panel was closed or drawn again while the sources were read: the model shown when Send was pressed is gone,
    // so nothing is sent rather than letting the turn fall back to another service.
    if (this.modelBar !== bar) return;
    if (usage?.level === 'over') { composer.error.textContent = this.t(CHAT_TOO_LONG); return; }
    if (this.sessions.busy || this.session !== session || composer.input.value.trim() !== question) return;
    // The model shown is the one used, and the conversation keeps it (docs/AI-WORKSPACE.md 4.6). A conversation whose
    // own model is no longer set up never moves to another one unasked: the user picks the replacement.
    const choice = bar.choice();
    const saved = session.choice();
    const blocked = bar.blocked();
    if (blocked) { composer.error.textContent = blocked; return; }
    if (choice && !saved) Object.assign(session, { connection: choice.connection, model: choice.model, effort: choice.effort });
    this.history.push(question);
    const submitted = composer.input.value;
    if (this.draft === submitted) this.draft = '';
    if (composer.input.value === submitted) composer.input.value = '';
    this.menu = null;
    this.renderMenu();
    const turn = this.sessions.ask(session, question, (settled) => this.settled(session, settled));
    this.revealLatest();
    await turn;
  }

  /**
   * A turn ended. If no answer came (cancelled, stopped, failed) the question returns to that conversation's
   * composer for a retry, unless something else was typed there meanwhile.
   */
  private settled(session: ChatSession, turn: ChatTurn): void {
    if (turn.state !== 'answered' && !(this.drafts.get(session.id) ?? '').trim()) {
      const input = this.sessionId === session.id ? this.composer?.input : undefined;
      if (!input || !input.value.trim()) {
        this.drafts.set(session.id, turn.question);
        if (input) input.value = turn.question;
      }
    }
    if (this.root && this.sessionId === session.id) this.revealLatest();
  }

  /**
   * Brings the newest turn into view. The sidebar scrolls as a whole and the composer sticks to its bottom, so a
   * new answer would otherwise sit under the composer, out of sight.
   */
  private revealLatest(): void {
    const scroller = this.scroller();
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }

  /** The element that scrolls the panel (the sidebar's content), if any. */
  private scroller(): HTMLElement | null {
    const view = this.root?.ownerDocument?.defaultView;
    for (let element = this.root?.parentElement ?? null; element && view; element = element.parentElement ?? null) {
      const overflow = view.getComputedStyle(element).overflowY;
      if (overflow === 'auto' || overflow === 'scroll') return element;
    }
    return null;
  }

  private keepScroll(render: () => void): void {
    const scroller = this.scroller();
    const top = scroller?.scrollTop;
    render();
    if (scroller && top !== undefined && scroller.scrollTop !== top) scroller.scrollTop = top;
  }

  private renderTurn(feed: HTMLElement, turn: ChatTurn): void {
    const id = this.session.id;
    const open = this.openEvidence.get(id) ?? new Set<string>();
    this.openEvidence.set(id, open);
    renderChatTurn(feed, turn, {
      ui: this.ui, t: this.t.bind(this), open,
      openNote: (path, subpath) => { void this.host.openNote(path, undefined, subpath ? `#${subpath}` : undefined).catch((error) => new Notice(describeError(this.host.settings.language, error))); },
      reveal: (evidence: Evidence) => {
        void this.host.revealChatQuote(evidence.path, evidence.quote, evidence.section)
          .then((found) => { if (!found) new Notice(this.t('The source has been updated since this answer. Opened the note instead.')); })
          .catch((error) => new Notice(describeError(this.host.settings.language, error)));
      },
      copy: (text) => { void navigator.clipboard.writeText(text).then(() => new Notice(this.t('Copied.'))); },
      stop: (target) => this.sessions.stop(target),
      resolveLink: (link, from) => this.host.resolveChatLink(link, from),
      elapsed: (target, element) => this.turnElapsed.set(target.id, element),
      rerender: () => this.renderFeed(),
      organize: { run: (action) => { void this.organizeAnswer(turn, action); }, disabled: this.organizeDisabled() },
      after: (block) => this.renderAnswerNote(block, turn)
    });
  }

  // From an answer to organizing (docs/AI-WORKSPACE.md 4.5) -------------------------------------------------------

  /** Another request runs, AI is not ready, or a note this conversation sent is excluded now (section 4.4). */
  private organizeDisabled(): boolean { return this.busy() || !this.host.aiReady() || this.sessions.locked(this.session); }

  // A host that cannot tell treats nothing as material (null means "is material", so no `??` here).
  private readonly judge = (path: string): NotMaterial | null => this.host.wikiMaterialCheck ? this.host.wikiMaterialCheck(path) : 'other';

  /**
   * "Compile into the Wiki": only this answer's evidence that is Wiki material, never the rest of the vault or the
   * queue. "Distill into cards": one note or passage of the evidence. The answer only says what to focus on.
   */
  private async organizeAnswer(turn: ChatTurn, action: AnswerAction): Promise<void> {
    if (this.organizeDisabled()) return;
    const session = this.session;
    this.answerNote = null;
    if (action === 'wiki-compile') {
      const scope = wikiScope(turn, this.judge);
      if (!scope.materials.length) {
        this.answerNote = { session: session.id, turn: turn.id, action, excluded: scope.excluded };
        this.renderFeed();
        return;
      }
      await this.compileFrom(session, turn, scope.materials, scope.excluded);
      return;
    }
    const { sources, excluded } = distillScope(turn, this.judge);
    if (!sources.length) {
      this.answerNote = { session: session.id, turn: turn.id, action, excluded };
      this.renderFeed();
      return;
    }
    const source = sources.length === 1 ? sources[0]! : await this.pick(sources.map((entry) => ({ ...entry, name: this.distillName(entry), detail: entry.path })), 'Pick the note or passage to distill');
    if (source) await this.distillFrom(session, turn, source);
  }

  private distillName(source: Pick<DistillSource, 'title' | 'focus'>): string {
    return source.focus !== undefined ? `${source.title} · ${this.t('selection')}` : source.title;
  }

  private pick<T extends { name: string; detail?: string }>(items: T[], placeholder: string): Promise<T | null> {
    return new PickModal<T>(this.view.app, (query) => {
      const needle = query.trim().toLowerCase();
      return items.filter((item) => !needle || item.name.toLowerCase().includes(needle) || item.detail?.toLowerCase().includes(needle));
    }, this.t(placeholder)).pick();
  }

  /** Asks before sending more than the conversation already sent; nothing new to send needs no question. */
  private consent(items: readonly ScopeItem[], signal: AbortSignal): Promise<boolean> {
    return items.length ? new ScopeConsentModal(this.view.app, items, this.t.bind(this)).ask(signal) : Promise.resolve(!signal.aborted);
  }

  private async compileFrom(session: ChatSession, turn: ChatTurn, materials: string[], excluded: Array<{ path: string; reason: NotMaterial }>): Promise<void> {
    if (this.busy()) return;
    const label = this.t('Compile into the Wiki');
    const names = materials.map(noteName).join(' · ');
    await this.sessions.runTask(session, {
      task: 'wiki-compile', path: null, name: names, title: `${label} · ${names}`, anchor: null,
      fromTurn: turn.id, hint: answerHint(turn), scope: materials, excluded,
      consent: (signal) => this.consent(wikiAddedScope(session, materials), signal)
    }, () => { if (this.root && this.sessionId === session.id) this.revealLatest(); });
  }

  private async distillFrom(session: ChatSession, turn: ChatTurn, source: DistillSource): Promise<void> {
    if (this.busy()) return;
    const name = this.distillName(source);
    await this.sessions.runTask(session, {
      task: 'distill-cards', path: source.path, name, title: `${this.t('Distill into cards')} · ${name}`, anchor: { path: source.path, kind: source.focus !== undefined ? 'selection' : 'note' },
      ...(source.focus !== undefined ? { focus: { focus: source.focus, ...(source.section ? { section: source.section } : {}) } } : {}),
      fromTurn: turn.id, hint: answerHint(turn),
      consent: (signal) => this.consent(distillAddedScope(session, source), signal)
    }, () => { if (this.root && this.sessionId === session.id) this.revealLatest(); });
  }

  /** Under the answer: no material to compile (pick one, never the whole vault), or no source to distill from. */
  private renderAnswerNote(block: HTMLElement, turn: ChatTurn): void {
    const note = this.answerNote;
    if (!note || note.session !== this.session.id || note.turn !== turn.id) return;
    const session = this.session;
    const box = block.createDiv({ cls: 'tangrow-ai-answer-note', attr: { role: 'status' } });
    if (note.action === 'wiki-compile') {
      this.ui.paragraph(box, 'This answer rests on no Wiki material. Pick a material to compile; nothing else is added.', 'tangrow-ai-note');
      if (note.excluded.length) this.ui.paragraph(box, this.t('Not material: {list}', { list: this.excludedList(note.excluded) }), 'tangrow-muted tangrow-ai-note');
      const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
      this.ui.button(actions, 'Pick a material…', async () => {
        const picked = await new PickModal<{ path: string; name: string; detail?: string }>(this.view.app,
          (query) => (this.host.searchWikiMaterials?.(query) ?? []).map((entry) => ({ ...entry, detail: entry.path })), this.t('Pick a material to compile')).pick();
        if (!picked || this.organizeDisabled()) return;
        this.answerNote = null;
        await this.compileFrom(session, turn, [picked.path], note.excluded);
      }, { level: 'text', icon: 'file-search', disabled: this.organizeDisabled() });
      return;
    }
    if (note.excluded.length) {
      if (note.excluded.every(({ reason }) => reason === 'card')) {
        this.ui.paragraph(box, 'This answer cites only existing cards. Cards cannot be distilled again.', 'tangrow-ai-note');
      } else {
        this.ui.paragraph(box, this.t('Cannot distill these sources: {list}', { list: this.excludedList(note.excluded) }), 'tangrow-ai-note');
      }
      return;
    }
    this.ui.paragraph(box, 'This answer has no source to trace back to. Save the text as a capture with /file first, then distill it.', 'tangrow-ai-note');
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Write /file', () => {
      this.answerNote = null;
      this.replaceCommand(this.host.settings.language === 'zh-CN' ? '归位' : 'file');
      this.renderFeed();
    }, { level: 'text', icon: 'inbox' });
  }

  private excludedList(excluded: ReadonlyArray<{ path: string; reason: string }>): string {
    return excluded.map((entry) => `${noteName(entry.path)} (${this.t(NOT_MATERIAL_LABELS[entry.reason as NotMaterial] ?? 'not Wiki material')})`).join(' · ');
  }

  // More: Claudian workflows -------------------------------------------------------------------------------------

  private renderMore(): void {
    const more = this.more;
    if (!more) return;
    const wasOpen = more.querySelector?.('details')?.hasAttribute('open') ?? false;
    more.empty();
    const details = more.createEl('details', { cls: 'tangrow-ai-more-details' });
    if (wasOpen || this.host.agentRun()) details.setAttribute('open', '');
    details.createEl('summary', { text: this.t(this.extras ? 'More' : 'More · Claudian') });
    this.renderWorkflows(details);
  }

  private renderWorkflows(root: HTMLElement): void {
    this.ui.sectionHeading(root, 'Vault workflows', 'Multi-step jobs that Claudian\'s agent carries out with this vault\'s folders and properties. Organizing tasks that cover a workflow replace it; they are in the / menu.');
    this.renderWorkflowButtons(root);
    const status = this.host.agentStatus();
    const usable = status !== 'missing' && status !== 'incompatible';
    if (!usable) {
      this.ui.paragraph(root, status === 'missing'
        ? 'Workflows run in Claudian, a separate community plugin that embeds Claude Code and other agents in Obsidian. It is desktop only.'
        : 'This Claudian version does not offer version 1 of its plugin API, which the workflow buttons need, so they stay off and nothing is sent to it. Update Claudian to a release whose plugin API reports version 1, then reopen this panel. The skills below work without it.', 'tangrow-muted');
      // window.open hands obsidian:// to the system, which may not route it back (#327): say where to look by hand.
      if (status === 'missing') this.ui.paragraph(root, 'If the link does not open Claudian, go to Settings → Community plugins → Browse in Obsidian and search for Claudian.', 'tangrow-muted');
    } else {
      this.renderWorkflowRun(root);
      this.ui.paragraph(root, status === 'idle'
        ? 'No Claudian chat is focused. Running a workflow opens Claudian; pick or start a chat there, then run it again.'
        : 'Jobs go to the chat that is focused in Claudian. Its agent edits files under Claudian\'s own permission settings, and each job that writes shows its plan and waits for your reply first.', 'tangrow-muted tangrow-ai-privacy');
    }
    // Skills are plain files in this vault: they need no Claudian API, and Claude Code reads them too (#326).
    const skills = root.createDiv({ cls: 'tangrow-ai-guide' });
    this.ui.sectionHeading(skills, 'Use them from the chat', 'Installs these workflows as vault skills in .claude/skills, so you can call them by typing / in Claudian or Claude Code. Existing skill files are left unchanged.');
    const row = skills.createDiv({ cls: 'tangrow-actions' });
    this.ui.button(row, 'Install skills', () => this.host.installAgentSkills(), { icon: 'package-plus' });
    if (usable) this.ui.button(row, 'Open Claudian', () => this.host.openAgent(), { icon: 'bot' });
    const guide = root.createDiv({ cls: 'tangrow-ai-guide' });
    this.ui.sectionHeading(guide, 'Agent guide', 'A plain description of this vault\'s folders and properties. Every workflow tells the agent to read it first.');
    this.ui.button(guide, 'Open agent guide', () => this.host.openAiGuide(), { icon: 'book-open', cls: 'tangrow-full-width' });
  }

  private renderWorkflowRun(root: HTMLElement): void {
    const run = this.host.agentRun();
    if (!run) return;
    const item = WORKFLOWS.find((entry) => entry.id === run.workflow);
    const card = root.createDiv({ cls: 'tangrow-ai-output', attr: { 'aria-live': 'polite' } });
    const heading = card.createDiv({ cls: 'tangrow-ai-output-heading' });
    icon(heading, run.state === 'running' ? 'loader' : 'sparkles');
    heading.createEl('strong', { text: this.t(item?.label ?? 'Workflow') });
    heading.createSpan({ cls: 'tangrow-muted', text: this.t(run.state === 'running' ? 'Running in Claudian' : run.state === 'delegated' ? 'Continue in Claudian' : 'Latest reply') });
    const body = card.createDiv({ cls: 'tangrow-ai-output-body' });
    const footer = card.createDiv({ cls: 'tangrow-ai-output-actions' });
    if (run.state === 'running') {
      body.addClass('is-streaming');
      body.textContent = this.t('Claudian is working. Answer its questions and permission requests in the chat; its reply appears here when the turn ends.');
      this.ui.button(footer, 'Open Claudian', () => this.host.openAgent(), { icon: 'bot' });
      this.ui.button(footer, 'Stop', () => this.host.stopWorkflow(), { icon: 'circle-stop' });
      return;
    }
    if (run.state === 'delegated') {
      body.textContent = this.t('Follow this workflow and read its reply in Claudian.');
      this.ui.button(footer, 'Continue in Claudian', () => this.host.openAgent(), { icon: 'bot' });
      this.ui.button(footer, 'Dismiss', () => this.host.stopWorkflow(), { icon: 'x' });
      return;
    }
    const text = run.reply;
    if (text) {
      // The reply can be steered by note text the agent read; render the safe subset, never Obsidian's processors.
      renderSafeReply(body, text);
      this.ui.button(footer, 'Copy', async () => { await navigator.clipboard.writeText(text); new Notice(this.t('Copied.')); }, { icon: 'copy' });
    } else body.textContent = this.t('The turn ended without a reply that could be read. Check the chat in Claudian.');
    this.ui.button(footer, 'Continue in Claudian', () => this.host.openAgent(), { icon: 'bot' });
    this.ui.button(footer, 'Dismiss', () => this.host.stopWorkflow(), { icon: 'x' });
  }

  /** One button per Claudian workflow no organizing task covers; each gathers its own context, like a task. */
  private renderWorkflowButtons(root: HTMLElement): void {
    const workflows = remainingWorkflows(WORKFLOWS, this.host.organizeTasks());
    if (!workflows.length) return;
    const status = this.host.agentStatus();
    const note = this.host.noteFocus(this.view.leaf);
    const grid = root.createDiv({ cls: 'tangrow-ai-task-grid' });
    const busy = this.sending || this.host.agentBusy();
    for (const item of workflows) {
      const reason = status === 'missing' ? 'Needs Claudian' : status === 'incompatible' ? 'Update Claudian'
        : item.needsNote && !note ? 'Open a Markdown note first' : item.needsNote && note?.excluded ? 'This note is excluded from AI features.' : '';
      const detail = !reason && item.needsNote && note ? { text: this.t('Reference note · {name}', { name: note.name }), title: note.path } : undefined;
      const button = grid.createEl('button', { cls: 'tangrow-ai-task', attr: { type: 'button', title: reason ? this.t(reason) : this.t(item.description) } });
      button.disabled = busy || Boolean(reason);
      icon(button, item.icon);
      button.createSpan({ cls: 'tangrow-ai-task-label', text: this.t(item.label) });
      if (reason) button.createSpan({ cls: 'tangrow-ai-task-note', text: this.t(reason) });
      else if (detail) button.createSpan({ cls: 'tangrow-ai-task-note', text: detail.text, attr: { title: detail.title } });
      button.setAttribute('aria-label', `${this.t(item.label)} · ${reason ? this.t(reason) : this.t(item.description)}`);
      button.addEventListener('click', () => { void this.runWorkflow(item); });
    }
    if (status === 'missing') this.ui.button(root, 'Find Claudian in Community plugins', () => { window.open(`obsidian://show-plugin?id=${CLAUDIAN_ID}`); }, { level: 'text', icon: 'external-link', cls: 'tangrow-ai-tasks-link' });
  }

  private async runWorkflow(item: Workflow): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.renderMore();
    try { await this.host.runWorkflow(item.id, this.view.leaf); }
    catch (error) { new Notice(describeError(this.host.settings.language, error)); }
    finally { this.sending = false; this.renderMore(); this.syncComposer(); }
  }
}
