// Engine runtime inside the plugin: run → proposal → confirm → write → recover → undo.
// Obsidian-free: the plugin passes in the host, persistence and the access check.

import { applyChangeSet, canUndo, prepareChangeSet, retryFailedItems, undoChangeSet, type ApplySummary, type UndoSummary } from './apply';
import { buildProposal, pruneNeeds, scopeNotes, withNeeds, type EnginePrompt, type FollowUp, type ProposalNotes, type TaskSpec } from './registry';
import { changeExpiry, RETRY_EXPIRED, retryExpired, TASK_EXPIRED } from './expiry';
import { leavesBlockOpen } from './markdown-edit';
import { scopeReport, type RunReport } from './run-report';
import { revisionOf } from './revision';
import {
  compactRecord, emptyRuns, proposalActionable, proposalExpired, proposalOpen, pruneRuns, readEngineRuns, remainingProposal, settleProposal,
  type EngineRuns, type ExternalBatch, type ExternalSubmission, type StoredChangeSet, type StoredProposal
} from './runs';
import type { ModelTier } from './providers/presets';
import type { Provider, ProviderUsage } from './providers/types';
import type { ChangeSetRecord, ContextPlan, EngineHost } from './types';
import { CHAT_USAGE_ID, monthlyUsage, readProposalUsage, summarizeUsage, usageAmounts, type UsageProviderId, type UsageRecord, type UsageSummary, type UsageTaskId, type UsageTotals } from './usage';
import { readChange, taskChange, validateTaskChanges, readMemoryChange, validateMemoryChange, type ValidationHost } from './validate';
import { memoryProof, memoryResult } from './memory-changes';
import { MEMORY_TASK } from '../memory-format';
import type { MemoryRequest } from './types';
import { duplicateTaskResults, TASK_CHANGED, TASK_DUPLICATE, TASK_EDIT_ID, taskWrite } from './task-changes';
import type { Proposal, TaskRequest } from './types';
import { emptyWikiState, type WikiCursor, type WikiMaterialState, type WikiState } from './wiki-state';

export const ACCESS_REQUIRED = 'Activate Tangrow to use this feature.';

export type TaskEditSave = (save: () => Promise<void>) => Promise<void>;

export interface EngineRuntimeDeps {
  host: EngineHost & ValidationHost;
  /** Writes plugin data through the shared persistence queue; rejects when nothing was saved. */
  persist(): Promise<void>;
  persistTaskEdit?(transaction: TaskEditSave): Promise<void>;
  canUse(): boolean;
  device(): string;
  now(): number;
  id(): string;
  locale(): 'zh-CN' | 'en';
  notify(): void;
  externalChanged?(): void;
  externalScope?(): string;
}

export interface RunInput {
  task: TaskSpec;
  plan: ContextPlan;
  provider: Provider;
  /** The actual connection and tier chosen before the preview, including any platform fallback. */
  usageContext?: { provider: UsageProviderId; tier: ModelTier };
  todayJournal?: string;
  signal?: AbortSignal;
}

export interface ApplyResult { changeSetId: string; summary: ApplySummary }

export interface ProposalEdit { title?: string; body?: string; text?: string; action?: TaskRequest['action'] }

type NewExternalSubmission = Pick<ExternalSubmission, 'key' | 'submissionId' | 'path' | 'digest' | 'scope'>;

function clone<T>(value: T): T { return structuredClone(value); }

const UNSAFE_TITLE = /[\\/:*?"<>|#^[\]]/u;

function editKey(proposal: string, change: string): string { return `${proposal}\u0000${change}`; }

/** A field whose last edit failed: turned down (no `unsaved`), or taken but not saved by the numbered save. */
interface RejectedField { error: unknown; unsaved?: number }

function noteTitle(path: string): string { return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/u, ''); }

/**
 * Replaces a first-line `# old` heading with `# next`; any other first line is the user's and is left alone. `generated`
 * says the change was never edited: then a title made unique on disk ("Idea (2)") also matches the heading the task
 * wrote ("Idea"). Once edited, only the exact old title counts, so a heading the user shortened stays.
 */
function retitled(body: string, old: string, next: string, generated: boolean): string {
  const end = body.indexOf('\n');
  const first = end < 0 ? body : body.slice(0, end);
  const heading = first.trimEnd();
  const unique = generated && heading === `# ${old.replace(/ \(\d+\)$/u, '')}`;
  return heading === `# ${old}` || unique ? `# ${next}${first.slice(heading.length)}${end < 0 ? '' : body.slice(end)}` : body;
}

export class EngineRuntime {
  private runs: EngineRuns = emptyRuns();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private running = 0;

  constructor(private readonly deps: EngineRuntimeDeps) {}

  load(value: unknown): void { this.runs = readEngineRuns(value, this.deps.now()); }
  toJSON(): EngineRuns { return clone(pruneRuns(this.runs, this.deps.now())); }

  /** True while a model request (an organizing run or a conversation turn) is waiting for its reply. */
  get generating(): boolean { return this.running > 0; }
  /** True while a run, apply, undo or recovery is in progress. */
  get working(): boolean { return this.busy > 0 || this.running > 0; }
  /** Goes up with every change the runtime announces, so views can tell whether proposals or runs changed. */
  get revision(): number { return this.changes; }
  private changes = 0;
  private changed(): void { this.changes++; this.deps.notify(); }

  private visible(taskId: string): boolean { return taskId !== TASK_EDIT_ID || !!this.deps.host.taskEnabled?.(); }

  private available(record: ChangeSetRecord) {
    if (record.taskId !== MEMORY_TASK) return this.visible(record.taskId);
    const change = record.changes[0];
    return change?.kind === 'update-bot-memory' && !!this.deps.host.memoryAllowed?.(change, true);
  }

  proposals(): StoredProposal[] { return this.runs.proposals.filter(item => this.visible(item.proposal.taskId)).map(clone); }

  /**
   * Items checked in each proposal, shared by every place that shows it: the review and the conversation it was run
   * in (docs/AI-WORKSPACE.md 4.5). In memory only; unset until the user changes a box, so the risk defaults apply.
   */
  private readonly checked = new Map<string, Set<string>>();
  private readonly taskEditors = new Map<string, symbol>();

  taskEditing(id: string) { return this.taskEditors.has(id); }

