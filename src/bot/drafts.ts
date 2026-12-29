import type { BotHost } from './host';
import type { AssignmentPatch } from '../engine/assignment';
import { withStore } from './storage/database';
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
  preparation?: { day: string; source: 'tag' | 'today' | 'tomorrow'; missing?: boolean; step?: number };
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

const key = ['assignment', 'drafts'];
interface Snapshot { version: string; items: Draft[] }
function snapshot(data?: Snapshot | Draft[]): Snapshot {
  if (!data || Array.isArray(data)) return { version: '', items: data ?? [] };
  if (typeof data.version !== 'string' || !Array.isArray(data.items)) throw new Error('Unknown draft format');
  return data;
}
export async function drafts(host: BotHost) {
  let read!: IDBRequest<Snapshot | Draft[] | undefined>;
  // A local schedule is derived metadata, not an editable field. Update
  // in the same transaction without changing the draft content version.
  await withStore(host, 'readwrite', store => {
    read = store.get(key);
    read.onsuccess = () => {
      const current = snapshot(read.result);
      if (!current.items.length) return;
      const receipts = host.ui?.tasks?.list() ?? [];
      if (!receipts.length) return;
      let changed = false;
      for (const draft of current.items) {
        const original = draft.filedLine ?? draft.patch.after;
        const line = scheduledDraft(host, draft, original, receipts).original;
        if (line === (draft.scheduled ?? original)) continue;
        draft.scheduled = line === original ? undefined : line;
        changed = true;
      }
      if (changed) store.put(current, key);
    };
  }, 'strict');
  const result = snapshot(read.result);
  // An interrupted round never restarts or reuses a temporary grant.
  for (const item of result.items) if (item.state === 'working') item.state = 'decision';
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
  await withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const current = snapshot(read.result);
      const match = current.items.find(d => d.state === 'returned' && sameDelivery(d, item));
      if (!match || !valid()) return;
      if (!match.opened) {
        match.opened = true;
        store.put(current, key);
      }
      opened = true;
    };
  }, 'strict');
  return opened;
}

export async function persist(host: BotHost, version: string, items: Draft[], valid: () => boolean, stage?: (store: IDBObjectStore) => void) {
  const next = crypto.randomUUID();
  let saved = false;
  await withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const current = snapshot(read.result);
      if (valid() && current.version === version) {
        // Preserve an open recorded by another window after this writer
        // took its snapshot. A revised delivery starts unread again.
        copySchedules(items, current.items);
        const opened = new Map(current.items.filter(d => d.opened).map(d => [d.id, d]));
        for (const item of items) {
          const prior = opened.get(item.id);
          if (prior && sameDelivery(prior, item)) item.opened = true;
        }
        store.put({ version: next, items }, key);
        try { stage?.(store); saved = true; }
        catch { store.transaction.abort(); }
      }
    };
  }, 'strict');
  if (!saved) throw new Error('Drafts changed');
  return next;
}
