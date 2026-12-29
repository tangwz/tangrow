import type { JournalEvent } from '../../engine/journal';
import type { BotHost } from '../host';
import { storeOf, withStore, type SharedTransaction } from './database';

const prefix = 'journal/';
export const journalKey = (row: JournalEvent) => prefix + row.day + '/' + row.time + '/' + row.id;

/** Queues the rows. `place` runs in the transaction, so that each row gets the log path of that moment. */
export function queueRows(host: BotHost, rows: JournalEvent[], place: (row: JournalEvent) => JournalEvent, current: () => boolean) {
  return withStore(host, 'readwrite', store => {
    for (const row of rows) store.put(place(row), journalKey(row));
  }, 'strict', current);
}

/** Queues one row in a transaction that also saves something else. */
export function stageRow(shared: SharedTransaction, row: JournalEvent) {
  storeOf(shared).put(row, journalKey(row));
}

export async function queuedKeys(host: BotHost, current: () => boolean) {
  let keys!: IDBRequest<IDBValidKey[]>;
  await withStore(host, 'readonly', store => {
    keys = store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
  }, undefined, current);
  return keys.result;
}

export async function queuedRow(host: BotHost, key: IDBValidKey, current: () => boolean) {
  let get!: IDBRequest<JournalEvent | undefined>;
  await withStore(host, 'readonly', store => { get = store.get(key); }, undefined, current);
  return get.result;
}

export function removeRow(host: BotHost, key: IDBValidKey, current: () => boolean) {
  return withStore(host, 'readwrite', store => { store.delete(key); }, 'strict', current);
}
