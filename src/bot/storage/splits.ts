import type { BotHost } from '../host';
import type { Group } from '../split';
import { withStore } from './database';

const key = ['task-splits', 'v1'];

export async function readSplits(host: BotHost): Promise<Group[]> {
  let read!: IDBRequest<Group[] | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(key); });
  return read.result ?? [];
}

/** Saves the list that `change` makes from the stored one, or nothing if it returns none. */
export function changeSplits(host: BotHost, change: (all: Group[]) => Group[] | undefined) {
  return withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const next = change(read.result ?? []);
      if (next) store.put(next, key);
    };
  }, 'strict');
}
