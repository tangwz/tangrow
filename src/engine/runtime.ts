// Engine runtime inside the plugin: run → proposal → confirm → write → recover → undo.
// Obsidian-free: the plugin passes in the host, persistence and the access check.

import { applyChangeSet, canUndo, prepareChangeSet, retryFailedItems, undoChangeSet, type ApplySummary, type UndoSummary } from './apply';
import { buildProposal, pruneNeeds, scopeNotes, withNeeds, type FollowUp, type ProposalNotes, type TaskSpec } from './registry';
import { leavesBlockOpen } from './markdown-edit';
import { revisionOf } from './revision';
import {
  compactRecord, emptyRuns, proposalExpired, proposalOpen, pruneRuns, readEngineRuns, remainingProposal, settleProposal,
  type EngineRuns, type StoredChangeSet, type StoredProposal
} from './runs';
import type { ModelTier } from './providers/presets';
import type { Provider, ProviderUsage } from './providers/types';
import type { ChangeSetRecord, ContextPlan, EngineHost } from './types';
import { monthlyUsage, readProposalUsage, summarizeUsage, usageAmounts, type UsageProviderId, type UsageRecord, type UsageSummary, type UsageTotals } from './usage';
import type { ValidationHost } from './validate';

export const ACCESS_REQUIRED = 'Activate Tangrow to use this feature.';

