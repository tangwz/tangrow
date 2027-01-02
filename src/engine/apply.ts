// Change set execution, recovery and undo (docs/AI-ENGINE.md section 7).
// Every write is registered in the change set record before it touches a file, so an interrupted run
// resumes from fixed content without calling the model again.

import { checkedMemory, factInSection, memoryContent, projectMove } from './memory-patch';
import { patchedContent } from './task-patch';
import { appendLine, appendToSection, changeMarker, connectionLine, markedFragment } from './markdown-edit';
import { formatManagedBlock, managedContentRevision, readManagedBlock, validManagedContent } from './managed-block';
import { CONNECTION_HEADINGS } from '../knowledge-index';
import { carriedIndex, onlyRenamedLinksDiffer, renamedInsertion } from './renamed-links';
import { revisionOf, revisionOfParts } from './revision';
import { closeSelection } from './risk';
import { isSafeId } from './validate';
import type { Change, ChangeKind, ChangeSetRecord, EngineHost, IndexedLinks, ItemState, PauseReason, Proposal } from './types';

export const MAX_CREATED_PER_APPLY = 8;
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CONNECTION_ALIASES = [...CONNECTION_HEADINGS];

const ORDER: Record<ChangeKind, number> = {
  'create-note': 0, 'edit-task': 1, 'update-bot-memory': 1, 'append-section': 1, 'add-connection': 1, 'add-task': 1,
  'update-managed-block': 2, 'set-property': 3, 'mark-processed': 4
};

export class ChangeSetError extends Error {
  constructor(readonly code: 'too-many-created' | 'nothing-selected' | 'unknown-revision' | 'invalid-id') {
    super(code);
    this.name = 'ChangeSetError';
  }
}

/** Body markers carry the change set id too, so two change sets never share a marker. */
export function markerId(changeSetId: string, changeId: string): string {
  return `${changeSetId}.${changeId}`;
}

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Fixes the confirmed selection into a change set record (step 1). Nothing is written yet. */
export function prepareChangeSet(
  proposal: Proposal, selected: ReadonlySet<string>, options: { id: string; now: string; locale: 'zh-CN' | 'en' }
): ChangeSetRecord {
  if (!isSafeId(options.id)) throw new ChangeSetError('invalid-id');
  const closed = closeSelection(proposal.changes, selected);
  const changes = proposal.changes.filter((change) => closed.has(change.id))
    .map((change, index) => ({ change: clone(change), index }))
    .sort((left, right) => ORDER[left.change.kind] - ORDER[right.change.kind] || left.index - right.index)
    .map(({ change }) => change);
  if (!changes.length) throw new ChangeSetError('nothing-selected');
  if (changes.filter((change) => change.kind === 'create-note').length > MAX_CREATED_PER_APPLY) throw new ChangeSetError('too-many-created');

  const chain: Record<string, string | null> = {};
  const sources: Record<string, string | null> = {};
  const items: Record<string, ItemState> = {};
  for (const change of changes) {
    if (change.kind === 'create-note') {
      change.fields = { ...change.fields, tangrow_id: change.objectId, tangrow_derivation_id: options.id };
      chain[change.target] = null;
    } else if (!(change.target in chain)) {
      if (!(change.target in proposal.revisions) && !change.dependsOn) throw new ChangeSetError('unknown-revision');
      chain[change.target] = change.dependsOn ? null : proposal.revisions[change.target] ?? null;
    }
    for (const source of change.sources) {
      if (!(source in proposal.revisions)) throw new ChangeSetError('unknown-revision');
      sources[source] = proposal.revisions[source] ?? null;
    }
    const item: ItemState = { status: 'pending' };
    if (change.kind === 'append-section') item.fragment = markedFragment(change.text, markerId(options.id, change.id), true);
    if (change.kind === 'add-connection') item.fragment = markedFragment(connectionLine(change, options.locale), markerId(options.id, change.id));
    if (change.kind === 'add-task') item.fragment = markedFragment(`- [ ] ${change.text}`, markerId(options.id, change.id));
    items[change.id] = item;
  }
  return {
    version: 1, id: options.id, taskId: proposal.taskId, taskVersion: proposal.taskVersion, appliedAt: options.now,
    state: 'applying', changes, items, chain, broken: [], sources
  };
}

interface WritePlan {
  predicted: string | null;
  readbackMatches?(actual: string | null): boolean;
  run(): Promise<void>;
  previous?: ItemState['previous'];
  bare?: true;
  added?: unknown[];
  inserted?: string;
  previousBlock?: string;
}

/** A write found the target changed since its revision check; the host may throw it too. */
export class WriteConflict extends Error {}
class ManagedBlockChanged extends Error {}

function bodyOf(host: EngineHost, content: string): { prefix: string; body: string; fields: Record<string, unknown> | null } {
  const parts = host.split(content);
  const body = content.endsWith(parts.body) ? parts.body : content;
  return { prefix: content.slice(0, content.length - body.length), body, fields: body === parts.body ? parts.fields : null };
}

