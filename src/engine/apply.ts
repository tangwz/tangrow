// Change set execution, recovery and undo (docs/AI-ENGINE.md section 7).
// Every write is registered in the change set record before it touches a file, so an interrupted run
// resumes from fixed content without calling the model again.

import { appendLine, appendToSection, changeMarker, connectionLine, markedFragment, removeInserted } from './markdown-edit';
import { revisionOf, revisionOfParts } from './revision';
import { closeSelection } from './risk';
import type { Change, ChangeKind, ChangeSetRecord, EngineHost, ItemState, PauseReason, Proposal } from './types';

export const MAX_CREATED_PER_APPLY = 8;
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CONNECTION_ALIASES = ['connection', 'connections', '关联', '观点连接'];

const ORDER: Record<ChangeKind, number> = {
  'create-note': 0, 'append-section': 1, 'add-connection': 1, 'add-task': 1,
  'update-managed-block': 2, 'set-property': 3, 'mark-processed': 4
};

export class ChangeSetError extends Error {
  constructor(readonly code: 'too-many-created' | 'nothing-selected' | 'unknown-revision') {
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
  const closed = closeSelection(proposal.changes, selected);
  const changes = proposal.changes.filter((change) => closed.has(change.id))
    .map((change, index) => ({ change: clone(change), index }))
    .sort((left, right) => ORDER[left.change.kind] - ORDER[right.change.kind] || left.index - right.index)
    .map(({ change }) => change);
  if (!changes.length) throw new ChangeSetError('nothing-selected');
  if (changes.filter((change) => change.kind === 'create-note').length > MAX_CREATED_PER_APPLY) throw new ChangeSetError('too-many-created');

  const chain: Record<string, string | null> = {};
  const items: Record<string, ItemState> = {};
  for (const change of changes) {
    if (change.kind === 'create-note') {
      change.fields = { ...change.fields, tangrow_id: change.objectId, tangrow_derivation_id: options.id };
      chain[change.target] = null;
    } else if (!(change.target in chain)) {
      if (!(change.target in proposal.revisions) && !change.dependsOn) throw new ChangeSetError('unknown-revision');
      chain[change.target] = change.dependsOn ? null : proposal.revisions[change.target] ?? null;
    }
    const item: ItemState = { status: 'pending' };
    if (change.kind === 'append-section') item.fragment = markedFragment(change.text, markerId(options.id, change.id));
    if (change.kind === 'add-connection') item.fragment = markedFragment(connectionLine(change, options.locale), markerId(options.id, change.id));
    if (change.kind === 'add-task') item.fragment = markedFragment(`- [ ] ${change.text}`, markerId(options.id, change.id));
    items[change.id] = item;
  }
  return {
    version: 1, id: options.id, taskId: proposal.taskId, taskVersion: proposal.taskVersion, appliedAt: options.now,
    state: 'applying', changes, items, chain, broken: []
  };
}

interface WritePlan {
  predicted: string | null;
  run(): Promise<void>;
  previous?: ItemState['previous'];
  bare?: true;
  inserted?: string;
}

/** A write found the target changed since its revision check; the host may throw it too. */
export class WriteConflict extends Error {}

function bodyOf(host: EngineHost, content: string): { prefix: string; body: string; fields: Record<string, unknown> | null } {
  const parts = host.split(content);
  const body = content.endsWith(parts.body) ? parts.body : content;
  return { prefix: content.slice(0, content.length - body.length), body, fields: body === parts.body ? parts.fields : null };
}

function propertyTarget(change: Change): { key: string; value: unknown; merge: boolean } | null {
  if (change.kind === 'set-property') return { key: change.key, value: change.value, merge: change.merge === true };
  if (change.kind === 'mark-processed') return { key: 'tangrow_processed_at', value: change.at, merge: false };
  return null;
}

function matchesPrevious(fields: Record<string, unknown>, key: string, previous: NonNullable<ItemState['previous']>): boolean {
  return 'absent' in previous ? !(key in fields) : same(fields[key], previous.value);
}

function mergedValue(existing: unknown, value: unknown, merge: boolean): unknown {
  if (!merge) return clone(value);
  const list = Array.isArray(existing) ? clone(existing) : existing === undefined || existing === null ? [] : [clone(existing)];
  for (const entry of Array.isArray(value) ? value : [value]) if (!list.some((item) => same(item, entry))) list.push(clone(entry));
  return list;
}

function planWrite(host: EngineHost, record: ChangeSetRecord, change: Change, item: ItemState, current: string | null): WritePlan {
  if (change.kind === 'create-note') {
    if (current !== null) throw new WriteConflict();
    const content = host.serialize(change.fields, change.body);
    return { predicted: revisionOf(host, content), run: () => host.create(change.target, content) };
  }
  if (current === null) throw new WriteConflict();
  const property = propertyTarget(change);
  if (property) {
    const { body, fields } = bodyOf(host, current);
    const next = { ...(fields ?? {}) };
    const previous: ItemState['previous'] = property.key in next ? { value: clone(next[property.key]) } : { absent: true };
    next[property.key] = mergedValue(next[property.key], property.value, property.merge);
    return {
      predicted: revisionOfParts(next, body, current), previous, ...(fields ? {} : { bare: true as const }),
      run: () => host.processFrontMatter(change.target, (latest) => {
        // Checked inside the host's atomic update: a value changed since the revision check is never overwritten.
        if (!matchesPrevious(latest, property.key, previous)) throw new WriteConflict();
        latest[property.key] = mergedValue(latest[property.key], property.value, property.merge);
      })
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
  if (change.kind === 'create-note') {
    const fields = bodyOf(host, current).fields;
    return fields?.tangrow_derivation_id === record.id && fields.tangrow_id === change.objectId;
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

/** Executes or resumes a change set (steps 2–4). Safe to call again after any interruption. */
export async function applyChangeSet(record: ChangeSetRecord, host: EngineHost): Promise<ApplySummary> {
  if (record.state !== 'applying') return summary(record);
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
    if (record.broken.includes(change.target)) { await pause('chain-broken'); continue; }
    if (change.kind === 'update-managed-block') { await pause('unsupported'); continue; }

    const current = await host.read(change.target);
    const revision = revisionOf(host, current);
    const expected = record.chain[change.target];
    if (item.status === 'writing') {
      if (item.predicted !== undefined && revision === item.predicted) {
        item.status = 'done';
        item.after = revision ?? undefined;
        record.chain[change.target] = revision;
        await host.saveRecord(record);
        continue;
      }
      if (revision !== expected) {
        if (alreadyApplied(host, record, change, current)) {
          // Written, then possibly edited, or interrupted before read-back: keep it, stop this file's chain.
          // Undo only matches the untouched predicted result, so later user edits are never reverted.
          item.status = 'done';
          item.after = item.predicted;
          record.broken.push(change.target);
          await host.saveRecord(record);
        } else await pause(current === null && expected !== null ? 'missing' : 'conflict');
        continue;
      }
    } else if (revision !== expected) {
      await pause(current === null && expected !== null ? 'missing' : 'conflict');
      continue;
    }

    let plan: WritePlan;
    try { plan = planWrite(host, record, change, item, current); }
    catch (error) { await pause(error instanceof WriteConflict ? 'conflict' : 'error'); continue; }
    item.before = expected;
    item.status = 'writing';
    if (plan.predicted !== null) item.predicted = plan.predicted;
    if (plan.previous) item.previous = plan.previous;
    if (plan.bare) item.bare = true;
    if (plan.inserted !== undefined) item.inserted = plan.inserted;
    await host.saveRecord(record);
    try { await plan.run(); }
    catch (error) {
      const latest = await host.read(change.target);
      if (!alreadyApplied(host, record, change, latest) || revisionOf(host, latest) !== item.predicted) {
        await pause(error instanceof WriteConflict ? 'conflict' : 'error');
        continue;
      }
    }
    const after = revisionOf(host, await host.read(change.target));
    item.status = 'done';
    // Undo compares against the predicted result: a raced or normalized write is not "untouched".
    item.after = item.predicted ?? after ?? undefined;
    record.chain[change.target] = after;
    // Anything other than the predicted result means another edit raced this write.
    if (after !== item.predicted && !record.broken.includes(change.target)) record.broken.push(change.target);
    await host.saveRecord(record);
  }
  record.state = 'applied';
  await host.saveRecord(record);
  return summary(record);
}

export function canUndo(record: ChangeSetRecord, now: number): boolean {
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
  record.state = 'undoing';
  await host.saveRecord(record);
  for (const change of [...record.changes].reverse()) {
    const item = record.items[change.id]!;
    if (item.status !== 'done' || item.undo === 'done' || item.undo === 'skipped') continue;
    const current = await host.read(change.target);
    const revision = revisionOf(host, current);
    const skip = async (): Promise<void> => { item.undo = 'skipped'; await host.saveRecord(record); };
    if (item.undo === 'writing' && revision === (item.before ?? null)) {
      item.undo = 'done';
      await host.saveRecord(record);
      continue;
    }
    if (item.after === undefined || revision !== item.after || current === null) { await skip(); continue; }

    let run: () => Promise<void>;
    const property = propertyTarget(change);
    if (change.kind === 'create-note') run = () => host.trash(change.target);
    else if (property) {
      const previous = item.previous;
      if (!previous) { await skip(); continue; }
      const written = mergedValue('absent' in previous ? undefined : previous.value, property.value, property.merge);
      const parts = bodyOf(host, current);
      const remaining = Object.keys(parts.fields ?? {}).filter((key) => key !== property.key);
      if (item.bare && 'absent' in previous && remaining.length === 0) {
        // The note had no properties before: drop the block entirely so the earlier revision comes back.
        if (!same(parts.fields?.[property.key], written)) { await skip(); continue; }
        run = async () => { if (!await host.replace(change.target, current, parts.body)) throw new WriteConflict(); };
      } else {
        run = () => host.processFrontMatter(change.target, (latest) => {
          if (!same(latest[property.key], written)) throw new WriteConflict();
          if ('absent' in previous) delete latest[property.key];
          else latest[property.key] = clone(previous.value);
        });
      }
    } else {
      const next = item.inserted === undefined ? null : removeInserted(current, item.inserted);
      if (next === null) { await skip(); continue; }
      run = async () => { if (!await host.replace(change.target, current, next)) throw new WriteConflict(); };
    }
    item.undo = 'writing';
    await host.saveRecord(record);
    try { await run(); }
    catch { await skip(); continue; }
    item.undo = 'done';
    await host.saveRecord(record);
  }
  record.state = 'undone';
  await host.saveRecord(record);
  const result: UndoSummary = { undone: [], skipped: [] };
  for (const change of record.changes) {
    const undo = record.items[change.id]?.undo;
    if (undo === 'done') result.undone.push(change.id);
    else if (undo === 'skipped') result.skipped.push(change.id);
  }
  return result;
}
