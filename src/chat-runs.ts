// Organizing runs inside a conversation (docs/AI-WORKSPACE.md 3.6): a run started from the AI panel is a block of
// the conversation it was started in, saved with it. The block keeps the proposal ID and what it takes to show the
// result again (counts, one line per change, a read-only result), never the text of the notes that were sent. The
// proposal's fate (applied, dismissed, undone, expired) is read from the engine's run records whenever they change,
// and the last known fate is kept so the block still reads right once the records are pruned. Obsidian-free.

import { readRunReport, type RunReport } from './engine/run-report';
import { newNoteText, reviewItems, selectionScale } from './engine/review-model';
import type { StoredChangeSet, StoredProposal } from './engine/runs';
import type { Change } from './engine/types';

/** A run block's own progress; what became of its proposal afterwards is `RunOutcome`. */
export type ChatRunState = 'context' | 'generating' | 'waiting' | 'proposal' | 'empty' | 'cancelled' | 'stopped' | 'error';

/** One change of a proposal as the block shows it: its kind, its target and, for a task or property, what it writes. */
export interface RunChangeLine {
  id: string;
  kind: Change['kind'];
  target: string;
  detail?: string;
  reason?: string;
  /** Edited in the review before it was applied: the line shows the edited target and text. */
  edited?: true;
  /**
   * The target as the proposal last named it, for an edited line. Tells a new edit in the review (the proposal names
   * another target: follow it) from a rename in the vault (the proposal still names this one: keep the followed path).
   */
  proposed?: string;
}

/** What the block shows of a run's result, kept after the proposal itself is gone. */
export interface RunResult {
  created: number;
  modified: number;
  changes: RunChangeLine[];
  /** A read-only result (docs/AI-ENGINE.md 8.6). */
  report?: RunReport;
  /** Suggested next steps (a task on a note, and why), kept after the proposal leaves the records. */
  followUps?: Array<{ task: string; path: string; reason?: string }>;
}

/** One change set applied from the proposal, as the run records last showed it. */
export interface RunChangeSet {
  id: string;
  done: number;
  paused: number;
  undone: boolean;
  /** Items undo left alone because they were edited after writing. */
  skipped: number;
  /** Those items, as "kind · note" lines, so they can be handled by hand. */
  skippedItems?: Array<{ kind: Change['kind']; target: string }>;
  /** Notes the set wrote, for "Open result". */
  targets?: string[];
}

/** What became of the proposal, per the run records (docs/AI-WORKSPACE.md 3.6). */
export interface RunOutcome {
  /** The proposal still has changes, follow-ups or a result in the run records. */
  open: boolean;
  expired: boolean;
  /** The proposal left the run records without (more) changes being applied: dismissed here or elsewhere. */
  dismissed: boolean;
  /** Changes were still waiting to be applied when the records last showed the proposal open. */
  pending?: boolean;
  /** When the proposal expires (ms), so one cleaned out of the records later reads as expired, not dismissed. */
  expiresAt?: number;
  sets: RunChangeSet[];
}

export interface ChatRun {
  id: number;
  task: string;
  /** The note, capture or project note it works on; null for the inbox, a period or the Wiki queue. */
  path: string | null;
  /** The object as shown: "Idea", "Book · selection", "Inbox". */
  name: string;
  state: ChatRunState;
  started: number;
  /** Start of the current request; unset while a dialog waits for the user. */
  generating?: number;
  /** Generation time of earlier requests in this run (the Wiki batch makes several). */
  spent?: number;
  ended?: number;
  notes?: number;
  tokens?: number;
  service?: string;
  proposalId?: string;
  error?: string;
  /** The capture `/file text` saved before the run; a retry works on it again instead of saving another. */
  capture?: string;
  /** Started from another run's suggested next step. */
  followUpOf?: string;
  /** It worked on a selected passage; the passage itself is not stored, so after a restart it cannot be retried. */
  passage?: true;
  /** Started from this turn's answer (docs/AI-WORKSPACE.md 4.5); the answer went along as a hint only. */
  fromTurn?: number;
  /** The Wiki materials chosen from the answer's evidence: the run's whole scope, apart from the queue. */
  scope?: string[];
  /** Chosen Wiki materials beyond this run's batch; asking again goes on with them. */
  deferred?: number;
  /** Evidence notes that were not material, and why. */
  excluded?: Array<{ path: string; reason: string }>;
  /** Paths of the notes the run sent, so a later question that repeats its result is locked once one is excluded. */
  sent?: string[];
  result?: RunResult;
  outcome?: RunOutcome;
  /** Not stored: the selected passage it works on. */
  focus?: { focus?: string; section?: string };
  controller: AbortController;
}

