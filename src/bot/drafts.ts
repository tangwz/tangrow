import type { BotHost } from './host';
import type { AssignmentPatch } from '../engine/assignment';
import { withStore } from './threads';
import type { LoopOutcome } from './loop';

export interface Draft {
  id: string;
  at: number;
  returnedAt?: number;
  kept?: boolean;
  goal: string;
  patch: AssignmentPatch;
  preparation?: { day: string; source: 'tag' | 'today' | 'tomorrow'; missing?: boolean; step?: number };
  opened?: boolean;
  dismissed?: boolean;
  // An edited step still depends on the parent file but not on its AI context.
  relayParent?: string;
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
  await withStore(host, 'readonly', store => { read = store.get(key); });
  const result = snapshot(read.result);
  // An interrupted round never restarts or reuses a temporary grant.
  for (const item of result.items) if (item.state === 'working') item.state = 'decision';
  return result;
}
export async function persist(host: BotHost, version: string, items: Draft[], valid: () => boolean, stage?: (store: IDBObjectStore) => void) {
  const next = crypto.randomUUID();
  let saved = false;
  await withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      if (valid() && snapshot(read.result).version === version) {
        store.put({ version: next, items }, key);
        try { stage?.(store); saved = true; }
        catch { store.transaction.abort(); }
      }
    };
  }, 'strict');
  if (!saved) throw new Error('Drafts changed');
  return next;
}
