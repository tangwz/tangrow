import type { EngineRuntime } from './runtime';
import type { EngineHost } from './types';
import { UNDO_WINDOW_MS } from './apply';
import { checkedMemory, projectMove, rules, type MemoryEdit } from './memory-patch';
import { revisionOf } from './revision';
import { MAX_BOT_CHANGE_SETS, type StoredChangeSet } from './runs';

// Order comes from the device's receipts, never from text exposed to the UI.
// A renewed grant can undo old work without revealing its original diff.
export function newerRule(entry: StoredChangeSet, latestFirst: StoredChangeSet[]) {
  const change = entry.record.changes[0];
  if (entry.record.state !== 'applied' || change?.kind !== 'update-bot-memory'
    || change.original !== null || !rules(change.section)) return false;
  for (const item of latestFirst) {
    if (item.record.id === entry.record.id) break;
    const other = item.record.changes[0];
    if (item.source === 'bot' && item.device === entry.device && other?.kind === 'update-bot-memory'
      && other.target === change.target && other.section === change.section && other.original === null
      && item.record.state !== 'undone' && item.record.items[other.id]?.status === 'done') return true;
  }
  return false;
}

export function memoryWrites(engine: EngineRuntime, host: EngineHost, target: () => string | undefined, now = Date.now) {
  // Keep live preview identity through persistence and the atomic host callback.
  // This per-operation check is not a grant and never goes into a saved record.
  type Review = NonNullable<ReturnType<NonNullable<EngineHost['memoryReview']>>>;
  const reviews = new Map<string, Review>();
  host.memoryReview = id => reviews.get(id);
  async function reviewed<T>(id: string, review: Review | undefined, run: () => Promise<T>) {
    if (!review) return run();
    if (reviews.has(id)) throw new Error('Already in progress');
    reviews.set(id, review);
    try { return await run(); }
    finally { reviews.delete(id); }
  }
  async function submit(path: string, grant: string, edit: MemoryEdit, snapshot: string | null, check?: () => boolean, created?: (file: object) => void) {
    const { proposal } = await engine.submitMemory(path, grant, edit, snapshot);
    const id = proposal.changes[0]!.id;
    const result = await reviewed(id, check && { check, created }, () => engine.apply(proposal.id, new Set([id])));
    if (!result.summary.done.length) throw new Error('Memory changed');
    return result.changeSetId;
  }
  function receipts(grant: string) {
    if (host.memoryUndoGrant?.() !== grant) return [];
    const path = target();
    const entries = engine.changeSets();
    return entries.flatMap(entry => {
      const { record } = entry;
      const change = record.changes[0];
      if (entry.source !== 'bot' || !engine.ownDevice(entry) || record.changes.length !== 1 || change?.kind !== 'update-bot-memory'
        || change.target !== path || !engine.undoable(entry) || record.items[change.id]?.status !== 'done') return [];
      const { section, line, original, replacement } = change;
      const edit = record.state === 'applied' && change.grant === grant ? { section, line, original, replacement } : undefined;
      return [{ id: record.id, time: record.appliedAt, edit, laterRule: newerRule(entry, entries) }];
    });
  }
  // Only expose a failed manual edit when its original target, grant and
  // snapshot still match. Facts and project moves require their own evidence.
  function failures(path: string, grant: string, current: string | null) {
    if (path !== target() || !host.allowMemory?.(path, current, grant, false)) return [];
    const revision = revisionOf(host, current);
    return engine.changeSets().flatMap(entry => {
      const { record } = entry;
      const change = record.changes[0];
      const age = now() - Date.parse(record.appliedAt);
      if (entry.source !== 'bot' || record.taskId !== 'update-bot-memory' || record.changes.length !== 1
        || change?.kind !== 'update-bot-memory' || change.target !== path || change.grant !== grant
        || !(age >= 0 && age < UNDO_WINDOW_MS) || change.fact || projectMove(change)
        || !engine.retryable(entry) || record.broken.includes(path) || record.chain[path] !== revision
        || checkedMemory(current, change) === null) return [];
      const { section, line, original, replacement } = change;
      return [{ changeId: change.id, id: record.id, time: record.appliedAt, edit: { section, line, original, replacement } }];
    });
  }
  async function retry(id: string, path: string, grant: string, current: string | null, check: () => boolean) {
    const failure = failures(path, grant, current).find(item => item.id === id);
    if (!failure) return false;
    const active = () => {
      const age = now() - Date.parse(failure.time);
      return age >= 0 && age < UNDO_WINDOW_MS && check();
    };
    return !!(await reviewed(failure.changeId, { check: active }, () => engine.retry(id))).done.length;
  }
  return { submit, receipts, failures, retry, batchLimit: MAX_BOT_CHANGE_SETS };
}