export type StoredRun = Omit<ChatRun, 'focus' | 'controller'>;

/** What the run records say about one proposal now. */
export interface RunRecordView {
  open: boolean;
  expired: boolean;
  /** The proposal still has changes to apply (it may stay open for follow-ups alone). */
  pending?: boolean;
  expiresAt?: number;
  sets: RunChangeSet[];
  /** Changes edited in the review while the proposal was open, as they read now. */
  edited?: RunChangeLine[];
}

/** One line for a change: the task text or the property it sets, so two changes to one note can be told apart. */
export function changeDetail(change: Change): string {
  if (change.kind === 'edit-task') return change.replacement;
  if (change.kind === 'add-task') return change.text;
  if (change.kind === 'set-property') return `${change.key}: ${Array.isArray(change.value) ? change.value.join(', ') : typeof change.value === 'object' && change.value !== null ? JSON.stringify(change.value) : String(change.value)}`;
  return '';
}

const MAX_PROPOSED_TEXT = 1200;

/** The text a change would write, for a proposal still open. Never stored with the conversation; long text is cut. */
export function proposedText(change: Change): { text: string; more: boolean } | null {
  const raw = change.kind === 'create-note' ? newNoteText(change) : change.kind === 'append-section' ? change.text : '';
  let text = raw.trim();
  if (change.kind === 'create-note') {
    // The row already shows the note's name.
    const [first = '', ...rest] = text.split(/\r?\n/u);
    if (first === `# ${change.target.slice(change.target.lastIndexOf('/') + 1).replace(/\.md$/iu, '')}`) text = rest.join('\n').trim();
  }
  if (!text) return null;
  const characters = Array.from(text);
  return characters.length > MAX_PROPOSED_TEXT ? { text: characters.slice(0, MAX_PROPOSED_TEXT).join('').trimEnd(), more: true } : { text, more: false };
}

/** The result as the block keeps it: counts and one line per change, or the read-only result. No note bodies. */
export function runResult(stored: StoredProposal): RunResult {
  const items = reviewItems({ proposal: stored.proposal, sources: stored.sources });
  const scale = selectionScale(stored.proposal.changes, new Set(items.map((item) => item.change.id)));
  return {
    created: scale.created, modified: scale.modified,
    changes: items.map(({ change }) => {
      const detail = changeDetail(change);
      return { id: change.id, kind: change.kind, target: change.target, ...(detail ? { detail } : {}), ...(change.reason ? { reason: change.reason } : {}) };
    }),
    ...(stored.report ? { report: structuredClone(stored.report) } : {}),
    ...(stored.followUps?.length ? { followUps: stored.followUps.map((next) => ({ task: next.task, path: next.path, ...(next.reason ? { reason: next.reason } : {}) })) } : {})
  };
}

/** A change set as the block shows it: items written, paused, and whether it was undone (and what undo left). */
export function changeSetSummary(entry: StoredChangeSet): RunChangeSet {
  const items = Object.entries(entry.record.items);
  const changes = new Map(entry.record.changes.map((change) => [change.id, change]));
  const skipped = items.filter(([, item]) => item.undo === 'skipped').flatMap(([id]) => {
    const change = changes.get(id);
    return change ? [{ kind: change.kind, target: change.target }] : [];
  });
  const targets = [...new Set(items.filter(([, item]) => item.status === 'done').flatMap(([id]) => changes.get(id)?.target ?? []))];
  return {
    id: entry.record.id,
    done: items.filter(([, item]) => item.status === 'done').length,
    paused: items.filter(([, item]) => item.status === 'paused').length,
    undone: entry.record.state === 'undone',
    skipped: items.filter(([, item]) => item.undo === 'skipped').length,
    ...(skipped.length ? { skippedItems: skipped } : {}), ...(targets.length ? { targets } : {})
  };
}

