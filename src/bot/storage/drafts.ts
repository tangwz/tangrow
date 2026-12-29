import type { Draft } from '../drafts';
import type { BotHost } from '../host';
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
export function stageDraft(shared: SharedTransaction, id: string, version: string, next: string) {
  const store = storeOf(shared);
  const read = store.get(key);
  read.onsuccess = () => {
    const current = snapshot(read.result);
    const item = current.items.find(d => d.id === id);
    if (current.version !== version || item?.state !== 'working' || item.sent !== false || !item.preparation || item.preparation.missing) {
      store.transaction.abort();
      return;
    }
    item.sent = true;
    store.put({ ...current, version: next }, key);
  };
}
