import type { Focus } from '../focus';
import type { BotHost } from '../host';
import { withStore } from './database';

export function deleteFocus(store: IDBObjectStore, key: string) {
  store.delete(key);
}

export function writeFocus(host: BotHost, key: string, entry: Focus | undefined, current: () => boolean) {
  return withStore(host, 'readwrite', store => {
    if (entry) store.put(entry, key);
    else deleteFocus(store, key);
  }, 'strict', current);
}

export async function readFocus(host: BotHost, key: string) {
  let read!: IDBRequest<Focus | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(key); });
  return read.result;
}
