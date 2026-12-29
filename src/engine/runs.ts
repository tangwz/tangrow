// Engine run records (docs/AI-ENGINE.md sections 4, 6 and 7): pending proposals and change set credentials,
// kept in plugin data under their own version. Malformed entries never enter the active history.

import { OWNER_BUILD } from '../build-flags';
import { receipt, type AssignmentReceipt } from './assignment-history';
import { UNDO_WINDOW_MS } from './apply';
import { readChangeSetRecord } from './record';
import { isSafeId, readChange } from './validate';
import { readRunReport, type RunReport } from './run-report';
import { readWikiState, type WikiState } from './wiki-state';
import type { ProviderUsage } from './providers/types';
import { FOLLOW_UP_TASKS, type ChangeHint, type FollowUp } from './registry';
import type { ChangeSetRecord, ContextSource, DropReason, DroppedChange, PauseReason, Proposal } from './types';
import { readLegacyUsage, readProposalUsage, readUsageLedger, type LegacyUsage, type UsageRecord } from './usage';

export const ENGINE_RUNS_VERSION = 1;
/** Proposals older than this are expired as a whole and can only be regenerated (section 6, item 6). */
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Expired proposals stay visible for a while so the user sees what lapsed, then are cleaned up. */
export const PROPOSAL_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CHANGE_SETS = 50;
export const MAX_BOT_CHANGE_SETS = 200;

export interface StoredProposal {
  proposal: Proposal;
  /** Local grouping hint only. It never grants access or approval. */
  briefPlanId?: string;
  /** Notes that were sent, with the instruction-like text flag (section 9.4). */
  sources: ContextSource[];
  usage: ProviderUsage | null;
  /** Today's Journal at run time; appends there are low risk. */
  todayJournal?: string;
  /** Review hints per change id (e.g. possible duplicates); display only. */
  hints?: Record<string, ChangeHint>;
  /** Other tasks the run suggests starting (e.g. distill a capture); the proposal stays while any are left. */
  followUps?: FollowUp[];
  /** Read-only result (docs/AI-ENGINE.md 8.6): shown and copied, never applied; the record stays until dismissed. */
  report?: RunReport;
  /** Changes the user edited in the review (docs/AI-WORKSPACE.md 4.5: marked as such where the run is shown). */
  edited?: string[];
}

export interface StoredChangeSet {
  logging?: string;
  source?: 'bot';
  /** Device that applied it: only that device resumes or undoes it (section 7, step 5). */
  device: string;
  proposalId: string;
  // Older snapshots may still contain the discarded timestamp before decoding.
  record: ChangeSetRecord & { followUp?: { expected: string; created?: number } };
  /** Changes of this set the user edited in the review before applying. */
  edited?: string[];
}

export interface ExternalBatch {
  changeSetId: string;
  applied: string[];
  paused: Array<{ id: string; reason: PauseReason }>;
}

const EXTERNAL_DECISIONS = ['applied', 'dismissed', 'expired', 'rejected'] as const;
type ExternalDecision = (typeof EXTERNAL_DECISIONS)[number];

export interface ExternalSubmission {
  key: string;
  submissionId: string | null;
  path: string;
  digest: string;
  proposalId: string;
  createdAt: string;
  scope?: string;
  decision?: ExternalDecision;
  batches: ExternalBatch[];
  dropped: DroppedChange[];
}

interface ExternalState {
  submissions: ExternalSubmission[];
  /** Keep only the identifier after archiving, so a restored file or copied submission cannot run twice. */
  archived: string[];
}

export interface EngineRuns {
  assignmentReceipts?: AssignmentReceipt[];
  /** Durable handoff to local IndexedDB. No task text or undo credentials. */
  pendingLog?: { device: string; id: string; row: import('./journal').JournalEvent }[];
  version: typeof ENGINE_RUNS_VERSION;
  proposals: StoredProposal[];
  changeSets: StoredChangeSet[];
  /** Monthly aggregate from earlier installs, with no per-run dimensions to recover. */
  usage: LegacyUsage | null;
  usageLedger: UsageRecord[];
  wiki?: WikiState;
  external?: ExternalState;
}

