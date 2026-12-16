import { MarkdownRenderer, Menu, Notice, Scope, type ItemView, type KeymapEventHandler } from 'obsidian';
import { CLAUDIAN_ID, WORKFLOWS, type Workflow } from './claudian';
import { ORGANIZE_ACTIONS, READ_ONLY_TASKS, remainingWorkflows, type OrganizeAction } from './engine/actions';
import { describeError } from './i18n';
import type { CaptureSummary, NoteSummary, SidebarHost } from './types';
import type { NoteFocus, OrganizeFocus, OrganizeTaskId } from './main';
import { SidebarUI, icon } from './ui';
import { CHANGE_KIND_LABELS, TASK_LABELS } from './engine/review-view';
import { initialSelection, reviewItems, selectionScale, toggleSelection, type ReviewItem } from './engine/review-model';
import type { StoredProposal } from './engine/runs';
import { REPORT_SECTION_LABELS, reportMarkdown } from './engine/run-report';
import type { ChatTurn } from './chat-conversation';
import { matchesSearch, noteName as sessionNoteName, orderSessions, type ChatSession } from './chat-sessions';
import { renderChatTurn, turnElapsed } from './ai-chat-view';
import { estimateTokens } from './engine/context';
import { ModelBar } from './ai-model-bar';
import { CHAT_TOO_LONG, type ChatSource, type Evidence } from './engine/chat';

type TaskId = OrganizeTaskId;

/**
 * Slash commands for the tasks that are live (docs/AI-ENGINE.md 16.4); later tasks join as they ship. `/file` with
 * no capture sorts the inbox; `/distill` with none uses the open note; `/review` needs none.
 */
const COMMANDS: ReadonlyArray<{ id: TaskId; names: readonly string[]; en: string; zh: string; hint: string }> = [
  { id: 'para-file', names: ['file', '归位'], en: 'file', zh: '归位', hint: 'Suggest where a capture belongs' },
  { id: 'distill-cards', names: ['distill', '提炼'], en: 'distill', zh: '提炼', hint: 'Draft cards from a capture or the open note' },
  { id: 'daily-review', names: ['review', '回顾'], en: 'review', zh: '回顾', hint: 'Draft today\'s review into your journal' }
];

type RunState = 'context' | 'generating' | 'waiting' | 'proposal' | 'empty' | 'applied' | 'undone' | 'cancelled' | 'stopped' | 'error';

interface PanelRun {
  id: number;
  task: TaskId;
  /** The capture or note; null for the daily review and for sorting the whole inbox. */
  path: string | null;
  name: string;
  state: RunState;
  started: number;
  /** Start of the current request; unset while a dialog waits for the user. */
  generating?: number;
  /** Items the last undo left alone because they were edited after writing. */
  undoSkipped?: number;
  /** Generation time of earlier requests in this run (the wiki batch makes several), without time spent in dialogs. */
  spent?: number;
  ended?: number;
  notes?: number;
  tokens?: number;
  service?: string;
  proposalId?: string;
  selected?: Set<string>;
  changeSetId?: string;
  applied?: { done: number; paused: number };
  error?: string;
  controller: AbortController;
  /** Runs a follow-up suggested by another run's proposal. */
  followUpOf?: string;
  /** The selected passage a one-click distill works on. */
  focus?: OrganizeFocus;
  /** The conversation that was open when it started; its feed shows the run (not stored until M1 step 4). */
  session: string;
}

type ComposerMenu = { kind: 'command'; items: typeof COMMANDS[number][]; index: number }
  | { kind: 'note'; items: CaptureSummary[]; index: number; start: number }
  /** Notes to add as conversation sources. */
  | { kind: 'source'; items: Array<{ path: string; name: string }>; index: number; start: number };

/** The feed in order: the conversation's turns and the task runs started while it was open. */
type FeedEntry = { kind: 'run'; run: PanelRun; at: number } | { kind: 'turn'; turn: ChatTurn; at: number };

const ANCHOR_ICONS: Record<string, string> = { note: 'file-text', selection: 'text-select', topic: 'book-open', card: 'sticky-note' };

/** What a change writes, in one line, so two changes to the same note can be told apart. */
function changeDetail(change: ReviewItem['change']): string {
  if (change.kind === 'add-task') return change.text;
  if (change.kind === 'set-property') return `${change.key}: ${Array.isArray(change.value) ? change.value.join(', ') : typeof change.value === 'object' && change.value !== null ? JSON.stringify(change.value) : String(change.value)}`;
  return '';
}
function noteName(path: string): string { return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/u, ''); }
function seconds(ms: number): string { return `${Math.max(0, Math.round(ms / 1000))}s`; }

/** Time spent generating up to `at`: earlier requests plus the current one, never the time a dialog waited for the user. */
function generationTime(run: { spent?: number; generating?: number }, at: number): number {
  return (run.spent ?? 0) + (run.generating !== undefined ? at - run.generating : 0);
}
function compactTokens(value: number): string { return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value); }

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

/**
 * The AI panel (docs/AI-ENGINE.md 16.4, 16.7): a status bar, one-click tasks, an activity feed of this session's
 * runs with their proposals inline, and a composer. Runs use the organizing engine; nothing is written until the
 * user applies. Claudian workflows have buttons too; their replies, skills and the agent guide sit under "More".
 */
export class AiPanel {
  private readonly ui: SidebarUI;
  private root?: HTMLElement;
  private top?: HTMLElement;
  private sessionList?: { box: HTMLElement; rows: HTMLElement; search: HTMLInputElement; heading: HTMLElement };
  private tasks?: HTMLElement;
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
  private readonly runs: PanelRun[] = [];
  private nextId = 1;
  private active: PanelRun | null = null;
  /** The conversation this panel shows (docs/AI-WORKSPACE.md 3.2); each window's panel has its own. */
  private sessionId: string | null = null;
  /** The conversation list under the title: open, its search text, and the note it is narrowed to. */
  private list: { open: boolean; query: string; note: string | null } = { open: false, query: '', note: null };
  private renaming = false;
  private renameInput?: HTMLInputElement;
  private confirmingClear = false;
  private unsubscribe?: () => void;
  /** Evidence lists the user opened, per conversation, so they stay open when the feed is drawn again. */
  private readonly openEvidence = new Map<string, Set<string>>();
  private readonly turnElapsed = new Map<number, HTMLElement>();
  /** The capture the next command works on; defaults to the active note when it is a capture. */
  private context: { path: string; name: string } | null = null;
  private contextDismissed: string | null = null;
  private menu: ComposerMenu | null = null;
  private history: string[] = [];
  private ticker: ReturnType<typeof globalThis.setInterval> | null = null;
  private readonly elapsed = new Map<number, HTMLElement>();
  private keys: KeymapEventHandler[] = [];

