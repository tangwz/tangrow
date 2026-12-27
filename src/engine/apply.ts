// Change set execution, recovery and undo (docs/AI-ENGINE.md section 7).
// Every write is registered in the change set record before it touches a file, so an interrupted run
// resumes from fixed content without calling the model again.

import { appendLine, appendToSection, changeMarker, connectionLine, markedFragment } from './markdown-edit';
import { formatManagedBlock, managedContentRevision, readManagedBlock, validManagedContent } from './managed-block';
import { CONNECTION_HEADINGS } from '../knowledge-index';
import { carriedIndex, onlyRenamedLinksDiffer, renamedInsertion } from './renamed-links';
import { revisionOf, revisionOfParts } from './revision';
import { replaceTaskLine, taskWrite } from './task-changes';
import { memoryProof, memoryResult, sectionRevision } from './memory-changes';
import { MEMORY_TASK } from '../memory-format';
import { changeExpiry, UNDO_WINDOW_MS } from './expiry';
import { closeSelection } from './risk';
import { isSafeId } from './validate';
import type { Change, ChangeKind, ChangeSetRecord, EngineHost, IndexedLinks, ItemState, PauseReason, Proposal } from './types';

export const MAX_CREATED_PER_APPLY = 8;
export { UNDO_WINDOW_MS };
const CONNECTION_ALIASES = [...CONNECTION_HEADINGS];

const ORDER: Record<ChangeKind, number> = {
  'create-note': 0, 'append-section': 1, 'add-connection': 1, 'add-task': 1, 'edit-task': 1,
  'update-bot-memory': 1, 'update-managed-block': 2, 'set-property': 3, 'mark-processed': 4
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
export class TaskEditorBusy extends WriteConflict {}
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

function planWrite(host: EngineHost, record: ChangeSetRecord, change: Change, item: ItemState, current: string | null, fromEditor: boolean, writeAllowed?: () => boolean): WritePlan {
  if (change.kind === 'update-bot-memory') {
    if (record.taskId !== MEMORY_TASK || change.edit.type === 'log' || fromEditor) throw new WriteConflict();
    const next = memoryResult(host, change, current);
    if (next === null || next === current) throw new WriteConflict();
    item.memorySection = sectionRevision(host, change, next);
    const guard = () => !!host.memoryAllowed?.(change, false) && !!writeAllowed?.();
    return { predicted: revisionOf(host, next), run: async () => {
      if (!guard() || !await memoryProof(host, change)
        || !await host.writeMemory?.(change.target, current, next, guard)) throw new WriteConflict();
    } };
  }
  if (change.kind === 'create-note') {
    if (current !== null) throw new WriteConflict();
    const content = host.serialize(change.fields, change.body);
    return { predicted: revisionOf(host, content), run: () => host.create(change.target, content) };
  }
  if (current === null) throw new WriteConflict();
  if (change.kind === 'edit-task') {
    const plan = taskWrite(host, change, current, false, writeAllowed);
    if (!plan) throw new WriteConflict();
    return { predicted: revisionOf(host, plan.next), run: async () => { if (!await plan.write()) throw new WriteConflict(); } };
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
          if (!matchesPrevious(latest, property.key, previous)) throw new WriteConflict();
          latest[property.key] = mergedValue(latest[property.key], property.value, property.merge);
        }, (content) => revisionOf(host, content) === planned);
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
    run: async () => { if (!await host.replace(change.target, current, next)) throw new WriteConflict(); }
  };
}