/** The lines of the changes the user edited in the review: in the open proposal, and in change sets made from it. */
export function editedLines(stored: StoredProposal | undefined, sets: readonly StoredChangeSet[]): RunChangeLine[] {
  const line = (change: Change): RunChangeLine => {
    const detail = changeDetail(change);
    return { id: change.id, kind: change.kind, target: change.target, ...(detail ? { detail } : {}), edited: true };
  };
  const lines = new Map<string, RunChangeLine>();
  for (const entry of sets) for (const id of entry.edited ?? []) {
    const change = entry.record.changes.find((item) => item.id === id);
    if (change) lines.set(id, line(change));
  }
  for (const id of stored?.edited ?? []) {
    const change = stored?.proposal.changes.find((item) => item.id === id);
    if (change) lines.set(id, line(change));
  }
  return [...lines.values()];
}

/** The block's lines with the review's edits taken in; null when nothing changed. */
export function withEdits(result: RunResult, edited: readonly RunChangeLine[] | undefined): RunResult | null {
  if (!edited?.length) return null;
  let changed = false;
  const changes = result.changes.map((line) => {
    const edit = edited.find((entry) => entry.id === line.id);
    if (!edit) return line;
    // A line already marked keeps the path the conversation followed since (renames, moves), unless the review has
    // given it another target since (a new title, say).
    const reviewed = !line.edited || edit.target !== (line.proposed ?? line.target);
    const next: RunChangeLine = { ...line, target: reviewed ? edit.target : line.target, edited: true, proposed: edit.target };
    if (edit.detail) next.detail = edit.detail; else delete next.detail;
    if (JSON.stringify(next) !== JSON.stringify(line)) changed = true;
    return next;
  });
  return changed ? { ...result, changes } : null;
}

/**
 * A change set as the records give it now, with its links where the conversation followed them: the records keep the
 * paths as written, the conversation follows renames and moves (`Conversation.rename`), and a set's targets never
 * change once written, so each record path maps to the path the conversation tracked for it.
 */
function followedSet(previous: RunChangeSet, next: RunChangeSet): RunChangeSet {
  const followed = { ...next };
  const known = previous.targets;
  if (!known || !next.targets || known.length !== next.targets.length) return followed;
  const where = new Map(next.targets.map((path, index) => [path, known[index]!]));
  followed.targets = [...known];
  if (next.skippedItems) followed.skippedItems = next.skippedItems.map((item) => ({ ...item, target: where.get(item.target) ?? item.target }));
  return followed;
}

/**
 * The proposal's fate from the run records now, merged with what was known before: change sets pruned from the
 * records stay as last seen. A proposal that left the records while no new change set appeared was dismissed.
 */
export function nextOutcome(previous: RunOutcome | undefined, view: RunRecordView, now = Number.NEGATIVE_INFINITY): RunOutcome {
  const sets = (previous?.sets ?? []).map((set) => ({ ...set }));
  let added = false;
  for (const set of view.sets) {
    const index = sets.findIndex((entry) => entry.id === set.id);
    if (index >= 0) sets[index] = followedSet(sets[index]!, set);
    else { sets.push({ ...set }); added = true; }
  }
  const dismissed = view.open ? false
    : previous ? previous.dismissed || (previous.open && previous.pending !== false && !added) : !sets.length;
  // A proposal that expired and was then cleaned out of the records stays expired, not dismissed.
  // A proposal that expired and was then cleaned out of the records (maybe while Obsidian was closed) stays
  // expired, not dismissed.
  const lapsed = !!previous?.open && previous.expiresAt !== undefined && now >= previous.expiresAt;
  const expired = view.open ? view.expired : (!!previous?.expired || lapsed) && !added;
  return {
    open: view.open, expired, dismissed: dismissed && !expired,
    ...(view.open && view.pending !== undefined ? { pending: view.pending } : {}), ...(view.open && view.expiresAt !== undefined ? { expiresAt: view.expiresAt } : {}), sets
  };
}

export function sameOutcome(a: RunOutcome | undefined, b: RunOutcome): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b);
}