const DROP_REASONS: readonly DropReason[] = [
  'malformed', 'kind-not-allowed', 'property-not-allowed', 'target-outside-context', 'create-outside-folder',
  'create-exists', 'duplicate-target', 'source-outside-context', 'link-outside-context', 'duplicate-id', 'multiple-captures'
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export type StoredRuns = Omit<EngineRuns, 'proposals' | 'changeSets'> & {
  proposals: unknown[];
  changeSets: unknown[];
  legacyBotRecoveryOnly?: true;
};

function readDropped(value: unknown): DroppedChange[] | null {
  if (!Array.isArray(value)) return null;
  const result: DroppedChange[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.kind !== 'string' || !DROP_REASONS.includes(entry.reason as DropReason)) return null;
    result.push({ id: entry.id, kind: entry.kind, reason: entry.reason as DropReason });
  }
  return result;
}

const SAFE_EXTERNAL_ID = /^[\w-]{1,64}$/u;
const EXTERNAL_DIGEST = /^r:[a-f\d]{64}$/u;
const PAUSE_REASONS: readonly PauseReason[] = ['conflict', 'source-changed', 'dependency', 'missing', 'chain-broken', 'unsupported', 'error'];

function externalDigestShape(value: unknown): value is string {
  return typeof value === 'string' && EXTERNAL_DIGEST.test(value);
}

function readExternalState(value: unknown): ExternalState | undefined {
  if (!isRecord(value) || !Array.isArray(value.archived) || !Array.isArray(value.submissions)) return undefined;
  const archived = [...new Set(value.archived.filter(externalDigestShape))];
  const known = new Set(archived);
  const submissions: ExternalSubmission[] = [];
  for (const entry of value.submissions) {
    if (!isRecord(entry) || !externalDigestShape(entry.key) || !externalDigestShape(entry.digest) || known.has(entry.key)
      || !(entry.submissionId === null || typeof entry.submissionId === 'string' && SAFE_EXTERNAL_ID.test(entry.submissionId))
      || typeof entry.proposalId !== 'string' || !SAFE_EXTERNAL_ID.test(entry.proposalId)
      || typeof entry.path !== 'string' || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))) continue;
    const dropped = readDropped(entry.dropped);
    if (!dropped || !Array.isArray(entry.batches)) continue;
    const batches: ExternalBatch[] = entry.batches.flatMap((batch) => {
      if (!isRecord(batch) || typeof batch.changeSetId !== 'string' || !Array.isArray(batch.applied) || !Array.isArray(batch.paused)) return [];
      const paused = batch.paused.flatMap((item) => isRecord(item) && typeof item.id === 'string' && PAUSE_REASONS.includes(item.reason as PauseReason)
        ? [{ id: item.id, reason: item.reason as PauseReason }] : []);
      return [{ changeSetId: batch.changeSetId, applied: batch.applied.filter((id): id is string => typeof id === 'string'), paused }];
    });
    const decision = EXTERNAL_DECISIONS.find((status) => status === entry.decision);
    // A corrupted decision never turns into permission to archive a submission.
    if (entry.decision !== undefined && !decision) continue;
    known.add(entry.key);
    submissions.push({ key: entry.key, digest: entry.digest, submissionId: entry.submissionId, proposalId: entry.proposalId,
      path: entry.path, createdAt: entry.createdAt, ...(typeof entry.scope === 'string' ? { scope: entry.scope } : {}),
      ...(decision ? { decision } : {}), batches, dropped });
  }
  return submissions.length || archived.length ? { submissions, archived } : undefined;
}

export function emptyRuns(): EngineRuns {
  return { version: ENGINE_RUNS_VERSION, proposals: [], changeSets: [], usage: null, usageLedger: [] };
}

