import { MarkdownRenderer, Notice, Scope, type ItemView, type KeymapEventHandler } from 'obsidian';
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
import { monthlyUsageLabel } from './engine/usage-display';
import { Conversation, type ChatTurn } from './chat-conversation';
import { renderChatTurn, turnElapsed } from './ai-chat-view';
import { estimateTokens } from './engine/context';
import type { ChatSource, Evidence } from './engine/chat';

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
}

type Menu = { kind: 'command'; items: typeof COMMANDS[number][]; index: number }
  | { kind: 'note'; items: CaptureSummary[]; index: number; start: number }
  /** Notes to add as conversation sources. */
  | { kind: 'source'; items: Array<{ path: string; name: string }>; index: number; start: number };

/** The feed in order: task runs, conversation turns, and a divider where a new conversation began. */
type FeedEntry = { kind: 'run'; run: PanelRun } | { kind: 'turn'; turn: ChatTurn } | { kind: 'divider' };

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

/**
 * The AI panel (docs/AI-ENGINE.md 16.4, 16.7): a status bar, one-click tasks, an activity feed of this session's
 * runs with their proposals inline, and a composer. Runs use the organizing engine; nothing is written until the
 * user applies. Claudian workflows have buttons too; their replies, skills and the agent guide sit under "More".
 */
export class AiPanel {
  private readonly ui: SidebarUI;
  private root?: HTMLElement;
  private status?: HTMLElement;
  private tasks?: HTMLElement;
  private feed?: HTMLElement;
  private composer?: { input: HTMLTextAreaElement; chips: HTMLElement; menu: HTMLElement; send: HTMLButtonElement; error: HTMLElement; scope: HTMLElement };
  /** Unsent composer text, kept when the panel is unmounted (switching sections, changing language). */
  private draft = '';
  private more?: HTMLElement;
  private sending = false;
  private readonly runs: PanelRun[] = [];
  private readonly entries: FeedEntry[] = [];
  private nextId = 1;
  private active: PanelRun | null = null;
  /** The conversation the composer asks in (docs/AI-WORKSPACE.md 4); a new one starts from "Ask AI" or ＋. */
  private conversation = new Conversation();
  /** The turn waiting for the preview or the model; one foreground request at a time, shared with runs. */
  private asking: ChatTurn | null = null;
  /** Evidence lists the user opened, so they stay open when the feed is drawn again. */
  private readonly openEvidence = new Set<string>();
  private readonly turnElapsed = new Map<number, HTMLElement>();
  /** The capture the next command works on; defaults to the active note when it is a capture. */
  private context: { path: string; name: string } | null = null;
  private contextDismissed: string | null = null;
  private menu: Menu | null = null;
  private history: string[] = [];
  private ticker: ReturnType<typeof globalThis.setInterval> | null = null;
  private readonly elapsed = new Map<number, HTMLElement>();
  private keys: KeymapEventHandler[] = [];

  constructor(private readonly host: SidebarHost, private readonly view: ItemView) {
    this.ui = new SidebarUI(() => this.host.settings.language);
  }

  /** Re-renders the status bar, the feed and "More"; the composer keeps its text and focus. */
  refresh(): void {
    if (!this.root) return;
    // Rebuilding empties the feed for a moment; a layout read then would clamp the sidebar's scroll to the top.
    this.keepScroll(() => {
      this.syncContext();
      this.renderStatus();
      this.renderFeed();
      this.renderMore();
    });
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
    this.status = root.createDiv({ cls: 'tangrow-ai-status' });
    this.tasks = root.createDiv({ cls: 'tangrow-ai-tasks' });
    this.feed = root.createDiv({ cls: 'tangrow-ai-feed', attr: { 'aria-live': 'polite' } });
    // The composer comes last so that, pinned to the bottom, nothing of the panel sits below it.
    this.more = root.createDiv({ cls: 'tangrow-ai-more' });
    this.renderComposer(root);
    this.refresh();
  }

  destroy(): void {
    for (const key of this.keys) this.view.scope?.unregister(key);
    this.keys = [];
    this.stopTicker();
    this.active?.controller.abort();
    // The turn ends here, so a later remount shows it stopped rather than generating with a dead Stop button.
    if (this.asking) this.stopTurn(this.asking);
    this.root?.remove();
    this.root = undefined;
  }

