import { fromEntry } from './memory-fact';
import { completionEvents, writeJournal, type JournalEvent } from './journal';
// Engine runtime inside the plugin: run → proposal → confirm → write → recover → undo.
// Obsidian-free: the plugin passes in the host, persistence and the access check.

import { taskWindowOpen, applyChangeSet, canUndo, prepareChangeSet, retryFailedItems, undoChangeSet, type ApplySummary, type UndoSummary } from './apply';
import { buildProposal, pruneNeeds, scopeNotes, withNeeds, type EnginePrompt, type FollowUp, type ProposalNotes, type TaskSpec } from './registry';
import { leavesBlockOpen } from './markdown-edit';
import { scopeReport, type RunReport } from './run-report';
import { history } from './assignment-history';
import { applyAssignment, type AssignmentAction, type Destination } from './assignment';
import { revisionOf, revisionOfParts } from './revision';
import { pruneLegacyBotRuns, separateLegacyBotRuns, type LegacyBotRuns } from './legacy-bot-runs';
import type { LocalHistory } from './local-history';
import { newerRule } from './memory-writes';
import {
  compactRecord, emptyRuns, proposalActionable, proposalExpired, proposalOpen, pruneRuns, readEngineRuns, remainingProposal, settleProposal,
  type EngineRuns, type ExternalBatch, type ExternalSubmission, type StoredChangeSet, type StoredProposal, type StoredRuns
} from './runs';
import type { ModelTier } from './providers/presets';
import type { Provider, ProviderUsage } from './providers/types';
import type { ChangeSetRecord, ContextPlan, EngineHost } from './types';
import { CHAT_USAGE_ID, completeUsage, monthlyUsage, readProposalUsage, summarizeUsage, usageAmounts, type UsageProviderId, type UsageRecord, type UsageSummary, type UsageTaskId, type UsageTotals } from './usage';
import { retryablePile, reviewedChanges, type PileApproval } from './pile-approval';
import { checkedMemory, projectMove, type MemoryEdit } from './memory-patch';
import { taskPatch, patchedContent } from './task-patch';
import { bindTomorrowFile, planTomorrow, undoTomorrow, verifyTomorrow } from './follow-recovery';
import type { PlanTomorrow } from '../task-tomorrow';
import { editTaskLine, type TaskLineRef, type TaskEdit } from '../task-edit';
import { isSafeId, validateChanges, type ValidationHost } from './validate';
import { emptyWikiState, type WikiCursor, type WikiMaterialState, type WikiState } from './wiki-state';

export const ACCESS_REQUIRED = 'Activate Tangrow to use this feature.';

/**
 * A conversation asks for the model's longest reply and is not streamed, so a complete answer can take far longer
 * than a structured task. The user sees the elapsed time and can stop it at any point.
 */
const CHAT_TIMEOUT_MS = 60 * 60_000;