export function readProposal(value: unknown): Proposal | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.taskId !== 'string' || typeof value.taskVersion !== 'number') return null;
  if (typeof value.createdAt !== 'string' || Number.isNaN(Date.parse(value.createdAt))) return null;
  if (!Array.isArray(value.changes) || !isRecord(value.revisions) || !Array.isArray(value.dropped)) return null;
  const changes = value.changes.map(readChange);
  if (changes.some(change => !change)) return null;
  ownerBot: {
    const project = changes.some(c => c?.kind === 'set-property' && c.projectConsent);
    if (project !== (value.taskId === 'complete-project') || (project && changes.length !== 1)) return null;
  }
  if ((value.taskId === 'update-bot-memory' || changes.some(c => c?.kind === 'update-bot-memory'))
    && (value.source !== 'bot' || value.taskId !== 'update-bot-memory' || changes.length !== 1 || changes[0]?.kind !== 'update-bot-memory')) return null;
  if (changes.some(change => change?.kind === 'edit-task') &&
    (value.source !== 'bot' || value.taskId !== 'edit-task' || changes.some(change => change?.kind !== 'edit-task')
      || new Set(changes.map(change => change!.id)).size !== changes.length)) return null;
  ownerBot: if (value.taskId === 'complete-project' && value.source !== 'bot') return null;
  const revisions: Record<string, string | null> = {};
  for (const [path, revision] of Object.entries(value.revisions)) {
    if (revision !== null && typeof revision !== 'string') return null;
    revisions[path] = revision;
  }
  const dropped = readDropped(value.dropped);
  if (!dropped) return null;
  return {
    id: value.id, taskId: value.taskId, taskVersion: value.taskVersion, createdAt: value.createdAt,
    changes: changes as Proposal['changes'], revisions, dropped, ...(value.source === 'external' || value.source === 'bot' ? { source: value.source } : {})
  };
}

function readSources(value: unknown): ContextSource[] | null {
  if (!Array.isArray(value)) return null;
  const sources: ContextSource[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || (entry.revision !== null && typeof entry.revision !== 'string')) return null;
    sources.push({
      path: entry.path, revision: entry.revision as string | null,
      ...(entry.suspicious === true ? { suspicious: true } : {}),
      ...(typeof entry.role === 'string' ? { role: entry.role } : {}),
      ...(entry.sent === 'full' || entry.sent === 'section' || entry.sent === 'excerpt' ? { sent: entry.sent } : {})
    });
  }
  return sources;
}

function readHints(value: unknown): Record<string, ChangeHint> {
  const hints: Record<string, ChangeHint> = {};
  if (!isRecord(value)) return hints;
  for (const [id, hint] of Object.entries(value)) {
    if (!isRecord(hint)) continue;
    const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry !== '') : [];
    const duplicateOf = list(hint.duplicateOf);
    const needs = list(hint.needs);
    if (duplicateOf.length || needs.length) hints[id] = { ...(duplicateOf.length ? { duplicateOf } : {}), ...(needs.length ? { needs } : {}) };
  }
  return hints;
}

function readFollowUps(value: unknown): FollowUp[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => isRecord(entry) && (FOLLOW_UP_TASKS as readonly unknown[]).includes(entry.task) && typeof entry.path === 'string' && entry.path
    && typeof entry.reason === 'string' ? [{ task: entry.task as FollowUp['task'], path: entry.path, reason: entry.reason }] : []);
}

/** Edited change ids, kept only for changes that exist. */
function readEdited(value: unknown, ids: readonly string[]): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === 'string' && ids.includes(id)))] : [];
}

