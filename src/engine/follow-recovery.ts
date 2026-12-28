import { revisionOf } from './revision';
import type { StoredChangeSet } from './runs';
import { patchedContent } from './task-patch';
import type { EngineHost } from './types';

export type FollowResult = 'applied' | 'unchanged' | 'written' | 'unverified';

export class InterruptedFollowUp extends Error {
  constructor(readonly result: FollowResult, cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Interrupted task change', { cause });
  }
}

// A failed checkpoint is not proof of a failed write. Tell the user what we
// can verify without saving a buffer or retrying the rejected transaction.
export async function interruptedResult(entry: StoredChangeSet, host: EngineHost): Promise<FollowResult> {
  const change = entry.record.changes[0]!;
  const item = entry.record.items[change.id]!;
  if (item.status === 'pending') return 'unchanged';
  const valid = bindFollowFile(entry, host);
  if (!valid() || !host.readForWrite) return 'unverified';
  const { content, fromEditor } = await host.readForWrite(change.target);
  if (fromEditor || !valid() || content === null || !host.allowTaskEdit?.(change.target, content)) return 'unverified';
  const revision = revisionOf(host, content);
  return revision === item.predicted ? 'written' : revision === item.before ? 'unchanged' : 'unverified';
}

const files = new WeakMap<StoredChangeSet, object>();

/** Keep the actual file for this session. Across restarts require the same creation time and full revision. */
export function bindFollowFile(entry: StoredChangeSet, host: EngineHost) {
  const path = entry.record.changes[0]!.target;
  const file = host.taskFile?.(path);
  if (file && !files.has(entry)) files.set(entry, file);
  return () => !!file && files.get(entry) === file && host.taskFile?.(path) === file && entry.followUp?.created === file.stat.ctime;
}

/** No live button survives restart. Verify only the complete predicted file on disk.
 * A matching row in a different context is never evidence of a completed write. */
export async function verifyFollowUp(entry: StoredChangeSet, host: EngineHost) {
  const record = structuredClone(entry.record);
  const change = record.changes[0];
  if (!entry.followUp || change?.kind !== 'edit-task') throw new Error('Invalid task receipt');
  const item = record.items[change.id]!;
  const undo = record.state === 'undoing';
  const valid = bindFollowFile(entry, host);
  if ((undo ? item.undo : item.status) === 'writing') {
    const target = change.target;
    // A transient draft must not turn a recoverable disk receipt into a permanent conflict.
    const inspected = valid() && host.readForWrite ? await host.readForWrite(target) : undefined;
    if (inspected?.fromEditor) return false;
    const current = !valid() ? null : inspected ? inspected.content : await host.read(target);
    const expected = undo ? item.before : item.predicted;
    const matches = current !== null && valid() && expected && revisionOf(host, current) === expected
      && patchedContent(host, current, change, !undo) !== null;
    if (matches) {
      const allowed = () => valid() && !!host.allowTaskEdit?.(target, current);
      if (!allowed() || host.saveTask && !await host.saveTask(target, current, allowed, { verifyOnly: true }) || !allowed()) return false;
      if (undo) item.undo = 'done';
      else {
        item.status = 'done';
        item.seq = 1;
        item.after = expected;
        record.chain[target] = expected;
      }
    } else if (undo) delete item.undo;
  }
  if (item.status !== 'done') { item.status = 'paused'; item.pause = 'conflict'; }
  record.state = item.undo === 'done' || item.undo === 'skipped' ? 'undone' : 'applied';
  await host.saveRecord(record);
  return true;
}