export interface EngineRuntimeDeps {
  host: EngineHost & ValidationHost;
  /** Writes plugin data through the shared persistence queue; rejects when nothing was saved. */
  persist(target?: 'bot' | 'both'): Promise<void>;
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

export interface ProposalEdit { title?: string; body?: string; text?: string }

type NewExternalSubmission = Pick<ExternalSubmission, 'key' | 'submissionId' | 'path' | 'digest' | 'scope'>;

function clone<T>(value: T): T { return structuredClone(value); }

const UNSAFE_TITLE = /[\\/:*?"<>|#^[\]]/u;

function editKey(proposal: string, change: string): string { return `${proposal}\u0000${change}`; }

/** A field whose last edit failed: turned down (no `unsaved`), or taken but not saved by the numbered save. */
interface RejectedField { error: unknown; unsaved?: number; local?: boolean }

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
  declare private legacy?: LegacyBotRuns;
  declare readonly activeRuns: () => EngineRuns;
  declare readonly legacyCounts: () => { pending: number; changes: number } | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private background = false;
  private running = 0;

  declare hasAssignment: (id: string) => boolean;
  declare readonly planTomorrow: PlanTomorrow;
  declare savingTomorrow?: string;
  /** A fixed, user-requested property change, absent from the release build. */
  declare readonly submitProjectCompletion: (path: string, consent: string) => Promise<StoredProposal>;

  constructor(private readonly deps: EngineRuntimeDeps) {
    ownerBot: {
      const retained = () => pruneLegacyBotRuns(this.legacy, this.deps.now());
      this.activeRuns = () => clone(pruneRuns(this.runs, this.deps.now()));
      this.legacyCounts = () => {
        const legacy = retained();
        if (legacy) return { pending: legacy.proposals.length, changes: legacy.changeSets.length };
      };
    }
    ownerBot: this.deps.host.taskNow = () => this.deps.now();
    ownerBot: this.planTomorrow = async (request, valid, saved, staged) => {
      const input = clone(request);
      const readable = () => this.history?.readable !== false;
      if (!readable()) return 'history';
      const result = await this.gated(() => planTomorrow(this.deps, this.runs, input, () => readable() && valid(), saved, staged))
        .catch(() => this.deps.canUse() ? 'unverified' as const : 'unchanged' as const);
      return readable() ? result : 'history';
    };
    ownerBot: {
      // Only operations already interrupted at load are resumed on metadata/editor events.
      // A newly rejected edit cannot be revived just because the user leaves the editor.
      const waiting = new Set<string>();
      let queued = false;
      this.deferTask = id => { waiting.add(id); };
      this.wakeTasks = () => {
        if (!waiting.size || queued) return;
        queued = true;
        const resumed: string[] = [];
        void this.exclusive(async () => {
          queued = false;
          for (const id of [...waiting]) {
            const entry = this.runs.changeSets.find(e => e.record.id === id);
            if (!entry || entry.source !== 'bot' || !this.ownDevice(entry) || entry.record.taskId !== 'edit-task'
              || !['applying', 'undoing'].includes(entry.record.state)) { waiting.delete(id); continue; }
            if (entry.record.followUp) {
              if (await verifyTomorrow(entry, this.deps.host)) waiting.delete(id);
              continue;
            }
            const record = clone(entry.record);
            if ((record.state === 'undoing' || taskWindowOpen(record, this.deps.now())) && record.changes.some(c =>
              c.kind === 'edit-task' && this.deps.host.taskReady?.(c) === 'busy')) continue;
            if (record.state === 'undoing') await undoChangeSet(record, this.deps.host, this.deps.now());
            else {
              await applyChangeSet(record, this.deps.host, this.verifyOnly?.(id) ? 'verify' : undefined);
              await this.settle(entry.proposalId, record);
            }
            waiting.delete(id);
            resumed.push(id);
          }
        }).finally(async () => {
          // Delivery may itself enqueue an engine operation. Release the lock first,
          // including when a later group failed after earlier groups completed.
          for (const id of resumed) await this.deliver(id);
        }).catch(error => console.error('Tangrow could not resume task edits', error));
      };
    }
    ownerBot: this.beginTaskEdit = (id, changeId) => {
      const entry = this.runs.proposals.find(p => p.proposal.id === id);
      const change = entry?.proposal.changes.find(c => c.id === changeId);
      if (this.taskDraft || !entry || this.expired(entry) || entry.proposal.source !== 'bot'
        || change?.kind !== 'edit-task' || change.briefConsent || change.relaySchedule || change.edit.kind === 'link') return;
      this.taskDraft = id;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        delete this.taskDraft;
        this.changed();
      };
      this.changed();
      return { close, save: edit => this.gated(async () => {
        if (closed || !this.runs.proposals.includes(entry) || this.expired(entry)
          || !entry.proposal.changes.includes(change) || edit.kind === 'link'
          || (edit.kind === 'tag' && (!edit.present || edit.tag !== this.deps.host.laterTag?.()))
          || (edit.kind === 'status' && !edit.done)) throw new Error('This change cannot be edited.');
        const patch = taskPatch(change.line, change.original, { ...edit, precise: true });
        if (!patch) throw new Error('This change cannot be edited.');
        // Rotate the id. A button rendered before this edit must never approve the new result.
        const updated = { ...change, ...patch, id: this.deps.id() };
        const prior = entry.proposal.changes;
        const edited = entry.edited;
        const stage = () => {
          entry.proposal.changes = prior.map(c => c === change ? updated : c);
          entry.edited = [...(edited ?? []).filter(k => k !== changeId), updated.id];
        };
        const rollback = () => {
          entry.proposal.changes = prior;
          if (edited) entry.edited = edited;
          else delete entry.edited;
        };
        if (this.deps.host.saveTaskEdit) await this.deps.host.saveTaskEdit(stage, rollback);
        else {
          stage();
          try { await this.deps.persist('bot'); } catch (error) { rollback(); throw error; }
        }
        const selected = this.checked.get(id);
        if (selected?.delete(changeId)) selected.add(updated.id);
        close();
      }) };
    };
    ownerBot: this.submitProjectCompletion = (path, consent) => this.gated(async () => {
      const { host } = this.deps;
      const changed = 'Project or access changed.';
      if (!host.allowProjectCompletion?.(path, consent)) throw new Error(changed);
      const current = await host.read(path);
      if (!current || !host.allowProjectCompletion(path, consent, host.split(current).fields)) throw new Error(changed);
      const revision = revisionOf(host, current);
      const plan: ContextPlan = { taskId: 'complete-project', taskVersion: 1, sources: [], createFolders: [],
        allowedChanges: ['set-property'], targets: [{ path, revision }] };
      const result = validateChanges([{ id: this.deps.id(), kind: 'set-property', target: path,
        projectConsent: consent, key: 'tangrow_status', value: 'done', confidence: 'high', reason: '', sources: [] }], plan, host);
      if (result.changes.length !== 1 || this.runs.proposals.some(entry => entry.proposal.taskId === plan.taskId
        && entry.proposal.changes[0]?.target === path && !this.expired(entry))) throw new Error(changed);
      this.requireAccess();
      const stored: StoredProposal = { sources: [], usage: null, proposal: { ...result, id: this.deps.id(), source: 'bot',
        createdAt: new Date(this.deps.now()).toISOString(), taskId: plan.taskId, taskVersion: 1, revisions: { [path]: revision } } };
      this.runs.proposals.push(stored);
      try { await this.deps.persist('bot'); }
      catch (error) { this.runs.proposals.splice(this.runs.proposals.indexOf(stored), 1); throw error; }
      return clone(stored);
    });
    ownerBot: this.hasAssignment = id => {
      const saved = history(this.runs, this.deps.device(), this.deps.now, () => this.deps.persist('bot')).find(id);
      return !!saved && !saved.reverted && saved.overviewCreated !== null;
    };
  }

  /** On returning from an older build, never replay its missing local writes. */
  declare verifyOnly?: (id: string) => boolean;
  declare history?: Pick<LocalHistory, 'readable' | 'requireReadable'>;

  load(value: unknown): void {
    ownerBot: {
      this.legacy = undefined;
      if (this.deps.host.allowTaskEdit) {
        const { active, retained } = separateLegacyBotRuns(value);
        this.legacy = pruneLegacyBotRuns(retained, this.deps.now());
        value = active;
      }
    }
    this.runs = readEngineRuns(value, this.deps.now());
    ownerBot: for (const entry of this.runs.changeSets) {
      if (entry.record.followUp && this.ownDevice(entry)) bindTomorrowFile(entry, this.deps.host);
    }
    // A release build has no owner task host. Never present or resume these records there.
    if (!this.deps.host.allowTaskEdit) {
      this.runs.proposals = this.runs.proposals.filter(entry => entry.proposal.source !== 'bot');
      this.runs.changeSets = this.runs.changeSets.filter(entry => entry.source !== 'bot');
    }
  }
  toJSON(): StoredRuns {
    ownerBot: if (this.legacy) {
      const legacy = pruneLegacyBotRuns(this.legacy, this.deps.now());
      if (legacy) {
        const runs = this.activeRuns();
        const { proposals, changeSets } = structuredClone(legacy);
        if (legacy.recoveryOnly) return { ...runs, legacyBotRecoveryOnly: true, changeSets: [...runs.changeSets, ...changeSets] };
        return { ...runs, proposals: [...runs.proposals, ...proposals], changeSets: [...runs.changeSets, ...changeSets] };
      }
    }
    return clone(pruneRuns(this.runs, this.deps.now()));
  }