export interface RunTextLabels {
  task(task: string): string;
  change(kind: string): string;
  section(id: string): string;
  t(source: string, values?: Record<string, string | number>): string;
}

/**
 * The run as an earlier turn of the conversation, so a question about its result can be asked (docs/AI-WORKSPACE.md
 * 3.6): the task and its object as the question, the result and what became of it as the answer. Only results that
 * the model produced are repeated; note bodies are not.
 */
export function runHistory(run: ChatRun, labels: RunTextLabels): { question: string; answer: string } | null {
  const result = run.result;
  if (run.state !== 'proposal' || !result) return null;
  const lines: string[] = [];
  if (result.report) {
    for (const section of result.report.sections) {
      lines.push(`${labels.section(section.id)}:`);
      for (const item of section.items) lines.push(`- ${item.text}${item.reason ? ` (${item.reason})` : ''}`);
    }
  }
  // Items the user edited in the review are marked as edited (docs/AI-WORKSPACE.md 4.5). What the user typed there
  // stays local: it was never previewed for sending, so only the kind and the mark go out, not the edited text.
  if (result.changes.length) lines.push(labels.t('Proposed changes:'));
  for (const change of result.changes) {
    lines.push(change.edited ? `- ${labels.change(change.kind)} [${labels.t('edited by the user')}]`
      : `- ${labels.change(change.kind)} · ${change.target}${change.detail ? ` · ${change.detail}` : ''}${change.reason ? ` (${change.reason})` : ''}`);
  }
  for (const next of result.followUps ?? []) {
    lines.push(`- ${labels.t('Next: {task} · {name}', { task: labels.task(next.task), name: next.path })}${next.reason ? ` (${next.reason})` : ''}`);
  }
  const outcome = run.outcome;
  if (outcome && !result.report) {
    const done = outcome.sets.filter((set) => !set.undone).reduce((sum, set) => sum + set.done, 0);
    const undone = outcome.sets.filter((set) => set.undone).length;
    const skipped = outcome.sets.filter((set) => set.undone).reduce((sum, set) => sum + set.skipped, 0);
    const paused = outcome.sets.filter((set) => !set.undone).reduce((sum, set) => sum + set.paused, 0);
    const status = [
      ...(done || paused ? [labels.t(paused ? 'Applied {done} · {paused} paused' : 'Applied {done}', { done, paused })] : []),
      ...(undone ? [skipped ? labels.t('Undone, except {count} edited after writing (left as they are).', { count: skipped }) : labels.t('Undone')] : []),
      ...(outcome.dismissed ? [labels.t('Dismissed')] : outcome.expired ? [labels.t('Expired')] : outcome.open && outcome.pending !== false ? [labels.t('Waiting for confirmation')] : [])
    ];
    if (status.length) lines.push(`${labels.t('Status')}: ${status.join(' · ')}`);
  }
  return { question: `/${labels.task(run.task)} · ${run.name}`, answer: lines.join('\n') };
}

// Reading stored runs -------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const optional = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);
const RUN_STATES = new Set<string>(['context', 'generating', 'waiting', 'proposal', 'empty', 'cancelled', 'stopped', 'error']);
const CHANGE_KINDS = new Set<string>(['edit-task', 'create-note', 'append-section', 'add-connection', 'add-task', 'update-managed-block', 'set-property', 'mark-processed']);

function readResult(value: unknown): RunResult | null {
  if (!isRecord(value) || !isCount(value.created) || !isCount(value.modified) || !Array.isArray(value.changes)) return null;
  const changes: RunChangeLine[] = [];
  for (const entry of value.changes) {
    if (!isRecord(entry) || !isString(entry.id) || !isString(entry.kind) || !CHANGE_KINDS.has(entry.kind) || !isString(entry.target)
      || !optional(entry.detail, isString) || !optional(entry.reason, isString) || !optional(entry.edited, (edited) => edited === true) || !optional(entry.proposed, isString)) return null;
    changes.push(entry as unknown as RunChangeLine);
  }
  const report = value.report === undefined ? undefined : readRunReport(value.report);
  if (report === null) return null;
  const followUps: NonNullable<RunResult['followUps']> = [];
  if (value.followUps !== undefined) {
    if (!Array.isArray(value.followUps)) return null;
    for (const next of value.followUps) {
      if (!isRecord(next) || !isString(next.task) || !isString(next.path) || !optional(next.reason, isString)) return null;
      followUps.push({ task: next.task, path: next.path, ...(isString(next.reason) ? { reason: next.reason } : {}) });
    }
  }
  return { created: value.created, modified: value.modified, changes, ...(report ? { report } : {}), ...(followUps.length ? { followUps } : {}) };
}

