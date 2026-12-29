import type { FirstStep } from '../first';
import type { BotHost } from '../host';
import { storeOf, withStore, type SharedTransaction } from './database';

const key = ['brief', 'first-steps'];
type Change = (rows: FirstStep[], save: (next: FirstStep[]) => void, shared: SharedTransaction) => void;

/** Run the change in the read's success handler so any save joins the same transaction. */
export function stageFirstSteps(shared: SharedTransaction, change: Change) {
  const store = storeOf(shared);
  const read = store.get(key);
  read.onsuccess = () => change(read.result ?? [], next => { store.put(next, key); }, shared);
}

export function changeFirstSteps(host: BotHost, change: Change) {
  return withStore(host, 'readwrite', store => stageFirstSteps(store, change), 'strict');
}

export async function readFirstSteps(host: BotHost) {
  let read!: IDBRequest<FirstStep[] | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(key); });
  return read.result;
}
