import { quickPlanDays } from '../task-lists';
import { tomorrowLine, type TomorrowRequest, type TomorrowResult } from '../task-tomorrow';
import { prepareChangeSet, taskWindowOpen, type UndoSummary } from './apply';
import { revisionOf, revisionOfParts } from './revision';
import type { EngineRuns, StoredChangeSet } from './runs';
import type { EngineRuntimeDeps } from './runtime';
import { patchedContent } from './task-patch';
import type { ChangeSetRecord, EditTaskChange, EngineHost } from './types';
import { safeNotePath, validateChanges } from './validate';

const digest = (text: string) => revisionOfParts(null, text, text);
const files = new WeakMap<StoredChangeSet, () => boolean>();

// Pin the live object per operation. Sync can recreate the note between clicks.
export function bindTomorrowFile(entry: StoredChangeSet, host: EngineHost) {
  const target = () => entry.record.changes[0]!.target;
  const file = host.taskFile?.(target());
  const sameFile = () => !!file && file === host.taskFile?.(target());
  if (file) files.set(entry, sameFile);
  return sameFile;
}

async function confirmed(host: EngineHost, path: string, text: string, sameFile: () => boolean) {
  const allowed = () => sameFile() && !!host.allowTaskEdit?.(path, text);
  return allowed() && await host.saveTask?.(path, text, allowed, { verifyOnly: true }) && allowed();
}

function finish(record: ChangeSetRecord, matched: boolean) {
  const { target, id } = record.changes[0]!;
  const item = record.items[id]!;
  const undo = record.state === 'undoing';
  record.state = undo && matched ? 'undone' : 'applied';
  if (undo) {
    if (matched) item.undo = 'done';
    else delete item.undo;
  } else if (matched) {
    record.chain[target] = item.predicted!;
    record.items[id] = { ...item, status: 'done', seq: 1, after: item.predicted };
  } else record.items[id] = { ...item, status: 'paused', pause: 'conflict' };
}

async function replace(host: EngineHost, change: EditTaskChange, before: string, next: string, live: () => boolean, undo = false) {
  // The adapter also compares the entire expected string inside Vault.process.
  const refused = Error('Task changed');
  const check = () => live() && !!host.allowTaskEdit?.(change.target, before)
    && host.taskReady?.(change) === 'ready' && patchedContent(host, before, change, undo) === next;
  const guard = Object.assign(check, { diskOnly: true, abort(): never { throw refused; } });
  try { return await host.replace(change.target, before, next, guard); }
  catch (error) { if (error === refused) return false; throw error; }
}

export async function planTomorrow(deps: EngineRuntimeDeps, runs: EngineRuns, request: TomorrowRequest,
  live: () => boolean, saved?: (id: string) => void, staged?: (id: string) => void): Promise<TomorrowResult> {
  const { host } = deps, { path, line, original, revision, day } = request;
  const valid = () => deps.canUse() && live() && quickPlanDays(new Date(deps.now())).tomorrow === day;
  if (!valid() || !safeNotePath(path) || /[\\\r\n]/u.test(path) || !host.saveTask) return 'unchanged';
  const file = host.taskFile?.(path);
  const replacement = tomorrowLine(original, day);
  if (!file || !Number.isFinite(file.stat.ctime) || !replacement) return 'unchanged';
  // A fresh button can outlive the last visible receipt. Check the staged intent
  // inside the engine queue, even if another edit moved this unique task line.
  const pending = runs.changeSets.filter(entry => {
    const { record } = entry;
    if (!record.followUp) return false;
    const change = record.changes[0];
    return change?.kind === 'edit-task' && change.target === path
      && (record.state === 'applying' || (record.followUp.issue === 'unverified' && record.items[change.id]?.status === 'paused'))
      && change.replacement === replacement && entry.device === deps.device();
  });
  // Missing at load is not evidence of replacement. Pin the first available file.
  if (pending.some(entry => {
    const change = entry.record.changes[0];
    return change?.kind === 'edit-task' && change.original === original
      && (files.get(entry) ?? bindTomorrowFile(entry, host))();
  })) return 'unverified';
  const created = file.stat.ctime;
  const inspected = await host.readForWrite?.(path).catch(() => undefined);
  const before = inspected?.content;
  if (!before || inspected.fromEditor || digest(before) !== revision || !host.allowTaskEdit?.(path, before)) return 'unchanged';
  const prior = revisionOf(host, before)!;
  const result = validateChanges([{ id: deps.id(), kind: 'edit-task', target: path, line, original, replacement,
    edit: { kind: 'date', marker: '⏳', date: day, precise: true }, confidence: 'high', reason: '', sources: [] }],
    { taskId: 'edit-task', taskVersion: 1, sources: [], createFolders: [], allowedChanges: ['edit-task'], targets: [{ path, revision: prior }] }, host);
  const change = result.changes[0];
  if (change?.kind !== 'edit-task') return 'unchanged';
  const next = patchedContent(host, before, change);
  if (next === null || patchedContent(host, next, change, true) !== before || host.taskReady?.(change) !== 'ready'
    || !valid() || file !== host.taskFile?.(path) || file.stat.ctime !== created) return 'unchanged';
  const now = new Date(deps.now()).toISOString(), proposalId = deps.id();
  const record = prepareChangeSet({ ...result, source: 'bot', id: proposalId, taskId: 'edit-task', taskVersion: 1,
    createdAt: now, revisions: { [path]: prior } }, new Set([change.id]), { id: deps.id(), now, locale: deps.locale() });
  record.followUp = { expected: digest(next) };
  record.items[change.id] = { status: 'writing', before: prior, predicted: revisionOf(host, next)! };
  const entry: StoredChangeSet = { source: 'bot', device: deps.device(), proposalId, record: structuredClone(record) };
  const sameFile = bindTomorrowFile(entry, host);
  // Retire old claims on the same output in the intent checkpoint. Otherwise a
  // restart could mistake this write for proof of an earlier interrupted one.
  const retired = pending.map(previous => {
    const saved = previous.record;
    previous.record = structuredClone(saved);
    previous.record.followUp!.issue = 'unavailable';
    finish(previous.record, false);
    return { previous, saved };
  });
  runs.changeSets.push(entry);
  try { await deps.persist('bot'); }
  catch {
    for (const { previous, saved } of retired) previous.record = saved;
    runs.changeSets.splice(runs.changeSets.indexOf(entry), 1);
    return 'unchanged';
  }
  // This ID can be verified after restart. Only the final checkpoint proves success.
  staged?.(record.id);
  try {
    const written = await replace(host, change, before, next, () => sameFile() && file.stat.ctime === created && valid());
    if (written && !await confirmed(host, path, next, sameFile)) return 'unverified';
    if (!written) record.followUp.issue = 'unchanged';
    finish(record, written);
    await host.saveRecord(record);
    saved?.(record.id);
    return written ? 'applied' : 'unchanged';
  } catch { return 'unverified'; }
}