  /** True while a foreground model request (an organizing run or a conversation turn) is waiting for its reply. */
  get generating(): boolean { return this.running > 0; }
  get backgroundBusy(): boolean { return this.background; }
  /** True while a run, apply, undo or recovery is in progress. */
  get working(): boolean { return this.busy > 0 || this.running > 0; }
  /** Goes up with every change the runtime announces, so views can tell whether proposals or runs changed. */
  get revision(): number { return this.changes; }
  private changes = 0;
  private changed(): void { this.changes++; this.deps.notify(); }

  proposals(): StoredProposal[] {
    ownerBot: {
      // Only the private memory preview can approve this proposal, even after restart.
      return this.runs.proposals.filter(e => e.proposal.taskId !== 'update-bot-memory').map(clone);
    }
    return this.runs.proposals.map(clone);
  }

  /**
   * Items checked in each proposal, shared by every place that shows it: the review and the conversation it was run
   * in (docs/AI-WORKSPACE.md 4.5). In memory only; unset until the user changes a box, so the risk defaults apply.
   */
  private readonly checked = new Map<string, Set<string>>();
  /**
   * Per proposal and change, the fields whose last edit was turned down, by error, and whether applying has since been
   * refused because of them (the user was told to fix the change or keep its saved content). In memory only, like the checks.
   */
  private readonly rejectedEdits = new Map<string, { fields: Map<string, RejectedField>; refused: boolean }>();
  /** Edit saves queued so far, and the latest one that succeeded: a later successful save also writes an earlier failed edit (#148). */
  private editSaves = 0;
  private readonly savedEdits = { local: 0, shared: 0 };
  checkedItems(proposalId: string): ReadonlySet<string> | undefined { return this.checked.get(proposalId); }
  check(proposalId: string, selected: ReadonlySet<string>): void {
    ownerBot: if (this.taskDraft === proposalId) return;
    this.checked.set(proposalId, new Set(selected));
    this.changed();
  }
  proposal(id: string): StoredProposal | undefined {
    const stored = this.runs.proposals.find((entry) => entry.proposal.id === id);
    ownerBot: if (stored?.proposal.taskId === 'update-bot-memory') return;
    return stored ? clone(stored) : undefined;
  }
  /**
   * Proposals that can still be applied or started; expired ones are listed by `proposals()` only. A read-only result
   * has nothing to confirm, so it is not counted (docs/AI-ENGINE.md 8.6).
   */
  pendingCount(): number {
    ownerBot: return this.runs.proposals.filter(e => e.proposal.taskId !== 'update-bot-memory' && !this.expired(e) && proposalActionable(e)).length;
    return this.runs.proposals.filter((entry) => !this.expired(entry) && proposalActionable(entry)).length;
  }
  expired(entry: StoredProposal): boolean {
    ownerBot: if (entry.proposal.taskId === 'edit-task' && this.taskScope && !this.taskScope.visible(entry.proposal.changes, true)) return true;
    ownerBot: if (entry.proposal.changes.some(change => change.kind === 'edit-task' && change.relaySchedule
      && !this.deps.host.allowRelaySchedule?.(change.original))) return true;
    ownerBot: if (entry.proposal.changes.some(change => change.kind === 'edit-task' && change.briefConsent
      && !this.deps.host.allowBriefPlan?.(change.briefConsent, change.edit))) return true;
    ownerBot: if (entry.proposal.taskId === 'complete-project') {
      const change = entry.proposal.changes[0];
      if (change?.kind !== 'set-property' || !change.projectConsent
        || !this.deps.host.allowProjectCompletion?.(change.target, change.projectConsent)) return true;
    }
    return proposalExpired(entry.proposal, this.deps.now());
  }
  changeSets(): StoredChangeSet[] { return this.runs.changeSets.map(clone).reverse(); }
  changeSet(id: string): StoredChangeSet | undefined {
    const stored = this.runs.changeSets.find((entry) => entry.record.id === id);
    return stored ? clone(stored) : undefined;
  }
  usage(): UsageTotals { return monthlyUsage(this.runs.usageLedger, this.runs.usage, this.deps.now()); }
  usageSummary(): UsageSummary { return summarizeUsage(this.runs.usageLedger, this.runs.usage); }
  ownDevice(entry: StoredChangeSet): boolean { return entry.device === this.deps.device(); }
  undoable(entry: StoredChangeSet): boolean {
    ownerBot: if (entry.source === 'bot') {
      const current = this.runs.changeSets.find(e => e.record.id === entry.record.id && e.source === 'bot');
      if (!current || !this.ownDevice(current)) return false;
      const now = this.deps.now();
      if (!canUndo(current.record, now)) return false;
      if (current.record.followUp && (current.record.state !== 'applied' || this.history?.readable === false
        || !bindTomorrowFile(current, this.deps.host)())) return false;
      return current.record.state === 'undoing' && !this.verifyOnly?.(current.record.id)
        || taskWindowOpen(current.record, now);
    }
    return this.ownDevice(entry) && canUndo(entry.record, this.deps.now());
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
      this.history?.requireReadable();
      this.busy++;
      this.changed();
      try { return await operation(); }
      finally {
        // A 201st completed Bot group can evict either a task or an assignment.
        // Expire both in memory as well as on disk, before the next queued action.
        ownerBot: if (this.runs.assignmentReceipts?.length || this.runs.changeSets.some(e => e.source === 'bot')) {
          const kept = pruneRuns(this.runs, this.deps.now());
          this.runs.changeSets = kept.changeSets;
          if (kept.assignmentReceipts) this.runs.assignmentReceipts = kept.assignmentReceipts;
        }
        this.busy--;
        this.changed();
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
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
      try { await this.deps.persist('both'); }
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
    if (this.history?.readable === false) return Promise.resolve();
    return this.exclusive(async () => {
      const move = (path: string): string => path === oldPath ? newPath : path.startsWith(`${oldPath}/`) ? `${newPath}${path.slice(oldPath.length)}` : path;
      const moveKeys = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).map(([path, value]) => [move(path), value]));
      let changed = false;
      const format = this.deps.host.linkFormat?.();
      for (const entry of this.runs.changeSets) {
        const record = entry.record;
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
      if (changed) await this.deps.persist('both');
    });
  }