/** Recognizes a write that already happened, for recovery after an interruption (step 3). */
function alreadyApplied(host: EngineHost, record: ChangeSetRecord, change: Change, current: string | null): boolean {
  if (current === null) return false;
  if (change.kind === 'update-bot-memory') return record.items[change.id]?.predicted === revisionOf(host, current);
  if (change.kind === 'edit-task') return record.items[change.id]?.predicted !== undefined
    && !!host.taskAllowed?.(change, current, false) && !host.taskBusy?.(change, current)
    && replaceTaskLine(current, change, true) !== null;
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
  expired?: true;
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

/** Executes or resumes a change set (steps 2–4). Safe to call again after any interruption. */
export async function applyChangeSet(record: ChangeSetRecord, host: EngineHost, options: { recovering?: boolean; now?: () => number } = {}): Promise<ApplySummary> {
  if (record.state !== 'applying') return summary(record);
  const { recovering, now = Date.now } = options;
  const expiry = changeExpiry(record);
  let expired = false;
  const writeAllowed = () => {
    expired ||= expiry !== Infinity && now() >= expiry;
    return !expired;
  };
  const deferred = new Set<string>();
  for (const change of record.changes) {
    const item = record.items[change.id]!;
    if (item.status === 'done' || item.status === 'paused') continue;
    const pause = async (reason: PauseReason): Promise<void> => {
      item.status = 'paused';
      item.pause = reason;
      await host.saveRecord(record);
    };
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
    if (item.status === 'pending' && !writeAllowed()) { await pause('error'); continue; }
    if (item.status === 'pending' && await sourcesStale()) { await pause('source-changed'); continue; }

    if (recovering && change.kind === 'edit-task' && (deferred.has(change.target) || host.taskIndexPending?.(change))) {
      deferred.add(change.target);
      continue;
    }
    if (change.kind === 'edit-task' && !host.taskAllowed?.(change, null, false)) {
      await pause(host.exists?.(change.target) === false ? 'missing' : 'conflict');
      continue;
    }
    if (change.kind === 'update-bot-memory' && !host.memoryAllowed?.(change, false)) { await pause('conflict'); continue; }
    const { content: current, fromEditor } = (change.kind === 'update-managed-block' || change.kind === 'edit-task' || change.kind === 'update-bot-memory') && host.readForWrite
      ? await host.readForWrite(change.target) : { content: await host.read(change.target), fromEditor: false };
    if (change.kind === 'update-bot-memory' && fromEditor) { await pause('error'); continue; }
    const revision = revisionOf(host, current);
    if (change.kind === 'edit-task') {
      if (current === null) { await pause('missing'); continue; }
      if (fromEditor || host.taskBusy?.(change, current) || host.taskIndexPending?.(change)) {
        if (recovering) deferred.add(change.target);
        else await pause('conflict');
        continue;
      }
    }
    const expected = change.kind === 'edit-task' && item.status === 'pending' && current !== null
      ? revision : record.chain[change.target];
    if (item.status === 'writing') {
      if (change.kind === 'edit-task' ? alreadyApplied(host, record, change, current)
        : item.predicted !== undefined && revision === item.predicted) {
        item.status = 'done';
        item.seq = nextSeq(record);
        item.after = revision ?? undefined;
        record.chain[change.target] = revision;
        await host.saveRecord(record);
        continue;
      }
      if (revision !== expected) {
        if (change.kind !== 'edit-task' && alreadyApplied(host, record, change, current)) {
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

    if (!writeAllowed()) { await pause('error'); continue; }
    let plan: WritePlan;
    try { plan = planWrite(host, record, change, item, current, fromEditor, writeAllowed); }
    catch (error) {
      await pause(error instanceof WriteConflict ? 'conflict' : error instanceof ManagedBlockChanged ? 'managed-block-changed' : 'error');
      continue;
    }
    if (change.kind === 'edit-task') record.chain[change.target] = revision;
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
    if (!writeAllowed()) { await pause('error'); continue; }
    try { await plan.run(); }
    catch (error) {
      // A conflict is raised only when nothing was written. Any other failure may come after the write landed:
      // a write that can be recognized counts as done (an edit since then breaks the chain below, as in recovery),
      // so it keeps its undo information instead of being paused as an error.
      if (recovering && change.kind === 'edit-task' && error instanceof TaskEditorBusy) {
        item.status = 'pending';
        delete item.predicted;
        delete item.before;
        await host.saveRecord(record);
        deferred.add(change.target);
        continue;
      }
      const landed = async () => {
        if (change.kind === 'edit-task' && host.readForWrite) {
          const latest = await host.readForWrite(change.target);
          return !latest.fromEditor && alreadyApplied(host, record, change, latest.content);
        }
        return alreadyApplied(host, record, change, await host.read(change.target));
      };
      if (error instanceof WriteConflict || !await landed()) {
        await pause(error instanceof WriteConflict && !(change.kind === 'update-bot-memory' && error instanceof TaskEditorBusy) ? 'conflict' : 'error');
        continue;
      }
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
    if (change.kind !== 'edit-task' && !matched && !record.broken.includes(change.target)) record.broken.push(change.target);
    await host.saveRecord(record);
  }
  if (!deferred.size) {
    delete record.retrying;
    record.state = 'applied';
    await host.saveRecord(record);
  }
  const result = summary(record);
  if (expired) result.expired = true;
  return result;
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
      retried = true;
    }
  }
  if (retried) record.state = 'applying';
  return retried;
}

export function canUndo(record: ChangeSetRecord, now: number): boolean {
  if (record.state === 'undoing') return true;
  if (record.state !== 'applied') return false;
  return now < changeExpiry(record)
    && record.changes.some((change) => record.items[change.id]?.status === 'done');
}

export interface UndoSummary { undone: string[]; skipped: string[]; pending?: string[] }

/** Reverts what this change set wrote, newest first, only where nothing changed since (step 5). */
export async function undoChangeSet(record: ChangeSetRecord, host: EngineHost, now: number): Promise<UndoSummary> {
  if (!canUndo(record, now)) throw new Error('This change set can no longer be undone.');
  const continuing = record.state === 'undoing';
  if (!continuing) {
    record.state = 'undoing';
    await host.saveRecord(record);
  }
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
  const pending: string[] = [];
  let pendingChanged = false;
  const save = async () => {
    await host.saveRecord(record);
    pendingChanged = false;
  };
  const wait = (id: string, notWritten = false) => {
    const item = record.items[id]!;
    if (!item.undo || notWritten) {
      item.undo = 'pending';
      pendingChanged = true;
    }
    pending.push(id);
  };
  for (const change of [...record.changes].sort((a, b) => finished(b) - finished(a) || position.get(b.id)! - position.get(a.id)!)) {
    const item = record.items[change.id]!;
    if (item.status !== 'done' || item.undo === 'done' || item.undo === 'skipped') continue;
    const skip = async (): Promise<void> => { item.undo = 'skipped'; await save(); };
    if (change.kind === 'edit-task' && host.taskIndexPending?.(change)) {
      wait(change.id);
      continue;
    }
    if (change.kind === 'edit-task' && !host.taskAllowed?.(change, null, true)) { await skip(); continue; }
    if (change.kind === 'update-bot-memory' && !host.memoryAllowed?.(change, true)) { await skip(); continue; }
    const { content: current, fromEditor } = (change.kind === 'edit-task' || change.kind === 'update-bot-memory') && host.readForWrite
      ? await host.readForWrite(change.target) : { content: await host.read(change.target), fromEditor: false };
    if (change.kind === 'update-bot-memory' && fromEditor) { wait(change.id); continue; }
    if (change.kind === 'edit-task' && (fromEditor || host.taskIndexPending?.(change) || current !== null && host.taskBusy?.(change, current))) {
      wait(change.id);
      continue;
    }
    const finish = async (): Promise<void> => { item.undo = 'done'; await save(); };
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
      const { edit } = change;
      const source = revisionOf(host, current);
      if (resuming && source === (item.undoExpected ?? item.before)) { await finish(); continue; }
      if (resuming && item.undoSource !== undefined && item.undoSource !== source) { await skip(); continue; }
      const restoresDeletion = edit.type === 'manual' && edit.row.after === null
        || edit.type === 'learn' && edit.rows.some(row => row.after === null);
      if (restoresDeletion && (item.memorySection
        ? sectionRevision(host, change, current) !== item.memorySection : source !== item.after)) { await skip(); continue; }
      const next = memoryResult(host, change, current, true);
      if (next === null) { await skip(); continue; }
      item.undoExpected = revisionOf(host, next)!;
      item.undoSource = source!;
      run = async () => {
        if (!await host.writeMemory?.(change.target, current, next, () => !!host.memoryAllowed?.(change, true))) throw new WriteConflict();
        return next;
      };
    } else if (change.kind === 'edit-task') {
      if (resuming && replaceTaskLine(current, change) !== null) { await finish(); continue; }
      const plan = taskWrite(host, change, current, true);
      if (!plan) { await skip(); continue; }
      run = async () => { if (!await plan.write()) throw new WriteConflict(); return plan.next; };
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
          });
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
    await save();
    // The index the checks still to come in this note go by, taken before the write Obsidian has yet to catch up with.
    const index = record.renamedFrom && links.indexedLinks && change.kind !== 'create-note' ? links.indexedLinks(change.target) : undefined;
    let written: string | null;
    try { written = await run(); }
    catch (error) {
      if ((change.kind === 'edit-task' || change.kind === 'update-bot-memory') && error instanceof TaskEditorBusy) {
        wait(change.id, true);
        continue;
      }
      if ((change.kind === 'edit-task' || change.kind === 'update-bot-memory') && !(error instanceof WriteConflict)) throw error;
      await skip();
      continue;
    }
    if (index !== undefined) {
      const after = written ?? await host.read(change.target);
      carried.set(change.target, after === null ? null : carriedIndex(host, index, current, after));
    }
    item.undo = 'done';
    await save();
  }
  const state = pending.length ? continuing ? 'undoing' : 'applied' : 'undone';
  if (state !== record.state || pendingChanged || record.undoLinks) {
    record.state = state;
    delete record.undoLinks;
    await save();
  }
  const result: UndoSummary = { undone: [], skipped: [] };
  if (pending.length) result.pending = pending;
  for (const change of record.changes) {
    const undo = record.items[change.id]?.undo;
    if (undo === 'done') result.undone.push(change.id);
    else if (undo === 'skipped') result.skipped.push(change.id);
  }
  return result;
}