export async function undoTomorrow(entry: StoredChangeSet, host: EngineHost, now: () => number, allowed = () => true): Promise<UndoSummary> {
  const record = structuredClone(entry.record);
  const change = record.changes[0], proof = record.followUp;
  const sameFile = files.get(entry) ?? bindTomorrowFile(entry, host);
  if (!proof || change?.kind !== 'edit-task' || record.state !== 'applied' || !sameFile()
    || !taskWindowOpen(record, now()) || !host.saveTask) throw Error('Undo unavailable');
  const { target, id } = change, item = record.items[id]!;
  const inspected = await host.readForWrite?.(target).catch(() => undefined);
  const current = inspected?.content;
  const lines = current?.split(/\r?\n/u) ?? [];
  const line = lines.indexOf(change.replacement), shifted = { ...change, line };
  if (item.status !== 'done' || item.undo || current == null || inspected?.fromEditor || !sameFile()
    || !host.allowTaskEdit?.(target, current) || (line >= 0 && host.taskReady?.(shifted) === 'busy')) {
    proof.issue = 'unavailable';
    await host.saveRecord(record);
    throw Error('Undo unavailable');
  }
  const next = line < 0 || host.taskReady?.(shifted) !== 'ready' ? null : patchedContent(host, current, shifted, true);
  if (next === null) {
    proof.issue = line >= 0 && (line !== lines.lastIndexOf(change.replacement) || lines.includes(change.original))
      ? 'duplicate' : 'changed';
    await host.saveRecord(record);
    return { undone: [], skipped: [id] };
  }
  // Recovery needs the result of this inverse, including all unrelated edits since the click.
  record.state = 'undoing';
  item.undo = 'writing';
  proof.expected = digest(next);
  delete proof.issue;
  await host.saveRecord(record);
  if (!await replace(host, shifted, current, next, () => allowed() && sameFile() && taskWindowOpen(record, now()), true)) {
    proof.issue = 'unavailable';
    finish(record, false);
    await host.saveRecord(record);
    throw Error('Task changed');
  }
  if (!await confirmed(host, target, next, sameFile)) throw Error('Unverified undo');
  finish(record, true);
  await host.saveRecord(record);
  return { undone: [id], skipped: [] };
}

// A saved intent is only evidence to check. Never resume the click or save a buffer.
export async function verifyTomorrow(entry: StoredChangeSet, host: EngineHost) {
  const record = structuredClone(entry.record);
  const change = record.changes[0], proof = record.followUp;
  if (!proof || change?.kind !== 'edit-task' || !['applying', 'undoing'].includes(record.state)) return false;
  if (host.taskReady?.(change) === 'busy') return false;
  // A deferred check follows renames but must not adopt a replacement at the old path.
  const sameFile = files.get(entry) ?? bindTomorrowFile(entry, host);
  const read = sameFile() && await host.readForWrite?.(change.target).catch(() => undefined);
  if (!read || read.fromEditor || read.content === null || !await confirmed(host, change.target, read.content, sameFile).catch(() => false)) return false;
  const matched = digest(read.content) === proof.expected;
  if (!matched) proof.issue = 'unverified';
  finish(record, matched);
  await host.saveRecord(record);
  return true;
}