export function readStoredProposal(value: unknown, legacy: boolean): StoredProposal | null {
  if (!isRecord(value)) return null;
  const proposal = readProposal(value.proposal);
  const sources = readSources(value.sources);
  if (!proposal || !sources) return null;
  const usage = readProposalUsage(value.usage, legacy);
  const hints = readHints(value.hints);
  const followUps = readFollowUps(value.followUps);
  const report = readRunReport(value.report);
  if (!proposal.changes.length && !followUps.length && !report) return null;
  const edited = readEdited(value.edited, proposal.changes.map((change) => change.id));
  const stored: StoredProposal = {
    proposal, sources, usage, ...(typeof value.todayJournal === 'string' ? { todayJournal: value.todayJournal } : {}),
    ...(Object.keys(hints).length ? { hints } : {}), ...(followUps.length ? { followUps } : {}), ...(report ? { report } : {}),
    ...(edited.length ? { edited } : {})
  };
  ownerBot: if (proposal.source === 'bot' && proposal.taskId === 'edit-task' && isSafeId(value.briefPlanId)) {
    stored.briefPlanId = value.briefPlanId;
  }
  return stored;
}

/** Something to confirm or start: changes or follow-up tasks. A read-only result alone is not. */
export function proposalActionable(stored: Pick<StoredProposal, 'proposal' | 'followUps'>): boolean {
  return stored.proposal.changes.length > 0 || (stored.followUps?.length ?? 0) > 0;
}

/** A proposal stays while it has changes to confirm, follow-up tasks to start or a result to read. */
export function proposalOpen(stored: Pick<StoredProposal, 'proposal' | 'followUps' | 'report'>): boolean {
  return proposalActionable(stored) || !!stored.report;
}

export function readStoredChangeSet(value: unknown): StoredChangeSet | null {
  if (!isRecord(value) || typeof value.device !== 'string' || typeof value.proposalId !== 'string') return null;
  const record = readChangeSetRecord(value.record);
  // An invalid date would lose the credential as soon as recovery finishes.
  if (!OWNER_BUILD && record && !Number.isFinite(Date.parse(record.appliedAt))) return null;
  ownerBot: if (record?.taskId === 'complete-project' && value.source !== 'bot') return null;
  if (value.source !== 'bot' && record?.changes.some(c => c.kind === 'edit-task' || c.kind === 'update-bot-memory')) return null;
  const edited = readEdited(value.edited, record?.changes.map((change) => change.id) ?? []);
  return record ? { device: value.device, proposalId: value.proposalId, record,
    ...(value.source === 'bot' && typeof value.logging === 'string' ? { logging: value.logging } : {}),
    ...(value.source === 'bot' ? { source: value.source } : {}), ...(edited.length ? { edited } : {}) } : null;
}

/** Reads stored runs; a record that cannot be read whole is dropped, never half-used for writes. */
export function readEngineRuns(value: unknown, now: number): EngineRuns {
  const runs = emptyRuns();
  if (!isRecord(value) || value.version !== ENGINE_RUNS_VERSION) return runs;
  const legacy = !Object.hasOwn(value, 'usageLedger');
  if (Array.isArray(value.proposals)) {
    for (const entry of value.proposals) {
      const stored = readStoredProposal(entry, legacy);
      if (stored && !runs.proposals.some((item) => item.proposal.id === stored.proposal.id)) runs.proposals.push(stored);
    }
  }
  if (Array.isArray(value.changeSets)) {
    for (const entry of value.changeSets) {
      const stored = readStoredChangeSet(entry);
      if (stored && !runs.changeSets.some((item) => item.record.id === stored.record.id)) runs.changeSets.push(stored);
    }
  }
  ownerBot: if (Array.isArray(value.assignmentReceipts)) {
    runs.assignmentReceipts = value.assignmentReceipts.filter(receipt);
  }
  ownerBot: if (Array.isArray(value.pendingLog)) {
    runs.pendingLog = value.pendingLog.filter(p => isRecord(p) && typeof p.device === 'string' && typeof p.id === 'string'
      && isRecord(p.row) && ['grant', 'id', 'path', 'day', 'time', 'event'].every(k => typeof (p.row as Record<string, unknown>)[k] === 'string'));
  }
  runs.usage = readLegacyUsage(value.usage);
  runs.usageLedger = readUsageLedger(value.usageLedger);
  if (isRecord(value.wiki)) runs.wiki = readWikiState(value.wiki);
  const external = readExternalState(value.external);
  if (external) runs.external = external;
  return pruneRuns(runs, now);
}

