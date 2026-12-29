import type { Brief } from '../brief';
import type { Waiting } from '../brief-waiting';
import type { BotHost } from '../host';
import { storeOf, withStore, type SharedTransaction } from './database';

const latest = ['brief', 'latest'];
// An automatic brief that is finished but not shown yet.
export const WAITING_BRIEF = ['brief', 'waiting'];

export function getLatest(store: IDBObjectStore): IDBRequest<Brief | undefined> {
  return store.get(latest);
}

export function getWaiting(store: IDBObjectStore): IDBRequest<Waiting | undefined> {
  return store.get(WAITING_BRIEF);
}

export function deleteWaiting(store: IDBObjectStore) {
  store.delete(WAITING_BRIEF);
}

export async function readBriefs(host: BotHost) {
  let brief!: IDBRequest<Brief | undefined>;
  let waiting!: IDBRequest<Waiting | undefined>;
  await withStore(host, 'readonly', store => { brief = getLatest(store); waiting = getWaiting(store); });
  return { brief: brief.result, waiting: waiting.result };
}

export function markBriefRead(host: BotHost, valid: () => boolean, matches: (brief: Brief | undefined) => boolean,
  current: () => boolean) {
  return withStore(host, 'readwrite', store => {
    const read = getLatest(store);
    read.onsuccess = () => {
      if (valid() && matches(read.result)) store.put({ ...read.result, unread: false }, latest);
    };
  }, 'strict', current);
}

export function changeCompletion(host: BotHost, change: (brief: Brief | undefined) => boolean) {
  return withStore(host, 'readwrite', store => {
    const read = getLatest(store);
    read.onsuccess = () => {
      const brief = read.result;
      if (change(brief)) store.put(brief, latest);
    };
  });
}

export function saveWaitingBrief(host: BotHost, waiting: Waiting, current: () => boolean) {
  return withStore(host, 'readwrite', store => { store.put(waiting, WAITING_BRIEF); }, 'strict', current);
}

export function removeWaiting(host: BotHost, id: string, current: () => boolean) {
  return withStore(host, 'readwrite', store => {
    const read = getWaiting(store);
    read.onsuccess = () => { if (read.result?.id === id) deleteWaiting(store); };
  }, 'strict', current);
}

export function replaceBrief(host: BotHost, valid: () => boolean, deliver?: (shared: SharedTransaction) => void) {
  return withStore(host, 'readwrite', store => {
    if (!valid()) return;
    deleteWaiting(store);
    if (deliver) deliver(store);
    else store.delete(latest);
  }, 'strict');
}

// Remove the raw store callback once FirstSteps moves into storage.
export type BriefWriter = (store: IDBObjectStore) => void;

export function stageBrief(shared: SharedTransaction, brief: Brief, focus: () => string | undefined, stage: BriefWriter) {
  const store = storeOf(shared);
  store.put(brief, latest);
  const key = focus();
  if (key !== undefined) store.delete(key);
  stage(store);
}