  /** Called by the executor before and after every write. */
  async saveRecord(record: ChangeSetRecord): Promise<void> {
    this.history?.requireReadable();
    const entry = this.runs.changeSets.find((item) => item.record.id === record.id);
    if (!entry) throw new Error('Tangrow could not complete this action.');
    const previous = entry.record;
    const pending = this.runs.pendingLog?.length ?? 0;
    ownerBot: if (entry.source === 'bot' && entry.logging) {
      const queue = this.deps.host.journal?.();
      if (queue?.token === entry.logging) {
        for (const event of completionEvents(record, entry.record)) {
          const change = record.changes[0];
          const row = queue.make(event, change?.kind === 'update-bot-memory' && event !== 'reverted' ? change.fact : undefined);
          if (row && change?.kind === 'update-bot-memory' && change.fact && change.replacement) {
            row.value = fromEntry(change.replacement)?.value;
            if (change.original) row.previous = fromEntry(change.original)?.value;
            if (row.value || row.previous) row.scope = change.section === 'About you' || change.section === '\u5173\u4e8e\u4f60'
              ? 'personal' : change.fact.reference ?? change.fact.logReference ?? 'private';
          }
          if (row) (this.runs.pendingLog ??= []).push({ device: entry.device, id: record.id, row });
        }
      }
    }
    entry.record = compactRecord(clone(record));
    ownerBot: if (record.followUp) this.savingTomorrow = record.id;
    try { await this.deps.persist(entry.source); }
    catch (error) {
      ownerBot: if (entry.source === 'bot') {
        delete this.savingTomorrow;
        // Keep the last committed checkpoint, including 'writing' if the
        // vault write landed but its receipt failed. Don't publish a log twice.
        entry.record = previous;
        if (pending) this.runs.pendingLog?.splice(pending);
        else delete this.runs.pendingLog;
      }
      throw error;
    }
    ownerBot: delete this.savingTomorrow;
  }

