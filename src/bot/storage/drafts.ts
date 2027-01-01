import type { Draft } from '../drafts';
import type { BotHost } from '../host';
import { stageTrial, type TrialEvent } from './trial-counts';
import { storeOf, withStore, type SharedTransaction } from './database';

const key = ['assignment', 'drafts'];
interface Snapshot { version: string; items: Draft[] }
function snapshot(data?: Snapshot | Draft[]): Snapshot {
  if (!data || Array.isArray(data)) return { version: '', items: data ?? [] };
  if (typeof data.version !== 'string' || !Array.isArray(data.items)) throw new Error('Unknown draft format');
  return data;
}

/** Reads the drafts. If `change` returns true, saves its edits in the same transaction under the same version. */
export async function updateDrafts(host: BotHost, change: (items: Draft[]) => boolean) {
  let current!: Snapshot;
  await withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      current = snapshot(read.result);
      if (change(current.items)) store.put(current, key);
    };
  }, 'strict');
  return current;
}

/** Replaces the drafts if they are still at `version`. Whatever `stage` adds is committed with them or not at all. */
export async function replaceDrafts(host: BotHost, version: string, items: Draft[], valid: () => boolean,
  merge: (stored: Draft[]) => void, stage?: (shared: SharedTransaction) => void) {
  const next = crypto.randomUUID();
  let saved = false;
  await withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const current = snapshot(read.result);
      if (valid() && current.version === version) {
        merge(current.items);
        if (host.ownerTrial) stageTrial(store, host.today(), deliveries(current.items, items));
        store.put({ version: next, items }, key);
        try { stage?.(store); saved = true; }
        catch { store.transaction.abort(); }
      }
    };
  }, 'strict');
  if (!saved) throw new Error('Drafts changed');
  return next;
}

// Advance the content version too: a window that read before this charge must
// not overwrite the marker with a snapshot that omitted the unpaid draft.
export function stageDraft(shared: SharedTransaction, draft: Draft, version: string, next: string, resume: boolean) {
  const store = storeOf(shared);
  const read = store.get(key);
  read.onsuccess = () => {
    const current = snapshot(read.result);
    const index = current.items.findIndex(d => d.id === draft.id);
    const item = current.items[index];
    const eligible = resume ? item?.state === 'decision' && !item.dismissed && !!item.outcome?.checkpoint
      : item?.state === 'working' && item.sent === false && !!item.preparation && !item.preparation.missing;
    if (current.version !== version || !eligible) {
      store.transaction.abort();
      return;
    }
    current.items[index] = { ...draft, sent: true };
    store.put({ ...current, version: next }, key);
  };
}

/** Compare committed states, never button clicks or pending filesystem writes. */
function deliveries(before: Draft[], after: Draft[]) {
  const prior = new Map(before.map(d => [d.id, d]));
  const events: TrialEvent[] = [];
  for (const draft of after) {
    const old = prior.get(draft.id);
    if (old?.state === draft.state && old.starting === draft.starting) continue;
    if (draft.state === 'filed' && old?.state === 'returned') {
      events.push({ kind: 'file', id: draft.id });
      const relay = draft.relay;
      if (relay?.next && relay.next.owner !== 'done') events.push({ kind: 'offer', id: draft.id });
    }
    if (draft.state === 'returned' && old?.state === 'filed') {
      events.push({ kind: 'unfile', id: draft.id });
    }
    if (old?.starting && !draft.starting) {
      if (draft.relayParent) events.push({ kind: 'accept', id: draft.relayParent, receipt: draft.id });
      else events.push({ kind: 'added', receipt: draft.id });
    }
  }
  for (const draft of before) {
    if ((draft.undoing || draft.starting) && !after.some(d => d.id === draft.id)) {
      events.push({ kind: 'undoAccept', receipt: draft.id });
    }
  }
  return events;
}

// Only the producer knows when a new body arrived. A timeout or restart can
// return the previous version to the foreground without producing a new one.
export function stageEdition(store: SharedTransaction, today: string, draft: Draft) {
  if (!draft.outcome?.blocks.some(b => b.text.trim())) return;
  const id = draft.id;
  stageTrial(store, today, [{ kind: 'supersede', id }, { kind: draft.state === 'returned' ? 'draft' : 'partial', id }]);
}

export type DraftView = { kind: 'openDraft'; id: string; returnedAt?: number; revisions: number }
  | { kind: 'showRelay'; id: string; version: string };

/** A background pane might still show a previous edition or a replaced suggestion. */
export function viewDraft(host: BotHost, current: () => boolean, event: DraftView) {
  return withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const draft = snapshot(read.result).items.find(d => d.id === event.id);
      if (!current() || !draft) return;
      if (event.kind === 'showRelay') {
        const relay = draft.relay;
        if (draft.state !== 'filed' || !relay?.next || relay.version !== event.version || relay.hidden || relay.next.owner === 'done') return;
        stageTrial(store, host.today(), [{ kind: 'show', id: draft.id }]);
      } else if (draft.returnedAt === event.returnedAt && draft.changes.length === event.revisions
        && (draft.state === 'returned' || draft.state === 'filed')) {
        stageTrial(store, host.today(), [{ kind: 'openDraft', id: draft.id }]);
      }
    };
  }, 'default', current);
}