function wikiBlock(parts: ReturnType<typeof bodyOf>) {
  return parts.fields?.tangrow_kind === 'wiki' ? readManagedBlock(parts.body) : null;
}

function propertyTarget(change: Change): { key: string; value: unknown; merge: boolean } | null {
  if (change.kind === 'set-property') return { key: change.key, value: change.value, merge: change.merge === true };
  if (change.kind === 'mark-processed') return { key: 'tangrow_processed_at', value: change.at, merge: false };
  return null;
}

function matchesPrevious(fields: Record<string, unknown>, key: string, previous: NonNullable<ItemState['previous']>): boolean {
  return 'absent' in previous ? !(key in fields) : same(fields[key], previous.value);
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
}

function mergedValue(existing: unknown, value: unknown, merge: boolean): unknown {
  if (!merge) return clone(value);
  const list = Array.isArray(existing) ? clone(existing) : existing === undefined || existing === null ? [] : [clone(existing)];
  // Same normalization as the undo record (`asList`), so every written entry is one undo can remove.
  for (const entry of asList(value)) if (!list.some((item) => same(item, entry))) list.push(clone(entry));
  return list;
}

// A repeated row is bound to the indexed disk file, including other approved rows in the same note.
function requiresSavedTask(record: ChangeSetRecord, target: string) {
  return record.changes.some(c => c.kind === 'edit-task' && c.target === target && !!c.rowRevision);
}

// A failed save leaves the writing receipt available for recovery.
async function confirmTask(host: EngineHost, path: string, expected: string, verifyOnly: boolean) {
  if (!host.saveTask) return;
  const permitted = () => !!host.allowTaskEdit?.(path, expected);
  if (!await host.saveTask(path, expected, permitted, { verifyOnly }) || !permitted()) throw new WriteConflict();
}