function readOutcome(value: unknown): RunOutcome | null {
  if (!isRecord(value) || typeof value.open !== 'boolean' || typeof value.expired !== 'boolean' || typeof value.dismissed !== 'boolean' || !Array.isArray(value.sets)) return null;
  const sets: RunChangeSet[] = [];
  for (const set of value.sets) {
    if (!isRecord(set) || !isString(set.id) || !isCount(set.done) || !isCount(set.paused) || typeof set.undone !== 'boolean' || !isCount(set.skipped)) return null;
    const skippedItems = Array.isArray(set.skippedItems) ? set.skippedItems.filter((item): item is { kind: Change['kind']; target: string } =>
      isRecord(item) && isString(item.kind) && CHANGE_KINDS.has(item.kind) && isString(item.target)) : [];
    const targets = Array.isArray(set.targets) ? set.targets.filter(isString) : [];
    sets.push({ id: set.id, done: set.done, paused: set.paused, undone: set.undone, skipped: set.skipped,
      ...(skippedItems.length ? { skippedItems } : {}), ...(targets.length ? { targets } : {}) });
  }
  if (value.pending !== undefined && typeof value.pending !== 'boolean') return null;
  if (value.expiresAt !== undefined && !isCount(value.expiresAt)) return null;
  return {
    open: value.open, expired: value.expired, dismissed: value.dismissed, ...(typeof value.pending === 'boolean' ? { pending: value.pending } : {}),
    ...(isCount(value.expiresAt) ? { expiresAt: value.expiresAt } : {}), sets
  };
}

/**
 * A stored run as this version reads it, or null when it is not one. A run still going when Obsidian closed reads
 * back as stopped, or as cancelled if its request had not gone out.
 */
export function readStoredRun(value: unknown): StoredRun | null {
  if (!isRecord(value) || !Number.isInteger(value.id) || !isString(value.task) || !(value.path === null || isString(value.path)) || !isString(value.name)) return null;
  if (!isString(value.state) || !RUN_STATES.has(value.state) || !isCount(value.started)) return null;
  for (const key of ['generating', 'spent', 'ended', 'notes', 'tokens', 'deferred'] as const) if (!optional(value[key], isCount)) return null;
  for (const key of ['service', 'proposalId', 'error', 'capture', 'followUpOf'] as const) if (!optional(value[key], isString)) return null;
  if (!optional(value.fromTurn, (turn) => Number.isInteger(turn)) || !optional(value.scope, (scope) => Array.isArray(scope) && scope.every(isString))) return null;
  if (!optional(value.excluded, (excluded) => Array.isArray(excluded) && excluded.every((entry) => isRecord(entry) && isString(entry.path) && isString(entry.reason)))) return null;
  if (!optional(value.sent, (sent) => Array.isArray(sent) && sent.every(isString)) || !optional(value.passage, (passage) => passage === true)) return null;
  const result = value.result === undefined ? undefined : readResult(value.result);
  const outcome = value.outcome === undefined ? undefined : readOutcome(value.outcome);
  if (result === null || outcome === null) return null;
  const run = { ...(value as unknown as StoredRun) };
  delete run.result;
  delete run.outcome;
  if (run.state === 'context' || run.state === 'generating' || run.state === 'waiting') {
    run.state = run.generating === undefined && run.spent === undefined ? 'cancelled' : 'stopped';
    run.ended ??= run.generating ?? run.started;
  }
  return { ...run, ...(result ? { result } : {}), ...(outcome ? { outcome } : {}) };
}

/** A run as stored: no passage text, no selection, no controller. */
export function storedRun(run: ChatRun): StoredRun {
  const { focus: _focus, controller: _controller, ...rest } = run;
  return JSON.parse(JSON.stringify(rest)) as StoredRun;
}
