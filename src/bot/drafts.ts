import { revisionOfParts } from '../engine/revision';
import { grantVersion, readGrant, sameGrant } from './gate';
import { stageTrial } from './storage/trial-counts';
import type { BotHost } from './host';
import type { AssignmentPatch } from '../engine/assignment';
import type { SharedTransaction } from './storage/database';
import { replaceDrafts, stageEdition, updateDrafts } from './storage/drafts';
import { scheduledDraft } from './relay';
import type { LoopOutcome } from './loop';

export interface Draft {
  id: string;
  at: number;
  returnedAt?: number;
  kept?: boolean;
  goal: string;
  reply?: import('./clarification').Reply;
  questionConsent?: string;
  // A clarification may be based on different sources than the retained draft.
  previous?: Pick<Draft, 'outcome' | 'recipient' | 'revisions'>;
  patch: AssignmentPatch;
  preparation?: { day: string; source: 'tag' | 'today' | 'tomorrow'; missing?: boolean; step?: number; grant?: string };
  // Only an explicit false proves that no request could have left this device.
  sent?: boolean;
  opened?: boolean;
  dismissed?: boolean;
  // An edited step still depends on the parent file but not on its AI context.
  relayParent?: string;
  scheduled?: string;
  relaySource?: string;
  relay?: import('./relay').Relay;
  starting?: boolean;
  undoing?: boolean;
  resultId?: string;
  pendingFact?: import('../engine/journal').JournalEvent;
  collectionId?: string;
  collected?: import('../engine/assignment').Collect;
  unfiling?: boolean;
  collecting?: import('../engine/assignment').Collect;
  state: 'decision' | 'working' | 'returned' | 'filed';
  outcome?: LoopOutcome;
  // A failed continuation can retain an older outcome and its sources.
  lastAttemptTimedOut?: true;
  filed?: string;
  filedLine?: string;
  recipient?: string[];
  revisions?: Record<string, string | undefined>;
  changes: string[];
}

export const grantDigest = (auth: NonNullable<ReturnType<typeof readGrant>>) => revisionOfParts(null, '', grantVersion(auth));

export function restoreForReview(item: Draft, prior: Draft | undefined, result: LoopOutcome) {
  if (item.sent || !prior || (result.state !== 'excluded' && result.state !== 'suspicious')) return false;
  Object.assign(item, forReview(prior));
  return true;
}

function forReview(item: Draft): Draft {
  return { ...item, outcome: item.outcome && { ...item.outcome, state: 'excluded', checkpoint: undefined } };
}

const unsent = (d: Draft) => d.state === 'working' && d.preparation && !d.preparation.missing && d.sent === false;

export async function drafts(host: BotHost, discardUnsent = false) {
  // A local schedule is derived metadata, not an editable field. Update
  // in the same transaction without changing the draft content version.
  const result = await updateDrafts(host, items => {
    // Only the producer lock proves another window is not about to charge it.
    let changed = false;
    if (discardUnsent) for (let i = items.length - 1; i >= 0; i--) {
      if (unsent(items[i]!)) { items.splice(i, 1); changed = true; }
    }
    if (!items.length) return changed;
    const receipts = host.tasks?.list() ?? [];
    if (!receipts.length) return changed;
    for (const draft of items) {
      const original = draft.filedLine ?? draft.patch.after;
      const line = scheduledDraft(host, draft, original, receipts).original;
      if (line === (draft.scheduled ?? original)) continue;
      draft.scheduled = line === original ? undefined : line;
      changed = true;
    }
    return changed;
  });
  result.items = result.items.filter(d => !unsent(d));
  for (const item of result.items) if (item.state === 'working') item.state = 'decision';
  // A new grant never inherits pending automatic sends. Show this immediately
  // on restore, but only retire the checkpoint under the producer lock.
  if (result.items.some(d => d.outcome?.checkpoint)) {
    const auth = readGrant(host);
    if (auth) {
      const digest = grantDigest(auth);
      const stale = (d: Draft) => d.outcome?.checkpoint && d.preparation?.grant !== digest;
      if (result.items.some(stale)) {
        result.items = result.items.map(d => stale(d) ? forReview(d) : d);
        if (discardUnsent) result.version = await persist(host, result.version, result.items, () => sameGrant(host, auth));
      }
    }
  }
  return result;
}
// Read state is monotonic for one delivered revision. Do not advance the
// content version here: an unrelated assignment may still be in flight.
function sameDelivery(a: Draft, b: Draft) {
  return a.id === b.id && a.returnedAt === b.returnedAt && a.changes.length === b.changes.length;
}
export function copySchedules(items: Draft[], stored: Draft[]) {
  const prior = new Map(stored.map(d => [d.id, d]));
  for (const item of items) {
    const old = prior.get(item.id);
    item.scheduled = old && old.patch.path === item.patch.path && old.patch.line === item.patch.line
      && old.patch.after === item.patch.after && old.filedLine === item.filedLine ? old.scheduled : undefined;
  }
}

