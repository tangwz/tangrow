import type { Ledger } from '../facts';
import type { BotHost } from '../host';
import { withStore } from './database';

const key = ['memory', 'facts-v1'];

export async function readLedger(host: BotHost): Promise<Ledger> {
  let req!: IDBRequest<Ledger | undefined>;
  await withStore(host, 'readonly', store => { req = store.get(key); });
  return req.result ?? { pending: [], days: {} };
}

export function saveLedger(host: BotHost, data: Ledger) {
  return withStore(host, 'readwrite', store => { store.put(data, key); }, 'strict');
}

/** Saves the edits that `change` makes to the stored ledger if it returns true. */
export function changeLedger(host: BotHost, change: (data: Ledger | undefined) => boolean, current?: () => boolean) {
  return withStore(host, 'readwrite', store => {
    const request = store.get(key);
    request.onsuccess = () => {
      const data: Ledger | undefined = request.result;
      if (change(data)) store.put(data, key);
    };
  }, 'strict', current);
}