export function proposalExpired(proposal: Pick<Proposal, 'createdAt'>, now: number): boolean {
  const created = Date.parse(proposal.createdAt);
  return !Number.isFinite(created) || now - created > PROPOSAL_TTL_MS;
}

export function changeSetFinished(record: ChangeSetRecord): boolean {
  return record.state === 'applied' || record.state === 'undone';
}

/**
 * Drops lapsed entries. Change sets still being applied or undone are always kept: they are recovery credentials.
 * Finished ones are kept for the undo window only.
 */
export function pruneRuns(runs: EngineRuns, now: number): EngineRuns {
  const proposals = runs.proposals.filter((entry) => {
    const created = Date.parse(entry.proposal.createdAt);
    return Number.isFinite(created) && now - created <= PROPOSAL_KEEP_MS;
  });
  const awaitingSummary = (entry: StoredChangeSet) => runs.external?.submissions.some((submission) => submission.proposalId === entry.proposalId
    && !submission.batches.some(({ changeSetId }) => changeSetId === entry.record.id));
  const keep = new Set<StoredChangeSet>();
  const remaining = { user: MAX_CHANGE_SETS, bot: MAX_BOT_CHANGE_SETS };
  const bucket = (entry: StoredChangeSet) => entry.source === 'bot' ? 'bot' : 'user';
  for (const entry of runs.changeSets) {
    if (!changeSetFinished(entry.record) || awaitingSummary(entry)) {
      keep.add(entry);
      remaining[bucket(entry)]--;
    }
  }
  ownerBot: if (runs.assignmentReceipts?.length) {
    // Merge by approval time without changing user history or evicting unfinished writes.
    // An interrupted inverse can be the only proof allowing the remaining
    // result note to be removed. Reserve its slot until completion or expiry.
    const live = runs.assignmentReceipts.filter(r => r.at <= now && now - r.at <= UNDO_WINDOW_MS);
    const receipts = live.filter(r => r.reverting && !r.reverted);
    const available = Math.max(0, remaining.bot - receipts.length);
    const groups = [
      ...live.filter(r => !r.reverting || r.reverted).map(r => ({ at: r.at, group: r })),
      ...runs.changeSets.filter(e => !keep.has(e) && e.source === 'bot')
        .map(e => ({ at: Date.parse(e.record.appliedAt), group: e })).filter(e => now - e.at <= UNDO_WINDOW_MS)
    ].sort((a, b) => a.at - b.at);
    for (const { group } of groups.slice(Math.max(0, groups.length - available))) {
      if ('record' in group) keep.add(group);
      else receipts.push(group);
    }
    remaining.bot = 0;
    runs = { ...runs, assignmentReceipts: receipts };
  }
  for (const entry of [...runs.changeSets].reverse()) {
    if (keep.has(entry) || remaining[bucket(entry)] <= 0) continue;
    const applied = Date.parse(entry.record.appliedAt);
    if (Number.isFinite(applied) && now - applied <= UNDO_WINDOW_MS) {
      keep.add(entry);
      remaining[bucket(entry)]--;
    }
  }
  return { ...runs, proposals, changeSets: runs.changeSets.filter((entry) => keep.has(entry)) };
}

/**
 * Once a change set has finished, keep only what undo needs (section 7, step 4): bodies and properties of created
 * notes, replacement wiki text and rendered fragments of written items are dropped.
 */
export function compactRecord(record: ChangeSetRecord): ChangeSetRecord {
  if (!changeSetFinished(record)) return record;
  const changes = record.changes.map((change) => {
    const item = record.items[change.id];
    if (item?.status !== 'done') return change;
    if (change.kind === 'create-note') return { ...change, fields: {}, body: '' };
    if (change.kind === 'update-managed-block' && item.managedRevision) return { ...change, content: '' };
    return change;
  });
  // Items that did not run keep their fixed content, so a retry writes exactly what was confirmed.
  const items = Object.fromEntries(Object.entries(record.items).map(([id, item]) => {
    if (item.status !== 'done') return [id, item];
    const { fragment: _fragment, previousBlock, ...rest } = item;
    return [id, { ...rest, ...(record.state !== 'undone' && previousBlock !== undefined ? { previousBlock } : {}) }];
  }));
  return { ...record, changes, items };
}