  beginTaskEdit(id: string) {
    if (this.taskEditing(id) || this.proposal(id)?.proposal.source !== 'bot') return;
    const editor = Symbol();
    let closed = false;
    let saving = false;
    const release = () => {
      if (saving || !closed || this.taskEditors.get(id) !== editor) return;
      this.taskEditors.delete(id);
      this.changed();
    };
    this.taskEditors.set(id, editor);
    this.changed();
    return {
      get saving() { return saving; },
      save: async (changeId: string, action: TaskRequest['action']) => {
        if (saving || closed) throw new Error(TASK_CHANGED);
        saving = true;
        try { await this.saveTaskAction(id, changeId, clone(action)); }
        finally { saving = false; release(); }
      },
      close: () => { closed = true; release(); }
    };
  }
  /**
   * Per proposal and change, the fields whose last edit was turned down, by error, and whether applying has since been
   * refused because of them (the user was told to fix the change or keep its saved content). In memory only, like the checks.
   */
  private readonly rejectedEdits = new Map<string, { fields: Map<string, RejectedField>; refused: boolean }>();
  /** Edit saves queued so far, and the latest one that succeeded: a later successful save also writes an earlier failed edit (#148). */
  private editSaves = 0;
  private savedEdits = 0;
  checkedItems(proposalId: string): ReadonlySet<string> | undefined { return this.checked.get(proposalId); }
  check(proposalId: string, selected: ReadonlySet<string>): void {
    if (this.taskEditing(proposalId)) return;
    this.checked.set(proposalId, new Set(selected));
    this.changed();
  }
  proposal(id: string): StoredProposal | undefined {
    const stored = this.runs.proposals.find((entry) => entry.proposal.id === id);
    return stored && this.visible(stored.proposal.taskId) ? clone(stored) : undefined;
  }
  /**
   * Proposals that can still be applied or started; expired ones are listed by `proposals()` only. A read-only result
   * has nothing to confirm, so it is not counted (docs/AI-ENGINE.md 8.6).
   */
  pendingCount(): number { return this.runs.proposals.filter((entry) => this.visible(entry.proposal.taskId) && !this.expired(entry) && proposalActionable(entry)).length; }
  expired(entry: StoredProposal): boolean { return proposalExpired(entry.proposal, this.deps.now()); }
  changeSets(): StoredChangeSet[] { return this.runs.changeSets.filter(item => this.available(item.record)).map(clone).reverse(); }
  changeSet(id: string): StoredChangeSet | undefined {
    const stored = this.runs.changeSets.find((entry) => entry.record.id === id);
    return stored && this.available(stored.record) ? clone(stored) : undefined;
  }
  usage(): UsageTotals { return monthlyUsage(this.runs.usageLedger, this.runs.usage, this.deps.now()); }
  usageSummary(): UsageSummary { return summarizeUsage(this.runs.usageLedger, this.runs.usage); }
  ownDevice(entry: StoredChangeSet): boolean { return entry.device === this.deps.device(); }
  undoable(entry: StoredChangeSet): boolean {
    const current = this.runs.changeSets.find(item => item.record.id === entry.record.id);
    return !!current && this.available(current.record) && this.ownDevice(current) && canUndo(current.record, this.deps.now());
  }

  /** Resolves once every queued operation (such as a pending edit save) has settled. */
  whenIdle(): Promise<void> { return this.queue.then(() => undefined); }

  /**
   * Why the last edit to this change was turned down (such as an invalid title), while it is still unresolved.
   * Every place that applies the proposal sees the same answer (#142): until the field saves or the user chooses
   * to keep the saved content, applying refuses rather than writing the model's original content instead.
   */
  editRejection(proposalId: string, changeId: string): unknown {
    return this.rejectedEdits.get(editKey(proposalId, changeId))?.fields.values().next().value?.error;
  }

  /**
   * Whether the change's edit was taken but could not be saved, rather than turned down (#149): it stays applied in
   * memory, so Done keeps it as edited instead of the content saved before.
   */
  editUnsaved(proposalId: string, changeId: string): boolean {
    const fields = this.rejectedEdits.get(editKey(proposalId, changeId))?.fields;
    return !!fields?.size && [...fields.values()].every((field) => field.unsaved !== undefined);
  }

  /**
   * The selected changes that still have a rejected edit, which stop an apply. They are marked as refused: from now
   * on the review's Done may keep their saved content, wherever the apply was tried (#144).
   */
  refusedEdits(proposalId: string, selected: Iterable<string>): string[] {
    const refused = [...selected].filter((id) => this.rejectedEdits.has(editKey(proposalId, id)));
    for (const id of refused) this.rejectedEdits.get(editKey(proposalId, id))!.refused = true;
    return refused;
  }