export async function markOpened(host: BotHost, item: Draft, valid: () => boolean) {
  let opened = false;
  await updateDrafts(host, items => {
    const match = items.find(d => d.state === 'returned' && sameDelivery(d, item));
    if (!match || !valid()) return false;
    const changed = !match.opened;
    if (changed) match.opened = true;
    opened = true;
    return changed;
  });
  return opened;
}

// Keep the source off the task row itself. Only the exact preview opened by
// this question can link the new assignment to its receipt.
export const questionAssignments = new WeakMap<object, string>();
export function questionStart(host: BotHost, row: object | undefined, draft: Draft) {
  const id = draft.starting && row && questionAssignments.get(row);
  if (id) return (store: SharedTransaction) => stageTrial(store, host.today(),
    [{ kind: 'linkAnswer', id, receipt: draft.id }]);
}

export interface DraftCommit {
  log?: import('./journal-log').JournalCapture;
  event?: 'returned' | 'collected' | 'assignmentUndo';
  facts?: import('../engine/journal').JournalEvent[];
  guard?: () => boolean;
  edition?: Draft;
  acceptedPartial?: string;
  stage?: (store: SharedTransaction) => void;
}

export function stageCommit(host: BotHost, { log, event, facts, edition, acceptedPartial, stage }: DraftCommit) {
  return (store: SharedTransaction) => {
    if (event) log?.stage(store, event);
    for (const fact of facts ?? []) log?.retry(store, fact);
    if (edition && host.ownerTrial) stageEdition(store, host.today(), edition);
    if (acceptedPartial && host.ownerTrial) stageTrial(store, host.today(), [{ kind: 'confirmDraft', id: acceptedPartial }]);
    stage?.(store);
  };
}

export function persist(host: BotHost, version: string, items: Draft[], valid: () => boolean, stage?: (store: SharedTransaction) => void) {
  return replaceDrafts(host, version, items, valid, stored => {
    // Preserve an open recorded by another window after this writer
    // took its snapshot. A revised delivery starts unread again.
    copySchedules(items, stored);
    const opened = new Map(stored.filter(d => d.opened).map(d => [d.id, d]));
    for (const item of items) {
      const prior = opened.get(item.id);
      if (prior && sameDelivery(prior, item)) item.opened = true;
    }
  }, stage);
}

// Undo what a save that failed had already changed on the visible draft. An
// unsaved result must not look finished, because it is gone after a restart.
export function unsaved(item: Draft) {
  const before = { ...item };
  return (error: unknown): never => {
    for (const key of Object.keys(item)) if (!(key in before)) delete item[key as keyof Draft];
    Object.assign(item, before);
    throw error;
  };
}

export const needsReview = (item: Draft) => item.state === 'returned' && !item.kept && !item.collecting && !item.undoing
  && Date.now() - (item.returnedAt ?? item.at) >= 30 * 86400000;