  /**
   * Runs a task and keeps its proposal for review. Needs access; never writes notes. The model request runs
   * outside the queue so a slow reply never holds up an apply, undo or recovery.
   */
  async run(input: RunInput): Promise<StoredProposal | null> {
    this.history?.requireReadable();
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
    ownerBot: if (kind === 'bot') this.history?.requireReadable();
    const usageRecord = this.usageRecord(kind, provider, usageContext);
    // Bot lookups share this entry but keep the adapter's shorter limit.
    const timeoutMs = kind === CHAT_USAGE_ID ? CHAT_TIMEOUT_MS : undefined;
    const result = await this.generate(prompt, provider, signal, usageRecord, false, background, timeoutMs);
    // The conversation stores its own usage even when the shared ledger cannot be updated.
    if (this.history?.readable === false) return { json: result.json, usage: result.usage };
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
    this.history?.requireReadable();
    const usageRecord = this.usageRecord('wiki-compile', provider, usageContext);
    const result = await this.generate(prompt, provider, signal, usageRecord, true);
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
    wiki = false, background = false, timeoutMs?: number
  ): Promise<{ json: unknown; at: number; usage: ProviderUsage | null }> {
    this.requireAccess();
    signal?.throwIfAborted();
    let report: { at: number; usage: ProviderUsage | null } | undefined;
    let rejected = false;
    // A Wiki request's rejected usage also goes into the Wiki's running total, like its successful ones.
    const saveRejectedUsage = (at: number, usage: ProviderUsage | null): Promise<void> => this.exclusive(async () => {
      this.runs.usageLedger.push(record(at, usage));
      if (wiki) this.addWikiUsage(usage);
      await this.deps.persist();
    }).catch((error: unknown) => { console.error('Tangrow could not save AI usage', error); });
    const onUsage = (usage: ProviderUsage): void => {
      if (this.history?.readable === false && rejected) return;
      if (report) {
        if (background && !rejected) report.usage = completeUsage(report.usage, readProposalUsage(usage));
        return;
      }
      report = { at: this.deps.now(), usage: readProposalUsage(usage) };
      if (rejected) void saveRejectedUsage(report.at, report.usage);
    };
    // Background work yields to foreground work, never the reverse.
    if (background) {
      if (this.background || this.generating) throw new Error('AI busy');
      this.background = true;
    } else {
      this.running++;
      this.changed();
    }
    let result: Awaited<ReturnType<Provider['generate']>>;
    try {
      result = await provider.generate({
        system: prompt.system, messages: prompt.messages, schema: prompt.schema, maxTokens: prompt.maxTokens,
        signal: signal ?? new AbortController().signal, onUsage, ...(timeoutMs === undefined ? {} : { timeoutMs })
      });
    } catch (error) {
      rejected = true;
      if (this.history?.readable === false) throw error;
      if (report) await saveRejectedUsage(report.at, report.usage);
      throw error;
    } finally {
      if (background) this.background = false;
      else { this.running--; this.changed(); }
    }
    const at = report?.at ?? this.deps.now();
    const usage = !report ? readProposalUsage(result.usage)
      : background ? completeUsage(report.usage, readProposalUsage(result.usage)) : report.usage;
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

  declare wakeTasks?: () => void;
  declare deferTask?: (id: string) => void;
  declare taskDraft?: string;
  declare taskScope?: Pick<ReturnType<typeof import('./task-review').taskReview>, 'visible' | 'history' | 'changed' | 'revision'>;
  declare beginTaskEdit?: (id: string, changeId: string) => { save(edit: TaskEdit): Promise<void>; close(): void } | undefined;

  /** Local task requests only. The engine reads and fixes the two lines before approval. */
  submitBot(requests: readonly (TaskLineRef & { path: string; edit: TaskEdit; relaySchedule?: true; original?: string; rowRevision?: string })[],
    briefConsent?: string, briefPlanId?: string): Promise<StoredProposal> {
    ownerBot: {
      const input = clone(requests);
      if (input.length > 50) return Promise.reject(new Error('Select up to 50 tasks.'));
      return this.gated(async () => {
        const { host } = this.deps;
        const targets = new Map<string, string>();
        const rows = new Set<string>();
        const raw = [];
        const changed = 'This task changed in its note. Open the note to review it.';
        for (const { path, line, status, label, edit, relaySchedule, original: shown, rowRevision } of input) {
          if (!path.endsWith('.md') || /[\\\r\n]/u.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) throw new Error(changed);
          const current = await host.read(path);
          const key = JSON.stringify([path, line]);
          if (current === null || !host.allowTaskEdit?.(path, current) || rows.has(key)) throw new Error(changed);
          if (rowRevision !== undefined && (!shown || rowRevision !== revisionOfParts(null, current, current))) throw new Error(changed);
          rows.add(key);
          const original = current.split('\n')[line]?.replace(/\r$/u, '');
          const patch = taskPatch(line, original, { ...edit, precise: true });
          if (!patch || !original || (shown !== undefined && original !== shown) || editTaskLine(original, { line: 0, status, label }, patch.edit).content !== patch.replacement)
            throw new Error(changed);
          targets.set(path, revisionOf(host, current)!);
          if (patch.edit.kind === 'link') {
            const linked = await host.read(patch.edit.path);
            if (linked === null || !host.allowTaskEdit(patch.edit.path, linked)) throw new Error('This note no longer exists.');
            targets.set(patch.edit.path, revisionOf(host, linked)!);
          }
          if (briefConsent !== undefined && !host.allowBriefPlan?.(briefConsent, patch.edit)) throw new Error(changed);
          if (relaySchedule && !host.allowRelaySchedule?.(original)) throw new Error(changed);
          raw.push({ ...patch, rowRevision, briefConsent, relaySchedule, id: this.deps.id(), target: path, kind: 'edit-task', confidence: 'high', reason: '', sources: [] });
        }
        const plan: ContextPlan = { taskId: 'edit-task', taskVersion: 1, sources: [], createFolders: [], allowedChanges: ['edit-task'],
          targets: [...targets].map(([path, revision]) => ({ path, revision })) };
        const result = validateChanges(raw, plan, host);
        if (!result.changes.length || result.dropped.length) throw new Error(changed);
        this.requireAccess();
        const stored: StoredProposal = { sources: [], usage: null, proposal: { ...result, id: this.deps.id(), source: 'bot',
          createdAt: new Date(this.deps.now()).toISOString(), taskId: plan.taskId, taskVersion: 1, revisions: Object.fromEntries(targets) } };
        if (briefConsent && isSafeId(briefPlanId)) stored.briefPlanId = briefPlanId;
        this.runs.proposals.push(stored);
        try { await this.deps.persist('bot'); }
        catch (error) { this.runs.proposals.splice(this.runs.proposals.indexOf(stored), 1); throw error; }
        return clone(stored);
      });
    }
    return Promise.reject(new Error(ACCESS_REQUIRED));
  }

  assignment(action: AssignmentAction, dest: Destination, allowed: () => boolean, settle?: () => Promise<void>): Promise<void> {
    ownerBot: {
      const request = clone(action);
      return this.gated(async () => {
        const receipts = history(this.runs, this.deps.device(), this.deps.now, () => this.deps.persist('bot'));
        // Legacy append reservations cannot distinguish a failed write from a reinserted row.
        if (request.kind === 'check-undo' && request.patch.append) await receipts.finish(request);
        await applyAssignment(this.deps.host, request, dest, () => this.deps.canUse() && allowed(), settle, receipts.authorize);
        await receipts.finish(request);
      });
    }
    return Promise.reject(new Error(ACCESS_REQUIRED));
  }

  appendJournal(event: JournalEvent): Promise<void> {
    ownerBot: {
      const request = clone(event);
      return this.gated(() => writeJournal(this.deps.host, request));
    }
    return Promise.reject(new Error(ACCESS_REQUIRED));
  }

  submitMemory(path: string, grant: string, edit: MemoryEdit, snapshot: string | null): Promise<StoredProposal> {
    ownerBot: {
      const request = clone(edit);
      return this.gated(async () => {
        const { host } = this.deps;
        const kind = 'update-bot-memory';
        if (!host.allowMemory?.(path, null, grant, false)) throw new Error(ACCESS_REQUIRED);
        const current = await host.read(path);
        if (current !== snapshot || !host.allowMemory?.(path, current, grant, false)) throw new Error(ACCESS_REQUIRED);
        const revision = revisionOf(host, current);
        const result = validateChanges([{ ...request, kind, target: path, grant, id: this.deps.id(), confidence: 'high', reason: '', sources: [] }],
          { taskId: kind, taskVersion: 1, sources: [], createFolders: [], allowedChanges: [kind], targets: [{ path, revision }] }, host);
        const change = result.changes[0];
        if (change?.kind !== kind || checkedMemory(current, change) === null) throw new Error('Stale memory edit');
        this.requireAccess();
        const stored: StoredProposal = { sources: [], usage: null, proposal: { ...result, id: this.deps.id(), source: 'bot',
          createdAt: new Date(this.deps.now()).toISOString(), taskId: kind, taskVersion: 1, revisions: { [path]: revision } } };
        this.runs.proposals.push(stored);
        try { await this.deps.persist('bot'); }
        catch (error) { this.runs.proposals.splice(this.runs.proposals.indexOf(stored), 1); throw error; }
        return clone(stored);
      });
    }
    return Promise.reject(new Error(ACCESS_REQUIRED));
  }

  knowsExternal(key: string): boolean {
    const state = this.runs.external;
    return !!state && (state.archived.includes(key) || state.submissions.some((entry) => entry.key === key));
  }

  /** Stores locally validated changes and their inbox identity together, before any archival or vault writes. */
  importExternal(input: NewExternalSubmission, proposal: StoredProposal['proposal'], sources: StoredProposal['sources'],
    hints?: StoredProposal['hints']): Promise<boolean> {
    if (this.knowsExternal(input.key)) return Promise.resolve(false);
    return this.exclusive(async () => {
      if (this.knowsExternal(input.key) || input.scope !== this.deps.externalScope?.()) return false;
      const stored: StoredProposal = { proposal: clone(proposal), sources: clone(sources), usage: null, ...(hints ? { hints: clone(hints) } : {}) };
      ownerBot: if (proposal.taskId === 'complete-project' || proposal.changes.some(c => c.kind === 'set-property' && c.projectConsent)) return false;
      if (proposal.source !== 'external' || proposal.changes.some(c => c.kind === 'edit-task' || c.kind === 'update-bot-memory') || this.runs.proposals.some(({ proposal: existing }) => existing.id === proposal.id)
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

  /** No pending Bot note text is published into the foreground proposal list. */
  applyPile(input: PileApproval): Promise<ApplyResult> {
    ownerBot: {
      return this.gated(async () => {
        const { proposal } = input.prepared;
        const valid = () => this.deps.canUse() && input.valid() && !proposalExpired(proposal, this.deps.now());
        if (input.retry) {
          const entry = this.changeSet(input.checkpoint);
          if (!valid() || !entry || entry.source !== 'bot' || !this.ownDevice(entry)
            || entry.proposalId !== proposal.id || entry.record.taskId !== proposal.taskId
            || !['distill-cards', 'para-file'].includes(proposal.taskId) || !retryablePile(entry.record)
            || entry.record.changes.length !== input.selected.length
            || entry.record.changes.some(c => !input.selected.includes(c.id)
              || !proposal.changes.some(original => original.id === c.id && original.target === c.target))) {
            throw new Error('Invalid pile retry.');
          }
          const record = entry.record;
          retryFailedItems(record);
          await this.saveRecord(record);
          const summary = await applyChangeSet(record, this.deps.host, valid);
          return { changeSetId: record.id, summary };
        }
        if (!valid() || this.runs.changeSets.some(entry => entry.record.id === input.checkpoint
          || (entry.proposalId === proposal.id && entry.record.changes.some(c => input.selected.includes(c.id))))) {
          throw new Error('This proposal is no longer available.');
        }
        const fixed = reviewedChanges(input, this.deps.host);
        const record = prepareChangeSet(fixed, new Set(input.selected), { id: input.checkpoint,
          now: new Date(this.deps.now()).toISOString(), locale: this.deps.locale() });
        const entry: StoredChangeSet = { source: 'bot', device: this.deps.device(), proposalId: proposal.id,
          record: clone(record), edited: input.edits.map(edit => edit.id) };
        this.runs.changeSets.push(entry);
        try { await this.deps.persist('bot'); }
        catch (error) { this.runs.changeSets.splice(this.runs.changeSets.indexOf(entry), 1); throw error; }
        const summary = await applyChangeSet(record, this.deps.host, valid);
        return { changeSetId: record.id, summary };
      });
    }
    return Promise.reject(new Error(ACCESS_REQUIRED));
  }

  /** Fixes the selection into a change set and executes it (section 7). Needs access. */
  apply(proposalId: string, selected: ReadonlySet<string>): Promise<ApplyResult> {
    const operation = this.gated(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      const stored = this.runs.proposals[index];
      if (!stored) throw new Error('This proposal is no longer available.');
      if (this.expired(stored)) throw new Error('This proposal has expired. Run the task again.');
      if (stored.proposal.taskId === 'update-bot-memory') {
        const change = stored.proposal.changes[0];
        if (change?.kind !== 'update-bot-memory' || !this.deps.host.allowMemory?.(change.target, null, change.grant, false)) {
          throw new Error(ACCESS_REQUIRED);
        }
      }
      // A stale approval card must not override a selection changed in expanded review.
      const checked = this.checkedItems(proposalId);
      if (stored.proposal.source === 'bot' && checked &&
        (checked.size !== selected.size || [...selected].some(id => !checked.has(id)))) {
        throw new Error('This proposal changed elsewhere. Check the items again, then apply.');
      }
      ownerBot: if (stored.proposal.taskId === 'edit-task') {
        if (this.taskDraft === proposalId || [...selected].some(id => !stored.proposal.changes.some(c => c.id === id)))
          throw new Error('This proposal changed elsewhere. Check the items again, then apply.');
        const results = new Set<string>();
        for (const change of stored.proposal.changes) {
          if (change.kind !== 'edit-task' || !selected.has(change.id)) continue;
          const key = JSON.stringify([change.target, change.replacement]);
          if (results.has(key)) throw new Error('Checked tasks would produce identical lines in one note.');
          results.add(key);
        }
      }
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
      ownerBot: if (entry.source === 'bot') entry.logging = this.deps.host.journal?.()?.token;
      // Step 1: the credential and the trimmed proposal are saved together, before any file is touched,
      // so a recovered change set is never left applicable again. A failed save writes nothing.
      const applied = new Set(record.changes.map((change) => change.id));
      const rest = remainingProposal(stored, applied);
      this.runs.changeSets.push(entry);
      if (rest) this.runs.proposals[index] = rest;
      else this.runs.proposals.splice(index, 1);
      try { await this.deps.persist(entry.source); }
      catch (error) {
        this.runs.changeSets.splice(this.runs.changeSets.indexOf(entry), 1);
        if (rest) this.runs.proposals[index] = stored;
        else this.runs.proposals.splice(index, 0, stored);
        throw error;
      }
      // What stays of the proposal starts again from the risk defaults, wherever it is shown.
      this.checked.delete(proposalId);
      const summary = await applyChangeSet(record, this.deps.host);
      await this.settle(proposalId, record);
      return { changeSetId: record.id, summary };
    });
    ownerBot: if (this.runs.proposals.some(p => p.proposal.id === proposalId && p.proposal.source === 'bot')) return operation.then(async result => {
      await this.deliver(result.changeSetId);
      return result;
    });
    return operation;
  }

  private async deliver(id: string) {
    ownerBot: {
      if (!this.runs.pendingLog?.length) return;
      const queue = this.deps.host.journal?.();
      if (!queue) return;
      for (const pending of [...this.runs.pendingLog]) {
        if (pending.device !== this.deps.device() || pending.id !== id) continue;
        const { row } = pending;
        if (row.grant !== queue.token) continue;
        try {
          // Durable IndexedDB ownership before releasing the recovery copy.
          await queue.send(row);
          await this.exclusive(async () => {
            this.runs.pendingLog = this.runs.pendingLog?.filter(p => p !== pending);
            if (!this.runs.pendingLog?.length) delete this.runs.pendingLog;
            await this.deps.persist('bot');
          });
        } catch { /* The same event ID can be replayed after interruption. */ }
      }
    }
  }

  private withReceipt<T>(operation: Promise<T>, changeSetId: string): Promise<T> {
    ownerBot: if (this.runs.changeSets.some(e => e.record.id === changeSetId && e.source === 'bot')) return operation.then(async result => {
      await this.deliver(changeSetId);
      return result;
    });
    return operation;
  }

  /** Reverts a change set. Always allowed, like finishing an operation already in flight (section 12). */
  undo(changeSetId: string): Promise<UndoSummary> {
    const operation = this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      if (!entry) throw new Error('This change set is no longer available.');
      if (!this.ownDevice(entry)) throw new Error('Only the device that applied these changes can undo them.');
      if (!this.undoable(entry)) throw new Error('These changes can no longer be undone.');
      const undo = clone(entry.record);
      ownerBot: if (undo.taskId === 'edit-task' && undo.state !== 'undoing' && this.taskScope && !this.taskScope.visible(undo.changes))
        throw new Error(ACCESS_REQUIRED);
      ownerBot: if (undo.followUp) return undoTomorrow(entry, this.deps.host, this.deps.now,
        () => this.history?.readable !== false && this.taskScope?.visible(undo.changes) !== false);
      ownerBot: if (undo.taskId === 'update-bot-memory') {
        const change = undo.changes[0];
        const grant = this.deps.host.memoryUndoGrant?.();
        if (entry.source !== 'bot' || change?.kind !== 'update-bot-memory' || !grant
          || this.memoryUndoTarget?.() !== change.target) throw new Error('Allow memory in read access before using it.');
        if (newerRule(entry, this.runs.changeSets.slice().reverse())) throw new Error('Undo newer rules first.');
        change.grant = grant;
      }
      ownerBot: if (entry.source === 'bot') entry.logging = this.deps.host.journal?.()?.token;
      // An apply that reached the vault before its result save failed still needs its decision recorded.
      if (this.runs.external?.submissions.some(({ proposalId }) => proposalId === entry.proposalId)) await this.settle(entry.proposalId, entry.record);
      return undoChangeSet(undo, this.deps.host, this.deps.now());
    });
    return this.withReceipt(operation, changeSetId);
  }

  declare memoryUndoTarget?: () => string | undefined;
  declare reviewMemoryRetry?: (entry: StoredChangeSet) => (() => Promise<ApplySummary>) | undefined;

  /** Items a retry would put back in line: writes that failed, not conflicts or changed sources. */
  retryable(entry: StoredChangeSet): boolean {
    ownerBot: if (entry.record.followUp) return false;
    ownerBot: if (entry.record.taskId === 'edit-task' && (!taskWindowOpen(entry.record, this.deps.now())
      || this.taskScope && !this.taskScope.visible(entry.record.changes)
      || entry.record.changes.some(c => c.kind === 'edit-task' && entry.record.items[c.id]?.pause === 'error'
        && c.briefConsent && !this.deps.host.allowBriefPlan?.(c.briefConsent, c.edit)))) return false;
    ownerBot: if (entry.source === 'bot' && ['para-file', 'distill-cards'].includes(entry.record.taskId)) return false;
    return this.ownDevice(entry) && entry.record.state === 'applied'
      && Object.values(entry.record.items).some((item) => item.status === 'paused' && item.pause === 'error');
  }

  /**
   * Retries the items of a started change set that stopped on a write error, from the fixed content.
   * Like recovery it finishes an operation already in flight, so it needs no access (section 12).
   */
  retry(changeSetId: string): Promise<ApplySummary> {
    const operation = this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      if (!entry || !this.ownDevice(entry)) throw new Error('This change set is no longer available.');
      const record = clone(entry.record);
      ownerBot: if (entry.source === 'bot' && ['para-file', 'distill-cards'].includes(record.taskId)) throw new Error(ACCESS_REQUIRED);
      ownerBot: if (record.taskId === 'edit-task' && !this.retryable(entry)) throw new Error('Nothing here can be retried.');
      ownerBot: if (record.taskId === 'update-bot-memory') {
        const change = record.changes[0];
        if (change?.kind !== 'update-bot-memory' || !this.deps.host.memoryReview?.(change.id)?.check()) throw new Error(ACCESS_REQUIRED);
      }
      if (!retryFailedItems(record)) throw new Error('Nothing here can be retried.');
      await this.saveRecord(record);
      const summary = await applyChangeSet(record, this.deps.host);
      await this.settle(entry.proposalId, record);
      return summary;
    });
    return this.withReceipt(operation, changeSetId);
  }