  private t(source: string, values?: Record<string, string | number>): string { return this.ui.t(source, values); }

  // Status bar ---------------------------------------------------------------------------------------------------

  private renderStatus(): void {
    const bar = this.status;
    if (!bar) return;
    bar.empty();
    const connection = this.host.aiConnectionLabel();
    const label = connection ?? this.t(this.host.settings.aiEnabled ? 'Not connected' : 'AI features are off');
    const service = this.ui.userButton(bar, label, () => this.host.action('settings'), { level: 'text', cls: 'tangrow-ai-connection-button', icon: 'circle', title: 'Change the connection in AI settings' });
    service.setAttribute('data-state', connection ? 'ready' : 'off');
    const usage = this.host.engine.usage();
    const t = this.t.bind(this);
    const number = this.ui.number.bind(this.ui);
    bar.createSpan({ cls: 'tangrow-ai-usage', text: monthlyUsageLabel(usage, t, number, compactTokens), attr: { title: monthlyUsageLabel(usage, t, number) } });
    const pending = this.host.engine.pendingCount();
    this.ui.userButton(bar, this.t(pending ? 'Records · {count} to confirm' : 'Records', { count: pending }), () => this.host.openEngineReview(), { level: 'text', icon: 'history', cls: 'tangrow-ai-records' });
    this.ui.button(bar, 'New conversation', () => this.startConversation([]), { level: 'text', icon: 'plus', cls: 'tangrow-ai-new', disabled: !this.conversation.turns.length && !this.conversation.sources.length });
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
    if (!this.host.aiReady()) { this.renderConnect(feed); return; }
    if (!this.entries.length) { this.renderSuggestions(feed); return; }
    for (const entry of this.entries) {
      if (entry.kind === 'run') this.renderRun(feed, entry.run);
      else if (entry.kind === 'turn') this.renderTurn(feed, entry.turn);
      else feed.createDiv({ cls: 'tangrow-ai-divider', text: this.t('New conversation'), attr: { role: 'separator' } });
    }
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
    this.ui.button(actions, 'Dismiss', async () => { await engine.dismiss(stored.proposal.id); this.renderFeed(); this.renderStatus(); }, { level: 'text', icon: 'x' });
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
    if (this.active || this.asking) return;
    const run: PanelRun = { id: this.nextId++, task, path, name, state: 'context', started: Date.now(), controller: new AbortController(), ...(followUpOf ? { followUpOf } : {}), ...(focus ? { focus } : {}) };
    this.runs.push(run);
    this.entries.push({ kind: 'run', run });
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
      if (this.root) { this.renderFeed(); this.renderStatus(); this.syncComposer(); }
    }
  }

  private startTicker(): void {
    if (this.ticker !== null) return;
    this.ticker = globalThis.setInterval(() => {
      const run = this.active;
      const element = run ? this.elapsed.get(run.id) : undefined;
      if (run && element) this.updateElapsed(run, element);
      const turn = this.asking;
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
    const chips = box.createDiv({ cls: 'tangrow-ai-chips' });
    const scope = box.createDiv({ cls: 'tangrow-ai-scope tangrow-muted', attr: { role: 'status' } });
    const input = box.createEl('textarea', {
      cls: 'tangrow-ai-input',
      attr: { rows: '2', 'aria-label': this.t('Message to AI'), placeholder: this.t('Ask anything · / tasks · @ add notes') }
    });
    const footer = box.createDiv({ cls: 'tangrow-ai-composer-footer' });
    const error = footer.createSpan({ cls: 'tangrow-ai-composer-error', attr: { role: 'status' } });
    const send = this.ui.button(footer, 'Send', () => this.submit(), { level: 'primary', icon: 'arrow-up', cls: 'tangrow-ai-send' });
    this.composer = { input, chips, menu, send, error, scope };
    input.value = this.draft;
    input.addEventListener('input', () => {
      const command = input.value.startsWith('/') !== this.draft.startsWith('/');
      this.draft = input.value;
      error.textContent = '';
      this.updateMenu();
      // The chips follow the mode: a task's capture for `/`, conversation sources otherwise.
      if (command) this.syncComposer();
    });
    input.addEventListener('keydown', (event) => this.onInputKey(event as KeyboardEvent));
    this.syncComposer();
  }

  private syncComposer(): void {
    const composer = this.composer;
    if (!composer) return;
    const ready = this.host.aiReady();
    composer.input.disabled = !ready;
    composer.send.disabled = !ready || this.busy();
    composer.chips.empty();
    composer.scope.empty();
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
    const conversation = this.conversation;
    if (conversation.locked) {
      scope.textContent = this.t('A source is now excluded from AI. Start a new conversation to keep asking.');
      return;
    }
    for (const source of conversation.sources) {
      const label = source.focus !== undefined ? this.t('{name} · selection', { name: source.name }) : source.name;
      const chip = chips.createSpan({ cls: 'tangrow-ai-chip', text: label, attr: { title: source.focus ?? source.path } });
      this.ui.button(chip, 'Remove', () => { conversation.removeSource(source.path); this.syncComposer(); this.renderStatus(); }, { level: 'text', icon: 'x', cls: 'tangrow-ai-chip-remove' })
        .setAttribute('aria-label', this.t('Remove {name}', { name: label }));
    }
    const note = this.host.noteFocus(this.view.leaf);
    if (note && !conversation.has(note.path) && note.path.toLowerCase().endsWith('.md')) {
      const suggestion: ChatSource = { path: note.path, name: note.name, ...(note.focus ? { focus: note.focus } : {}), ...(note.section ? { section: note.section } : {}) };
      const label = note.focus ? this.t('{name} · selection', { name: note.name }) : note.name;
      this.ui.userButton(chips, this.t('Add {name}', { name: label }), () => { conversation.addSource(suggestion); this.syncComposer(); this.renderStatus(); },
        { level: 'text', icon: 'plus', cls: 'tangrow-ai-chip-suggestion', title: note.path });
    }
    this.ui.button(chips, 'Add source', () => this.openSourceMenu(), { level: 'text', icon: 'at-sign', cls: 'tangrow-ai-add-source' });
    // Earlier questions and answers go out with every turn, also once the last source is removed: they can repeat
    // note text, so the line says so even when no note is attached.
    const history = conversation.history();
    const withoutSources = !conversation.sources.length && history.length > 0;
    if (withoutSources || conversation.followUpWithoutPreview(this.host.aiConnectionLabel())) {
      const tokens = (withoutSources ? 0 : conversation.sourceTokens) + estimateTokens(history.map((entry) => `${entry.question}\n${entry.answer}`).join('\n'));
      const parts = conversation.sources.map((source) => source.focus !== undefined ? this.t('{name} selection', { name: source.name }) : this.t('{name} full text', { name: source.name }));
      if (history.length) parts.push(this.t('earlier turns'));
      scope.textContent = this.t('Will send: {list} · about {tokens}', { list: parts.join(this.t(', ')), tokens: compactTokens(tokens) });
    }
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

  /** Busy with a run, a turn or saving a capture: one foreground request at a time. */
  private busy(): boolean { return Boolean(this.active) || Boolean(this.asking) || this.sending; }

  /**
   * Starts a new conversation, optionally about the given notes or passages (from "Ask AI" in the editor). Earlier
   * turns stay in the feed above a divider but are not sent again.
   */
  /** A note or folder moved: the conversation follows it (see `Conversation.rename`). */
  renamed(oldPath: string, newPath: string): void {
    this.conversation.rename(oldPath, newPath);
    if (this.root) { this.renderFeed(); this.syncComposer(); }
  }

  startConversation(sources: ChatSource[]): void {
    if (this.conversation.turns.length) this.entries.push({ kind: 'divider' });
    this.conversation = new Conversation();
    for (const source of sources) this.conversation.addSource(source);
    if (!this.root) return;
    this.renderFeed();
    this.renderStatus();
    this.syncComposer();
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
    } else if (mention && !this.conversation.locked) {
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
      } else this.conversation.addSource({ path: picked.path, name: picked.name });
      this.syncComposer();
      this.renderStatus();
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
    if (event.key === 'Escape' && this.active) { event.preventDefault(); this.active.controller.abort(); }
    else if (event.key === 'Escape' && this.asking) { event.preventDefault(); this.stopTurn(this.asking); }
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
    if (!composer || this.busy() || !this.host.aiReady()) return;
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
    const conversation = this.conversation;
    if (conversation.locked) { composer.error.textContent = this.t('A source is now excluded from AI. Start a new conversation to keep asking.'); return; }
    const turn: ChatTurn = { id: this.nextId++, question, state: 'preparing', started: Date.now(), controller: new AbortController() };
    const history = conversation.history();
    const moves = conversation.moveCount;
    conversation.turns.push(turn);
    this.entries.push({ kind: 'turn', turn });
    this.asking = turn;
    this.history.push(question);
    const submitted = composer.input.value;
    if (this.draft === submitted) this.draft = '';
    if (composer.input.value === submitted) composer.input.value = '';
    this.menu = null;
    this.renderMenu();
    this.renderFeed();
    this.renderStatus();
    this.syncComposer();
    this.revealLatest();
    try {
      const outcome = await this.host.askChat({
        question, sources: [...conversation.sources], history, firstTurn: !history.length,
        approval: conversation.approval, earlierPaths: conversation.sentPaths(), currentEarlierPaths: () => conversation.sentPaths(), currentSources: () => conversation.sources, signal: turn.controller.signal,
        onGenerating: () => {
          if (turn.controller.signal.aborted) return;
          turn.state = 'generating';
          turn.generating = Date.now();
          this.startTicker();
          if (this.root) { this.renderFeed(); this.revealLatest(); }
        }
      });
      // A stopped turn was settled by `stopTurn`; a reply that arrives later is dropped.
      if (turn.controller.signal.aborted) return;
      turn.ended = Date.now();
      if (outcome.state === 'cancelled') turn.state = 'cancelled';
      else if (outcome.state === 'locked') {
        conversation.locked = true;
        turn.state = 'error';
        turn.error = this.t('A source is now excluded from AI. Start a new conversation to keep asking.');
      } else {
        turn.state = 'answered';
        turn.answer = outcome.answer;
        turn.sent = outcome.sent;
        // Notes moved while the reply was generating are followed, as for earlier turns.
        conversation.catchUp(turn, moves);
        conversation.approval = outcome.approval;
        conversation.sourceTokens = outcome.sourceTokens;
        if (outcome.answer.title && conversation.title === null) conversation.title = outcome.answer.title;
      }
    } catch (error) {
      if (turn.controller.signal.aborted) return;
      turn.ended = Date.now();
      turn.state = 'error';
      turn.error = describeError(this.host.settings.language, error);
    } finally {
      if (this.asking === turn) this.settleTurn(turn);
    }
  }

  /** Stops a turn at once: a late reply is dropped, its usage is still recorded by the engine. */
  private stopTurn(turn: ChatTurn): void {
    if (this.asking !== turn) return;
    turn.controller.abort();
    turn.ended = Date.now();
    // Before the request went out (the preview was open), nothing was sent.
    turn.state = turn.generating === undefined ? 'cancelled' : 'stopped';
    this.settleTurn(turn);
  }

  private settleTurn(turn: ChatTurn): void {
    this.asking = null;
    if (!this.active) this.stopTicker();
    // The question comes back for a retry, unless the user has started typing something else.
    const input = this.composer?.input;
    if (turn.state !== 'answered' && !this.draft.trim() && (!input || !input.value.trim())) {
      this.draft = turn.question;
      if (input) input.value = turn.question;
    }
    if (this.root) { this.renderFeed(); this.renderStatus(); this.syncComposer(); this.revealLatest(); }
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
    renderChatTurn(feed, turn, {
      ui: this.ui, t: this.t.bind(this), open: this.openEvidence,
      openNote: (path, subpath) => { void this.host.openNote(path, undefined, subpath ? `#${subpath}` : undefined).catch((error) => new Notice(describeError(this.host.settings.language, error))); },
      reveal: (evidence: Evidence) => {
        void this.host.revealChatQuote(evidence.path, evidence.quote, evidence.section)
          .then((found) => { if (!found) new Notice(this.t('The source has been updated since this answer. Opened the note instead.')); })
          .catch((error) => new Notice(describeError(this.host.settings.language, error)));
      },
      copy: (text) => { void navigator.clipboard.writeText(text).then(() => new Notice(this.t('Copied.'))); },
      stop: (target) => this.stopTurn(target),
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
