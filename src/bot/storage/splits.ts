import type { BotHost } from '../host';
import type { Group } from '../split';
import { stageTrial, type TrialEvent } from './trial-counts';
import { withStore } from './database';

const key = ['task-splits', 'v1'];

export async function readSplits(host: BotHost): Promise<Group[]> {
  let read!: IDBRequest<Group[] | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(key); });
  return read.result ?? [];
}

/** Saves the list that `change` makes from the stored one, or nothing if it returns none. */
export function changeSplits(host: BotHost, change: (all: Group[]) => Group[] | undefined, suggestionId?: string) {
  return withStore(host, 'readwrite', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      const previous: Group[] = read.result ?? [];
      const next = change(previous);
      if (!next) return;
      store.put(next, key);
      if (!host.ownerTrial) return;
      const events: TrialEvent[] = [];
      if (suggestionId) {
        const pending = next.find(g => g.phase === 'adding' && !previous.some(old => old.id === g.id));
        if (pending) events.push(pending.first ? { kind: 'adding', id: suggestionId, receipt: pending.id }
          : { kind: 'linkAnswer', id: suggestionId, receipt: pending.id });
      }
      for (const old of previous) {
        if (!old.phase) continue;
        const saved = next.find(group => group.id === old.id);
        if (old.phase === 'adding' && saved && !saved.phase) events.push({ kind: 'added', receipt: old.id });
        if (!saved) events.push({ kind: 'undoAccept', receipt: old.id });
      }
      stageTrial(store, host.today(), events);
    };
  }, 'strict');
}