export interface EngineRuntimeDeps {
  host: EngineHost & ValidationHost;
  /** Writes plugin data through the shared persistence queue; rejects when nothing was saved. */
  persist(): Promise<void>;
  canUse(): boolean;
  device(): string;
  now(): number;
  id(): string;
  locale(): 'zh-CN' | 'en';
  notify(): void;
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

function clone<T>(value: T): T { return structuredClone(value); }

const UNSAFE_TITLE = /[\\/:*?"<>|#^[\]]/u;

export class EngineRuntime {
  private runs: EngineRuns = emptyRuns();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = 0;
  private running = 0;

  constructor(private readonly deps: EngineRuntimeDeps) {}

  load(value: unknown): void { this.runs = readEngineRuns(value, this.deps.now()); }
  toJSON(): EngineRuns { return clone(pruneRuns(this.runs, this.deps.now())); }

  /** True while a run, apply, undo or recovery is in progress. */
  get working(): boolean { return this.busy > 0 || this.running > 0; }
  /** Goes up with every change the runtime announces, so views can tell whether proposals or runs changed. */
  get revision(): number { return this.changes; }
  private changes = 0;
  private changed(): void { this.changes++; this.deps.notify(); }

  proposals(): StoredProposal[] { return this.runs.proposals.map(clone); }
  proposal(id: string): StoredProposal | undefined {
    const stored = this.runs.proposals.find((entry) => entry.proposal.id === id);
    return stored ? clone(stored) : undefined;
  }
  /** Proposals that can still be applied; expired ones are listed by `proposals()` only. */
  pendingCount(): number { return this.runs.proposals.filter((entry) => !this.expired(entry)).length; }
  expired(entry: StoredProposal): boolean { return proposalExpired(entry.proposal, this.deps.now()); }
  changeSets(): StoredChangeSet[] { return this.runs.changeSets.map(clone).reverse(); }
  changeSet(id: string): StoredChangeSet | undefined {
    const stored = this.runs.changeSets.find((entry) => entry.record.id === id);
    return stored ? clone(stored) : undefined;
  }
  usage(): UsageTotals { return monthlyUsage(this.runs.usageLedger, this.runs.usage, this.deps.now()); }
  usageSummary(): UsageSummary { return summarizeUsage(this.runs.usageLedger, this.runs.usage); }
  ownDevice(entry: StoredChangeSet): boolean { return entry.device === this.deps.device(); }
  undoable(entry: StoredChangeSet): boolean { return this.ownDevice(entry) && canUndo(entry.record, this.deps.now()); }

  /** Resolves once every queued operation (such as a pending edit save) has settled. */
  whenIdle(): Promise<void> { return this.queue.then(() => undefined); }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      this.busy++;
      this.changed();
      try { return await operation(); }
      finally { this.busy--; this.changed(); }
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

  /** Removes local usage history and the usage displayed on existing proposals. */
  clearUsage(): Promise<void> {
    return this.exclusive(async () => {
      const { usage, usageLedger } = this.runs;
      const proposals = this.runs.proposals.map((entry) => ({ entry, usage: entry.usage }));
      this.runs.usage = null;
      this.runs.usageLedger = [];
      for (const { entry } of proposals) entry.usage = null;
      try { await this.deps.persist(); }
      catch (error) {
        this.runs.usage = usage;
        this.runs.usageLedger = usageLedger;
        for (const proposal of proposals) proposal.entry.usage = proposal.usage;
        throw error;
      }
    });
  }

  /** Called by the executor before and after every write. */
  async saveRecord(record: ChangeSetRecord): Promise<void> {
    const entry = this.runs.changeSets.find((item) => item.record.id === record.id);
    if (!entry) throw new Error('Tangrow could not complete this action.');
    entry.record = compactRecord(clone(record));
    await this.deps.persist();
  }

  /**
   * Runs a task and keeps its proposal for review. Needs access; never writes notes. The model request runs
   * outside the queue so a slow reply never holds up an apply, undo or recovery.
   */
  async run(input: RunInput): Promise<StoredProposal | null> {
    this.requireAccess();
    const prompt = input.task.buildPrompt(input.plan, this.deps.locale());
    const provider = input.usageContext?.provider ?? input.provider.id;
    const tier = input.usageContext?.tier ?? null;
    const taskId = input.task.id;
    const record = (at: number, usage: ProviderUsage | null): UsageRecord => ({
      at, provider, tier, taskId, ...usageAmounts(usage)
    });
    // Successful runs save usage with the proposal. A rejected result may still report actual usage,
    // including a response received after logical cancellation by the Obsidian transport.
    let report: { at: number; usage: ProviderUsage | null } | undefined;
    let rejected = false;
    const saveRejectedUsage = (entry: UsageRecord): Promise<void> => this.exclusive(async () => {
      this.runs.usageLedger.push(entry);
      await this.deps.persist();
    }).catch((error: unknown) => { console.error('Tangrow could not save AI usage', error); });
    const onUsage = (usage: ProviderUsage): void => {
      if (report) return;
      report = { at: this.deps.now(), usage: readProposalUsage(usage) };
      if (rejected) void saveRejectedUsage(record(report.at, report.usage));
    };
    this.running++;
    this.changed();
    let result: Awaited<ReturnType<RunInput['provider']['generate']>>;
    try {
      result = await input.provider.generate({
        system: prompt.system, messages: prompt.messages, schema: prompt.schema, maxTokens: prompt.maxTokens,
        signal: input.signal ?? new AbortController().signal, onUsage
      });
    } catch (error) {
      rejected = true;
      if (report) await saveRejectedUsage(record(report.at, report.usage));
      throw error;
    } finally { this.running--; this.changed(); }
    const { at, usage } = report ?? { at: this.deps.now(), usage: readProposalUsage(result.usage) };
    return this.exclusive(async () => {
      const now = this.deps.now();
      // Usage is still recorded if access lapsed during the request or no changes were proposed.
      this.runs.usageLedger.push(record(at, usage));
      const proposal = buildProposal(input.task, result.json, input.plan, this.deps.host, { id: this.deps.id(), now: new Date(now).toISOString() });
      let notes: ProposalNotes = {};
      try { notes = scopeNotes(input.task.annotate?.(result.json, input.plan, proposal.changes) ?? {}, input.plan, proposal.changes); }
      catch { notes = {}; }
      // A change whose companion was rejected (a receipt without its task) goes too.
      proposal.changes = pruneNeeds(proposal.changes, notes.hints);
      const stored: StoredProposal = {
        proposal, sources: clone([...input.plan.sources]), usage,
        ...(input.plan.suspiciousData ? { suspiciousData: true as const } : {}),
        ...(input.todayJournal ? { todayJournal: input.todayJournal } : {}),
        ...(notes.hints ? { hints: notes.hints } : {}), ...(notes.followUps ? { followUps: notes.followUps } : {})
      };
      const open = proposalOpen(stored);
      if (open) this.runs.proposals.push(stored);
      await this.deps.persist();
      return open ? clone(stored) : null;
    });
  }

  /** Fixes the selection into a change set and executes it (section 7). Needs access. */
  apply(proposalId: string, selected: ReadonlySet<string>): Promise<ApplyResult> {
    return this.gated(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      const stored = this.runs.proposals[index];
      if (!stored) throw new Error('This proposal is no longer available.');
      if (this.expired(stored)) throw new Error('This proposal has expired. Run the task again.');
      const now = this.deps.now();
      // Companions from hints become prerequisites in the fixed change set, so selection, execution, retry and
      // recovery all keep a receipt from being written without its task.
      const fixed = { ...clone(stored.proposal), changes: withNeeds(clone(stored.proposal.changes), stored.hints) };
      const record = prepareChangeSet(fixed, selected, { id: this.deps.id(), now: new Date(now).toISOString(), locale: this.deps.locale() });
      // Sources edited since the context was read make their suggestions outdated: those items pause, the rest go ahead.
      // Source revisions travel in the record: the executor pauses items whose source changed, now and on recovery.
      const entry: StoredChangeSet = { device: this.deps.device(), proposalId, record: clone(record) };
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
      const summary = await applyChangeSet(record, this.deps.host);
      await this.settle(proposalId, record);
      return { changeSetId: record.id, summary };
    });
  }

  /** Reverts a change set. Always allowed, like finishing an operation already in flight (section 12). */
  undo(changeSetId: string): Promise<UndoSummary> {
    return this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      if (!entry) throw new Error('This change set is no longer available.');
      if (!this.ownDevice(entry)) throw new Error('Only the device that applied these changes can undo them.');
      if (!canUndo(entry.record, this.deps.now())) throw new Error('These changes can no longer be undone.');
      return undoChangeSet(clone(entry.record), this.deps.host, this.deps.now());
    });
  }

  /** Items a retry would put back in line: writes that failed, not conflicts or changed sources. */
  retryable(entry: StoredChangeSet): boolean {
    return this.ownDevice(entry) && entry.record.state === 'applied'
      && Object.values(entry.record.items).some((item) => item.status === 'paused' && item.pause === 'error');
  }

  /**
   * Retries the items of a started change set that stopped on a write error, from the fixed content.
   * Like recovery it finishes an operation already in flight, so it needs no access (section 12).
   */
  retry(changeSetId: string): Promise<ApplySummary> {
    return this.exclusive(async () => {
      const entry = this.runs.changeSets.find((item) => item.record.id === changeSetId);
      if (!entry || !this.ownDevice(entry)) throw new Error('This change set is no longer available.');
      const record = clone(entry.record);
      if (!retryFailedItems(record)) throw new Error('Nothing here can be retried.');
      await this.saveRecord(record);
      const summary = await applyChangeSet(record, this.deps.host);
      await this.settle(entry.proposalId, record);
      return summary;
    });
  }

  /**
   * Finishes change sets interrupted while applying or undoing, from their fixed content only:
   * no model call, no access check. Returns the ids that were resumed.
   */
  recover(): Promise<string[]> {
    return this.exclusive(async () => {
      const resumed: string[] = [];
      for (const entry of [...this.runs.changeSets]) {
        if (!this.ownDevice(entry)) continue;
        const record = clone(entry.record);
        try {
          if (record.state === 'applying') {
            await applyChangeSet(record, this.deps.host);
            resumed.push(record.id);
          }
          if (record.state === 'applied') await this.settle(entry.proposalId, record);
          else if (record.state === 'undoing') { await undoChangeSet(record, this.deps.host, this.deps.now()); resumed.push(record.id); }
        } catch (error) { console.error('Tangrow could not resume an organizing change set', error); }
      }
      return resumed;
    });
  }

  /** Updates what is left of the proposal after a change set made from it has run. */
  private async settle(proposalId: string, record: ChangeSetRecord): Promise<void> {
    const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
    const stored = this.runs.proposals[index];
    if (!stored) return;
    const next = settleProposal(stored, record);
    if (next && JSON.stringify(next) === JSON.stringify(stored)) return;
    if (next) this.runs.proposals[index] = next;
    else this.runs.proposals.splice(index, 1);
    await this.deps.persist();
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

  dismiss(proposalId: string): Promise<void> {
    return this.exclusive(async () => {
      const index = this.runs.proposals.findIndex((entry) => entry.proposal.id === proposalId);
      if (index < 0) return;
      const [removed] = this.runs.proposals.splice(index, 1);
      try { await this.deps.persist(); }
      catch (error) { this.runs.proposals.splice(index, 0, removed!); throw error; }
    });
  }

  /**
   * Keeps the user's edits to a proposed note or appended text; applying then fixes the edited content.
   * Editing is local data only, so it is allowed without access, like saving a draft. The edit takes effect in
   * memory at once, so a save queued afterwards (including the final one on unload) carries it; a failed save
   * keeps the text rather than discarding what the user typed.
   */
  edit(proposalId: string, changeId: string, patch: ProposalEdit): Promise<void> {
    try {
      const stored = this.runs.proposals.find((entry) => entry.proposal.id === proposalId);
      const change = stored?.proposal.changes.find((item) => item.id === changeId);
      if (!stored || !change) throw new Error('This proposal is no longer available.');
      if (change.kind === 'create-note') {
        const target = patch.title !== undefined ? this.renamedTarget(stored, change.id, change.target, patch.title) : change.target;
        if (patch.body !== undefined) change.body = patch.body;
        change.target = target;
      } else if ((change.kind === 'append-section' || change.kind === 'add-task') && patch.text !== undefined) {
        const text = change.kind === 'add-task' ? patch.text.replace(/\s+/gu, ' ').trim() : patch.text;
        if (!text.trim()) throw new Error('Enter some text first.');
        // Saved proposals are read back with the same check, so an open block would drop the change on reload.
        if (leavesBlockOpen(text)) throw new Error('Close the code block or comment first.');
        change.text = text;
      } else throw new Error('This change cannot be edited.');
    } catch (error) { return Promise.reject(error); }
    this.changed();
    return this.exclusive(() => this.deps.persist());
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
      const current = revisionOf(this.deps.host, await this.deps.host.read(change.target));
      const expected = change.dependsOn || change.kind === 'create-note' ? null : proposal.revisions[change.target] ?? null;
      if (current !== expected) stale.add(change.target);
    }
    return stale;
  }

}
