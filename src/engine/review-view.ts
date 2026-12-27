// Proposal review (docs/AI-ENGINE.md section 6): scale and usage at the top, one checkbox per change,
// "needs your call" below, editable new notes and appended text, insertion previews, keyboard first.

import { ItemView, Notice, type App, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import { describeError } from '../i18n';
import { dayKey } from '../model';
import { taskSummary, unchangedDateSummary } from '../task-summary';
import { duplicateTaskResults, TASK_DUPLICATE } from './task-changes';
import { changeExpiry, refreshAtExpiry, RETRY_EXPIRED, retryExpired } from './expiry';
import { taskChange } from './validate';
import type { Locale } from '../types';
import { SidebarUI, icon } from '../ui';
import type { ApplySummary, UndoSummary } from './apply';
import { initialSelection, insertionPreview, linkage, reviewItems, selectionScale, toggleSelection, type InsertionPreview, type ReviewItem } from './review-model';
import { readManagedBlock } from './managed-block';
import { readWikiReceipt } from './wiki-receipt';
import type { EngineRuntime } from './runtime';
import type { StoredChangeSet, StoredProposal } from './runs';
import type { Change, ChangeKind, DropReason, EngineHost, PauseReason } from './types';
import { monthlyUsageLabel, reportedCostLabel, runUsageLabel } from './usage-display';
import { REPORT_SECTION_LABELS, reportMarkdown } from './run-report';

export const ENGINE_REVIEW_VIEW_TYPE = 'tangrow-engine-review';
const UNDO_BUSY = 'Undo paused. Wait for indexing to finish and save any edits, then try undo again.';
const FINISH_TASK = 'Finish or cancel the task edit in review before continuing.';

export interface EngineReviewHost {
  app: App;
  settings: { language: Locale; laterTag?: string };
  engine: EngineRuntime;
  engineHost: Pick<EngineHost, 'read' | 'split'>;
  access: { canUse(): boolean };
  isPluginActive(): boolean;
  requireAccess(): boolean;
  openNote(path: string): Promise<void>;
  /** Starts a follow-up task the proposal suggests (e.g. distill a capture). */
  startFollowUp(proposalId: string, path: string): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export const CHANGE_KIND_LABELS: Record<ChangeKind, string> = {
  'create-note': 'New note',
  'append-section': 'Append to section',
  'add-connection': 'Add connection',
  'add-task': 'Add task',
  'edit-task': 'Edit task',
  'update-bot-memory': 'Update memory',
  'update-managed-block': 'Update managed block',
  'set-property': 'Set property',
  'mark-processed': 'Mark processed'
};

export const TASK_LABELS: Record<string, string> = {
  'bot-task-edit': 'Task changes',
  'bot-memory': 'Memory changes',
  'daily-review': 'Daily review',
  'distill-cards': 'Distill cards',
  'para-file': 'PARA filing',
  'connect-card': 'Connect card',
  external: 'External proposal',
  'wiki-compile': 'Wiki compile',
  'weekly-review': 'Weekly review',
  'monthly-review': 'Monthly review',
  'task-review': 'Open task review',
  'project-brief': 'Project brief',
  'project-plan': 'Project plan',
  'dev-echo': 'Echo test'
};

const DROP_LABELS: Record<DropReason, string> = {
  malformed: 'Invalid change format',
  'kind-not-allowed': 'Change type is outside the collaboration contract',
  'property-not-allowed': 'Property is outside the collaboration contract',
  'target-outside-context': 'Target or dependency is outside the proposal scope',
  'create-outside-folder': 'New note is outside an allowed folder',
  'create-exists': 'The new note already exists',
  'duplicate-target': 'Duplicate new note target',
  'source-outside-context': 'Source is outside the proposal scope',
  'link-outside-context': 'Link is outside the proposal scope',
  'duplicate-id': 'Duplicate change ID',
  'multiple-captures': 'One task filed from several captures'
};

export const PAUSE_LABELS: Record<PauseReason, string> = {
  conflict: 'The note changed after the proposal was made.',
  'source-changed': 'A note it was based on changed after the proposal was made. Run the task again for a fresh suggestion.',
  dependency: 'A note it needs was not created.',
  missing: 'The note no longer exists.',
  'chain-broken': 'An earlier change to this note was edited afterwards.',
  unsupported: 'This kind of change is not supported yet.',
  'managed-block-changed': 'The managed block was edited or its markers are invalid. Review it in the note.',
  error: 'The write failed.'
};

const RISK_LABELS = { low: 'Low risk', medium: 'Medium risk', high: 'High risk' } as const;
const CONFIDENCE_LABELS = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' } as const;

function editable(change: Change): boolean {
  return (change.kind === 'create-note' && change.fields.tangrow_kind !== 'wiki') || change.kind === 'append-section' || change.kind === 'add-task' || change.kind === 'edit-task';
}
/**
 * The lines under a change saying what checking or unchecking it also does (docs/AI-ENGINE.md 6.3): a receipt or a
 * "mark processed" is only written with the task or note it records, so the review says so before the user decides.
 */
export function linkageNotes(items: readonly ReviewItem[], item: ReviewItem, checked: boolean, t: (text: string, values?: Record<string, string | number>) => string): string[] {
  const { brings, takes } = linkage(items, item.change.id);
  const names = (list: readonly ReviewItem[]): string => list.map((other) => `${t(CHANGE_KIND_LABELS[other.change.kind])} · ${noteName(other.change.target)}`).join(t(', '));
  const notes: string[] = [];
  if (brings.length) notes.push(t(checked ? 'Also writes: {names}' : 'Checking it also writes: {names}', { names: names(brings) }));
  if (takes.length && checked) notes.push(t('Unchecking it also unchecks {names}, which need it.', { names: names(takes) }));
  return notes;
}

function noteName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/u, '');
}
function isTextField(target: EventTarget | null): boolean {
  const element = target as { tagName?: string; type?: string } | null;
  const tag = element?.tagName?.toLowerCase();
  return tag === 'textarea' || (tag === 'input' && element?.type !== 'checkbox');
}

type Outcome =
  | { kind: 'applied'; changeSetId: string; summary: ApplySummary }
  | { kind: 'retried'; changeSetId: string; summary: ApplySummary }
  | { kind: 'undone'; changeSetId: string; summary: UndoSummary };

/** Recent change sets with their result and "Undo"; shared with the AI page. */
export function renderChangeSets(parent: HTMLElement, host: EngineReviewHost, ui: SidebarUI, limit: number, onResult?: (outcome: Outcome) => void): void {
  const entries = host.engine.changeSets().slice(0, limit);
  if (!entries.length) return;
  const list = parent.createDiv({ cls: 'tangrow-engine-history', attr: { role: 'list' } });
  for (const entry of entries) renderChangeSet(list, entry, host, ui, onResult);
}

function changeSetState(entry: StoredChangeSet): string {
  switch (entry.record.state) {
    case 'applying': return 'Applying';
    case 'undoing': return 'Undoing';
    case 'undone': return 'Undone';
    case 'applied': return 'Applied';
  }
}

