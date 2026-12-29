import type { Follow } from '../follow-up';
import type { BotHost } from '../host';
import { withStore, type SharedTransaction } from './database';

const key = ['follow-up', 'v1'];

export interface Ledger {
  rows: Follow[];
  day: string;
  count: number;
  next: number;
  latest?: string;
  project?: string;
  askedProjects?: [string, string][];
}

/** Runs after the read succeeds. Saving queues the ledger and returns the same transaction for the journal. */
export function changeFollowUps(host: BotHost,
  change: (stored: Ledger | undefined, save: (next: Ledger) => SharedTransaction) => void) {
  return withStore(host, 'readwrite', store => {
    const read: IDBRequest<Ledger | undefined> = store.get(key);
    read.onsuccess = () => change(read.result, next => {
      store.put(next, key);
      return store;
    });
  }, 'strict');
}