  constructor(private readonly host: SidebarHost, private readonly view: ItemView) {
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
      this.syncContext();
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
    // Obsidian's keymap takes ⌘↵ and ⌘K before they reach the page, so they go through the view's scope.
    const scope = this.view.scope ?? (this.view.scope = new Scope(this.host.app.scope));
    this.keys = [
      scope.register(['Mod'], 'Enter', () => (this.shown() && this.applyLatest() ? false : undefined)),
      scope.register(['Mod'], 'k', () => { if (!this.shown()) return undefined; this.composer?.input.focus(); return false; })
    ];
    this.top = root.createDiv({ cls: 'tangrow-ai-top' });
    this.renderSessionList(root);
    this.tasks = root.createDiv({ cls: 'tangrow-ai-tasks' });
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
   * Leaving the panel stops a task run, which belongs to this view. A conversation turn goes on: it belongs to the
   * conversation, which every window shares, and it shows generating again (with Stop) when the panel comes back.
   */
  destroy(): void {
    for (const key of this.keys) this.view.scope?.unregister(key);
    this.keys = [];
    this.stopTicker();
    this.active?.controller.abort();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.modelBar?.dispose();
    this.modelBar = undefined;
    if (this.root) this.sessions.view(this, null);
    this.renaming = false;
    this.renameInput = undefined;
    this.confirmingClear = false;
    this.root?.remove();
    this.root = undefined;
    this.top = undefined;
    this.sessionList = undefined;
  }

  private t(source: string, values?: Record<string, string | number>): string { return this.ui.t(source, values); }

  // Top bar and conversation list (docs/AI-WORKSPACE.md 3.1, 3.2) -----------------------------------------------

  private sessionTitle(session: ChatSession): string { return session.title ?? this.t('New conversation'); }

  /** Title ▾ (the list), rename, ＋ (new conversation), proposals to confirm (hidden at 0), and ⋯. */
  private renderTop(): void {
    const bar = this.top;
    if (!bar) return;
    // An answer arriving while the title is being edited must not reset what the user is typing.
    if (this.renaming && this.renameInput) return;
    bar.empty();
    const session = this.session;
    if (this.renaming) this.renderRename(bar, session);
    else {
      const title = bar.createEl('button', { cls: 'tangrow-button tangrow-button-text tangrow-ai-title', attr: { type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': String(this.list.open), 'aria-label': this.t('Conversations · {title}', { title: this.sessionTitle(session) }) } });
      title.createSpan({ cls: 'tangrow-ai-title-text', text: this.sessionTitle(session) });
      icon(title, 'chevron-down');
      title.addEventListener('click', () => this.toggleList());
      if (session.stored) this.ui.button(bar, 'Rename conversation', () => { this.renaming = true; this.renderTop(); }, { level: 'text', icon: 'pencil', cls: 'tangrow-ai-icon-button' });
    }
    this.ui.button(bar, 'New conversation', () => this.startConversation([]), { level: 'text', icon: 'plus', cls: 'tangrow-ai-icon-button tangrow-ai-new', disabled: this.blank(session) });
    const pending = this.host.engine.pendingCount();
    if (pending) this.ui.userButton(bar, this.t('{count} to confirm', { count: pending }), () => this.host.openEngineReview(), { level: 'text', cls: 'tangrow-ai-pending' });
    const more = this.ui.button(bar, 'More actions', () => undefined, { level: 'text', icon: 'more-horizontal', cls: 'tangrow-ai-icon-button tangrow-ai-actions' });
    more.addEventListener('click', (event) => this.openActions(event as MouseEvent));
  }

  /** Nothing to start over from: no turns, no sources, no runs. */
  private blank(session: ChatSession): boolean {
    return !session.turns.length && !session.sources.length && !this.runs.some((run) => run.session === session.id);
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
    if (this.sessions.list().length) menu.addItem((item) => item.setTitle(this.t('Clear all conversations')).setIcon('trash').onClick(() => { this.confirmingClear = true; this.renderFeed(); }));
    menu.showAtMouseEvent(event);
  }

  /** Says it is deleted only once the record is gone from this device; otherwise it stays, to try again. */
  private async deleteSession(session: ChatSession): Promise<void> {
    try { await this.sessions.remove(session); }
    catch (error) { new Notice(describeError(this.host.settings.language, error)); return; }
    this.drafts.delete(session.id);
    this.openEvidence.delete(session.id);
    new Notice(this.t('Conversation deleted.'));
  }

  private renderSessionList(root: HTMLElement): void {
    const box = root.createDiv({ cls: 'tangrow-ai-sessions' });
    box.hidden = !this.list.open;
    const heading = box.createDiv({ cls: 'tangrow-ai-sessions-heading' });
    const search = box.createEl('input', { cls: 'tangrow-ai-sessions-search', attr: { type: 'search', 'aria-label': this.t('Search conversations'), placeholder: this.t('Search titles, questions and notes') } });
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
    this.list = { open, query: open ? this.list.query : '', note: open ? note : null };
    const list = this.sessionList;
    if (list) {
      list.box.hidden = !open;
      list.search.value = this.list.query;
      if (open) list.search.focus();
    }
    this.renderTop();
    this.renderSessionRows();
  }

  /**
   * One row per conversation: title, anchor icon and name with "+N" other notes, last activity, and at most one mark
   * (generating, or new answer). Related to the open note first, then newest first; no numbers.
   */
  private renderSessionRows(): void {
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
    // Conversations with only task runs, sources or unsent text (no question yet) are not stored, but stay reachable here while the runs last.
    const taskOnly = [...this.mine].map((id) => this.sessions.get(id))
      .filter((session): session is ChatSession => !!session && !session.stored && (!this.blank(session) || !!this.drafts.get(session.id)?.trim()));
    const stored = [...this.sessions.list(), ...taskOnly].filter((session) => !narrowed || session.involves(narrowed));
    const shown = orderSessions(stored, note).filter((session) => matchesSearch(session, this.list.query));
    if (!shown.length) {
      list.rows.createDiv({ cls: 'tangrow-muted tangrow-ai-sessions-empty', text: this.t(stored.length ? 'No conversations match.' : 'No conversations yet.') });
      return;
    }
    const now = Date.now();
    const generating = this.sessions.inFlight?.session;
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
    this.confirmingClear = false;
    if (previous !== session) {
      this.sessionId = session.id;
      if (previous && this.blank(previous) && !this.drafts.get(previous.id)?.trim()) this.sessions.discard(previous);
      // Before the panel is mounted ("Ask AI" opens the panel after this), it shows nothing yet.
      if (this.root) this.sessions.view(this, session);
    }
    if (this.composer) this.composer.input.value = this.draft;
    this.menu = null;
    this.renderMenu();
    this.refresh();
    this.syncComposer();
    this.revealLatest();
  }

  // Feed ---------------------------------------------------------------------------------------------------------

  private renderFeed(): void { this.keepScroll(() => this.drawFeed()); }

  private drawFeed(): void {
    const feed = this.feed;
    if (!feed) return;
    feed.empty();
    this.elapsed.clear();
    this.turnElapsed.clear();
    this.renderTasks();
    this.renderStorageProblem(feed);
    if (this.confirmingClear) this.renderClearConfirmation(feed);
    const entries = this.entries();
    // Earlier answers stay readable and copyable without a connection.
    if (!this.host.aiReady() && !this.chatReady()) this.renderConnect(feed);
    else if (!entries.length && this.host.aiReady()) { this.renderSuggestions(feed); return; }
    for (const entry of entries) {
      if (entry.kind === 'run') this.renderRun(feed, entry.run);
      else this.renderTurn(feed, entry.turn);
    }
  }

  /** The open conversation's turns and the task runs started while it was open, in the order they began. */
  private entries(): FeedEntry[] {
    const session = this.session;
    const entries: FeedEntry[] = [
      ...session.turns.map((turn): FeedEntry => ({ kind: 'turn', turn, at: turn.started })),
      ...this.runs.filter((run) => run.session === session.id).map((run): FeedEntry => ({ kind: 'run', run, at: run.started }))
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

  /** "Clear all conversations" asks once more, saying how many go and that notes and proposals stay. */
  private renderClearConfirmation(feed: HTMLElement): void {
    const count = this.sessions.list().length;
    const box = feed.createDiv({ cls: 'tangrow-ai-confirm', attr: { role: 'alertdialog', 'aria-label': this.t('Clear all conversations') } });
    box.createEl('p', { text: this.t('Delete all {count} conversations on this device? This cannot be undone. Notes, proposals and change records are not affected.', { count }) });
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Delete all', async () => {
      this.confirmingClear = false;
      const removed = this.sessions.list().map((session) => session.id);
      await this.sessions.clear();
      // Conversations not yet stored stay, with their unsent text.
      for (const id of removed) { this.drafts.delete(id); this.openEvidence.delete(id); }
      new Notice(this.t('All conversations deleted.'));
    }, { level: 'primary', icon: 'trash', cls: 'mod-warning' });
    this.ui.button(actions, 'Cancel', () => { this.confirmingClear = false; this.renderFeed(); }, { level: 'text' });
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

  /** Empty state: two to four things worth doing now, each the same as typing its command. */
  private renderSuggestions(feed: HTMLElement): void {
    const box = feed.createDiv({ cls: 'tangrow-ai-suggestions' });
    box.createEl('strong', { text: this.t('Ask AI, or let it sort things out') });
    this.ui.paragraph(box, 'Ask anything below. Add notes with @ or Add source to ask about them; answers show where they come from. Pick a task above, or type / for tasks; /file text saves a capture and files it.');
    const list = box.createDiv({ cls: 'tangrow-ai-suggestion-list' });
    const recent = orderSessions(this.sessions.list(), null)[0];
    if (recent) this.ui.userButton(list, this.t('Continue · {title}', { title: this.sessionTitle(recent) }), () => this.openSession(recent), { icon: 'message-circle', cls: 'tangrow-ai-suggestion' });
    const pending = this.pendingCaptures();
    const latest = pending[0];
    if (latest) this.ui.userButton(list, this.t('File the latest capture · {name}', { name: latest.name }), () => this.start('para-file', latest.path, latest.name), { icon: 'folder-input', cls: 'tangrow-ai-suggestion' });
    if (pending.length > 1) this.ui.userButton(list, this.t('{count} captures wait to be sorted', { count: pending.length }), () => this.host.openBase('captures'), { icon: 'inbox', cls: 'tangrow-ai-suggestion' });
    const proposals = this.host.engine.pendingCount();
    if (proposals) this.ui.userButton(list, this.t('{count} proposals to confirm', { count: proposals }), () => this.host.openEngineReview(), { icon: 'list-checks', cls: 'tangrow-ai-suggestion' });
  }

  private renderRun(feed: HTMLElement, run: PanelRun): void {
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
    if (run.notes !== undefined) line('✓', this.t('Read {count} notes · about {tokens} tokens', { count: run.notes, tokens: compactTokens(run.tokens ?? 0) }), 'done');
    else if (run.state === 'context') line('●', this.t('Choosing notes to send…'), 'active');
    if (run.state === 'context') return;
    if (run.state === 'generating') {
      const text = line('●', '', 'active');
      this.elapsed.set(run.id, text);
      this.updateElapsed(run, text);
      this.ui.button(steps.lastElementChild as HTMLElement ?? steps, 'Stop', () => { run.controller.abort(); }, { level: 'text', cls: 'tangrow-ai-stop', icon: 'square' });
      return;
    }
    if (run.state === 'waiting') {
      line('●', this.t('Waiting for your choice…'), 'active');
      this.ui.button(steps.lastElementChild as HTMLElement ?? steps, 'Stop', () => { run.controller.abort(); }, { level: 'text', cls: 'tangrow-ai-stop', icon: 'square' });
      return;
    }
    const took = run.ended !== undefined && (run.generating !== undefined || run.spent !== undefined) ? ` · ${seconds(generationTime(run, run.ended))}` : '';
    if (run.state === 'cancelled') { line('✕', this.t('Cancelled. Nothing was sent.'), 'muted'); return; }
    if (run.state === 'stopped') { line('✕', this.t('Stopped. Nothing was written.'), 'muted'); return; }
    if (run.state === 'error') { line('✕', run.error ?? this.t('Tangrow could not complete this action.'), 'error'); return; }
    if (run.state === 'empty') {
      line('✓', this.t(READ_ONLY_TASKS.has(run.task) ? 'Done{took} · the model found nothing to report' : 'Done{took} · the model suggested no changes', { took }), 'done');
      return;
    }
    line('✓', this.t('Done{took}', { took }), 'done');
    if (run.proposalId) this.renderProposal(block, run);
  }

  private updateElapsed(run: PanelRun, element: HTMLElement): void {
    element.textContent = this.t('Generating · {service} · {elapsed}', { service: run.service ?? '', elapsed: seconds(generationTime(run, Date.now())) });
  }

  /** The proposal inline: scale, changes by risk group with checkboxes, then apply or the full review. */
  private renderProposal(block: HTMLElement, run: PanelRun): void {
    const engine = this.host.engine;
    const id = run.proposalId!;
    const stored = engine.proposal(id);
    const box = block.createDiv({ cls: 'tangrow-ai-proposal' });
    if (run.state === 'applied') this.renderApplied(box, run);
    if (run.state === 'undone') {
      // Items edited after they were written are left alone by undo; say so instead of claiming a full restore.
      box.createDiv({ cls: 'tangrow-ai-applied', text: run.undoSkipped
        ? this.t('Undone, except {count} edited after writing (left as they are).', { count: run.undoSkipped })
        : this.t('Undone. The notes are back as they were.') });
    }
    if (!stored) {
      if (run.state === 'proposal') this.ui.paragraph(box, 'This proposal was handled elsewhere.');
      return;
    }
    if (stored.report) this.renderReport(box, stored);
    const open = stored.proposal.changes.length > 0;
    if (open) this.renderChanges(box, run, stored);
    if (stored.followUps?.length) {
      const follow = box.createDiv({ cls: 'tangrow-ai-followups' });
      for (const followUp of stored.followUps) {
        this.ui.userButton(follow, this.t('Next: {task} · {name}', { task: this.t(TASK_LABELS[followUp.task] ?? followUp.task), name: noteName(followUp.path) }),
          () => this.start(followUp.task, followUp.path, noteName(followUp.path), id), { icon: 'arrow-right', level: 'text', disabled: this.busy() || engine.expired(stored) });
      }
    }
  }

  /**
   * A read-only result (docs/AI-ENGINE.md 8.6): sections of plain-text items, each with the notes it rests on.
   * Nothing to apply; it can be copied as Markdown or dismissed.
   */
  private renderReport(box: HTMLElement, stored: StoredProposal): void {
    const report = stored.report!;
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
    const engine = this.host.engine;
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Copy as Markdown', async () => {
      const title = this.t(TASK_LABELS[stored.proposal.taskId] ?? stored.proposal.taskId);
      await navigator.clipboard.writeText(reportMarkdown(report, title, (source) => this.t(source)));
      new Notice(this.t('Copied.'));
    }, { level: 'text', icon: 'copy' });
    this.ui.button(actions, 'Dismiss', async () => { await engine.dismiss(stored.proposal.id); this.renderFeed(); this.renderTop(); }, { level: 'text', icon: 'x' });
    this.ui.paragraph(box, 'Read-only: nothing in your notes was changed.', 'tangrow-muted tangrow-ai-note');
  }

  private renderChanges(box: HTMLElement, run: PanelRun, stored: StoredProposal): void {
    const engine = this.host.engine;
    const items = reviewItems({ proposal: stored.proposal, sources: stored.sources, ...(stored.todayJournal ? { todayJournal: stored.todayJournal } : {}), ...(stored.hints ? { hints: stored.hints } : {}) });
    const present = new Set(items.map((item) => item.change.id));
    run.selected = run.selected ? new Set([...run.selected].filter((id) => present.has(id))) : initialSelection(items);
    const selected = run.selected;
    const scale = selectionScale(stored.proposal.changes, new Set(present));
    box.createDiv({ cls: 'tangrow-ai-scale', text: this.t('Create {created} · modify {modified}', { created: scale.created, modified: scale.modified }) });
    const list = box.createDiv({ cls: 'tangrow-ai-changes' });
    let judging = false;
    for (const item of items) {
      if (item.group === 'judge' && !judging) {
        judging = true;
        list.createDiv({ cls: 'tangrow-ai-group', text: this.t('Needs your call') });
      }
      this.renderChange(list, item, selected.has(item.change.id), (on) => {
        run.selected = toggleSelection(items, run.selected ?? selected, item.change.id, on);
        this.renderFeed();
      });
    }
    const expired = engine.expired(stored);
    const actions = box.createDiv({ cls: 'tangrow-ai-proposal-actions' });
    this.ui.button(actions, 'Apply checked ⌘↵', () => this.apply(run), { level: 'primary', icon: 'check', disabled: expired || !selected.size })
      .setAttribute('aria-label', this.t('Apply checked'));
    this.ui.button(actions, 'Review in full', () => this.host.openEngineReview(stored.proposal.id), { level: 'text', icon: 'maximize-2' });
    this.ui.button(actions, 'Dismiss', async () => { await engine.dismiss(stored.proposal.id); this.renderFeed(); }, { level: 'text', icon: 'x' });
    if (expired) this.ui.paragraph(box, 'This proposal has expired. Run the task again.', 'tangrow-muted tangrow-ai-note');
  }

  private renderChange(list: HTMLElement, item: ReviewItem, checked: boolean, toggle: (on: boolean) => void): void {
    const row = list.createEl('label', { cls: 'tangrow-ai-change' });
    const box = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': `${this.t(CHANGE_KIND_LABELS[item.change.kind])} · ${noteName(item.change.target)}` } });
    box.checked = checked;
    box.addEventListener('change', () => toggle(box.checked));
    const copy = row.createDiv({ cls: 'tangrow-ai-change-copy' });
    const title = copy.createDiv({ cls: 'tangrow-ai-change-title' });
    title.createSpan({ cls: 'tangrow-ai-change-kind', text: this.t(CHANGE_KIND_LABELS[item.change.kind]) });
    title.createSpan({ text: noteName(item.change.target), attr: { title: item.change.target } });
    if (item.suspicious) title.createSpan({ cls: 'tangrow-ai-change-flag', text: this.t('Check the source') });
    const detail = changeDetail(item.change);
    if (detail) copy.createDiv({ cls: 'tangrow-ai-change-detail', text: detail, attr: { title: detail } });
    if (item.change.reason) copy.createDiv({ cls: 'tangrow-ai-change-reason', text: item.change.reason });
  }

  private renderApplied(box: HTMLElement, run: PanelRun): void {
    const engine = this.host.engine;
    const row = box.createDiv({ cls: 'tangrow-ai-applied' });
    const applied = run.applied ?? { done: 0, paused: 0 };
    row.createSpan({ text: this.t(applied.paused ? 'Applied {done} · {paused} paused' : 'Applied {done}', { done: applied.done, paused: applied.paused }) });
    const entry = run.changeSetId ? engine.changeSet(run.changeSetId) : undefined;
    if (entry && engine.undoable(entry)) {
      this.ui.button(row, 'Undo', async () => {
        const summary = await engine.undo(entry.record.id);
        run.undoSkipped = summary.skipped.length;
        run.state = 'undone';
        run.changeSetId = undefined;
        run.applied = undefined;
        this.renderFeed();
      }, { level: 'text', icon: 'undo-2' });
    }
    if (applied.paused) this.ui.button(row, 'See paused items', () => this.host.openEngineReview(), { level: 'text' });
  }

  private async apply(run: PanelRun): Promise<void> {
    const id = run.proposalId;
    if (!id || !run.selected?.size) return;
    const result = await this.host.engine.apply(id, run.selected);
    run.state = 'applied';
    run.changeSetId = result.changeSetId;
    run.applied = { done: result.summary.done.length, paused: result.summary.paused.length };
    run.selected = undefined;
    this.renderFeed();
  }

  // One-click tasks (16.7) ---------------------------------------------------------------------------------------

  /**
   * One button per organizing task, then one per Claudian workflow no task covers. Each gathers its own context
   * (inbox, open note and its selection, open card) and runs like the matching command, so no prompt is needed.
   */
  private renderTasks(): void {
    const box = this.tasks;
    if (!box) return;
    box.empty();
    const runnable = this.host.organizeTasks();
    const note = this.host.noteFocus(this.view.leaf);
    const busy = this.busy();
    const ready = this.host.aiReady();
    box.createDiv({ cls: 'tangrow-ai-tasks-title', text: this.t('One-click tasks') });
    const engine = box.createDiv({ cls: 'tangrow-ai-task-grid' });
    for (const action of ORGANIZE_ACTIONS) {
      const live = runnable.has(action.task);
      if (!live && !this.host.settings.showComingSoon) continue;
      const target = this.actionTarget(action, note);
      const reason = !live ? 'Coming soon' : !ready ? 'Connect AI first'
        : target ? '' : action.target === 'card' ? 'Open a card first' : action.target === 'project' ? 'Open a note in a project first' : 'Open a Markdown note first';
      const hint = target?.focus ? this.t('Uses the selected text in {name}.', { name: target.name }) : this.t(action.hint);
      const detail = !reason && target?.path ? { text: target.label, title: target.path } : undefined;
      this.taskButton(engine, action.label, hint, action.icon, reason, busy, detail, () => {
        // The selection may have changed since the panel was drawn, so the target is read again on click.
        const now = this.actionTarget(action, this.host.noteFocus(this.view.leaf));
        if (!now) { this.renderTasks(); return; }
        void this.start(action.task as TaskId, now.path, action.target === 'project' ? now.name : now.label, undefined, now.focus ? { focus: now.focus, ...(now.section ? { section: now.section } : {}) } : undefined);
      });
    }
    const status = this.host.agentStatus();
    const workflows = remainingWorkflows(WORKFLOWS, runnable);
    if (!workflows.length) return;
    box.createDiv({ cls: 'tangrow-ai-tasks-title', text: this.t('Claudian workflows') });
    const agent = box.createDiv({ cls: 'tangrow-ai-task-grid' });
    const agentBusy = this.sending || this.host.agentBusy();
    for (const item of workflows) {
      const reason = status === 'missing' ? 'Needs Claudian' : status === 'incompatible' ? 'Update Claudian'
        : item.needsNote && !note ? 'Open a Markdown note first' : '';
      const detail = !reason && item.needsNote && note ? { text: this.t('Reference note · {name}', { name: note.name }), title: note.path } : undefined;
      this.taskButton(agent, item.label, this.t(item.description), item.icon, reason, agentBusy, detail, () => { void this.runWorkflow(item); });
    }
    if (status === 'missing') this.ui.button(box, 'Find Claudian in Community plugins', () => { window.open(`obsidian://show-plugin?id=${CLAUDIAN_ID}`); }, { level: 'text', icon: 'external-link', cls: 'tangrow-ai-tasks-link' });
    else if (status === 'incompatible') this.ui.paragraph(box, 'Tangrow uses version 1 of Claudian\'s plugin API. Update Claudian and Tangrow, then reopen this panel.', 'tangrow-muted tangrow-ai-tasks-note');
  }

  /** What a one-click task runs on, or null when the note it needs is not open. */
  private actionTarget(action: OrganizeAction, note: NoteFocus | null): { path: string | null; label: string; name: string; focus?: string; section?: string } | null {
    if (action.target === 'inbox') return { path: null, label: this.t('Inbox'), name: '' };
    // The run header already names the task; only the review adds what it covers.
    if (action.target === 'none') return { path: null, label: action.task === 'daily-review' ? this.t('Today') : '', name: '' };
    if (!note || (action.target === 'card' && note.kind !== 'card')) return null;
    // Project tasks run on the open note's project; the button names the project, not the note.
    if (action.target === 'project') return note.project ? { path: note.path, label: this.t('Project · {name}', { name: note.project.name }), name: note.project.name } : null;
    if (action.target === 'note' && note.focus) {
      return { path: note.path, label: this.t('{name} · selection', { name: note.name }), name: note.name, focus: note.focus, ...(note.section ? { section: note.section } : {}) };
    }
    return { path: note.path, label: note.name, name: note.name };
  }

  /** A compact task button; the second line names why it is unavailable, or the note it will work on. */
  private taskButton(grid: HTMLElement, label: string, hint: string, iconName: string, reason: string, busy: boolean, detail: { text: string; title: string } | undefined, run: () => void): void {
    const button = grid.createEl('button', { cls: 'tangrow-ai-task', attr: { type: 'button', title: reason ? this.t(reason) : hint } });
    button.disabled = busy || Boolean(reason);
    icon(button, iconName);
    button.createSpan({ cls: 'tangrow-ai-task-label', text: this.t(label) });
    if (reason) button.createSpan({ cls: 'tangrow-ai-task-note', text: this.t(reason) });
    else if (detail) button.createSpan({ cls: 'tangrow-ai-task-note', text: detail.text, attr: { title: detail.title } });
    button.setAttribute('aria-label', `${this.t(label)} · ${reason ? this.t(reason) : hint}`);
    button.addEventListener('click', run);
  }

  // Runs ---------------------------------------------------------------------------------------------------------

  private async start(task: TaskId, path: string | null, name: string, followUpOf?: string, focus?: OrganizeFocus): Promise<void> {
    if (this.busy()) return;
    const session = this.session;
    const run: PanelRun = { id: this.nextId++, task, path, name, state: 'context', started: Date.now(), controller: new AbortController(), session: session.id, ...(followUpOf ? { followUpOf } : {}), ...(focus ? { focus } : {}) };
    // A conversation that starts with a task is named after it, "Task · object" (docs/AI-WORKSPACE.md 3.6).
    if (!session.turns.length && session.title === null) session.title = name ? `${this.t(TASK_LABELS[task] ?? task)} · ${name}` : this.t(TASK_LABELS[task] ?? task);
    this.sessions.touch(session);
    this.runs.push(run);
    this.active = run;
    this.renderFeed();
    this.syncComposer();
    try {
      const outcome = await this.host.organize(task, path, {
        ...run.focus,
        signal: run.controller.signal,
        onStep: (step) => {
          if (step.step === 'context') { run.notes = step.notes; run.tokens = step.tokens; }
          else if (step.step === 'waiting') {
            if (run.generating !== undefined) run.spent = (run.spent ?? 0) + Date.now() - run.generating;
            delete run.generating;
            run.state = 'waiting';
          } else { run.state = 'generating'; run.service = step.service; run.generating = Date.now(); this.startTicker(); }
          this.renderFeed();
        }
      });
      run.ended = Date.now();
      if (run.controller.signal.aborted) run.state = 'stopped';
      else if (outcome.state === 'proposal') { run.state = 'proposal'; run.proposalId = outcome.proposalId; }
      else run.state = outcome.state;
      if (followUpOf && path && outcome.state !== 'cancelled') await this.host.engine.takeFollowUp(followUpOf, path).catch(() => null);
    } catch (error) {
      run.ended = Date.now();
      run.state = run.controller.signal.aborted ? 'stopped' : 'error';
      run.error = describeError(this.host.settings.language, error);
    } finally {
      this.active = null;
      this.stopTicker();
      if (this.root) { this.renderFeed(); this.renderTop(); this.syncComposer(); }
    }
  }

  /** The ticker runs while this panel's task run or the open conversation's turn is generating. */
  private syncTicker(): void {
    const turn = this.sessions.inFlight?.turn;
    if (this.active?.state === 'generating' || turn?.state === 'generating') this.startTicker();
    else this.stopTicker();
  }

  private startTicker(): void {
    if (this.ticker !== null) return;
    this.ticker = globalThis.setInterval(() => {
      const run = this.active;
      const element = run ? this.elapsed.get(run.id) : undefined;
      if (run && element) this.updateElapsed(run, element);
      const inFlight = this.sessions.inFlight;
      const turn = inFlight?.session.id === this.sessionId ? inFlight?.turn : undefined;
      const line = turn ? this.turnElapsed.get(turn.id) : undefined;
      if (turn && line) line.textContent = this.t('Generating · {elapsed}', { elapsed: turnElapsed(turn, Date.now()) });
    }, 1000);
  }

  private stopTicker(): void {
    if (this.ticker !== null) globalThis.clearInterval(this.ticker);
    this.ticker = null;
  }

  // Composer -----------------------------------------------------------------------------------------------------

  private renderComposer(root: HTMLElement): void {
    const box = root.createDiv({ cls: 'tangrow-ai-composer' });
    const menu = box.createDiv({ cls: 'tangrow-ai-menu', attr: { role: 'listbox', 'aria-label': this.t('Suggestions') } });
    menu.hidden = true;
    const busy = box.createDiv({ cls: 'tangrow-ai-busy', attr: { role: 'status' } });
    const notes = box.createDiv({ cls: 'tangrow-ai-note-sessions' });
    const chips = box.createDiv({ cls: 'tangrow-ai-chips' });
    const scope = box.createDiv({ cls: 'tangrow-ai-scope tangrow-muted', attr: { role: 'status' } });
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
      const command = input.value.startsWith('/') !== this.draft.startsWith('/');
      this.draft = input.value;
      error.textContent = '';
      this.updateMenu();
      this.modelBar?.render();
      // The chips follow the mode: a task's capture for `/`, conversation sources otherwise.
      if (command) this.syncComposer();
    });
    input.addEventListener('keydown', (event) => this.onInputKey(event as KeyboardEvent));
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
    // A `/task` works on its capture; everything else is a question about the conversation's sources.
    if (composer.input.value.startsWith('/')) {
      if (this.context) {
        const chip = composer.chips.createSpan({ cls: 'tangrow-ai-chip', text: `@${this.context.name}`, attr: { title: this.context.path } });
        const path = this.context.path;
        this.ui.button(chip, 'Remove', () => { this.contextDismissed = path; this.context = null; this.syncComposer(); }, { level: 'text', icon: 'x', cls: 'tangrow-ai-chip-remove' })
          .setAttribute('aria-label', this.t('Remove {name}', { name: this.context.name }));
      }
      return;
    }
    this.renderSources(composer.chips, composer.scope);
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
    for (const source of conversation.sources) {
      const passage = source.focus !== undefined || !!source.excerpt;
      const label = passage ? this.t('{name} · selection', { name: source.name }) : source.name;
      const chip = chips.createSpan({ cls: 'tangrow-ai-chip', text: label, attr: { title: source.focus ?? (source.excerpt ? `${source.excerpt.head}…${source.excerpt.tail}` : source.path) } });
      this.ui.button(chip, 'Remove', () => { conversation.removeSource(source.path); this.sessions.changed(conversation); }, { level: 'text', icon: 'x', cls: 'tangrow-ai-chip-remove' })
        .setAttribute('aria-label', this.t('Remove {name}', { name: label }));
    }
    const note = this.host.noteFocus(this.view.leaf);
    if (note && !conversation.has(note.path) && note.path.toLowerCase().endsWith('.md')) {
      const suggestion: ChatSource = { path: note.path, name: note.name, ...(note.focus ? { focus: note.focus } : {}), ...(note.section ? { section: note.section } : {}) };
      const label = note.focus ? this.t('{name} · selection', { name: note.name }) : note.name;
      this.ui.userButton(chips, this.t('Add {name}', { name: label }), () => { conversation.addSource(suggestion); this.sessions.changed(conversation); },
        { level: 'text', icon: 'plus', cls: 'tangrow-ai-chip-suggestion', title: note.path });
    }
    this.ui.button(chips, 'Add source', () => this.openSourceMenu(), { level: 'text', icon: 'at-sign', cls: 'tangrow-ai-add-source' });
    // Earlier questions and answers go out with every turn, also once the last source is removed: they can repeat
    // note text, so the line says so even when no note is attached.
    const history = conversation.history();
    const withoutSources = !conversation.sources.length && history.length > 0;
    if (withoutSources || conversation.followUpWithoutPreview(this.host.chatServiceLabel(this.modelBar?.choice() ?? null))) {
      const tokens = (withoutSources ? 0 : conversation.sourceTokens) + estimateTokens(history.map((entry) => `${entry.question}\n${entry.answer}`).join('\n'));
      const parts = conversation.sources.map((source) => source.focus !== undefined || source.excerpt ? this.t('{name} selection', { name: source.name }) : this.t('{name} full text', { name: source.name }));
      if (history.length) parts.push(this.t('earlier turns'));
      scope.textContent = this.t('Will send: {list} · about {tokens}', { list: parts.join(this.t(', ')), tokens: compactTokens(tokens) });
    }
  }

  /** Another conversation is generating: only one request runs at a time, so the user can wait or stop it. */
  private renderBusy(box: HTMLElement): void {
    box.empty();
    const inFlight = this.sessions.inFlight;
    if (!inFlight || inFlight.session.id === this.sessionId) return;
    const other = inFlight.session;
    box.createSpan({ cls: 'tangrow-muted', text: this.t('“{title}” is generating', { title: this.sessionTitle(other) }) });
    this.ui.button(box, 'Open it', () => this.openSession(other), { level: 'text' });
    this.ui.button(box, 'Stop it', () => this.sessions.stop(inFlight.turn), { level: 'text', icon: 'square' });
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

  /** Busy with a run, a turn (in any conversation, any window) or saving a capture: one foreground request at a time. */
  private busy(): boolean { return Boolean(this.active) || Boolean(this.sessions.inFlight) || this.sending; }

  /**
   * Starts a new conversation (＋, or "Ask AI" in the editor with the note or passage as its source and anchor). The
   * previous one stays in the list; text typed into an empty one moves along.
   */
  startConversation(sources: ChatSource[]): void {
    const previous = this.session;
    const carried = this.blank(previous) ? this.draft : '';
    const session = this.sessions.create(sources);
    this.mine.add(session.id);
    if (carried) {
      this.drafts.set(session.id, carried);
      this.drafts.delete(previous.id);
    }
    this.openSession(session);
    this.composer?.input.focus();
  }

  /** The active note becomes the context chip while it is a pending capture, unless the user removed it. */
  private syncContext(): void {
    const current = this.activeCapture();
    if (current && current.path !== this.contextDismissed && this.context?.path !== current.path && !this.contextPicked) this.context = { path: current.path, name: current.name };
    if (this.context && !this.contextPicked && !current) this.context = null;
    this.syncComposer();
  }
  private contextPicked = false;

  private pendingCaptures(): CaptureSummary[] {
    return this.host.snapshot(this.view.leaf).captures.filter((capture) => !capture.processed && !capture.processing).sort((a, b) => b.created - a.created);
  }

  /** The open Markdown note, for distilling; not the review's own Journal or a Bases file. */
  private activeNote(): NoteSummary | null {
    const active = this.host.snapshot(this.view.leaf).active;
    return active?.path.toLowerCase().endsWith('.md') ? active : null;
  }

  private activeCapture(): NoteSummary | null {
    const active = this.host.snapshot(this.view.leaf).active;
    return active && this.pendingCaptures().some((capture) => capture.path === active.path) ? active : null;
  }

  private updateMenu(): void {
    const composer = this.composer;
    if (!composer) return;
    const value = composer.input.value;
    const caret = composer.input.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const command = /^\/(\S*)$/u.exec(before);
    const mention = /(^|\s)@([^\s@]*)$/u.exec(before);
    if (command) {
      const query = command[1]!.toLowerCase();
      const items = COMMANDS.filter((entry) => entry.names.some((name) => name.startsWith(query)));
      this.menu = items.length ? { kind: 'command', items, index: 0 } : null;
    } else if (mention && value.startsWith('/')) {
      // After a `/task`, @ picks the capture it works on.
      const query = mention[2]!.toLowerCase();
      const items = this.pendingCaptures().filter((capture) => capture.name.toLowerCase().includes(query)).slice(0, 8);
      this.menu = items.length ? { kind: 'note', items, index: 0, start: before.length - mention[2]!.length - 1 } : null;
    } else if (mention && !this.sessions.locked(this.session)) {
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
    const zh = this.host.settings.language === 'zh-CN';
    const labels = menu.kind === 'command'
      ? menu.items.map((entry) => `/${zh ? entry.zh : entry.en} · ${this.t(entry.hint)}`)
      : menu.kind === 'note' ? menu.items.map((capture) => `@${capture.name}`)
      : menu.items.map((note) => `@${note.name}`);
    labels.forEach((label, index) => {
      const option = this.ui.userButton(composer.menu, label, () => this.choose(index), { level: 'text', cls: 'tangrow-ai-menu-item' });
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
      const zh = this.host.settings.language === 'zh-CN';
      const rest = input.value.replace(/^\/\S*\s*/u, '');
      input.value = `/${zh ? entry.zh : entry.en} ${rest}`;
      this.draft = input.value;
    } else {
      const picked = menu.items[index];
      if (!picked) return;
      const caret = input.selectionStart ?? input.value.length;
      // Only the mention goes, with one of the spaces around it; line breaks and indentation elsewhere stay.
      const before = input.value.slice(0, menu.start);
      const after = input.value.slice(caret);
      input.value = /[ \t]$/u.test(before) && /^[ \t]/u.test(after) ? `${before}${after.slice(1)}` : `${before}${after}`;
      this.draft = input.value;
      if (menu.kind === 'note') {
        this.context = { path: picked.path, name: picked.name };
        this.contextPicked = true;
      } else {
        this.session.addSource({ path: picked.path, name: picked.name });
        this.sessions.changed(this.session);
      }
      this.syncComposer();
      this.renderTop();
    }
    this.menu = null;
    this.renderMenu();
    input.focus();
  }

  private onInputKey(event: KeyboardEvent): void {
    // Keys that finish an IME composition belong to the input method, not to the composer.
    if (event.isComposing || event.keyCode === 229) return;
    const menu = this.menu;
    if (menu) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        menu.index = (menu.index + (event.key === 'ArrowDown' ? 1 : menu.items.length - 1)) % menu.items.length;
        this.renderMenu();
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); this.choose(menu.index); return; }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.menu = null; this.renderMenu(); return; }
    }
    const input = this.composer!.input;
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

  /** Esc stops the run; ⌘K and ⌘↵ arrive through the view's scope (see mount). */
  private onPanelKey(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && this.modelBar?.close()) { event.preventDefault(); return; }
    if (event.key === 'Escape' && this.active) { event.preventDefault(); this.active.controller.abort(); }
    else if (event.key === 'Escape' && this.list.open) { event.preventDefault(); this.toggleList(false); }
    else if (event.key === 'Escape' && this.sessions.inFlight?.session.id === this.sessionId) { event.preventDefault(); this.sessions.stop(this.sessions.inFlight.turn); }
  }

