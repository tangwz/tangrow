import type { BotHost } from '../host';
import type { Queue } from '../pile-queue';
import type { Batch } from '../piles';
import { refundBudget } from './budget';
import { storeOf, withStore, type SharedTransaction } from './database';

// One list of prepared batches with their decisions, one queue of waiting notes,
// and one entry for each version of a note that was already used.
const batches = ['organizing'];
const queued = ['organizing-queue'];
const versionKey = (version: string) => ['organizing-version', version];

export async function readBatches(host: BotHost): Promise<Batch[]> {
  let request!: IDBRequest<Batch[] | undefined>;
  await withStore(host, 'readonly', store => { request = store.get(batches); });
  return request.result ?? [];
}

export function stageBatches(shared: SharedTransaction, all: Batch[], versions: string[], queue?: Queue) {
  const store = storeOf(shared);
  store.put(all, batches);
  if (queue) store.put(queue, queued);
  for (const version of versions) store.put(true, versionKey(version));
}

/** Saves the batches, and with them the queue and the used versions if given.
 * Fails without saving if `allowed` no longer holds once the transaction starts. */
export function saveBatches(host: BotHost, all: Batch[], allowed: () => boolean, versions: string[], queue?: Queue) {
  return withStore(host, 'readwrite', store => {
    if (!allowed()) store.transaction.abort();
    else stageBatches(store, all, versions, queue);
  }, 'strict');
}

/** Takes back a reservation that was never sent: restores the batches and the queue, and forgets the versions.
 * Does nothing if `allowed` no longer holds once the transaction starts. */
export async function releaseBatches(host: BotHost, day: string, all: Batch[], allowed: () => boolean, versions: string[], queue: Queue) {
  let released = false;
  await refundBudget(host, day, allowed, value => value.used > 0 && value.knowledge > 0, (value, shared) => {
    released = true;
    value.used--;
    value.knowledge--;
    const store = storeOf(shared);
    store.put(all, batches);
    store.put(queue, queued);
    for (const version of versions) store.delete(versionKey(version));
  });
  return released;
}

export async function readQueue(host: BotHost): Promise<Queue | undefined> {
  let read!: IDBRequest<Queue | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(queued); });
  return read.result;
}

/** Saves the queue that `change` makes from the stored one, or nothing if it returns none. */
export function changeQueue(host: BotHost, change: (queue: Queue | undefined) => Queue | undefined) {
  return withStore(host, 'readwrite', store => {
    const request: IDBRequest<Queue | undefined> = store.get(queued);
    request.onsuccess = () => {
      const next = change(request.result);
      if (next) store.put(next, queued);
    };
  }, 'strict');
}

/** Whether this version of a note was already used, even if its cards were declined. */
export async function usedVersion(host: BotHost, version: string) {
  let seen!: IDBRequest;
  await withStore(host, 'readonly', store => { seen = store.getKey(versionKey(version)); });
  return seen.result !== undefined;
}