  /**
   * The user chose Done for a change whose rejected edit already stopped an apply: its saved content can be applied.
   * A rejection that has not stopped an apply yet is kept, so Done right after a typo does not slip the original through.
   */
  keepSaved(proposalId: string, changeId: string): boolean {
    const key = editKey(proposalId, changeId);
    if (!this.rejectedEdits.get(key)?.refused) return false;
    this.rejectedEdits.delete(key);
    this.changed();
    return true;
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      this.busy++;
      this.changed();
      try { return await operation(); }
      finally {
        this.runs.changeSets = pruneRuns(this.runs, this.deps.now()).changeSets;
        this.busy--;
        this.changed();
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  submit(requests: readonly TaskRequest[]): Promise<StoredProposal> {
    const input = clone(requests);
    return this.gated(async () => {
      const host = this.deps.host;
      if (!host.taskEnabled?.() || !input.length || input.length > 50) throw new Error('This proposal is no longer available.');
      const revisions: Proposal['revisions'] = {};
      const targets = new Map<string, string>();
      const taken = new Set<string>();
      const raw = [];
      for (const request of input) {
        if (!request || Object.keys(request).some(key => !['target', 'line', 'before', 'action'].includes(key))) throw new Error(TASK_CHANGED);
        const change = taskChange(request, this.deps.id());
        if (!change || !host.taskAllowed?.(change, null, false) || !host.exists(change.target)) throw new Error(TASK_CHANGED);
        const key = JSON.stringify([change.target, change.line]);
        if (taken.has(key)) throw new Error(TASK_CHANGED);
        taken.add(key);
        if (!targets.has(change.target)) {
          const state = host.readForWrite ? await host.readForWrite(change.target) : { content: await host.read(change.target), fromEditor: false };
          if (state.content === null || state.fromEditor) throw new Error(TASK_CHANGED);
          targets.set(change.target, state.content);
          revisions[change.target] = revisionOf(host, state.content);
        }
        if (!taskWrite(host, change, targets.get(change.target)!)) throw new Error(TASK_CHANGED);
        raw.push(change);
      }
      const plan: ContextPlan = { taskId: TASK_EDIT_ID, taskVersion: 1, sources: [], createFolders: [], allowedChanges: ['edit-task'],
        targets: Object.entries(revisions).map(([path, revision]) => ({ path, revision })) };
      const { changes, dropped } = validateTaskChanges(raw, plan, host);
      if (dropped.length || changes.length !== input.length || !host.taskEnabled()) throw new Error(TASK_CHANGED);
      const proposal: Proposal = { id: this.deps.id(), source: 'bot', taskId: TASK_EDIT_ID, taskVersion: 1,
        changes, dropped, revisions, createdAt: new Date(this.deps.now()).toISOString() };
      const stored: StoredProposal = { proposal, sources: [], usage: null };
      this.runs.proposals.push(stored);
      try { await this.deps.persist(); }
      catch (error) { this.runs.proposals.splice(this.runs.proposals.indexOf(stored), 1); throw error; }
      return clone(stored);
    });
  }

  submitMemory(request: MemoryRequest): Promise<string | null> {
    const input = clone(request);
    return this.gated(async () => {
      const host = this.deps.host;
      const change = readMemoryChange({ ...input, id: this.deps.id(), kind: 'update-bot-memory' });
      if (!change || !host.memoryAllowed?.(change, false)) throw new Error('Memory access changed');
      const { target, edit } = change;
      const state = host.readForWrite ? await host.readForWrite(target) : { content: await host.read(target), fromEditor: false };
      if (state.fromEditor) throw new Error('Finish editing the note first.');
      const revision = revisionOf(host, state.content);
      const plan: ContextPlan = { taskId: MEMORY_TASK, taskVersion: 1, createFolders: [], sources: [],
        targets: [{ path: target, revision }], allowedChanges: ['update-bot-memory'] };
      const { changes, dropped } = validateMemoryChange(change, plan, host);
      const next = memoryResult(host, change, state.content);
      if (changes.length !== 1 || next === null || !await memoryProof(host, change)) throw new Error('Memory changed');
      const current = () => this.deps.canUse() && !!host.memoryAllowed?.(change, false);
      if (!current()) throw new Error('Memory access changed');
      if (edit.type === 'log') {
        if (next !== state.content && !await host.writeMemory?.(target, state.content, next, current)) throw new Error('Log changed');
        return null;
      }
      const now = new Date(this.deps.now()).toISOString();
      const proposal: Proposal = { id: this.deps.id(), source: 'bot', taskId: MEMORY_TASK, taskVersion: 1,
        createdAt: now, changes, dropped, revisions: { [target]: revision } };
      const record = prepareChangeSet(proposal, new Set([change.id]), { id: this.deps.id(), now, locale: this.deps.locale() });
      const entry: StoredChangeSet = { device: this.deps.device(), proposalId: proposal.id, source: 'bot', record: clone(record) };
      this.runs.changeSets.push(entry);
      try { await this.deps.persist(); }
      catch (error) {
        this.runs.changeSets.splice(this.runs.changeSets.indexOf(entry), 1);
        throw error;
      }
      const result = await applyChangeSet(record, host, { now: () => this.deps.now() });
      if (!result.done.length) throw new Error('Memory changed');
      return record.id;
    });
  }

  private requireAccess(): void {
    if (!this.deps.canUse()) throw new Error(ACCESS_REQUIRED);
  }
  private gated<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.deps.canUse()) return Promise.reject(new Error(ACCESS_REQUIRED));
    // Checked again once queued: access may lapse while another operation runs.
    return this.exclusive(async () => { this.requireAccess(); return operation(); });
  }

  /** Removes local usage history, the Wiki's running total and the usage displayed on existing proposals. */
  clearUsage(): Promise<void> {
    return this.exclusive(async () => {
      const { usage, usageLedger } = this.runs;
      const wikiUsage = this.runs.wiki?.usage;
      const proposals = this.runs.proposals.map((entry) => ({ entry, usage: entry.usage }));
      this.runs.usage = null;
      this.runs.usageLedger = [];
      if (this.runs.wiki) this.runs.wiki.usage = { input: 0, output: 0 };
      for (const { entry } of proposals) entry.usage = null;
      try { await this.deps.persist(); }
      catch (error) {
        this.runs.usage = usage;
        this.runs.usageLedger = usageLedger;
        if (this.runs.wiki && wikiUsage) this.runs.wiki.usage = wikiUsage;
        for (const proposal of proposals) proposal.entry.usage = proposal.usage;
        throw error;
      }
    });
  }