  /** The AI page is the one showing in the sidebar. */
  private shown(): boolean {
    return Boolean(this.root && this.root.isConnected !== false && !this.root.closest?.('[hidden]'));
  }

  /** ⌘↵: applies the latest proposal's checked items; false when there is nothing to apply. */
  private applyLatest(): boolean {
    // The newest run whose proposal still has changes, including one already partly applied; never an older one.
    const engine = this.host.engine;
    const run = [...this.runs].reverse().find((entry) => {
      if ((entry.state !== 'proposal' && entry.state !== 'applied') || !entry.proposalId) return false;
      const stored = engine.proposal(entry.proposalId);
      return !!stored && stored.proposal.changes.length > 0;
    });
    if (!run?.selected?.size) return false;
    const stored = engine.proposal(run.proposalId!);
    if (!stored || engine.expired(stored)) return false;
    void this.apply(run).catch((error) => new Notice(describeError(this.host.settings.language, error)));
    return true;
  }

  /**
   * Plain text is a question in the current conversation (docs/AI-WORKSPACE.md 3.5, decision 1). `/task` runs on the
   * picked capture, or on the text after it saved as a new capture first: `/file text` keeps a thought and files it.
   * The text stays in the composer until the capture is saved.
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
      const other = this.sessions.inFlight;
      if (other && other.session.id !== this.sessionId) composer.error.textContent = this.t('“{title}” is generating. Wait for it or stop it.', { title: this.sessionTitle(other.session) });
      return;
    }
    const raw = composer.input.value.trim();
    if (!raw) return;
    const command = /^\/(\S+)\s*/u.exec(raw);
    if (!command) { await this.ask(raw); return; }
    const entry = COMMANDS.find((item) => item.names.includes(command[1]!.toLowerCase()));
    if (!entry) { composer.error.textContent = this.t('Unknown command. Type / to see the tasks.'); return; }
    const task: TaskId = entry.id;
    const text = raw.slice(command[0].length).trim();
    let target: { path: string | null; name: string } | null = this.context;
    if (!text && !target) {
      // `/file` alone sorts the inbox, `/review` needs no note, `/distill` alone works on the open note.
      const open = task === 'distill-cards' ? this.activeNote() : null;
      if (task === 'para-file') target = { path: null, name: this.t('Inbox') };
      else if (task === 'daily-review') target = { path: null, name: this.t('Today') };
      else if (open) target = { path: open.path, name: open.name };
      else { composer.error.textContent = this.t('Pick a capture with @, open a note, or write the text to work on.'); return; }
    }
    // The review reads today's material itself; text after `/review` is saved as a capture first and included.
    if (task === 'daily-review') target = { path: null, name: this.t('Today') };
    const submitted = composer.input.value;
    this.sending = true;
    this.syncComposer();
    try {
      if (text) {
        const path = await this.host.captureText(text);
        if (task !== 'daily-review') target = { path, name: noteName(path) };
      }
      this.history.push(raw);
      // Typing that continued while the capture was saved is not part of it, so it stays in the composer. The panel
      // may have been remounted meanwhile, so the kept draft and the current field are both checked.
      if (this.draft === submitted) this.draft = '';
      const current = this.composer?.input ?? composer.input;
      if (current.value === submitted) current.value = '';
    } catch (error) {
      composer.error.textContent = describeError(this.host.settings.language, error);
      return;
    } finally {
      this.sending = false;
      this.syncComposer();
    }
    if (target) await this.start(task, target.path, target.name);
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
    if (this.sessions.inFlight || this.sending) return;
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
    if (this.sessions.inFlight || this.session !== session || composer.input.value.trim() !== question) return;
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
      rerender: () => this.renderFeed()
    });
  }

  // More: Claudian workflows -------------------------------------------------------------------------------------

  private renderMore(): void {
    const more = this.more;
    if (!more) return;
    const wasOpen = more.querySelector?.('details')?.hasAttribute('open') ?? false;
    more.empty();
    const details = more.createEl('details', { cls: 'tangrow-ai-more-details' });
    if (wasOpen || this.host.agentRun()) details.setAttribute('open', '');
    details.createEl('summary', { text: this.t('More · Claudian') });
    this.renderWorkflows(details);
  }

  private renderWorkflows(root: HTMLElement): void {
    this.ui.sectionHeading(root, 'Vault workflows', 'Multi-step jobs that Claudian\'s agent carries out with this vault\'s folders and properties. Their buttons are under One-click tasks.');
    const status = this.host.agentStatus();
    if (status === 'missing' || status === 'incompatible') {
      this.ui.paragraph(root, status === 'missing'
        ? 'Workflows run in Claudian, a separate community plugin that embeds Claude Code and other agents in Obsidian. It is desktop only.'
        : 'Tangrow uses version 1 of Claudian\'s plugin API. Update Claudian and Tangrow, then reopen this panel.', 'tangrow-muted');
    } else {
      this.renderWorkflowRun(root);
      this.ui.paragraph(root, status === 'idle'
        ? 'No Claudian chat is focused. Running a workflow opens Claudian; pick or start a chat there, then run it again.'
        : 'Jobs go to the chat that is focused in Claudian. Its agent edits files under Claudian\'s own permission settings, and each job that writes shows its plan and waits for your reply first.', 'tangrow-muted tangrow-ai-privacy');
      const skills = root.createDiv({ cls: 'tangrow-ai-guide' });
      this.ui.sectionHeading(skills, 'Use them from the chat', 'Installs these workflows as vault skills in .claude/skills, so you can call them by typing / in Claudian or Claude Code. Existing skill files are left unchanged.');
      const row = skills.createDiv({ cls: 'tangrow-actions' });
      this.ui.button(row, 'Install skills', () => this.host.installAgentSkills(), { icon: 'package-plus' });
      this.ui.button(row, 'Open Claudian', () => this.host.openAgent(), { icon: 'bot' });
    }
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
      body.addClass('markdown-rendered');
      try { void MarkdownRenderer.render(this.host.app, text, body, this.host.snapshot(this.view.leaf).active?.path ?? '', this.view); }
      catch { body.textContent = text; }
      this.ui.button(footer, 'Copy', async () => { await navigator.clipboard.writeText(text); new Notice(this.t('Copied.')); }, { icon: 'copy' });
    } else body.textContent = this.t('The turn ended without a reply that could be read. Check the chat in Claudian.');
    this.ui.button(footer, 'Continue in Claudian', () => this.host.openAgent(), { icon: 'bot' });
    this.ui.button(footer, 'Dismiss', () => this.host.stopWorkflow(), { icon: 'x' });
  }

  private async runWorkflow(item: Workflow): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    this.renderTasks();
    try { await this.host.runWorkflow(item.id, this.view.leaf); }
    catch (error) { new Notice(describeError(this.host.settings.language, error)); }
    finally { this.sending = false; this.renderTasks(); this.renderMore(); this.syncComposer(); }
  }
}
