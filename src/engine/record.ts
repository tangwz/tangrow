// Reading persisted change set records back from plugin data. Anything malformed is rejected whole:
// a half-understood recovery credential must not drive writes.

import { isSafeId, readChange } from './validate';
import type { ChangeSetRecord, ChangeSetState, ItemState, ItemStatus, LinkFormat, PauseReason, UndoStatus } from './types';

const STATES: readonly ChangeSetState[] = ['applying', 'applied', 'undoing', 'undone'];
const STATUSES: readonly ItemStatus[] = ['pending', 'writing', 'done', 'paused'];
const UNDO: readonly UndoStatus[] = ['pending', 'writing', 'done', 'skipped'];
const PAUSES: readonly PauseReason[] = ['conflict', 'source-changed', 'dependency', 'missing', 'chain-broken', 'unsupported', 'managed-block-changed', 'error'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function optionalString(value: unknown): value is string | undefined { return value === undefined || typeof value === 'string'; }

export function readItem(value: unknown): ItemState | null {
  if (!isRecord(value) || !STATUSES.includes(value.status as ItemStatus)) return null;
  if (value.pause !== undefined && !PAUSES.includes(value.pause as PauseReason)) return null;
  if (value.undo !== undefined && !UNDO.includes(value.undo as UndoStatus)) return null;
  if (value.before !== undefined && value.before !== null && typeof value.before !== 'string') return null;
  if (value.added !== undefined && !Array.isArray(value.added)) return null;
  if (value.seq !== undefined && !(typeof value.seq === 'number' && Number.isInteger(value.seq) && value.seq >= 0)) return null;
  if (!optionalString(value.predicted) || !optionalString(value.after) || !optionalString(value.fragment) || !optionalString(value.inserted)) return null;
  if (!optionalString(value.previousBlock)) return null;
  if (value.managedRevision !== undefined && (typeof value.managedRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(value.managedRevision))) return null;
  let previous: ItemState['previous'];
  if (value.previous !== undefined) {
    if (!isRecord(value.previous)) return null;
    if (value.previous.absent === true) previous = { absent: true };
    else if ('value' in value.previous) previous = { value: value.previous.value };
    else return null;
  }
  return {
    status: value.status as ItemStatus,
    ...(value.openDenied === true ? { openDenied: true as const } : {}),
    ...(value.pause !== undefined ? { pause: value.pause as PauseReason } : {}),
    ...(value.before !== undefined ? { before: value.before as string | null } : {}),
    ...(value.predicted !== undefined ? { predicted: value.predicted } : {}),
    ...(value.after !== undefined ? { after: value.after } : {}),
    ...(previous ? { previous } : {}),
    ...(value.bare === true ? { bare: true as const } : {}),
    ...(Array.isArray(value.added) ? { added: value.added as unknown[] } : {}),
    ...(typeof value.seq === 'number' ? { seq: value.seq } : {}),
    ...(value.fragment !== undefined ? { fragment: value.fragment } : {}),
    ...(value.inserted !== undefined ? { inserted: value.inserted } : {}),
    ...(value.previousBlock !== undefined ? { previousBlock: value.previousBlock } : {}),
    ...(value.managedRevision !== undefined ? { managedRevision: value.managedRevision } : {}),
    ...(value.undo !== undefined ? { undo: value.undo as UndoStatus } : {})
  };
}

export function readChangeSetRecord(value: unknown): ChangeSetRecord | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (!isSafeId(value.id) || typeof value.taskId !== 'string' || typeof value.taskVersion !== 'number') return null;
  if (typeof value.appliedAt !== 'string' || !STATES.includes(value.state as ChangeSetState)) return null;
  if (!Array.isArray(value.changes) || !isRecord(value.items) || !isRecord(value.chain) || !Array.isArray(value.broken)) return null;
  const changes = value.changes.map(readChange);
  if (changes.some((change) => change === null)) return null;
  ownerBot: {
    const project = changes.some(c => c?.kind === 'set-property' && c.projectConsent);
    if (project !== (value.taskId === 'complete-project') || (project && changes.length !== 1)) return null;
  }
  if ((value.taskId === 'update-bot-memory' || changes.some(c => c?.kind === 'update-bot-memory'))
    && (value.taskId !== 'update-bot-memory' || changes.length !== 1 || changes[0]?.kind !== 'update-bot-memory')) return null;
  if (changes.some(change => change?.kind === 'edit-task') &&
    (value.taskId !== 'edit-task' || changes.some(change => change?.kind !== 'edit-task')
      || new Set(changes.map(change => change!.id)).size !== changes.length)) return null;
  const items: Record<string, ItemState> = {};
  for (const change of changes) {
    const item = readItem(value.items[change!.id]);
    if (!item) return null;
    ownerBot: if (change?.kind === 'update-bot-memory') {
      const raw = value.items[change.id];
      if (isRecord(raw) && raw.undoMemory !== undefined) {
        const pair = raw.undoMemory;
        const revision = (v: unknown): v is string => typeof v === 'string' && /^[pr]:[a-f0-9]{64}$/u.test(v);
        if (!isRecord(pair) || !revision(pair.from) || !revision(pair.to)) return null;
        item.undoMemory = { from: pair.from, to: pair.to };
      }
    }
    items[change!.id] = item;
  }
  const chain: Record<string, string | null> = {};
  for (const [path, revision] of Object.entries(value.chain)) {
    if (revision !== null && typeof revision !== 'string') return null;
    chain[path] = revision;
  }
  if (!value.broken.every((path) => typeof path === 'string')) return null;
  // Records written before source revisions were kept have no `sources`: they stay readable for recovery and undo,
  // and any item whose source revision is unknown pauses as stale instead of running unchecked. That rule also
  // covers records saved again after an upgrade, so no coverage check is needed here.
  if (value.sources !== undefined && !isRecord(value.sources)) return null;
  const sources: Record<string, string | null> = {};
  for (const [path, revision] of Object.entries(value.sources ?? {})) {
    if (revision !== null && typeof revision !== 'string') return null;
    sources[path] = revision;
  }
  if (changes.some((change) => !(change!.target in chain))) return null;
  if (value.renamedFrom !== undefined && !isRecord(value.renamedFrom)) return null;
  const renamedFrom: Record<string, string> = {};
  for (const [path, original] of Object.entries(value.renamedFrom ?? {})) {
    if (typeof original !== 'string') return null;
    renamedFrom[path] = original;
  }
  const formats: readonly unknown[] = ['shortest', 'relative', 'absolute'];
  if (value.renameLinkFormats !== undefined
    && (!Array.isArray(value.renameLinkFormats) || !value.renameLinkFormats.every((format) => formats.includes(format)))) return null;
  const renameLinkFormats = (value.renameLinkFormats ?? []) as LinkFormat[];
  if (value.renamedAgain !== undefined
    && (!Array.isArray(value.renamedAgain) || !value.renamedAgain.every((path) => typeof path === 'string'))) return null;
  const renamedAgain = [...new Set((value.renamedAgain ?? []) as string[])];
  if (value.undoLinks !== undefined && (!isRecord(value.undoLinks)
    || !Object.values(value.undoLinks).every((path) => path === null || typeof path === 'string'))) return null;
  const undoLinks = (value.undoLinks ?? {}) as Record<string, string | null>;
  const record: ChangeSetRecord = {
    version: 1, id: value.id, taskId: value.taskId, taskVersion: value.taskVersion, appliedAt: value.appliedAt,
    state: value.state as ChangeSetState, changes: changes as ChangeSetRecord['changes'], items, chain, broken: value.broken as string[], sources,
    ...(Object.keys(renamedFrom).length ? { renamedFrom } : {}),
    ...(renameLinkFormats.length ? { renameLinkFormats: [...new Set(renameLinkFormats)] } : {}),
    ...(renamedAgain.length ? { renamedAgain } : {}),
    ...(Object.keys(undoLinks).length ? { undoLinks: { ...undoLinks } } : {})
  };
  ownerBot: if (value.followUp !== undefined) {
    const proof = value.followUp;
    const change = changes[0];
    if (changes.length !== 1 || change?.kind !== 'edit-task' || change.briefConsent || change.rowRevision
      || change.relaySchedule || change.edit.kind !== 'date' || change.edit.marker !== '⏳' || !change.edit.date
      || !change.edit.precise || !isRecord(proof) || (proof.created !== undefined && !Number.isFinite(proof.created))
      || typeof proof.expected !== 'string' || !/^r:[0-9a-f]{64}$/u.test(proof.expected)) return null;
    const issue = proof.issue;
    if (issue !== undefined && issue !== 'changed' && issue !== 'duplicate' && issue !== 'unverified' && issue !== 'unchanged' && issue !== 'unavailable') return null;
    record.followUp = { expected: proof.expected, ...(issue ? { issue } : {}) };
  }
  return record;
}