/** What stays in a proposal once part of it is fixed into a change set: every change that was not selected. */
export function remainingProposal(stored: StoredProposal, applied: ReadonlySet<string>): StoredProposal | null {
  const left = stored.proposal.changes.filter((change) => !applied.has(change.id));
  const next = { ...stored, proposal: { ...stored.proposal, changes: left } };
  return proposalOpen(next) ? next : null;
}

/**
 * Brings the rest of a proposal up to date with a change set made from it (section 6, item 7: batches).
 * A creation that succeeded satisfies the changes that needed it; one that did not takes them out.
 * Files this change set wrote without outside edits move to their new revision, so the next batch does not
 * conflict with the engine's own writes; files with a broken chain keep the old revision and still pause.
 * Idempotent; returns null when nothing is left.
 */
export function settleProposal(stored: StoredProposal, record: ChangeSetRecord): StoredProposal | null {
  if (record.state !== 'applied') return stored;
  const created = new Map(record.changes.filter((change) => change.kind === 'create-note').map((change) => [change.id, change.target]));
  const createdOk = (id: string): boolean => record.items[id]?.status === 'done' && !record.broken.includes(created.get(id)!);
  const revisions = { ...stored.proposal.revisions };
  for (const [path, revision] of Object.entries(record.chain)) {
    if (revision !== null && !record.broken.includes(path)) revisions[path] = revision;
  }
  // Companions from hints (a receipt needing its task) follow the same rule: one written in this change set is
  // satisfied, one that ran without finishing takes the change out.
  const ran = new Set(record.changes.map((change) => change.id));
  const hints: Record<string, ChangeHint> = {};
  const unmet = new Set<string>();
  for (const [id, hint] of Object.entries(stored.hints ?? {})) {
    const needs = (hint.needs ?? []).filter((need) => !(ran.has(need) && record.items[need]?.status === 'done'));
    if ((hint.needs ?? []).some((need) => ran.has(need) && record.items[need]?.status !== 'done')) unmet.add(id);
    const next: ChangeHint = { ...hint };
    if (needs.length) next.needs = needs; else delete next.needs;
    if (next.duplicateOf?.length || next.needs?.length) hints[id] = next;
  }
  let changes = stored.proposal.changes.flatMap((change) => {
    const requires = change.requires ?? [];
    if (unmet.has(change.id)) return [];
    if (requires.some((id) => created.has(id) && !createdOk(id))) return [];
    const left = requires.filter((id) => !created.has(id));
    const next = { ...change };
    if (next.dependsOn && created.has(next.dependsOn)) delete next.dependsOn;
    if (left.length) next.requires = left; else delete next.requires;
    return [next];
  });
  // Changes that needed a creation which is now gone from the proposal cannot be applied any more.
  for (let changed = true; changed;) {
    const ids = new Set(changes.map((change) => change.id));
    const kept = changes.filter((change) => (change.requires ?? []).every((id) => ids.has(id)));
    changed = kept.length !== changes.length;
    changes = kept;
  }
  // Hint companions still pending must stay in the proposal; otherwise the change cannot run any more.
  for (let changed = true; changed;) {
    const ids = new Set(changes.map((change) => change.id));
    const kept = changes.filter((change) => (hints[change.id]?.needs ?? []).every((id) => ids.has(id)));
    changed = kept.length !== changes.length;
    changes = kept;
  }
  const left = new Set(changes.map((change) => change.id));
  for (const id of Object.keys(hints)) if (!left.has(id)) delete hints[id];
  const { hints: _old, ...rest } = stored;
  const next: StoredProposal = { ...rest, ...(Object.keys(hints).length ? { hints } : {}), proposal: { ...stored.proposal, changes, revisions } };
  return proposalOpen(next) ? next : null;
}