  /**
   * A note or folder moved (an F2 rename, say): the change sets follow it, so undo and recovery find what they wrote
   * where it is now, and remember where it was, so the links Obsidian rewrites in the change set's new notes are
   * not taken for edits. A rename is not an edit; undo still checks the content itself. Queued behind any apply or
   * undo in progress, which would otherwise save its own copy of the record over this one.
   */
  renamed(oldPath: string, newPath: string): Promise<void> {
    return this.exclusive(async () => {
      const move = (path: string): string => path === oldPath ? newPath : path.startsWith(`${oldPath}/`) ? `${newPath}${path.slice(oldPath.length)}` : path;
      const moveKeys = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).map(([path, value]) => [move(path), value]));
      let changed = false;
      const format = this.deps.host.linkFormat?.();
      for (const entry of this.runs.changeSets) {
        const record = entry.record;
        if (record.taskId === MEMORY_TASK) continue;
        const paths = [...record.changes.map((change) => change.target), ...Object.keys(record.chain), ...Object.keys(record.sources), ...record.broken];
        if (!paths.some((path) => move(path) !== path)) continue;
        changed = true;
        // Undo tells the links Obsidian rewrites after this rename from edits by where each note was. A note renamed
        // back keeps its entry: the links to it may have been rewritten on the way.
        const renamedFrom: Record<string, string> = {};
        for (const path of new Set([...Object.keys(record.chain), ...Object.keys(record.sources)])) {
          const original = record.renamedFrom?.[path] ?? (move(path) === path ? undefined : path);
          if (original !== undefined) renamedFrom[move(path)] = original;
        }
        if ([...Object.keys(record.chain), ...Object.keys(record.sources)].some((path) => move(path) !== path)) {
          // And the link format Obsidian rewrites them in; once one rename's format is unknown, any format may be.
          if (format && (!record.renamedFrom || record.renameLinkFormats)) record.renameLinkFormats = [...new Set([...record.renameLinkFormats ?? [], format])];
          else delete record.renameLinkFormats;
        }
        // A note renamed before is renamed again: how its links read in between is not kept.
        const again = new Set((record.renamedAgain ?? []).map(move));
        for (const path of new Set([...Object.keys(record.chain), ...Object.keys(record.sources)])) {
          if (move(path) !== path && record.renamedFrom?.[path] !== undefined) again.add(move(path));
        }
        if (again.size) record.renamedAgain = [...again];
        if (Object.keys(renamedFrom).length) record.renamedFrom = renamedFrom;
        record.changes = record.changes.map((change) => ({ ...change, target: move(change.target) }));
        record.chain = moveKeys(record.chain);
        record.sources = moveKeys(record.sources);
        record.broken = record.broken.map(move);
      }
      if (changed) await this.deps.persist();
    });
  }

  /** Called by the executor before and after every write. */
  async saveRecord(record: ChangeSetRecord): Promise<void> {
    const entry = this.runs.changeSets.find((item) => item.record.id === record.id);
    if (!entry) throw new Error('Tangrow could not complete this action.');
    const previous = entry.record;
    entry.record = compactRecord(clone(record));
    if (entry.source === 'bot') {
      for (const [id, item] of Object.entries(entry.record.items)) {
        const pending = previous.items[id]?.logIntents;
        if (pending) item.logIntents = clone(pending);
        else delete item.logIntents;
      }
      await this.deps.host.botRecorded?.(entry.record, previous);
    }
    await this.deps.persist();
  }

  /**
   * Runs a task and keeps its proposal for review. Needs access; never writes notes. The model request runs
   * outside the queue so a slow reply never holds up an apply, undo or recovery.
   */
  async run(input: RunInput): Promise<StoredProposal | null> {
    const usageRecord = this.usageRecord(input.task.id, input.provider, input.usageContext);
    const result = await this.generate(input.task.buildPrompt(input.plan, this.deps.locale()), input.provider, input.signal, usageRecord);
    return this.storeProposal(input, result.json, result.usage, usageRecord(result.at, result.usage));
  }

  /**
   * One conversation turn (docs/AI-WORKSPACE.md 4, 10): a model request outside the task registry. Usage goes into
   * the history under "chat" with no question, path or text, also when the turn is stopped and the reply comes
   * late or the request fails after reporting usage. Nothing is stored besides usage.
   */
  async chat(prompt: EnginePrompt, provider: Provider, signal: AbortSignal, usageContext?: RunInput['usageContext'],
    kind: typeof CHAT_USAGE_ID | 'bot' = CHAT_USAGE_ID, background = false): Promise<{ json: unknown; usage: ProviderUsage | null }> {
    const usageRecord = this.usageRecord(kind, provider, usageContext);
    const result = await this.generate(prompt, provider, signal, usageRecord, background ? 'background' : undefined);
    // Saved in the background: a slow save or a queued apply never delays showing the answer.
    void this.exclusive(async () => {
      this.runs.usageLedger.push(usageRecord(result.at, result.usage));
      await this.deps.persist();
    }).catch((error: unknown) => { console.error('Tangrow could not save AI usage', error); });
    return { json: result.json, usage: result.usage };
  }

  wikiState(): WikiState { return clone(this.runs.wiki ?? emptyWikiState()); }

  saveWikiQueue(materials: Readonly<Record<string, WikiMaterialState>>, cursor: WikiCursor): Promise<void> {
    return this.gated(async () => {
      const previous = this.runs.wiki;
      const next = { ...this.wikiState(), ...cursor };
      Object.assign(next.materials, clone(materials));
      this.runs.wiki = next;
      try { await this.deps.persist(); }
      catch (error) {
        if (previous) this.runs.wiki = previous; else delete this.runs.wiki;
        throw error;
      }
    });
  }

  /**
   * Each Wiki request counts even when the user stops before a proposal is generated: it goes into the usage
   * history (E4) and the Wiki's own running total.
   */
  async generateWikiPrompt(
    prompt: EnginePrompt, provider: Provider, signal: AbortSignal, usageContext?: RunInput['usageContext']
  ): Promise<{ json: unknown; usage: ProviderUsage }> {
    const usageRecord = this.usageRecord('wiki-compile', provider, usageContext);
    const result = await this.generate(prompt, provider, signal, usageRecord, 'wiki');
    const usage = result.usage ?? { input: 0, output: 0, inputReported: false as const, outputReported: false as const };
    await this.exclusive(async () => {
      this.runs.usageLedger.push(usageRecord(result.at, result.usage));
      this.addWikiUsage(usage);
      await this.deps.persist();
    });
    return { json: result.json, usage };
  }

  private addWikiUsage(usage: ProviderUsage | null): void {
    if (!usage) return;
    const wiki = this.runs.wiki ??= emptyWikiState();
    wiki.usage.input += usage.input;
    wiki.usage.output += usage.output;
  }

  /** The batch's usage is already in the history, request by request, so the proposal only carries it for display. */
  proposeWiki(task: TaskSpec, plan: ContextPlan, output: unknown, usage: ProviderUsage, signal: AbortSignal): Promise<StoredProposal | null> {
    return this.storeProposal({ task, plan }, output, readProposalUsage(usage), null, signal);
  }

  /** Builds the usage history entry for one request, with the connection and tier chosen before the preview. */
  private usageRecord(taskId: UsageTaskId, provider: Provider, context?: RunInput['usageContext']): (at: number, usage: ProviderUsage | null) => UsageRecord {
    const service = context?.provider ?? provider.id;
    const tier = context?.tier ?? null;
    return (at, usage) => ({ at, provider: service, tier, taskId, ...usageAmounts(usage) });
  }

  /**
   * One model request, outside the queue so a slow reply never holds up an apply, undo or recovery. Usage that a
   * request reports and then fails (including a reply after a logical cancel) is saved at once.
   */
  private async generate(
    prompt: EnginePrompt, provider: Provider, signal: AbortSignal | undefined, record: (at: number, usage: ProviderUsage | null) => UsageRecord,
    lane: 'foreground' | 'wiki' | 'background' = 'foreground'
  ): Promise<{ json: unknown; at: number; usage: ProviderUsage | null }> {
    this.requireAccess();
    signal?.throwIfAborted();
    let report: { at: number; usage: ProviderUsage | null } | undefined;
    let rejected = false;
    // A Wiki request's rejected usage also goes into the Wiki's running total, like its successful ones.
    const saveRejectedUsage = (at: number, usage: ProviderUsage | null): Promise<void> => this.exclusive(async () => {
      this.runs.usageLedger.push(record(at, usage));
      if (lane === 'wiki') this.addWikiUsage(usage);
      await this.deps.persist();
    }).catch((error: unknown) => { console.error('Tangrow could not save AI usage', error); });
    const onUsage = (usage: ProviderUsage): void => {
      if (report) return;
      report = { at: this.deps.now(), usage: readProposalUsage(usage) };
      if (rejected) void saveRejectedUsage(report.at, report.usage);
    };
    if (lane !== 'background') { this.running++; this.changed(); }
    let result: Awaited<ReturnType<Provider['generate']>>;
    try {
      result = await provider.generate({
        system: prompt.system, messages: prompt.messages, schema: prompt.schema, maxTokens: prompt.maxTokens,
        signal: signal ?? new AbortController().signal, onUsage
      });
    } catch (error) {
      rejected = true;
      if (report) await saveRejectedUsage(report.at, report.usage);
      throw error;
    } finally {
      if (lane !== 'background') { this.running--; this.changed(); }
    }
    const { at, usage } = report ?? { at: this.deps.now(), usage: readProposalUsage(result.usage) };
    return { json: result.json, at, usage };
  }

  /** Keeps a proposal for review. `ledger` is the usage history entry to add with it, if not added already. */
  private storeProposal(
    input: Pick<RunInput, 'task' | 'plan' | 'todayJournal'>, output: unknown, usage: ProviderUsage | null, ledger: UsageRecord | null, signal?: AbortSignal
  ): Promise<StoredProposal | null> {
    return this.exclusive(async () => {
      // Usage is still recorded if access lapsed during the request, no changes were proposed or the run was stopped.
      if (ledger) this.runs.usageLedger.push(ledger);
      if (signal?.aborted) {
        if (ledger) await this.deps.persist();
        signal.throwIfAborted();
      }
      const now = this.deps.now();
      const proposal = buildProposal(input.task, output, input.plan, this.deps.host, { id: this.deps.id(), now: new Date(now).toISOString() });
      let notes: ProposalNotes = {};
      try { notes = scopeNotes(input.task.annotate?.(output, input.plan, proposal.changes) ?? {}, input.plan, proposal.changes); }
      catch { notes = {}; }
      // A change whose companion was rejected (a receipt without its task) goes too.
      proposal.changes = pruneNeeds(proposal.changes, notes.hints);
      let report: RunReport | null = null;
      try { report = scopeReport(input.task.report?.(output, input.plan), input.plan); }
      catch { report = null; }
      const stored: StoredProposal = {
        proposal, sources: clone([...input.plan.sources]), usage,
        ...(input.todayJournal ? { todayJournal: input.todayJournal } : {}),
        ...(notes.hints ? { hints: notes.hints } : {}), ...(notes.followUps ? { followUps: notes.followUps } : {}),
        ...(report ? { report } : {})
      };
      const open = proposalOpen(stored);
      if (open) this.runs.proposals.push(stored);
      await this.deps.persist();
      return open ? clone(stored) : null;
    });
  }

  knowsExternal(key: string): boolean {
    const state = this.runs.external;
    return !!state && (state.archived.includes(key) || state.submissions.some((entry) => entry.key === key));
  }

  /** Stores locally validated changes and their inbox identity together, before any archival or vault writes. */
  importExternal(input: NewExternalSubmission, proposal: StoredProposal['proposal'], sources: StoredProposal['sources'],
    hints?: StoredProposal['hints']): Promise<boolean> {
    proposal = clone(proposal);
    if (this.knowsExternal(input.key) || proposal.source !== 'external' || proposal.taskId === TASK_EDIT_ID || proposal.taskId === MEMORY_TASK
      || proposal.changes.some(change => change.kind === 'edit-task' || !readChange(change))) return Promise.resolve(false);
    return this.exclusive(async () => {
      if (this.knowsExternal(input.key) || input.scope !== this.deps.externalScope?.()) return false;
      const stored: StoredProposal = { proposal: clone(proposal), sources: clone(sources), usage: null, ...(hints ? { hints: clone(hints) } : {}) };
      if (proposal.source !== 'external' || this.runs.proposals.some(({ proposal: existing }) => existing.id === proposal.id)
        || this.runs.changeSets.some((entry) => entry.proposalId === proposal.id)) return false;
      const previous = this.runs.external;
      const open = proposalOpen(stored);
      const submission: ExternalSubmission = { ...input, proposalId: proposal.id, createdAt: proposal.createdAt,
        batches: [], dropped: clone(proposal.dropped), ...(open ? {} : { decision: 'rejected' }) };
      this.runs.external = { submissions: [...previous?.submissions ?? [], submission], archived: previous?.archived ?? [] };
      if (open) this.runs.proposals.push(stored);
      try { await this.deps.persist(); }
      catch (error) {
        this.restoreExternal(previous);
        if (open) this.runs.proposals.splice(this.runs.proposals.indexOf(stored), 1);
        throw error;
      }
      this.deps.externalChanged?.();
      return true;
    });
  }

  private restoreExternal(state: EngineRuns['external']): void {
    if (state) this.runs.external = state;
    else delete this.runs.external;
  }

  /** Expired inbox submissions can be archived, while the expired proposal remains visible as history. */
  expireExternal(): Promise<void> {
    const expired = (entry: ExternalSubmission) => !entry.decision
      && proposalExpired(entry, this.deps.now()) && !this.externalUnsettled(entry);
    if (!this.runs.external?.submissions.some(expired)) return Promise.resolve();
    return this.exclusive(async () => {
      const state = this.runs.external;
      if (!state?.submissions.some(expired)) return;
      this.runs.external = { ...state, submissions: state.submissions.map((entry) => expired(entry) ? { ...entry, decision: 'expired' } : entry) };
      try { await this.deps.persist(); }
      catch (error) { this.runs.external = state; throw error; }
      this.deps.externalChanged?.();
    });
  }

  private externalUnsettled(intake: ExternalSubmission): boolean {
    return this.runs.changeSets.some(({ proposalId, record }) => proposalId === intake.proposalId
      && (record.state === 'applying' || !intake.batches.some(({ changeSetId }) => changeSetId === record.id)));
  }

  externalForArchive(): ExternalSubmission[] {
    return clone(this.runs.external?.submissions.filter((entry) => entry.decision && !this.externalUnsettled(entry)) ?? []);
  }

  externalArchived(key: string): Promise<void> {
    return this.exclusive(async () => {
      const state = this.runs.external;
      if (!state?.submissions.some((entry) => entry.key === key && entry.decision)) return;
      this.runs.external = { submissions: state.submissions.filter((entry) => entry.key !== key), archived: [...state.archived, key] };
      try { await this.deps.persist(); }
      catch (error) { this.runs.external = state; throw error; }
    });
  }

  /** Fixes the selection into a change set and executes it (section 7). Needs access. */
  apply(proposalId: string, selected: ReadonlySet<string>, preview?: Proposal): Promise<ApplyResult> {
    if (this.taskEditing(proposalId)) return Promise.reject(new Error(TASK_CHANGED));
    const snapshot = preview && JSON.stringify(preview);
    selected = new Set(selected);
    return this.gated(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      const stored = this.runs.proposals[index];
      if (!stored) throw new Error('This proposal is no longer available.');
      if (stored.proposal.source === 'bot') {
        const checked = this.checked.get(proposalId);
        if (this.taskEditing(proposalId) || !this.visible(stored.proposal.taskId) || snapshot !== JSON.stringify(stored.proposal)
          || checked && (checked.size !== selected.size || [...selected].some(id => !checked.has(id)))) throw new Error(TASK_CHANGED);
        if (duplicateTaskResults(stored.proposal.changes, selected).size) throw new Error(TASK_DUPLICATE);
      }
      if (this.expired(stored)) throw new Error(stored.proposal.taskId === TASK_EDIT_ID ? TASK_EXPIRED : 'This proposal has expired. Run the task again.');
      const refused = this.refusedEdits(proposalId, selected);
      if (refused.length) {
        throw new Error(refused.every((id) => this.editUnsaved(proposalId, id))
          ? 'A checked change could not be saved. Open the review and choose Done there to apply it as edited, or edit it again.'
          : 'A checked change has an edit that was not saved. Open the review to fix it, or choose Done there to keep its saved content.');
      }
      if (stored.proposal.source === 'external') {
        const intake = this.runs.external?.submissions.find((entry) => entry.proposalId === proposalId);
        if (!intake || intake.decision || intake.scope !== this.deps.externalScope?.()) throw new Error('The collaboration contract changed. Submit a new proposal.');
      }
      const now = this.deps.now();
      // Companions from hints become prerequisites in the fixed change set, so selection, execution, retry and
      // recovery all keep a receipt from being written without its task.
      const fixed = { ...clone(stored.proposal), changes: withNeeds(clone(stored.proposal.changes), stored.hints) };
      const record = prepareChangeSet(fixed, selected, { id: this.deps.id(), now: new Date(now).toISOString(), locale: this.deps.locale() });
      // Sources edited since the context was read make their suggestions outdated: those items pause, the rest go ahead.
      // Source revisions travel in the record: the executor pauses items whose source changed, now and on recovery.
      const edited = (stored.edited ?? []).filter((id) => record.changes.some((change) => change.id === id));
      const entry: StoredChangeSet = { device: this.deps.device(), proposalId, record: clone(record),
        ...(stored.proposal.source === 'bot' ? { source: 'bot' } : {}), ...(edited.length ? { edited } : {}) };
      // Step 1: the credential and the trimmed proposal are saved together, before any file is touched,
      // so a recovered change set is never left applicable again. A failed save writes nothing.
      const applied = new Set(record.changes.map((change) => change.id));
      const rest = remainingProposal(stored, applied);
      this.runs.changeSets.push(entry);
      if (rest) this.runs.proposals[index] = rest;
      else this.runs.proposals.splice(index, 1);
      try { await this.deps.persist(); }
      catch (error) {
        this.runs.changeSets.splice(this.runs.changeSets.indexOf(entry), 1);
        if (rest) this.runs.proposals[index] = stored;
        else this.runs.proposals.splice(index, 0, stored);
        throw error;
      }
      // What stays of the proposal starts again from the risk defaults, wherever it is shown.
      this.checked.delete(proposalId);
      const summary = await applyChangeSet(record, this.deps.host, { now: () => this.deps.now() });
      await this.settle(proposalId, record);
      if (summary.expired) throw new Error(TASK_EXPIRED);
      return { changeSetId: record.id, summary };
    });
  }

  /** Reverts a change set. Always allowed, like finishing an operation already in flight (section 12). */
  undo(changeSetId: string): Promise<UndoSummary> {
    return this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      if (!entry || !this.available(entry.record)) throw new Error('This change set is no longer available.');
      if (!this.ownDevice(entry)) throw new Error('Only the device that applied these changes can undo them.');
      if (!canUndo(entry.record, this.deps.now())) throw new Error('These changes can no longer be undone.');
      // An apply that reached the vault before its result save failed still needs its decision recorded.
      if (this.runs.external?.submissions.some(({ proposalId }) => proposalId === entry.proposalId)) await this.settle(entry.proposalId, entry.record);
      const record = clone(entry.record);
      const result = await undoChangeSet(record, this.deps.host, this.deps.now());
      if (record.taskId === TASK_EDIT_ID && record.state === 'undoing') this.deferredTasks.add(record.id);
      else this.deferredTasks.delete(record.id);
      return result;
    });
  }

  /** Items a retry would put back in line: writes that failed, not conflicts or changed sources. */
  retryable(entry: StoredChangeSet): boolean {
    const current = this.runs.changeSets.find(item => item.record.id === entry.record.id);
    if (!current || !this.available(current.record) || !this.ownDevice(current)) return false;
    const { record } = current;
    return record.state === 'applied' && this.deps.now() < changeExpiry(record)
      && !(record.taskId === TASK_EDIT_ID && Object.values(record.items).some(item => item.undo))
      && Object.values(record.items).some(item => item.status === 'paused' && item.pause === 'error');
  }

  /**
   * Retries the items of a started change set that stopped on a write error, from the fixed content.
   * Like recovery it finishes an operation already in flight, so it needs no access (section 12).
   */
  retry(changeSetId: string): Promise<ApplySummary> {
    const requested = this.runs.changeSets.find(item => item.record.id === changeSetId)?.record;
    if (requested && retryExpired(requested, this.deps.now())) return Promise.reject(new Error(RETRY_EXPIRED));
    return this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      const current = entry?.record ?? requested;
      if (current && retryExpired(current, this.deps.now())) throw new Error(RETRY_EXPIRED);
      if (!entry || !this.available(entry.record) || !this.ownDevice(entry)
        || (entry.record.taskId === TASK_EDIT_ID || entry.record.taskId === MEMORY_TASK) && !this.retryable(entry)) throw new Error('This change set is no longer available.');
      const record = clone(entry.record);
      if (!retryFailedItems(record)) throw new Error('Nothing here can be retried.');
      record.retrying = true;
      await this.saveRecord(record);
      const summary = await applyChangeSet(record, this.deps.host, { now: () => this.deps.now() });
      await this.settle(entry.proposalId, record);
      if (summary.expired) throw new Error(RETRY_EXPIRED);
      return summary;
    });
  }

  /**
   * Finishes change sets interrupted while applying or undoing, from their fixed content only:
   * no model call, no access check. Returns the ids that were resumed.
   */
  recover(deferredOnly = false, onTaskExpired?: () => void): Promise<string[]> {
    return this.exclusive(async () => {
      const resumed: string[] = [];
      for (const entry of [...this.runs.changeSets]) {
        if (deferredOnly && !this.deferredTasks.has(entry.record.id)) continue;
        if (!this.available(entry.record) || !this.ownDevice(entry)) continue;
        const checkpoint = entry.record;
        let replaying = false;
        try {
          if (entry.source === 'bot' && this.deps.host.botRecorded && Object.values(checkpoint.items).some(item => item.logIntents)) {
            replaying = true;
            await this.saveRecord(checkpoint);
            replaying = false;
          }
          const record = clone(entry.record);
          const task = record.taskId === TASK_EDIT_ID;
          if (task && (record.state === 'applying' || record.state === 'undoing')) this.deferredTasks.add(record.id);
          if (record.state === 'applying') {
            const result = await applyChangeSet(record, this.deps.host, { recovering: true, now: () => this.deps.now() });
            if (task && record.state === 'applying') continue;
            if (task && (result.expired || retryExpired(record, this.deps.now()))) onTaskExpired?.();
            resumed.push(record.id);
          }
          if (record.state === 'applied') await this.settle(entry.proposalId, record);
          else if (record.state === 'undoing') {
            const result = await undoChangeSet(record, this.deps.host, this.deps.now());
            if (result.pending?.length) continue;
            resumed.push(record.id);
          }
          this.deferredTasks.delete(record.id);
        } catch (error) {
          if (replaying) entry.record = checkpoint;
          else this.deferredTasks.delete(checkpoint.id);
          console.error('Tangrow could not resume an organizing change set', error);
        }
      }
      return resumed;
    });
  }

  private readonly deferredTasks = new Set<string>();
  get waitingForTasks() { return this.deferredTasks.size > 0; }

  waitingForTask(path: string): boolean {
    return this.waitingForTasks && this.runs.changeSets.some(({ record }) => this.deferredTasks.has(record.id)
      && record.changes.some(change => {
        if (change.target !== path) return false;
        const item = record.items[change.id]!;
        return record.state === 'applying' ? item.status === 'pending' || item.status === 'writing'
          : record.state === 'undoing' && item.status === 'done' && item.undo !== 'done' && item.undo !== 'skipped';
      }));
  }

  /** Updates what is left of the proposal after a change set made from it has run. */
  private async settle(proposalId: string, record: ChangeSetRecord): Promise<void> {
    const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
    const stored = this.runs.proposals[index];
    const next = stored ? settleProposal(stored, record) : null;
    const changed = !!stored && JSON.stringify(next) !== JSON.stringify(stored);
    const external = this.runs.external;
    const intake = external?.submissions.find((entry) => entry.proposalId === proposalId);
    let updated: ExternalSubmission | undefined;
    if (intake && record.state === 'applied') {
      const batch: ExternalBatch = { changeSetId: record.id, applied: [], paused: [] };
      for (const change of record.changes) {
        const item = record.items[change.id];
        if (item?.status === 'done') batch.applied.push(change.id);
        else if (item?.status === 'paused') batch.paused.push({ id: change.id, reason: item.pause ?? 'conflict' });
      }
      const previous = intake.batches.find((entry) => entry.changeSetId === record.id);
      if ((!previous || !intake.decision && JSON.stringify(previous) !== JSON.stringify(batch)) || (!next && !intake.decision)) {
        const batches = previous ? intake.batches.map((entry) => entry === previous ? batch : entry) : [...intake.batches, batch];
        updated = { ...intake, batches, ...(!next && !intake.decision ? { decision: 'applied' } : {}) };
      }
    }
    if (!changed && !updated) return;
    if (changed && next) this.runs.proposals[index] = next;
    else if (changed) this.runs.proposals.splice(index, 1);
    if (external && updated) this.runs.external = { ...external, submissions: external.submissions.map((entry) => entry === intake ? updated! : entry) };
    try { await this.deps.persist(); }
    catch (error) {
      if (changed && stored) this.runs.proposals.splice(index, next ? 1 : 0, stored);
      this.restoreExternal(external);
      throw error;
    }
    if (updated) this.deps.externalChanged?.();
  }

  /**
   * Takes a follow-up out of its proposal once the user starts it (the proposal goes when nothing is left).
   * Local data only, like dismissing. Returns the follow-up, or null when it is no longer there.
   */
  takeFollowUp(proposalId: string, path: string): Promise<FollowUp | null> {
    return this.exclusive(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      const stored = this.runs.proposals[index];
      const followUp = stored?.followUps?.find((entry) => entry.path === path);
      if (!stored || !followUp) return null;
      const followUps = stored.followUps!.filter((entry) => entry !== followUp);
      const { followUps: _old, ...rest } = stored;
      const next: StoredProposal = { ...rest, ...(followUps.length ? { followUps } : {}) };
      if (proposalOpen(next)) this.runs.proposals[index] = next;
      else this.runs.proposals.splice(index, 1);
      try { await this.deps.persist(); }
      catch (error) { this.runs.proposals.splice(index, proposalOpen(next) ? 1 : 0, stored); throw error; }
      return clone(followUp);
    });
  }

  private saveTaskAction(id: string, changeId: string, action: TaskRequest['action']) {
    return this.exclusive(async () => {
      const index = this.runs.proposals.findIndex(entry => entry.proposal.id === id);
      const stored = this.runs.proposals[index];
      if (!stored || stored.proposal.source !== 'bot' || !this.visible(stored.proposal.taskId)) throw new Error(TASK_CHANGED);
      const updated = clone(stored);
      const change = updated.proposal.changes.find(item => item.id === changeId);
      if (change?.kind !== 'edit-task') throw new Error(TASK_CHANGED);
      const next = taskChange({ ...change, action }, changeId);
      if (!next || !this.deps.host.taskAllowed?.(next, null, false)) throw new Error(TASK_CHANGED);
      change.action = next.action;
      change.after = next.after;
      if (!updated.edited?.includes(changeId)) updated.edited = [...updated.edited ?? [], changeId];
      const transaction: TaskEditSave = async save => {
        this.runs.proposals[index] = updated;
        try { await save(); }
        catch (error) { this.runs.proposals[index] = stored; throw error; }
      };
      if (this.deps.persistTaskEdit) await this.deps.persistTaskEdit(transaction);
      else await transaction(() => this.deps.persist());
    });
  }

  dismiss(proposalId: string): Promise<void> {
    if (this.taskEditing(proposalId)) return Promise.reject(new Error(TASK_CHANGED));
    return this.exclusive(async () => {
      if (this.taskEditing(proposalId)) throw new Error(TASK_CHANGED);
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      if (index < 0) return;
      const [removed] = this.runs.proposals.splice(index, 1);
      const external = this.runs.external;
      const intake = external?.submissions.find((entry) => entry.proposalId === proposalId && !entry.decision);
      if (external && intake) this.runs.external = { ...external, submissions: external.submissions.map((entry) => entry === intake ? { ...entry, decision: 'dismissed' } : entry) };
      try { await this.deps.persist(); }
      catch (error) { this.runs.proposals.splice(index, 0, removed!); this.restoreExternal(external); throw error; }
      this.checked.delete(proposalId);
      if (intake) this.deps.externalChanged?.();
    });
  }

  /**
   * Keeps the user's edits to a proposed note or appended text; applying then fixes the edited content.
   * Editing is local data only, so it is allowed without access, like saving a draft. The edit takes effect in
   * memory at once, so a save queued afterwards (including the final one on unload) carries it; a failed save
   * keeps the text rather than discarding what the user typed.
   */
  edit(proposalId: string, changeId: string, patch: ProposalEdit): Promise<void> {
    if (this.taskEditing(proposalId)) return Promise.reject(new Error(TASK_CHANGED));
    if (this.runs.proposals.some(entry => entry.proposal.id === proposalId && entry.proposal.source === 'bot')) {
      const editor = patch.action && this.beginTaskEdit(proposalId);
      if (!editor || !patch.action) return Promise.reject(new Error(TASK_CHANGED));
      return editor.save(changeId, patch.action).finally(editor.close);
    }
    const key = editKey(proposalId, changeId);
    const field = Object.keys(patch).join();
    try {
      const stored = this.runs.proposals.find((entry) => entry.proposal.id === proposalId);
      const change = stored?.proposal.changes.find((item) => item.id === changeId);
      if (!stored || !change) throw new Error('This proposal is no longer available.');
      if (change.kind === 'create-note' && stored.proposal.taskId !== 'wiki-compile') {
        const target = patch.title !== undefined ? this.renamedTarget(stored, change.id, change.target, patch.title) : change.target;
        if (patch.body !== undefined) change.body = patch.body;
        // A heading the task wrote from the old title follows the new one; a heading the user changed stays (#146).
        else if (target !== change.target) change.body = retitled(change.body, noteTitle(change.target), noteTitle(target), !stored.edited?.includes(changeId));
        change.target = target;
      } else if ((change.kind === 'append-section' || change.kind === 'add-task') && patch.text !== undefined) {
        const text = change.kind === 'add-task' ? patch.text.replace(/\s+/gu, ' ').trim() : patch.text;
        if (!text.trim()) throw new Error('Enter some text first.');
        // Saved proposals are read back with the same check, so an open block would drop the change on reload.
        if (leavesBlockOpen(text)) throw new Error('Close the code block or comment first.');
        change.text = text;
      } else throw new Error('This change cannot be edited.');
      // Kept so the conversation that holds this proposal can say which items were edited (docs/AI-WORKSPACE.md 4.5).
      if (!stored.edited?.includes(changeId)) stored.edited = [...stored.edited ?? [], changeId];
    } catch (error) {
      // The input was not taken: remembered until the field saves or the user keeps the saved content.
      this.rejectEdit(key, field, { error });
      return Promise.reject(error);
    }
    const fields = this.rejectedEdits.get(key)?.fields;
    fields?.delete(field);
    if (fields?.size === 0) this.rejectedEdits.delete(key);
    this.changed();
    // An edit that could not be saved was reported as failed: applying waits for it like for a rejected one. Saves run
    // in order and each writes everything in memory, so one that succeeds settles every earlier failed edit (#148).
    const save = ++this.editSaves;
    return this.exclusive(() => this.deps.persist()).then(() => {
      this.savedEdits = Math.max(this.savedEdits, save);
      this.settleUnsaved();
    }, (error: unknown) => {
      // A newer edit turned down on this field stays the reason: the older save failing does not replace it.
      const current = this.rejectedEdits.get(key)?.fields.get(field);
      if (save > this.savedEdits && !(current && current.unsaved === undefined)) this.rejectEdit(key, field, { error, unsaved: save });
      throw error;
    });
  }

  /** Remembers a field whose edit failed. A new rejection has not stopped an apply yet, so Done does not give it up until one does. */
  private rejectEdit(key: string, field: string, rejected: RejectedField): void {
    this.rejectedEdits.set(key, { fields: (this.rejectedEdits.get(key)?.fields ?? new Map<string, RejectedField>()).set(field, rejected), refused: false });
    this.changed();
  }

  /** Clears save failures written since by a later successful save. */
  private settleUnsaved(): void {
    let cleared = false;
    for (const [key, entry] of this.rejectedEdits) {
      for (const [field, rejected] of entry.fields) {
        if (rejected.unsaved !== undefined && rejected.unsaved <= this.savedEdits) { entry.fields.delete(field); cleared = true; }
      }
      if (!entry.fields.size) this.rejectedEdits.delete(key);
    }
    if (cleared) this.changed();
  }

  private renamedTarget(stored: StoredProposal, id: string, target: string, title: string): string {
    const name = title.trim();
    if (!name || UNSAFE_TITLE.test(name) || name.startsWith('.')) throw new Error('Use a title without / \\ : * ? " < > | # ^ [ ].');
    const folder = target.slice(0, target.lastIndexOf('/'));
    const next = `${folder}/${name}.md`;
    if (next === target) return target;
    if (stored.proposal.changes.some((change) => change.id !== id && (change.requires ?? []).includes(id))) {
      throw new Error('Other changes depend on this note, so its title cannot change.');
    }
    if (this.deps.host.exists(next) || stored.proposal.changes.some((change) => change.target === next)) {
      throw new Error('A note with this title already exists.');
    }
    return next;
  }

  private async changedSources(proposal: StoredProposal['proposal'], paths: readonly string[]): Promise<Set<string>> {
    const changed = new Set<string>();
    for (const path of new Set(paths)) {
      if (!(path in proposal.revisions)) { changed.add(path); continue; }
      const current = revisionOf(this.deps.host, await this.deps.host.read(path));
      if (current !== proposal.revisions[path]) changed.add(path);
    }
    return changed;
  }

  /** Targets and sources whose current revision no longer matches the proposal: changes on them will pause. */
  async staleTargets(proposal: StoredProposal['proposal'], scope: 'all' | 'notes' = 'all'): Promise<Set<string>> {
    if (proposal.source === 'bot') {
      const stale = scope === 'notes' ? new Set<string>() : duplicateTaskResults(proposal.changes, this.checkedItems(proposal.id));
      const host = this.deps.host;
      const targets = new Map<string, string | null>();
      for (const change of proposal.changes) {
        if (change.kind !== 'edit-task' || !host.taskEnabled?.() || !host.taskAllowed?.(change, null, false)) {
          stale.add(change.id);
          continue;
        }
        if (!targets.has(change.target)) {
          const state = host.readForWrite ? await host.readForWrite(change.target) : { content: await host.read(change.target), fromEditor: false };
          targets.set(change.target, state.fromEditor ? null : state.content);
        }
        const content = targets.get(change.target);
        if (!content || host.taskBusy?.(change, content) || !taskWrite(host, change, content)) stale.add(change.id);
      }
      return stale;
    }
    const stale = await this.changedSources(proposal, proposal.changes.flatMap((change) => change.sources));
    for (const change of proposal.changes) {
      if (stale.has(change.target)) continue;
      const current = revisionOf(this.deps.host, await this.deps.host.read(change.target));
      const expected = change.dependsOn || change.kind === 'create-note' ? null : proposal.revisions[change.target] ?? null;
      if (current !== expected) stale.add(change.target);
    }
    return stale;
  }

}