function planWrite(host: EngineHost, record: ChangeSetRecord, change: Change, item: ItemState, current: string | null, fromEditor: boolean, guard?: () => boolean): WritePlan {
  if (change.kind === 'create-note') {
    if (current !== null) throw new WriteConflict();
    const content = host.serialize(change.fields, change.body);
    return { predicted: revisionOf(host, content), run: () => host.create(change.target, content, guard) };
  }
  if (change.kind === 'update-bot-memory') {
    ownerBot: {
      const move = projectMove(change);
      const review = host.memoryReview?.(change.id);
      const allowed = () => !!host.allowMemory?.(change.target, current, change.grant, false)
        && (!review || review.check())
        && (!change.fact || !!host.allowFact?.(change)) && (!move || !!host.allowProjectRename?.(change));
      if (!allowed()) throw new WriteConflict();
      const next = checkedMemory(current, change);
      if (next === null) throw new WriteConflict();
      return { predicted: revisionOf(host, next), run: async () => {
        if (!allowed()) throw new WriteConflict();
        if (change.fact || move) {
          const version = await host.writeFact?.(change.target, current, next, allowed,
            () => !!host.allowMemory?.(change.target, next, change.grant, false)).catch(() => undefined);
          if (!version) throw new WriteConflict();
          if (change.fact) host.factWritten?.(change.fact.id, version);
          else host.projectRenameWritten?.(change, version);
        } else if (current === null) await host.create(change.target, next, Object.assign(allowed, { created: review?.created }));
        else if (!await host.replace(change.target, current, next, allowed)) throw new WriteConflict();
      } };
    }
    throw new WriteConflict();
  }
  if (current === null) throw new WriteConflict();
  if (change.kind === 'edit-task') {
    const next = patchedContent(host, current, change, false, record);
    const allowed = () => !!host.allowTaskEdit?.(change.target, current)
      && (!change.relaySchedule || !!host.allowRelaySchedule?.(change.original))
      && (!change.briefConsent || !!host.allowBriefPlan?.(change.briefConsent, change.edit))
      && (change.edit.kind !== 'link' || host.resolveLink?.(change.edit.path, change.target) === change.edit.path);
    if (next === null || !allowed()) throw new WriteConflict();
    return { predicted: revisionOf(host, next), run: async () => {
      if (change.edit.kind === 'link') {
        const linked = await host.read(change.edit.path);
        if (linked === null || !host.allowTaskEdit?.(change.edit.path, linked)) throw new WriteConflict();
      }
      ownerBot: if (host.taskNow) {
        const valid = () => allowed() && taskWindowOpen(record, host.taskNow!())
          && (!host.taskReady || host.taskReady(change) === 'ready')
          && (change.edit.kind !== 'tag' || !change.edit.present || !host.laterTag || change.edit.tag === host.laterTag().replace(/^#/u, ''));
        const check = Object.assign(valid, { diskOnly: requiresSavedTask(record, change.target) });
        if (!check() || !await host.replace(change.target, current, next, check)) throw new WriteConflict();
        return;
      }
      if (!allowed() || !await host.replace(change.target, current, next, allowed)) throw new WriteConflict();
    } };
  }
  if (change.kind === 'update-managed-block') {
    const parts = bodyOf(host, current);
    const block = wikiBlock(parts);
    if (!block?.intact || !validManagedContent(change.content)) throw new ManagedBlockChanged();
    const replacement = formatManagedBlock(change.content, block.newline);
    const next = `${parts.prefix}${parts.body.slice(0, block.start)}${replacement}${parts.body.slice(block.end)}`;
    return {
      predicted: fromEditor ? null : revisionOf(host, next), previousBlock: block.raw,
      // The editor can normalize line endings. Changes to any other text interrupt the revision chain.
      ...(fromEditor ? { readbackMatches: (actual: string | null) => actual?.replace(/\r\n/gu, '\n') === next.replace(/\r\n/gu, '\n') } : {}),
      run: async () => { if (!await host.replace(change.target, current, next)) throw new WriteConflict(); }
    };
  }
  const property = propertyTarget(change);
  if (property) {
    const { body, fields } = bodyOf(host, current);
    const permitted = (latest: Record<string, unknown> | null) => {
      ownerBot: if (change.kind === 'set-property' && change.projectConsent) {
        return !!host.allowProjectCompletion?.(change.target, change.projectConsent, latest);
      }
      return true;
    };
    if (!permitted(fields)) throw new WriteConflict();
    const next = { ...(fields ?? {}) };
    const previous: ItemState['previous'] = property.key in next ? { value: clone(next[property.key]) } : { absent: true };
    const before = asList(next[property.key]);
    const added = property.merge
      ? asList(property.value).filter((entry, index, all) => !before.some((item) => same(item, entry)) && all.findIndex((other) => same(other, entry)) === index).map(clone)
      : undefined;
    next[property.key] = mergedValue(next[property.key], property.value, property.merge);
    const planned = revisionOf(host, current);
    return {
      predicted: revisionOfParts(next, body, current), previous, ...(fields ? {} : { bare: true as const }), ...(added ? { added } : {}),
      run: async () => {
        // The whole note must still be what was checked (body and other properties too), at the moment of the
        // host's atomic update, like the compare-and-write of body changes.
        const written = await host.processFrontMatter(change.target, (latest) => {
          if (!permitted(latest) || !matchesPrevious(latest, property.key, previous)) throw new WriteConflict();
          latest[property.key] = mergedValue(latest[property.key], property.value, property.merge);
        }, (content) => (!guard || guard()) && revisionOf(host, content) === planned);
        if (!written) throw new WriteConflict();
      }
    };
  }
  const fragment = item.fragment ?? '';
  const { prefix, body } = bodyOf(host, current);
  let edit: { body: string; inserted: string };
  if (change.kind === 'add-task') edit = appendLine(body, fragment);
  else if (change.kind === 'add-connection') edit = appendToSection(body, change.heading, fragment, CONNECTION_ALIASES);
  else if (change.kind === 'append-section') edit = appendToSection(body, change.heading, fragment);
  else throw new Error(`Unsupported change ${record.id}/${change.kind}`);
  const next = `${prefix}${edit.body}`;
  return {
    predicted: revisionOf(host, next), inserted: edit.inserted,
    run: async () => { if (!await host.replace(change.target, current, next, guard)) throw new WriteConflict(); }
  };
}

// read() prefers the editor. A matching draft alone cannot prove a write
// survived an interruption. Verify without saving or replacing any buffer.
async function persistedMemory(host: EngineHost, path: string, predicted: string | undefined) {
  const state = await host.readForWrite?.(path);
  return !!state && !state.fromEditor && revisionOf(host, state.content) === predicted;
}

/** Recognizes a write that already happened, for recovery after an interruption (step 3). */
function alreadyApplied(host: EngineHost, record: ChangeSetRecord, change: Change, current: string | null): boolean {
  if (current === null) return false;
  // After a host error or interruption, a status alone
  // cannot identify the original project when the path has been reused.
  ownerBot: if (change.kind === 'set-property' && change.projectConsent) {
    return record.items[change.id]?.predicted === revisionOf(host, current);
  }
  // A host error can arrive after the write landed. A deletion has no visible marker.
  if (change.kind === 'update-bot-memory') return revisionOf(host, current) === record.items[change.id]?.predicted;
  if (change.kind === 'edit-task') return patchedContent(host, current, change, true, record) !== null;
  if (change.kind === 'create-note') {
    const fields = bodyOf(host, current).fields;
    return fields?.tangrow_derivation_id === record.id && fields.tangrow_id === change.objectId;
  }
  if (change.kind === 'update-managed-block') {
    const block = wikiBlock(bodyOf(host, current));
    return block?.intact === true && block.revision === managedContentRevision(change.content);
  }
  const property = propertyTarget(change);
  if (property) {
    const existing = bodyOf(host, current).fields?.[property.key];
    if (!property.merge) return same(existing, property.value);
    const list = Array.isArray(existing) ? existing : existing === undefined ? [] : [existing];
    return (Array.isArray(property.value) ? property.value : [property.value]).every((entry) => list.some((item) => same(item, entry)));
  }
  return current.includes(changeMarker(markerId(record.id, change.id)));
}

export interface ApplySummary {
  done: string[];
  paused: Array<{ id: string; reason: PauseReason }>;
}

function summary(record: ChangeSetRecord): ApplySummary {
  const result: ApplySummary = { done: [], paused: [] };
  for (const change of record.changes) {
    const item = record.items[change.id]!;
    if (item.status === 'done') result.done.push(change.id);
    else if (item.status === 'paused') result.paused.push({ id: change.id, reason: item.pause ?? 'conflict' });
  }
  return result;
}

function nextSeq(record: ChangeSetRecord): number {
  let max = -1;
  for (const item of Object.values(record.items)) if (item.seq !== undefined && item.seq > max) max = item.seq;
  return max + 1;
}

// A missing target alone cannot distinguish a denied create from a note moved after creation.
function deniedOpen(error: unknown, target: string) {
  if (!error || typeof error !== 'object') return false;
  const { code, syscall, path } = error as NodeJS.ErrnoException;
  if (syscall !== 'open' || typeof path !== 'string' || !code || !['EACCES', 'EPERM', 'EBUSY', 'EROFS'].includes(code)) return false;
  const normalized = path.replaceAll('\\', '/');
  return normalized === target || normalized.endsWith('/' + target);
}

/** Executes or resumes a change set (steps 2–4). Safe to call again after any interruption. */
export async function applyChangeSet(record: ChangeSetRecord, host: EngineHost, guard?: (() => boolean) | 'verify'): Promise<ApplySummary> {
  if (record.state !== 'applying') return summary(record);
  for (const change of record.changes) {
    const item = record.items[change.id]!;
    if (item.status === 'done' || item.status === 'paused') continue;
    const pause = async (reason: PauseReason): Promise<void> => {
      item.status = 'paused';
      item.pause = reason;
      await host.saveRecord(record);
    };
    // Verification must not create a writing checkpoint. After a second
    // interruption it could otherwise claim a matching manual edit for undo.
    if (guard === 'verify' && item.status === 'pending') { await pause('conflict'); continue; }
    // Creations run first and never wait on each other: links between new notes only tie their selection together,
    // so mutually linked cards are both written. Everything else waits for the creations it requires.
    if (change.kind !== 'create-note' && (change.requires ?? []).some((id) => record.items[id]?.status !== 'done')) {
      await pause('dependency');
      continue;
    }
    // A capture is marked processed only after every other change derived from it in this set succeeded.
    if (change.kind === 'mark-processed' && record.changes.some((other) => other !== change && other.kind !== 'mark-processed'
      && other.sources.includes(change.target) && record.items[other.id]?.status !== 'done')) {
      await pause('dependency');
      continue;
    }
    // Task edits revalidate their own exact row even if recovery broke the file chain.
    if (change.kind !== 'edit-task' && record.broken.includes(change.target)) { await pause('chain-broken'); continue; }
    // A source edited since the model read it makes this change stale. A source this change set writes itself
    // (such as a capture marked processed last) is compared with its own registered revision instead.
    const sourcesStale = async (): Promise<boolean> => {
      for (const source of change.sources) {
        if (source === change.target) continue;
        // A source whose chain broke was edited by someone else after this set wrote it: its content is not what the model saw.
        if (record.broken.includes(source)) return true;
        if (!(source in record.chain) && !(source in record.sources)) return true;
        const want = source in record.chain ? record.chain[source] : record.sources[source];
        if (revisionOf(host, await host.read(source)) !== want) return true;
      }
      return false;
    };
    if (item.status === 'pending' && await sourcesStale()) { await pause('source-changed'); continue; }

    const { content: current, fromEditor } = change.kind === 'update-managed-block' && host.readForWrite
      ? await host.readForWrite(change.target) : { content: await host.read(change.target), fromEditor: false };
    const revision = revisionOf(host, current);
    // A task write can resume on a newer file only while the exact approved row remains.
    // Otherwise keep the pre-write revision to distinguish an already applied row from a conflict.
    let expected = record.chain[change.target];
    if (change.kind === 'edit-task') {
      const originalIntact = item.status !== 'writing' || (current !== null && patchedContent(host, current, change, false, record) !== null);
      expected = originalIntact ? revision : item.before;
    }
    if (item.status === 'writing') {
      ownerBot: if (change.kind === 'edit-task' && current !== null) {
        const reversible = patchedContent(host, current, change, true, record) !== null;
        // A normalized YAML revision can match even though the reviewed raw file does not.
        const predicted = revision === item.predicted && requiresSavedTask(record, change.target);
        if (reversible || predicted) await confirmTask(host, change.target, current, true);
        if (predicted && !reversible) { await pause('conflict'); continue; }
      }
      if (item.predicted !== undefined && revision === item.predicted) {
        ownerBot: if (change.kind === 'update-bot-memory' && !await persistedMemory(host, change.target, item.predicted)) {
          await pause('conflict');
          continue;
        }
        item.status = 'done';
        item.seq = nextSeq(record);
        item.after = revision ?? undefined;
        record.chain[change.target] = revision;
        await host.saveRecord(record);
        continue;
      }
      if (revision !== expected) {
        if (alreadyApplied(host, record, change, current)) {
          // Written, then possibly edited, or interrupted before read-back: keep it, stop this file's chain.
          // Undo checks the exact inserted region or value and leaves later user edits alone.
          item.status = 'done';
          item.seq = nextSeq(record);
          item.after = item.predicted;
          record.broken.push(change.target);
          await host.saveRecord(record);
        } else await pause(current === null && expected !== null ? 'missing' : 'conflict');
        continue;
      }
      // Interrupted before the write happened: check the sources again before running the saved plan.
      if (await sourcesStale()) { await pause('source-changed'); continue; }
    } else if (revision !== expected) {
      await pause(current === null && expected !== null ? 'missing'
        : change.kind === 'update-managed-block' && current !== null && !wikiBlock(bodyOf(host, current))?.intact
          ? 'managed-block-changed' : 'conflict');
      continue;
    }

    ownerBot: if (change.kind === 'edit-task' && host.taskNow && !taskWindowOpen(record, host.taskNow())) {
      await pause('conflict');
      continue;
    }
    if (guard === 'verify') { await pause('conflict'); continue; }
    let plan: WritePlan;
    try { plan = planWrite(host, record, change, item, current, fromEditor, guard); }
    catch (error) {
      await pause(error instanceof WriteConflict ? 'conflict' : error instanceof ManagedBlockChanged ? 'managed-block-changed' : 'error');
      continue;
    }
    item.before = expected;
    item.status = 'writing';
    if (plan.predicted === null) delete item.predicted;
    else item.predicted = plan.predicted;
    if (plan.previous) item.previous = plan.previous;
    if (plan.bare) item.bare = true;
    if (plan.added) item.added = plan.added;
    if (plan.inserted !== undefined) item.inserted = plan.inserted;
    if (plan.previousBlock !== undefined) item.previousBlock = plan.previousBlock;
    if (change.kind === 'update-managed-block') item.managedRevision = managedContentRevision(change.content);
    await host.saveRecord(record);
    if (guard && !guard()) { await pause('conflict'); continue; }
    try { await plan.run(); }
    catch (error) {
      // A conflict is raised only when nothing was written. Any other failure may come after the write landed:
      // a write that can be recognized counts as done (an edit since then breaks the chain below, as in recovery),
      // so it keeps its undo information instead of being paused as an error.
      if (error instanceof WriteConflict || !alreadyApplied(host, record, change, await host.read(change.target))) {
        ownerBot: if (guard && deniedOpen(error, change.target)) item.openDenied = true;
        await pause(error instanceof WriteConflict ? 'conflict' : 'error');
        continue;
      }
      ownerBot: if (change.kind === 'update-bot-memory' && !await persistedMemory(host, change.target, item.predicted)) {
        await pause('conflict');
        continue;
      }
    }
    ownerBot: if (change.kind === 'edit-task' && current !== null) {
      const expectedTask = patchedContent(host, current, change, false, record);
      if (expectedTask === null) throw new WriteConflict();
      await confirmTask(host, change.target, expectedTask, requiresSavedTask(record, change.target));
    }
    const actual = await host.read(change.target);
    const after = revisionOf(host, actual);
    item.status = 'done';
    item.seq = nextSeq(record);
    // A predictable write must match exactly; an editor write uses the observed revision after read-back.
    item.after = item.predicted ?? after ?? undefined;
    record.chain[change.target] = after;
    // Anything other than the predicted result means another edit raced this write.
    const matched = plan.readbackMatches ? plan.readbackMatches(actual) : after === item.predicted;
    if (!matched && !record.broken.includes(change.target)) record.broken.push(change.target);
    await host.saveRecord(record);
  }
  record.state = 'applied';
  await host.saveRecord(record);
  return summary(record);
}

/**
 * Puts items that stopped on a write error (and the items waiting on them) back in line, so a transient failure
 * can be retried from the fixed content. Conflicts and stale sources are not retried: they need a new proposal.
 * Returns false when nothing is retryable.
 */
export function retryFailedItems(record: ChangeSetRecord): boolean {
  if (record.state !== 'applying' && record.state !== 'applied') return false;
  let retried = false;
  for (const change of record.changes) {
    const item = record.items[change.id]!;
    if (item.status === 'paused' && (item.pause === 'error' || item.pause === 'dependency')) {
      item.status = 'pending';
      delete item.pause;
      delete item.openDenied;
      retried = true;
    }
  }
  if (retried) record.state = 'applying';
  return retried;
}

export function taskWindowOpen(record: ChangeSetRecord, now: number) {
  const elapsed = now - Date.parse(record.appliedAt);
  return elapsed >= 0 && elapsed <= UNDO_WINDOW_MS;
}

export function canUndo(record: ChangeSetRecord, now: number): boolean {
  ownerBot: if (record.changes.some(change => change.kind === 'update-bot-memory' && projectMove(change))) return false;
  if (record.state === 'undoing') return true;
  if (record.state !== 'applied') return false;
  const applied = Date.parse(record.appliedAt);
  return Number.isFinite(applied) && now - applied <= UNDO_WINDOW_MS
    && record.changes.some((change) => record.items[change.id]?.status === 'done');
}

export interface UndoSummary { undone: string[]; skipped: string[] }

/** Reverts what this change set wrote, newest first, only where nothing changed since (step 5). */
export async function undoChangeSet(record: ChangeSetRecord, host: EngineHost, now: number): Promise<UndoSummary> {
  if (!canUndo(record, now)) throw new Error('This change set can no longer be undone.');
  ownerBot: if (record.taskId === 'edit-task' &&
    record.changes.some(c => c.kind === 'edit-task' && record.items[c.id]?.status === 'done' &&
      !['done', 'skipped'].includes(record.items[c.id]?.undo ?? '') && host.taskReady?.(c) === 'busy')) throw new WriteConflict();
  record.state = 'undoing';
  await host.saveRecord(record);
  // Reverse of the order writes actually finished (a retried item may finish after later ones); records from before
  // the order was kept fall back to the proposal order.
  const position = new Map(record.changes.map((change, index) => [change.id, index]));
  const finished = (change: Change): number => record.items[change.id]?.seq ?? position.get(change.id)!;
  // Where the links of new notes and inserted text lead, looked up before anything is trashed: a link to a note this
  // undo trashes first would lead nowhere when the note holding it is checked. Kept in the record until undo is done,
  // for an undo resumed after an interruption: a link that leads nowhere now because undo trashed the note it led to
  // still leads there; any other is looked up again.
  const resolved = new Map<string, string | null>();
  const saved = record.undoLinks ?? {};
  const trashed = new Set(record.changes.filter((change) => change.kind === 'create-note'
    && (record.items[change.id]?.undo === 'done' || record.items[change.id]?.undo === 'writing')).map((change) => change.target));
  const resolveLink = host.resolveLink?.bind(host);
  const indexedLinks = host.indexedLinks?.bind(host);
  // Obsidian indexes a note again only some time after a write: for a note undo wrote to, its index from just before
  // the first write stands in, carried over each of undo's writes (and still checked against the text).
  const carried = new Map<string, IndexedLinks | null>();
  const links: Pick<EngineHost, 'split' | 'resolveLink' | 'indexedLinks'> = {
    split: (content) => host.split(content),
    ...(indexedLinks ? { indexedLinks: (path: string) => carried.has(path) ? carried.get(path)! : indexedLinks(path) } : {}),
    ...(resolveLink ? {
      resolveLink: (link: string, from: string) => {
        const key = `${from}\n${link}`;
        if (!resolved.has(key)) {
          const leads = resolveLink(link, from);
          const before = saved[key];
          resolved.set(key, leads === null && typeof before === 'string' && trashed.has(before) ? before : leads);
        }
        return resolved.get(key)!;
      }
    } : {})
  };
  for (const change of record.renamedFrom ? record.changes : []) {
    const item = record.items[change.id]!;
    if (item.status !== 'done' || item.undo === 'done' || item.undo === 'skipped') continue;
    const current = await host.read(change.target);
    if (current === null) continue;
    if (change.kind === 'create-note') {
      if (item.after !== undefined && revisionOf(host, current) !== item.after) {
        onlyRenamedLinksDiffer(links, current, change.target, record.renamedFrom!, item.after, record.renameLinkFormats, record.renamedAgain);
      }
    } else if ((change.kind === 'append-section' || change.kind === 'add-connection' || change.kind === 'add-task')
      && item.inserted !== undefined && !current.includes(item.inserted)) {
      renamedInsertion(
        links, current, change.target, record.renamedFrom!, item.inserted, changeMarker(markerId(record.id, change.id)),
        record.renameLinkFormats, record.renamedAgain
      );
    }
  }
  if (resolved.size) {
    record.undoLinks = { ...saved, ...Object.fromEntries(resolved) };
    await host.saveRecord(record);
  }
  for (const change of [...record.changes].sort((a, b) => finished(b) - finished(a) || position.get(b.id)! - position.get(a.id)!)) {
    const item = record.items[change.id]!;
    if (item.status !== 'done' || item.undo === 'done' || item.undo === 'skipped') continue;
    const current = await host.read(change.target);
    const skip = async (): Promise<void> => { item.undo = 'skipped'; await host.saveRecord(record); };
    const finish = async (): Promise<void> => {
      ownerBot: if (change.kind === 'edit-task' && current !== null) await confirmTask(host, change.target, current, true);
      item.undo = 'done';
      await host.saveRecord(record);
    };
    const resuming = item.undo === 'writing';
    const property = propertyTarget(change);
    // Each write gives the note's new text when it knows it.
    let run: () => Promise<string | null>;

    if (change.kind === 'create-note') {
      // A new note is trashed only when the whole file is exactly what this change set left there, or differs only
      // in links Obsidian rewrote after notes of this change set were renamed.
      if (current === null) { if (resuming) await finish(); else await skip(); continue; }
      if (item.after === undefined || (revisionOf(host, current) !== item.after
        && !onlyRenamedLinksDiffer(links, current, change.target, record.renamedFrom ?? {}, item.after, record.renameLinkFormats, record.renamedAgain))) {
        await skip();
        continue;
      }
      run = async () => { if (!await host.trash(change.target, current)) throw new WriteConflict(); return null; };
    } else if (current === null) {
      await skip();
      continue;
    } else if (change.kind === 'update-bot-memory') {
      ownerBot: {
        const from = revisionOf(host, current)!;
        // Keep an interrupted manual undo pending if the buffer disagrees
        // with disk. Neither finishing nor replaying it is safe yet.
        if (resuming && !change.fact && !await persistedMemory(host, change.target, from)) throw new WriteConflict();
        if (resuming) {
          if ((item.undoMemory?.to ?? item.before) === from) {
            if (change.fact && (await host.readForWrite?.(change.target))?.fromEditor) await skip();
            else await finish();
            continue;
          }
          if (item.undoMemory?.from !== from) { await skip(); continue; }
        }
        const changed = change.fact && item.after && item.after !== from && item.after === item.predicted
          && record.chain[change.target] === item.after && !record.broken.includes(change.target)
          ? { content: current, edit: change } : undefined;
        const proof = change.fact ? await host.factUndo?.(change.target, change.fact.id, from, changed) : undefined;
        const allowed = () => !!host.allowMemory?.(change.target, current, change.grant, false)
          && (!change.fact || !!proof?.valid());
        if (!change.fact && !allowed()) throw new WriteConflict('Allow memory in read access before using it.');
        // Even a byte-identical handwritten copy can have a different file version.
        const edit = (!change.fact && change.original === null) || item.after === from ? change
          : changed && proof?.section ? factInSection(change, proof.section, current) : undefined;
        const next = edit && allowed() ? memoryContent(current, edit, true) : null;
        if (next === null) { await skip(); continue; }
        item.undoMemory = { from, to: revisionOf(host, next)! };
        run = async () => {
          if (proof) {
            const version = await host.writeFact?.(change.target, current, next, allowed,
              () => !!host.allowMemory?.(change.target, next, change.grant, false));
            if (!version) throw new WriteConflict();
            await proof.committed(item.undoMemory!.to, version).catch(() => {});
          } else if (!await host.replace(change.target, current, next, allowed)) throw new WriteConflict();
          return next;
        };

      }
    } else if (change.kind === 'edit-task') {
      const next = patchedContent(host, current, change, true, record);
      if (next === null) {
        if (resuming && patchedContent(host, current, change, false, record) !== null) await finish();
        else await skip();
        continue;
      }
      run = async () => {
        ownerBot: if (host.taskNow) {
          // The deadline admits a NEW undo in canUndo. An undo already begun
          // must remain finishable after a crash, even when its week has elapsed.
          const valid = () => !!host.allowTaskEdit?.(change.target, current)
            && (!host.taskReady || host.taskReady(change) === 'ready');
          const check = Object.assign(valid, { diskOnly: requiresSavedTask(record, change.target) });
          if (!check() || !await host.replace(change.target, current, next, check)) throw new WriteConflict();
          return next;
        }
        if (!await host.replace(change.target, current, next, () => true)) throw new WriteConflict();
        return next;
      };
    } else if (change.kind === 'update-managed-block') {
      const parts = bodyOf(host, current);
      const block = wikiBlock(parts);
      const previous = item.previousBlock === undefined ? null : readManagedBlock(item.previousBlock);
      if (!block?.intact || !previous?.intact || previous.raw !== item.previousBlock) { await skip(); continue; }
      if (resuming && block.revision === previous.revision) { await finish(); continue; }
      if (block.revision !== (item.managedRevision ?? managedContentRevision(change.content))) { await skip(); continue; }
      const next = `${parts.prefix}${parts.body.slice(0, block.start)}${previous.raw}${parts.body.slice(block.end)}`;
      run = async () => { if (!await host.replace(change.target, current, next)) throw new WriteConflict(); return next; };
    } else if (property) {
      // Properties are checked by value, so unrelated edits elsewhere in the note do not block undo.
      const previous = item.previous;
      if (!previous) { await skip(); continue; }
      const parts = bodyOf(host, current);
      const fields = parts.fields ?? {};
      // A list merge removes only the entries it added, so entries added later by the user stay.
      // Returns the value to restore (`undefined` deletes the key), or null when undo no longer applies.
      const restored = (latest: unknown): { value: unknown } | null => {
        if (property.merge) {
          const added = item.added ?? [];
          const list = [...asList(latest)];
          for (const entry of added) {
            const at = list.findIndex((existing) => same(existing, entry));
            if (at < 0) return null;
            list.splice(at, 1);
          }
          if ('absent' in previous) return { value: list.length ? list : undefined };
          return { value: same(list, asList(previous.value)) ? clone(previous.value) : list };
        }
        const written = mergedValue('absent' in previous ? undefined : previous.value, property.value, false);
        if (!same(latest, written)) return null;
        return { value: 'absent' in previous ? undefined : clone(previous.value) };
      };
      // A merge that added no entries may still have turned a single value into a list; that is undone only once the value is back.
      const nothingToRestore = (): boolean => {
        const target = restored(fields[property.key]);
        return !!target && (target.value === undefined ? !(property.key in fields) : same(target.value, fields[property.key]));
      };
      const alreadyUndone = property.merge
        ? (item.added?.length
          ? item.added.every((entry) => !asList(fields[property.key]).some((existing) => same(existing, entry)))
          : nothingToRestore())
        : matchesPrevious(fields, property.key, previous);
      if (resuming && alreadyUndone) { await finish(); continue; }
      let unchanged: ((content: string) => boolean) | undefined;
      ownerBot: if (change.kind === 'set-property' && change.projectConsent) {
        unchanged = content => item.after !== undefined && revisionOf(host, content) === item.after;
        if (!unchanged(current)) { await skip(); continue; }
      }
      const target = restored(fields[property.key]);
      if (!target) { await skip(); continue; }
      const remaining = Object.keys(fields).filter((key) => key !== property.key);
      if (item.bare && target.value === undefined && remaining.length === 0) {
        // The note had no properties before: drop the block entirely so the earlier text comes back.
        run = async () => { if (!await host.replace(change.target, current, parts.body)) throw new WriteConflict(); return parts.body; };
      } else {
        // Undo checks only its own property, so edits elsewhere in the note do not block it.
        run = async () => {
          const written = await host.processFrontMatter(change.target, (latest) => {
            const next = restored(latest[property.key]);
            if (!next) throw new WriteConflict();
            if (next.value === undefined) delete latest[property.key];
            else latest[property.key] = next.value;
          }, unchanged);
          if (!written) throw new WriteConflict();
          return null;
        };
      }
    } else {
      // Body insertions are found by their exact marked text, so edits elsewhere in the note do not block undo; or,
      // when they differ only in links Obsidian rewrote after notes were renamed, by that text read back.
      if (item.inserted === undefined) { await skip(); continue; }
      const marker = changeMarker(markerId(record.id, change.id));
      const text = current.includes(item.inserted) ? item.inserted
        : renamedInsertion(links, current, change.target, record.renamedFrom ?? {}, item.inserted, marker, record.renameLinkFormats, record.renamedAgain);
      if (text === null) {
        if (resuming && !current.includes(marker)) await finish();
        else await skip();
        continue;
      }
      const at = current.indexOf(text);
      const next = `${current.slice(0, at)}${current.slice(at + text.length)}`;
      run = async () => { if (!await host.replace(change.target, current, next)) throw new WriteConflict(); return next; };
    }
    item.undo = 'writing';
    await host.saveRecord(record);
    // The index the checks still to come in this note go by, taken before the write Obsidian has yet to catch up with.
    const index = record.renamedFrom && links.indexedLinks && change.kind !== 'create-note' ? links.indexedLinks(change.target) : undefined;
    let written: string | null;
    try { written = await run(); }
    catch {
      ownerBot: if (change.kind === 'update-bot-memory' && !change.fact
        && !host.allowMemory?.(change.target, current, change.grant, false)) {
        // Consent can disappear while the undo intent is being saved.
        throw new WriteConflict('Allow memory in read access before using it.');
      }
      ownerBot: if (change.kind === 'edit-task' && host.taskReady?.(change) === 'busy') throw new WriteConflict();
      await skip(); continue;
    }
    ownerBot: if (change.kind === 'edit-task' && written !== null) await confirmTask(host, change.target, written, requiresSavedTask(record, change.target));
    if (index !== undefined) {
      const after = written ?? await host.read(change.target);
      carried.set(change.target, after === null ? null : carriedIndex(host, index, current, after));
    }
    item.undo = 'done';
    await host.saveRecord(record);
  }
  record.state = 'undone';
  delete record.undoLinks;
  await host.saveRecord(record);
  const result: UndoSummary = { undone: [], skipped: [] };
  for (const change of record.changes) {
    const undo = record.items[change.id]?.undo;
    if (undo === 'done') result.undone.push(change.id);
    else if (undo === 'skipped') result.skipped.push(change.id);
  }
  return result;
}