  /**
   * Finishes change sets interrupted while applying or undoing, from their fixed content only:
   * no model call, no access check. Returns the ids that were resumed.
   */
  recover(): Promise<string[]> {
    if (this.history?.readable === false) return Promise.resolve([]);
    const operation = this.exclusive(async () => {
      const resumed: string[] = [];
      for (const entry of [...this.runs.changeSets]) {
        if (!this.ownDevice(entry)) continue;
        const record = clone(entry.record);
        try {
          ownerBot: if (record.followUp) {
            if ((record.state === 'applying' || record.state === 'undoing')
              && !await verifyTomorrow(entry, this.deps.host)) this.deferTask?.(record.id);
            continue;
          }
          ownerBot: if (entry.source === 'bot' && record.state === 'undoing' && this.verifyOnly?.(record.id)) continue;
          ownerBot: if (record.taskId === 'edit-task' && (record.state === 'applying' || record.state === 'undoing')
            && (record.state === 'undoing' || taskWindowOpen(record, this.deps.now())) && record.changes.some(c => c.kind === 'edit-task'
              && this.deps.host.taskReady?.(c) === 'busy')) {
            this.deferTask?.(record.id);
            continue;
          }
          if (record.state === 'applying') {
            // A restarted pile may have lost consent. Recognize completed writes
            // for undo, but never replay an interrupted write without fresh approval.
            let guard: 'verify' | undefined;
            ownerBot: if (entry.source === 'bot') {
              // A manual memory preview is tied to a live file object. A
              // restart can recognize its persisted result, not reapply it.
              const edit = record.changes[0];
              if (this.verifyOnly?.(record.id) || ['para-file', 'distill-cards'].includes(record.taskId)
                || edit?.kind === 'update-bot-memory' && !edit.fact && !projectMove(edit)) guard = 'verify';
            }
            await applyChangeSet(record, this.deps.host, guard);
            resumed.push(record.id);
          }
          if (record.state === 'applied') await this.settle(entry.proposalId, record);
          else if (record.state === 'undoing') { await undoChangeSet(record, this.deps.host, this.deps.now()); resumed.push(record.id); }
        } catch (error) { console.error('Tangrow could not resume an organizing change set', error); }
      }
      return resumed;
    });
    ownerBot: if (this.runs.pendingLog?.length || this.runs.changeSets.some(e => e.source === 'bot')) return operation.then(async resumed => {
      for (const id of new Set(this.runs.pendingLog?.map(p => p.id))) await this.deliver(id);
      return resumed;
    });
    return operation;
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
    try { await this.deps.persist(stored?.proposal.source === 'bot' ? 'bot' : undefined); }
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
      try { await this.deps.persist(stored.proposal.source === 'bot' ? 'bot' : undefined); }
      catch (error) { this.runs.proposals.splice(index, proposalOpen(next) ? 1 : 0, stored); throw error; }
      return clone(followUp);
    });
  }

  /** Discarding proposals keeps usable undo. Explicit device removal also
   * retires local credentials without touching notes or another device. */
  discardBotProposals(options?: { removeLocalHistory: true }): Promise<void> {
    ownerBot: {
      return this.exclusive(async () => {
        const previous = this.runs.proposals;
        const removed = previous.filter(entry => entry.proposal.source === 'bot');
        const history = this.runs.changeSets;
        const kept = history.filter(entry => entry.source !== 'bot' || !this.ownDevice(entry)
          || (!options?.removeLocalHistory && entry.record.state !== 'undone' && (entry.record.state !== 'applied' || this.undoable(entry))));
        const receipts = this.runs.assignmentReceipts;
        const retained = receipts?.filter(r => r.device !== this.deps.device());
        const pending = this.runs.pendingLog;
        const remaining = pending?.filter(p => p.device !== this.deps.device());
        const legacy = this.legacy;
        let recovery = pruneLegacyBotRuns(legacy, this.deps.now(), true);
        if (options?.removeLocalHistory && recovery) {
          const foreign = recovery.changeSets.filter(entry => entry.device !== this.deps.device());
          recovery = foreign.length ? { ...recovery, changeSets: foreign } : undefined;
        }
        if (!options?.removeLocalHistory && !removed.length && kept.length === history.length && remaining?.length === pending?.length && retained?.length === receipts?.length
          && recovery === legacy) return;
        this.legacy = recovery;
        if (retained?.length) this.runs.assignmentReceipts = retained;
        else delete this.runs.assignmentReceipts;
        if (remaining?.length) this.runs.pendingLog = remaining;
        else delete this.runs.pendingLog;
        this.runs.changeSets = kept;
        this.runs.proposals = previous.filter(entry => entry.proposal.source !== 'bot');
        try { await this.deps.persist('bot'); }
        catch (error) {
          this.legacy = legacy;
          if (receipts) this.runs.assignmentReceipts = receipts;
          else delete this.runs.assignmentReceipts;
          if (pending) this.runs.pendingLog = pending;
          else delete this.runs.pendingLog;
          this.runs.proposals = previous;
          this.runs.changeSets = history;
          throw error;
        }
        for (const { proposal } of removed) {
          this.checked.delete(proposal.id);
          for (const change of proposal.changes) this.rejectedEdits.delete(editKey(proposal.id, change.id));
        }
      });
    }
    return Promise.resolve();
  }

  dismiss(proposalId: string): Promise<void> {
    ownerBot: if (this.taskDraft === proposalId) return Promise.reject(new Error('This change cannot be edited.'));
    return this.exclusive(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      if (index < 0) return;
      const [removed] = this.runs.proposals.splice(index, 1);
      const external = this.runs.external;
      const intake = external?.submissions.find((entry) => entry.proposalId === proposalId && !entry.decision);
      if (external && intake) this.runs.external = { ...external, submissions: external.submissions.map((entry) => entry === intake ? { ...entry, decision: 'dismissed' } : entry) };
      try { await this.deps.persist(removed?.proposal.source === 'bot' ? 'bot' : undefined); }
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
    const key = editKey(proposalId, changeId);
    const field = Object.keys(patch).join();
    try {
      this.history?.requireReadable();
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
    // in order. A successful save settles earlier failed edits only in that same store (#148).
    const save = ++this.editSaves;
    const local = this.runs.proposals.some(p => p.proposal.id === proposalId && p.proposal.source === 'bot');
    const store = local ? 'local' : 'shared';
    return this.exclusive(() => this.deps.persist(local ? 'bot' : undefined)).then(() => {
      this.savedEdits[store] = Math.max(this.savedEdits[store], save);
      this.settleUnsaved();
    }, (error: unknown) => {
      // A newer edit turned down on this field stays the reason: the older save failing does not replace it.
      const current = this.rejectedEdits.get(key)?.fields.get(field);
      if (save > this.savedEdits[store] && !(current && current.unsaved === undefined)) this.rejectEdit(key, field, { error, unsaved: save, local });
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
        if (rejected.unsaved !== undefined && rejected.unsaved <= this.savedEdits[rejected.local ? 'local' : 'shared']) { entry.fields.delete(field); cleared = true; }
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
  async staleTargets(proposal: StoredProposal['proposal']): Promise<Set<string>> {
    const stale = await this.changedSources(proposal, proposal.changes.flatMap((change) => change.sources));
    for (const change of proposal.changes) {
      if (stale.has(change.target)) continue;
      const content = await this.deps.host.read(change.target);
      if (change.kind === 'edit-task') {
        ownerBot: if (proposal.source === 'bot') {
          if (content === null || !patchedContent(this.deps.host, content, change)) stale.add(change.id);
          continue;
        }
        if (content === null || !patchedContent(this.deps.host, content, change)) stale.add(change.target);
        continue;
      }
      const current = revisionOf(this.deps.host, content);
      const expected = change.dependsOn || change.kind === 'create-note' ? null : proposal.revisions[change.target] ?? null;
      if (current !== expected) stale.add(change.target);
    }
    return stale;
  }

}