function renderChangeSet(list: HTMLElement, entry: StoredChangeSet, host: EngineReviewHost, ui: SidebarUI, onResult?: (outcome: Outcome) => void): void {
  const record = entry.record;
  const row = list.createDiv({ cls: 'tangrow-engine-history-row', attr: { role: 'listitem' } });
  const heading = row.createDiv({ cls: 'tangrow-engine-history-heading' });
  heading.createEl('strong', { text: ui.t(TASK_LABELS[record.taskId] ?? record.taskId) });
  heading.createSpan({ cls: 'tangrow-muted', text: new Date(record.appliedAt).toLocaleString(host.settings.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
  const items = Object.values(record.items);
  const done = items.filter((item) => item.status === 'done').length;
  const paused = items.filter((item) => item.status === 'paused').length;
  const undone = items.filter((item) => item.undo === 'done').length;
  const skipped = items.filter((item) => item.undo === 'skipped').length;
  const parts = [ui.t(changeSetState(entry)), ui.t('Written · {count}', { count: ui.number(done) })];
  if (paused) parts.push(ui.t('Paused · {count}', { count: ui.number(paused) }));
  if (record.state === 'undone' || undone) parts.push(ui.t('Undone · {count}', { count: ui.number(undone) }));
  if (skipped) parts.push(ui.t('Skipped · {count}', { count: ui.number(skipped) }));
  row.createDiv({ cls: 'tangrow-engine-history-detail', text: parts.join(' · ') });
  if (!host.engine.ownDevice(entry)) {
    row.createDiv({ cls: 'tangrow-muted', text: ui.t('Applied on another device; undo it there.') });
    return;
  }
  if (retryExpired(record, Date.now())) row.createDiv({ cls: 'tangrow-muted', text: ui.t(RETRY_EXPIRED) });
  else if (host.engine.retryable(entry)) {
    ui.button(row, 'Retry failed writes', async () => {
      const summary = await host.engine.retry(record.id);
      onResult?.({ kind: 'retried', changeSetId: record.id, summary });
    }, { icon: 'rotate-ccw', level: 'text', cls: 'tangrow-engine-undo' });
  }
  if (host.engine.undoable(entry)) {
    const waiting = record.state === 'applied' && items.some(item => item.undo === 'pending' || item.undo === 'writing');
    if (waiting) row.createDiv({ cls: 'tangrow-muted', text: ui.t(UNDO_BUSY) });
    ui.button(row, record.state === 'undoing' || waiting ? 'Finish undo' : 'Undo these changes', async () => {
      const summary = await host.engine.undo(record.id);
      new Notice(summary.pending?.length ? ui.t(UNDO_BUSY) : ui.t('Undone · {count}', { count: ui.number(summary.undone.length) }));
      onResult?.({ kind: 'undone', changeSetId: record.id, summary });
    }, { icon: 'undo-2', level: 'text', cls: 'tangrow-engine-undo' });
  }
}

export class TangrowEngineReview extends ItemView {
  private readonly ui: SidebarUI;
  private proposalId: string | null = null;
  private editing: string | null = null;
  private taskEditor?: ReturnType<EngineRuntime['beginTaskEdit']>;
  private taskForm?: HTMLElement;
  private cancelExpiry?: () => void;
  private outcome: Outcome | null = null;
  /**
   * The proposal on screen (or null for none) when the outcome was first drawn. The outcome box and its unnamed
   * "Undo these changes" belong to that screen: once another proposal or result takes its place, the box goes, so
   * undo is never offered next to a result it does not belong to (#115). Undefined until the outcome is first drawn.
   */
  private outcomeShownWith: string | null | undefined;
  private previews = new Map<string, InsertionPreview | null>();
  private stale = new Set<string>();
  private duplicates = new Set<string>();
  private loaded: string | null = null;
  private loadGeneration = 0;
  private deferred = false;
  private rendered = '';
  /** Saves what the open edit fields hold; set while a change is being edited. */
  private flushEdit?: () => void;
  /** Edit saves still settling; applying waits for them. They never reject. */
  private readonly pendingSaves = new Set<Promise<void>>();
  private editNotice?: Notice;
  /**
   * What the drawn proposal showed: its items and which were checked. Applying compares it with the shared state, so a
   * page left undrawn while a change is edited never writes what it does not show (#147).
   */
  private shown?: { proposal: string; view: string };
  private unsubscribe?: () => void;
  private root?: HTMLElement;

  constructor(leaf: WorkspaceLeaf, private readonly host: EngineReviewHost) {
    super(leaf);
    this.ui = new SidebarUI(() => this.host.settings.language);
  }

  getViewType(): string { return ENGINE_REVIEW_VIEW_TYPE; }
  getDisplayText(): string { return this.ui.t('Proposals to confirm'); }
  getIcon(): string { return 'list-checks'; }

  getState(): Record<string, unknown> { return { ...(this.proposalId ? { proposal: this.proposalId } : {}) }; }
  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const proposal = (state as { proposal?: unknown } | null)?.proposal;
    if (this.taskEditor) {
      if (proposal !== this.proposalId) new Notice(this.ui.t(FINISH_TASK));
      return;
    }
    if (typeof proposal === 'string' && proposal !== this.proposalId) {
      // Another proposal opened programmatically removes a focused field without blur or change events: keep what was typed.
      this.flushEdit?.();
      this.flushEdit = undefined;
      this.proposalId = proposal;
      this.setOutcome(null);
      this.editing = null;
    }
    await super.setState(state, result);
    this.render();
  }

  async onOpen(): Promise<void> {
    this.contentEl.addClass('tangrow-engine-review');
    this.root = this.contentEl;
    this.registerDomEvent(this.contentEl, 'keydown', (event) => this.onKey(event));
    this.unsubscribe = this.host.subscribe(() => {
      // The change being edited was applied or dismissed elsewhere (the conversation, another window): its editor and
      // "Apply checked" would only act on a proposal that is gone, so the view moves on at once (#145).
      if (this.editing && !this.host.engine.proposal(this.proposalId ?? '')?.proposal.changes.some((change) => change.id === this.editing)) {
        this.flushEdit = undefined;
        this.editing = null;
        this.deferred = true;
        this.closeTaskEditor();
      }
      const stored = this.current();
      if ((stored?.proposal.taskId === 'wiki-compile' || stored?.proposal.source === 'bot') && this.loaded === this.fingerprint(stored)) this.inspectTargets(stored);
      this.refresh();
    });
    this.render();
  }

  async onClose(): Promise<void> {
    // A pane closed by command removes a focused field without blur or change events: keep what was typed.
    this.flushEdit?.();
    this.flushEdit = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.cancelExpiry?.();
    this.closeTaskEditor();
    this.root = undefined;
    this.loaded = null;
    this.loadGeneration++;
  }

  /** The proposal on screen: the requested one, else the oldest pending. */
  private current(): StoredProposal | undefined {
    const proposals = this.host.engine.proposals();
    if (this.proposalId) {
      const found = proposals.find((entry) => entry.proposal.id === this.proposalId);
      if (found) return found;
    }
    const next = proposals.find((entry) => !this.host.engine.expired(entry)) ?? proposals[0];
    this.proposalId = next?.proposal.id ?? null;
    return next;
  }

  private selection(stored: StoredProposal, items: readonly ReviewItem[]): Set<string> {
    const known = new Set(items.filter(({ change }) => !this.protectedBlock(change)).map((item) => item.change.id));
    // Shared with the conversation that holds this proposal: a box checked there is checked here.
    const saved = this.host.engine.checkedItems(stored.proposal.id);
    return new Set([...saved ?? initialSelection(items)].filter((id) => known.has(id)));
  }

  private protectedBlock(change: Change): boolean {
    return change.kind === 'update-managed-block' && this.previews.get(change.id)?.protected === true;
  }

  private fingerprint(stored: StoredProposal): string {
    return JSON.stringify([stored.proposal.id, stored.proposal.changes, this.host.settings.language]);
  }

  private inspectTargets(stored: StoredProposal): void {
    void this.loadTargets(stored).catch((error) => console.error('Tangrow could not read proposal targets', error));
  }

  /** Reads targets once per proposal for insertion previews and changed-file hints. */
  private async loadTargets(stored: StoredProposal): Promise<void> {
    const generation = ++this.loadGeneration;
    const previews = new Map<string, InsertionPreview | null>();
    for (const change of stored.proposal.changes) {
      if (change.kind !== 'append-section' && change.kind !== 'add-connection' && change.kind !== 'add-task' && change.kind !== 'update-managed-block') continue;
      const creator = change.dependsOn ? stored.proposal.changes.find((item) => item.id === change.dependsOn) : undefined;
      const content = creator?.kind === 'create-note' ? creator.body : await this.host.engineHost.read(change.target);
      const note = content === null ? null : this.host.engineHost.split(content);
      const body = change.kind === 'update-managed-block' && note?.fields?.tangrow_kind !== 'wiki' ? '' : note?.body;
      previews.set(change.id, body === undefined ? null : insertionPreview(change, body, this.host.settings.language));
    }
    const stale = await this.host.engine.staleTargets(stored.proposal, 'notes');
    if (generation !== this.loadGeneration || this.loaded !== this.fingerprint(stored)) return;
    if (JSON.stringify([...previews, ...stale]) === JSON.stringify([...this.previews, ...this.stale])) return;
    this.previews = previews;
    this.stale = stale;
    this.deferred = true;
    this.refresh();
  }

  private editingFocused(): boolean {
    const active = this.contentEl.ownerDocument?.activeElement ?? null;
    return !!this.editing && isTextField(active) && this.contentEl.contains(active);
  }

  /**
   * Background refresh. While a change is being edited nothing is rebuilt: a rebuild between a field's blur and the
   * click that caused it would remove the clicked Done or Apply button. Done, Esc and Apply render explicitly.
   */
  private refresh(): void {
    if (this.editing) { this.deferred = true; return; }
    if (this.deferred || this.signature() !== this.rendered) this.render();
  }

  private signature(): string {
    const engine = this.host.engine;
    // Nothing checked is not the same as never checked (the defaults show): both must redraw when they change.
    const checks = (id: string): string[] | null => { const saved = engine.checkedItems(id); return saved ? [...saved].sort() : null; };
    // The checks are shared with the conversation and other windows: a change there redraws the boxes here.
    return JSON.stringify([engine.proposals().map((entry) => [entry.proposal, entry.usage, checks(entry.proposal.id),
      entry.proposal.source === 'bot' && engine.taskEditing(entry.proposal.id)]), engine.changeSets().map((entry) => entry.record),
      engine.usage(), engine.working, this.host.access.canUse(), this.host.settings.language]);
  }

  render(): void {
    const root = this.root;
    if (!root) return;
    // Never rebuild an edit field under the user's cursor or an IME composition; render once they leave it.
    if (this.taskForm || this.editingFocused()) { this.deferred = true; return; }
    this.deferred = false;
    this.rendered = this.signature();
    const active = this.contentEl.ownerDocument?.activeElement as HTMLElement | null | undefined;
    const focusedChange = active && this.contentEl.contains(active) ? active.dataset?.changeId : undefined;
    const scroll = root.scrollTop;
    root.empty();
    this.build(root);
    this.scheduleExpiry(root);
    root.scrollTop = scroll;
    if (focusedChange) this.focusChange(focusedChange);
  }

  private scheduleExpiry(root: HTMLElement) {
    this.cancelExpiry?.();
    const engine = this.host.engine;
    const now = Date.now();
    let expiry = Infinity;
    for (const [index, entry] of engine.changeSets().entries()) {
      if (index >= 5 && entry.record.id !== this.outcome?.changeSetId) continue;
      const until = changeExpiry(entry.record);
      if (until > now && until < expiry && (engine.retryable(entry) || engine.undoable(entry))) expiry = until;
    }
    this.cancelExpiry = refreshAtExpiry(root, expiry, () => {
      this.deferred = true;
      this.refresh();
    });
  }

  private build(root: HTMLElement): void {
    const stored = this.current();
    const fingerprint = stored ? this.fingerprint(stored) : null;
    if (stored && this.loaded !== fingerprint) {
      this.loaded = fingerprint;
      this.previews.clear();
      this.stale.clear();
      this.inspectTargets(stored);
    }
    const header = root.createDiv({ cls: 'tangrow-engine-header' });
    header.createEl('h2', { cls: 'tangrow-engine-title', text: this.ui.t('Proposals to confirm') });
    this.renderPicker(header);
    if (this.outcome) {
      const shown = stored?.proposal.id ?? null;
      if (this.outcomeShownWith === undefined) this.outcomeShownWith = shown;
      else if (this.outcomeShownWith !== shown) this.setOutcome(null);
    }
    if (this.outcome) this.renderOutcome(root, this.outcome);
    if (!stored) {
      if (!this.outcome) this.ui.empty(root, 'Nothing to confirm', 'Proposals from organizing tasks wait here until you apply or dismiss them.', 'list-checks');
    } else this.renderProposal(root, stored);
    if (this.host.engine.changeSets().length) {
      const history = root.createDiv({ cls: 'tangrow-engine-section' });
      this.ui.sectionHeading(history, 'Recent changes', 'Undo is available for 7 days on the device that applied them, for changes nobody edited since.');
      renderChangeSets(history, this.host, this.ui, 5, (outcome) => { this.setOutcome(outcome); this.render(); });
    }
  }

  private renderPicker(header: HTMLElement): void {
    const proposals = this.host.engine.proposals();
    if (proposals.length < 2) return;
    const nav = header.createDiv({ cls: 'tangrow-chips', attr: { role: 'group', 'aria-label': this.ui.t('Proposals') } });
    proposals.forEach((entry, index) => {
      const label = `${index + 1} · ${this.ui.t(TASK_LABELS[entry.proposal.taskId] ?? entry.proposal.taskId)}`;
      this.ui.userButton(nav, label, () => {
        if (this.taskEditor) return;
        this.proposalId = entry.proposal.id;
        this.editing = null;
        this.setOutcome(null);
        this.render();
      }, { cls: 'tangrow-chip', pressed: entry.proposal.id === this.proposalId, disabled: !!this.taskEditor });
    });
  }

  private renderProposal(root: HTMLElement, stored: StoredProposal): void {
    const items = reviewItems(stored);
    const selected = this.selection(stored, items);
    this.duplicates = duplicateTaskResults(stored.proposal.changes, selected);
    this.shown = { proposal: stored.proposal.id, view: this.shownView(stored, selected) };
    const expired = this.host.engine.expired(stored);
    const locked = !this.host.access.canUse();
    const scale = selectionScale(stored.proposal.changes, selected);

    const summary = root.createDiv({ cls: 'tangrow-engine-summary', attr: { 'aria-live': 'polite' } });
    const readOnly = !!stored.report && !stored.proposal.changes.length;
    summary.createEl('strong', { cls: 'tangrow-engine-scale', text: readOnly ? this.ui.t('Read-only result')
      : this.ui.t('Create {created} · modify {modified}', { created: this.ui.number(scale.created), modified: this.ui.number(scale.modified) }) });
    const meta = summary.createDiv({ cls: 'tangrow-engine-meta' });
    meta.createSpan({ text: this.ui.t(TASK_LABELS[stored.proposal.taskId] ?? stored.proposal.taskId) });
    meta.createSpan({ text: new Date(stored.proposal.createdAt).toLocaleString(this.host.settings.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
    const t = this.ui.t.bind(this.ui);
    const number = this.ui.number.bind(this.ui);
    // External proposals never call a model, so there is no run usage to report (not even "unknown").
    if (!stored.proposal.source) meta.createSpan({ cls: 'tangrow-engine-usage', text: runUsageLabel(stored.usage, t, number) });
    if (stored.usage?.costUsd !== undefined) {
      meta.createSpan({ cls: 'tangrow-engine-usage', text: reportedCostLabel(stored.usage.costUsd, this.host.settings.language) });
    }
    if (stored.proposal.source !== 'bot') meta.createSpan({ cls: 'tangrow-engine-usage', text: monthlyUsageLabel(this.host.engine.usage(), t, number) });

    if (expired && !readOnly) this.notice(root, 'clock', 'This proposal is more than 7 days old and has expired. Run the task again for a fresh one.');
    if (expired && readOnly) this.notice(root, 'clock', 'This result is more than 7 days old. Run the task again for a current one.');
    if (items.some((item) => item.suspicious)) this.notice(root, 'shield-alert', 'A source contains text that looks like instructions to the model. Changes based on it start unchecked; check them yourself before applying.');
    if (this.stale.size) this.notice(root, 'file-warning', stored.proposal.source === 'bot'
      ? 'Only the marked task lines will pause. Check the original lines and open editors.'
      : 'Some notes changed after this proposal was made. Changes to them will pause instead of overwriting.');
    if (locked) this.notice(root, 'lock', 'Activate Tangrow to apply proposals. Undo and recovery stay available.');
    if (stored.proposal.taskId === 'external' && stored.proposal.dropped.length) {
      const group = root.createDiv({ cls: 'tangrow-engine-group' });
      this.ui.sectionHeading(group, 'Rejected changes');
      const list = group.createEl('ul');
      for (const { id, reason } of stored.proposal.dropped) {
        const label = this.ui.t(DROP_LABELS[reason]);
        list.createEl('li', { text: id ? this.ui.t('{id} · {reason}', { id, reason: label }) : label });
      }
    }

    if (stored.report) this.renderReport(root, stored);
    if (stored.followUps?.length) this.renderFollowUps(root, stored, expired);
    if (!items.length) {
      const footer = root.createDiv({ cls: 'tangrow-engine-footer' });
      if (stored.report) {
        const report = stored.report;
        this.ui.button(footer, 'Copy as Markdown', async () => {
          const title = this.ui.t(TASK_LABELS[stored.proposal.taskId] ?? stored.proposal.taskId);
          await navigator.clipboard.writeText(reportMarkdown(report, title, (source) => this.ui.t(source)));
          new Notice(this.ui.t('Copied.'));
        }, { icon: 'copy', level: 'primary' });
      }
      this.ui.button(footer, stored.report ? 'Dismiss result' : 'Dismiss proposal', () => this.dismiss(stored), { icon: 'x', level: 'text' });
      return;
    }

    const suggested = items.filter((item) => item.group === 'suggested');
    const judge = items.filter((item) => item.group === 'judge');
    const list = root.createDiv({ cls: 'tangrow-engine-list' });
    if (suggested.length) this.renderGroup(list, 'Suggested', suggested, items, selected, stored, expired);
    if (judge.length) this.renderGroup(list, 'Needs your call', judge, items, selected, stored, expired);

    const tasks = stored.proposal.source === 'bot';
    const editingTask = tasks && this.host.engine.taskEditing(stored.proposal.id);
    if (this.duplicates.size) this.notice(root, 'file-warning', TASK_DUPLICATE);
    if (editingTask) this.ui.paragraph(root, FINISH_TASK, 'tangrow-muted');
    if (tasks) this.ui.paragraph(root, 'Only checked task lines will change. Other text stays as it is. Undo on this device for 7 days, up to 200 groups.', 'tangrow-muted');
    const footer = root.createDiv({ cls: 'tangrow-engine-footer' });
    const apply = this.ui.button(footer, 'Apply checked', () => this.apply(stored), {
      icon: 'check', level: 'primary', disabled: expired || selected.size === 0 || editingTask || this.duplicates.size > 0
    });
    apply.dataset.tangrowAction = 'engine-apply';
    // Linked items are counted here, so the number matches what applying writes.
    footer.createSpan({ cls: 'tangrow-muted tangrow-engine-count', text: this.ui.t('Writes {count} items', { count: this.ui.number(selected.size) }) });
    this.ui.button(footer, 'Dismiss proposal', () => this.dismiss(stored), { icon: 'x', level: 'text', disabled: editingTask });
    this.ui.paragraph(root, 'J/K to move · Space to check · E to edit · ⌘/Ctrl+Enter to apply · Esc to close and keep the proposal', 'tangrow-muted tangrow-engine-keys');
  }

  private async dismiss(stored: StoredProposal): Promise<void> {
    await this.host.engine.dismiss(stored.proposal.id);
    this.proposalId = null;
    this.editing = null;
    this.render();
  }

  /** A read-only result (docs/AI-ENGINE.md 8.6): shown as plain text with links to open the notes it rests on. */
  private renderReport(root: HTMLElement, stored: StoredProposal): void {
    const section = root.createDiv({ cls: 'tangrow-engine-group tangrow-engine-report' });
    this.ui.sectionHeading(section, 'Result', 'Read-only: nothing in your notes was changed. Copy it into a note if you want to keep it.');
    for (const group of stored.report?.sections ?? []) {
      section.createEl('h4', { cls: 'tangrow-engine-report-heading', text: this.ui.t(REPORT_SECTION_LABELS[group.id]) });
      const rows = section.createDiv({ attr: { role: 'list' } });
      for (const item of group.items) {
        const row = rows.createDiv({ cls: 'tangrow-engine-item', attr: { role: 'listitem' } });
        row.createEl('p', { cls: 'tangrow-engine-report-text', text: item.text });
        if (item.reason) row.createEl('p', { cls: 'tangrow-engine-reason', text: item.reason });
        if (!item.notes.length) continue;
        const notes = row.createDiv({ cls: 'tangrow-engine-sources' });
        for (const path of item.notes) this.ui.userButton(notes, noteName(path), () => this.host.openNote(path), { level: 'text', cls: 'tangrow-engine-path', title: path });
      }
    }
  }

  /** Other tasks this run suggests starting; nothing runs until the user presses the button. */
  private renderFollowUps(root: HTMLElement, stored: StoredProposal, expired: boolean): void {
    const section = root.createDiv({ cls: 'tangrow-engine-group tangrow-engine-followups' });
    this.ui.sectionHeading(section, 'Suggested next steps', 'Each one starts its own run, with its own send preview and review.');
    const rows = section.createDiv({ attr: { role: 'list' } });
    for (const followUp of stored.followUps ?? []) {
      const row = rows.createDiv({ cls: 'tangrow-engine-item', attr: { role: 'listitem' } });
      const top = row.createDiv({ cls: 'tangrow-engine-item-top' });
      top.createEl('strong', { cls: 'tangrow-engine-kind', text: this.ui.t(TASK_LABELS[followUp.task] ?? followUp.task) });
      this.ui.userButton(top, noteName(followUp.path), () => this.host.openNote(followUp.path), { level: 'text', cls: 'tangrow-engine-path', title: followUp.path });
      if (followUp.reason) row.createEl('p', { cls: 'tangrow-engine-reason', text: followUp.reason });
      this.ui.button(row, 'Start', () => this.host.startFollowUp(stored.proposal.id, followUp.path), { icon: 'play', level: 'text', disabled: expired });
    }
  }

  private notice(root: HTMLElement, iconName: string, text: string): void {
    const box = root.createDiv({ cls: 'tangrow-engine-notice', attr: { role: 'note' } });
    icon(box, iconName).setAttribute('aria-hidden', 'true');
    box.createSpan({ text: this.ui.t(text) });
  }

  private renderGroup(list: HTMLElement, title: string, group: readonly ReviewItem[], items: readonly ReviewItem[], selected: Set<string>, stored: StoredProposal, expired: boolean): void {
    const section = list.createDiv({ cls: 'tangrow-engine-group' });
    this.ui.sectionHeading(section, title, title === 'Needs your call' ? 'Higher-risk or less certain changes start unchecked.' : undefined);
    const rows = section.createDiv({ attr: { role: 'list' } });
    for (const item of group) this.renderItem(rows, item, items, selected, stored, expired);
  }

  private renderItem(rows: HTMLElement, item: ReviewItem, items: readonly ReviewItem[], selected: Set<string>, stored: StoredProposal, expired: boolean): void {
    const change = item.change;
    const row = rows.createDiv({ cls: 'tangrow-engine-item', attr: { role: 'listitem', 'data-change-id': change.id } });
    if (selected.has(change.id)) row.addClass('is-checked');
    const top = row.createEl('label', { cls: 'tangrow-engine-item-top' });
    const box = top.createEl('input', { cls: 'tangrow-engine-check', attr: { type: 'checkbox' } });
    box.checked = selected.has(change.id);
    const locked = change.kind === 'edit-task' && this.host.engine.taskEditing(stored.proposal.id);
    box.disabled = expired || locked || this.protectedBlock(change);
    box.dataset.changeId = change.id;
    box.addEventListener('change', () => this.toggle(stored, items, change.id, box.checked));
    top.createEl('strong', { cls: 'tangrow-engine-kind', text: this.ui.t(CHANGE_KIND_LABELS[change.kind]) });
    const badges = top.createSpan({ cls: 'tangrow-engine-badges' });
    badges.createSpan({ cls: `tangrow-engine-badge is-${item.risk}`, text: this.ui.t(RISK_LABELS[item.risk]) });
    badges.createSpan({ cls: 'tangrow-engine-badge', text: this.ui.t(CONFIDENCE_LABELS[change.confidence]) });
    if (item.suspicious) badges.createSpan({ cls: 'tangrow-engine-badge is-warning', text: this.ui.t('Suspicious source') });
    if (this.duplicates.has(change.id) || stored.hints?.[change.id]?.duplicateOf?.length) badges.createSpan({ cls: 'tangrow-engine-badge is-warning', text: this.ui.t('Possible duplicate') });
    const stale = change.kind === 'edit-task' ? this.stale.has(change.id)
      : this.stale.has(change.target) || change.sources.some((source) => this.stale.has(source));
    if (stale) badges.createSpan({ cls: 'tangrow-engine-badge is-warning', text: this.ui.t(change.kind === 'edit-task' ? 'Task needs review' : 'Note changed') });

    const target = row.createDiv({ cls: 'tangrow-engine-target' });
    const creates = change.kind === 'create-note';
    target.createSpan({ cls: 'tangrow-muted', text: this.ui.t(creates ? 'New file' : 'Target') });
    if (creates) target.createSpan({ cls: 'tangrow-engine-path', text: change.target, attr: { title: change.target } });
    else this.ui.userButton(target, change.target, () => this.host.openNote(change.target), { level: 'text', cls: 'tangrow-engine-path', title: change.target });
    if (change.reason) row.createEl('p', { cls: 'tangrow-engine-reason', text: change.reason });
    const duplicates = stored.hints?.[change.id]?.duplicateOf ?? [];
    if (duplicates.length) {
      const similar = row.createDiv({ cls: 'tangrow-engine-sources tangrow-engine-duplicate' });
      similar.createSpan({ cls: 'tangrow-muted', text: this.ui.t('May duplicate') });
      for (const path of duplicates) this.ui.userButton(similar, noteName(path), () => this.host.openNote(path), { level: 'text', title: path });
    }
    for (const note of linkageNotes(items, item, selected.has(change.id), this.ui.t.bind(this.ui))) row.createDiv({ cls: 'tangrow-muted tangrow-engine-needs', text: note });
    if (change.sources.length) {
      const sources = row.createDiv({ cls: 'tangrow-engine-sources' });
      sources.createSpan({ cls: 'tangrow-muted', text: this.ui.t('Based on') });
      for (const source of change.sources) this.ui.userButton(sources, noteName(source), () => this.host.openNote(source), { level: 'text', title: source });
    }
    if (this.editing === change.id && editable(change)) this.renderEditor(row, stored, change);
    else this.renderPreview(row, change);
    if (editable(change) && !expired && this.editing !== change.id) {
      this.ui.button(row, 'Edit', () => this.startEdit(change.id), { icon: 'pencil', level: 'text', cls: 'tangrow-engine-edit', disabled: locked });
    }
  }

  private renderPreview(row: HTMLElement, change: Change): void {
    if (change.kind === 'edit-task') {
      row.createDiv({ cls: 'tangrow-muted', text: this.ui.t('{path} · Line {line}', { path: change.target, line: change.line + 1 }) });
      const diff = row.createEl('pre', { cls: 'tangrow-engine-diff' });
      diff.createSpan({ cls: 'tangrow-engine-diff-removed', text: '- ' + change.before + '\n' });
      diff.createSpan({ cls: 'tangrow-engine-diff-added', text: '+ ' + change.after });
      row.createDiv({ text: taskSummary(change, dayKey(), this.host.settings.language) });
      return;
    }
    if (change.kind === 'create-note') {
      const body = row.createEl('pre', { cls: 'tangrow-engine-diff' });
      const block = change.fields.tangrow_kind === 'wiki' ? readManagedBlock(change.body) : null;
      const preview = block ? `${change.body.slice(0, block.start)}${readWikiReceipt(block.content).content}${change.body.slice(block.end)}` : change.body;
      body.createSpan({ cls: 'tangrow-engine-diff-added', text: preview.trim() || this.ui.t('(empty note)') });
      return;
    }
    if (change.kind === 'set-property' || change.kind === 'mark-processed') {
      const key = change.kind === 'set-property' ? change.key : 'tangrow_processed_at';
      const value = change.kind === 'set-property' ? change.value : change.at;
      row.createEl('pre', { cls: 'tangrow-engine-diff', text: `${key}: ${JSON.stringify(value)}` });
      return;
    }
    if (!this.previews.has(change.id)) return;
    const preview = this.previews.get(change.id);
    if (!preview) {
      row.createDiv({ cls: 'tangrow-muted', text: this.ui.t(change.kind === 'update-managed-block' ? PAUSE_LABELS['managed-block-changed'] : 'The note no longer exists.') });
      return;
    }
    if (preview.protected) this.notice(row, 'file-warning', PAUSE_LABELS['managed-block-changed']);
    const where = preview.position === 'managed-block' ? this.ui.t('Replace managed block')
      : change.kind === 'add-task' ? this.ui.t('At the end of the note')
      : preview.position === 'section' ? this.ui.t('At the end of section “{heading}”', { heading: change.kind === 'append-section' || change.kind === 'add-connection' ? change.heading : '' })
        : this.ui.t('New section “{heading}” at the end', { heading: change.kind === 'append-section' || change.kind === 'add-connection' ? change.heading : '' });
    row.createDiv({ cls: 'tangrow-engine-where', text: where });
    const diff = row.createEl('pre', { cls: 'tangrow-engine-diff', attr: { 'aria-label': this.ui.t('Preview of the change') } });
    for (const line of preview.before) diff.createDiv({ cls: 'tangrow-engine-diff-context', text: `  ${line}` });
    for (const line of preview.removed ?? []) diff.createDiv({ text: `− ${line}` });
    for (const line of preview.added) diff.createDiv({ cls: 'tangrow-engine-diff-added', text: `+ ${line}` });
    for (const line of preview.after) diff.createDiv({ cls: 'tangrow-engine-diff-context', text: `  ${line}` });
  }

  private renderEditor(row: HTMLElement, stored: StoredProposal, change: Change): void {
    const form = row.createDiv({ cls: 'tangrow-engine-editor' });
    if (change.kind === 'edit-task') {
      const editor = this.taskEditor;
      if (!editor) return;
      this.taskForm = form;
      const kind = form.createEl('select', { attr: { 'aria-label': this.ui.t('Edit task') } });
      const tag = this.host.settings.laterTag;
      for (const [value, label] of [['plan', 'Plan date'], ['due', 'Due date'], ['later', 'Move to Later'], ['complete', 'Mark complete']] as const) {
        if (value !== 'later' || tag) kind.createEl('option', { text: this.ui.t(label), value });
      }
      kind.value = change.action.kind;
      const date = form.createEl('input', { attr: { type: 'date', min: '0001-01-01', max: '9999-12-31' } });
      date.value = 'date' in change.action ? change.action.date : dayKey();
      const preview = form.createDiv();
      const draft = () => taskChange({ ...change, action: { kind: kind.value, tag, date: date.value } }, change.id);
      const done = this.ui.button(form, 'Done', async () => {
        if (editor.saving || this.taskEditor !== editor) return;
        const next = draft();
        if (!next || this.shown?.view !== this.currentView(stored.proposal.id)) {
          new Notice(this.ui.t('This proposal changed elsewhere. Check the items again, then apply.'));
          this.finishEdit(change.id);
          return;
        }
        cancel.disabled = done.disabled = date.disabled = kind.disabled = true;
        try { await editor.save(change.id, next.action); }
        catch {
          if (!this.host.isPluginActive()) return;
          if (this.taskEditor === editor && this.taskForm === form && form.isConnected) {
            cancel.disabled = done.disabled = date.disabled = kind.disabled = false;
          }
          this.showEditError('Could not save this task edit. The proposal still uses the previous action. Check it before approving.');
          return;
        }
        if (this.host.isPluginActive() && this.taskEditor === editor) this.finishEdit(change.id, true);
      }, { icon: 'check', level: 'text' });
      const cancel = this.ui.button(form, 'Cancel', () => {
        if (this.taskEditor === editor) this.finishEdit(change.id);
      }, { level: 'text' });
      const refresh = () => {
        date.hidden = kind.value !== 'plan' && kind.value !== 'due';
        date.setAttribute('aria-label', this.ui.t(kind.value === 'plan' ? 'Plan date' : 'Due date'));
        preview.empty();
        const next = draft();
        done.disabled = !next;
        if (next) { this.renderPreview(preview, next); return; }
        const unchanged = unchangedDateSummary(change.before, kind.value, date.value, dayKey(), this.host.settings.language);
        if (unchanged) {
          preview.createDiv({ cls: 'tangrow-muted', text: this.ui.t('{path} · Line {line}', { path: change.target, line: change.line + 1 }) });
          preview.createEl('pre', { cls: 'tangrow-engine-diff', text: change.before });
          preview.createDiv({ text: unchanged });
          this.ui.paragraph(preview, 'The date is unchanged. Choose another date to continue.', 'tangrow-muted');
        } else this.ui.paragraph(preview, 'Choose a different action or date.', 'tangrow-muted');
      };
      kind.addEventListener('change', refresh);
      date.addEventListener('input', refresh);
      refresh();
      setTimeout(() => { if (this.taskEditor === editor && form.isConnected) kind.focus(); }, 0);
      return;
    }
    const fields: Array<() => void> = [];
    this.flushEdit = () => fields.forEach((flush) => flush());
    let bodyField: HTMLTextAreaElement | undefined;
    const save = (patch: { title?: string; body?: string; text?: string }): void => {
      // An edit made here is shown here: the snapshot follows it, unless something else changed the proposal first,
      // which applying must still notice (#147).
      const shown = this.shown?.proposal === stored.proposal.id && this.shown.view === this.currentView(stored.proposal.id);
      // The engine remembers a rejected edit until the field saves, so the model's original content is never written instead.
      const pending = this.host.engine.edit(stored.proposal.id, change.id, patch).then(() => undefined, (error: unknown) => this.showEditError(error));
      // The engine takes the edit in memory at once. A new title also renames the heading the task wrote (#146): show it
      // in the field now, before a body save flushed right after this one could write the old heading back, keeping
      // any other edits typed there, unless the heading line itself was changed.
      if (shown) this.shown = { proposal: stored.proposal.id, view: this.currentView(stored.proposal.id) ?? '' };
      const saved = this.host.engine.proposal(stored.proposal.id)?.proposal.changes.find((item) => item.id === change.id);
      if (patch.title !== undefined && saved?.kind === 'create-note' && change.kind === 'create-note' && saved.target !== change.target) {
        const before = firstLine(change.body);
        const after = firstLine(saved.body);
        if (bodyField && before !== after && firstLine(bodyField.value) === before) bodyField.value = after + bodyField.value.slice(bodyField.value.search(/\r?\n|$/u));
        change.body = saved.body;
        change.target = saved.target;
      }
      // Text handed over once is not typed again: flushing the editor later must not put it back over a newer edit
      // made in another window (#152).
      if (patch.body !== undefined && change.kind === 'create-note') change.body = patch.body;
      if (patch.text !== undefined && (change.kind === 'append-section' || change.kind === 'add-task')) change.text = patch.text;
      this.pendingSaves.add(pending);
      void pending.finally(() => this.pendingSaves.delete(pending));
    };
    if (change.kind === 'create-note') {
      const dependents = stored.proposal.changes.some((other) => other.id !== change.id && (other.requires ?? []).includes(change.id));
      const title = form.createEl('input', { cls: 'tangrow-engine-title-input', attr: { type: 'text', 'aria-label': this.ui.t('Title') } });
      title.value = noteName(change.target);
      title.disabled = dependents;
      if (dependents) form.createDiv({ cls: 'tangrow-muted', text: this.ui.t('Other changes depend on this note, so its title cannot change.') });
      title.addEventListener('change', () => save({ title: title.value }));
      fields.push(() => { if (!title.disabled && title.value !== noteName(change.target)) save({ title: title.value }); });
      const body = form.createEl('textarea', { cls: 'tangrow-engine-body-input', attr: { rows: '8', 'aria-label': this.ui.t('Body') } });
      bodyField = body;
      body.value = change.body;
      body.addEventListener('change', () => save({ body: body.value }));
      fields.push(() => { if (body.value !== change.body) save({ body: body.value }); });
    } else if (change.kind === 'append-section' || change.kind === 'add-task') {
      const text = form.createEl('textarea', { cls: 'tangrow-engine-body-input', attr: { rows: change.kind === 'add-task' ? '2' : '6', 'aria-label': this.ui.t('Text') } });
      text.value = change.text;
      text.addEventListener('change', () => save({ text: text.value }));
      fields.push(() => { if (text.value !== change.text) save({ text: text.value }); });
    }
    this.ui.button(form, 'Done', () => this.finishEdit(change.id, true), { icon: 'check', level: 'text' });
    setTimeout(() => form.querySelector<HTMLElement>('input:not([disabled]), textarea')?.focus(), 0);
  }

  private showEditError(error: unknown): void {
    // One notice per failure: a rejected save followed by "Apply checked" replaces it rather than stacking a copy.
    this.editNotice?.hide();
    this.editNotice = new Notice(describeError(this.host.settings.language, error));
  }

  private startEdit(id: string): void {
    const stored = this.current();
    if (stored?.proposal.source === 'bot') {
      if (this.taskEditor) return;
      this.taskEditor = this.host.engine.beginTaskEdit(stored.proposal.id);
      if (!this.taskEditor) return;
    }
    this.editing = id;
    this.render();
  }

  private closeTaskEditor() {
    const editor = this.taskEditor;
    this.taskForm = undefined;
    this.taskEditor = undefined;
    editor?.close();
  }

  /**
   * Closes the editor. `done` is the Done button: once applying was refused because of this change's rejected edit,
   * here or in the conversation, Done gives the rejected input up and keeps the saved content (#144). Escape gives
   * nothing up (#141). Fields still changed save as the editor closes and record a new rejection if they fail again.
   */
  private finishEdit(id: string, done = false): void {
    if (this.taskEditor?.saving) return;
    if (done && this.proposalId !== null) this.host.engine.keepSaved(this.proposalId, id);
    this.flushEdit = undefined;
    (this.contentEl.ownerDocument?.activeElement as HTMLElement | null)?.blur?.();
    this.editing = null;
    this.closeTaskEditor();
    this.render();
    this.focusChange(id);
  }

  private toggle(stored: StoredProposal, items: readonly ReviewItem[], id: string, on: boolean): void {
    const current = this.selection(stored, items);
    this.host.engine.check(stored.proposal.id, toggleSelection(items, current, id, on));
    this.render();
    this.focusChange(id);
  }

  private checkboxes(): HTMLInputElement[] {
    return Array.from(this.contentEl.querySelectorAll<HTMLInputElement>('input.tangrow-engine-check')).filter((box) => !box.disabled);
  }

  private focusChange(id: string): void {
    this.checkboxes().find((box) => box.dataset.changeId === id)?.focus();
  }

  /** The items of a proposal, with their content, and the checked ones, as drawn. */
  private shownView(stored: StoredProposal, selected: ReadonlySet<string>): string {
    return JSON.stringify([stored.proposal.changes, [...selected].sort()]);
  }

  /** The current state of a proposal as `shownView` puts it, or null once it is gone. */
  private currentView(id: string): string | null {
    const stored = this.host.engine.proposal(id);
    return stored ? this.shownView(stored, this.selection(stored, reviewItems(stored))) : null;
  }

  private async apply(drawn: StoredProposal): Promise<void> {
    if (drawn.proposal.source === 'bot' && this.editing) return;
    if (!this.host.requireAccess()) return;
    (this.contentEl.ownerDocument?.activeElement as HTMLElement | null)?.blur?.();
    // What the user confirmed is what the page showed at the click: it may be redrawn while a save is awaited (#151).
    const shown = this.shown;
    // Edits are saved when a field is left; let that save land before the content is fixed.
    await Promise.all([...this.pendingSaves]);
    await this.host.engine.whenIdle();
    // What is applied is the proposal as it is now. The conversation or another window may have applied part of it or
    // changed its checks while this page was not redrawn (it waits while a change is edited): then nothing is written,
    // the page shows the current state and the user checks it again (#147).
    const stored = this.host.engine.proposal(drawn.proposal.id);
    if (stored?.proposal.taskId === 'wiki-compile') await this.loadTargets(stored);
    const items = stored ? reviewItems(stored) : [];
    const selected = stored ? this.selection(stored, items) : new Set<string>();
    if (!stored || shown?.proposal !== stored.proposal.id || shown.view !== this.shownView(stored, selected)) {
      new Notice(this.ui.t('This proposal changed elsewhere. Check the items again, then apply.'));
      this.flushEdit?.();
      this.flushEdit = undefined;
      if (!stored?.proposal.changes.some((change) => change.id === this.editing)) this.editing = null;
      this.render();
      return;
    }
    if (!selected.size || this.duplicates.size) return;
    // A rejected edit (such as an invalid title) must not let the model's original content be written instead.
    // The change opens in the editor again, even after Done, so the field can be fixed.
    const failed = this.host.engine.refusedEdits(stored.proposal.id, selected)[0];
    if (failed !== undefined) {
      this.showEditError(this.host.engine.editRejection(stored.proposal.id, failed));
      // A save failure leaves the edit in place: Done applies it as edited, not the content saved before (#149).
      new Notice(this.ui.t(this.host.engine.editUnsaved(stored.proposal.id, failed)
        ? 'This change could not be saved. Choose Done to apply it as edited, or edit it again.'
        : 'Fix this change, or choose Done to keep its saved content.'));
      if (this.editing !== failed) this.startEdit(failed);
      return;
    }
    const result = await this.host.engine.apply(stored.proposal.id, selected, stored.proposal);
    this.editing = null;
    this.setOutcome({ kind: 'applied', changeSetId: result.changeSetId, summary: result.summary });
    this.proposalId = this.host.engine.proposal(stored.proposal.id) ? stored.proposal.id : null;
    this.render();
    new Notice(this.ui.t(result.summary.paused.length ? 'Applied {done}, paused {paused}.' : 'Applied {done}.', {
      done: this.ui.number(result.summary.done.length), paused: this.ui.number(result.summary.paused.length)
    }));
  }

  /** Sets the outcome box; it is tied to whatever is on screen the next time the view draws. */
  private setOutcome(outcome: Outcome | null): void {
    this.outcome = outcome;
    this.outcomeShownWith = undefined;
  }

  private renderOutcome(root: HTMLElement, outcome: Outcome): void {
    const entry = this.host.engine.changeSet(outcome.changeSetId);
    const box = root.createDiv({ cls: 'tangrow-engine-outcome', attr: { role: 'status' } });
    const targets = new Map(entry?.record.changes.map((change) => [change.id, change]) ?? []);
    const describe = (id: string): string => {
      const change = targets.get(id);
      if (change?.kind === 'edit-task') return this.ui.t('{path} · Line {line}', { path: change.target, line: change.line + 1 });
      return change ? `${this.ui.t(CHANGE_KIND_LABELS[change.kind])} · ${noteName(change.target)}` : id;
    };
    if (outcome.kind === 'applied' || outcome.kind === 'retried') {
      const { done, paused } = outcome.summary;
      box.createEl('strong', { text: this.ui.t(paused.length ? 'Applied {done}, paused {paused}.' : 'Applied {done}.', { done: this.ui.number(done.length), paused: this.ui.number(paused.length) }) });
      if (paused.length) {
        const list = box.createEl('ul', { cls: 'tangrow-engine-outcome-list' });
        for (const item of paused) list.createEl('li', { text: `${describe(item.id)} — ${this.ui.t(PAUSE_LABELS[item.reason])}` });
        this.ui.paragraph(box, 'Nothing was overwritten. Run the task again or make these changes by hand.');
      }
      if (entry && retryExpired(entry.record, Date.now())) this.ui.paragraph(box, RETRY_EXPIRED);
      else if (entry && this.host.engine.retryable(entry)) {
        this.ui.button(box, 'Retry failed writes', async () => {
          const summary = await this.host.engine.retry(outcome.changeSetId);
          this.setOutcome({ kind: 'retried', changeSetId: outcome.changeSetId, summary });
          this.render();
        }, { icon: 'rotate-ccw' });
      }
      if (entry && this.host.engine.undoable(entry)) {
        this.ui.button(box, 'Undo these changes', async () => {
          const summary = await this.host.engine.undo(outcome.changeSetId);
          this.setOutcome({ kind: 'undone', changeSetId: outcome.changeSetId, summary });
          this.render();
        }, { icon: 'undo-2' });
      }
    } else {
      const { undone, skipped } = outcome.summary;
      box.createEl('strong', { text: this.ui.t('Undone · {count}', { count: this.ui.number(undone.length) }) });
      if (outcome.summary.pending?.length) this.ui.paragraph(box, UNDO_BUSY);
      if (skipped.length) {
        this.ui.paragraph(box, 'These were edited after they were written, so they were left as they are:');
        const list = box.createEl('ul', { cls: 'tangrow-engine-outcome-list' });
        for (const id of skipped) list.createEl('li', { text: describe(id) });
      }
    }
    this.ui.button(box, 'Close', () => { this.setOutcome(null); this.render(); }, { icon: 'x', level: 'text' });
  }

  private onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement | null;
    if (target?.isContentEditable || /^(select|option|button|a|summary)$/i.test(target?.tagName ?? '')
      || target?.closest?.('select, button, a, summary, [role="button"]')) return;
    if (isTextField(event.target)) {
      if (event.key === 'Escape' && this.editing) {
        event.preventDefault();
        this.finishEdit(this.editing);
      }
      return;
    }
    if (this.taskEditor) return;
    const boxes = this.checkboxes();
    const focused = boxes.findIndex((box) => box === event.target);
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key === 'Enter') {
      event.preventDefault();
      this.contentEl.querySelector<HTMLButtonElement>('[data-tangrow-action="engine-apply"]')?.click();
      return;
    }
    if (mod || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'j' || key === 'k') {
      if (!boxes.length) return;
      event.preventDefault();
      const next = focused < 0 ? 0 : Math.min(boxes.length - 1, Math.max(0, focused + (key === 'j' ? 1 : -1)));
      boxes[next]?.focus();
    } else if (key === ' ' && focused < 0) {
      // A focused checkbox toggles itself; elsewhere Space toggles the first item.
      const box = boxes[0];
      if (!box || box.disabled) return;
      event.preventDefault();
      box.click();
    } else if (key === 'e') {
      const id = focused >= 0 ? boxes[focused]?.dataset.changeId : undefined;
      const change = id ? this.current()?.proposal.changes.find((item) => item.id === id) : undefined;
      if (!change || !editable(change) || this.host.engine.expired(this.current()!)) return;
      event.preventDefault();
      this.startEdit(change.id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      // The proposal stays in the run records; only the view closes.
      this.leaf.detach();
    }
  }
}

/** The first line, without its line break: a textarea reports CRLF text with LF, so `\r` never counts. */
function firstLine(text: string): string {
  const end = text.search(/\r?\n|$/u);
  return text.slice(0, end);
}
