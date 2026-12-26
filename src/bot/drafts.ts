import type { BotHost } from './host';
import type { AssignmentPatch } from '../engine/assignment';
import { withStore } from './threads';
import type { LoopOutcome } from './loop';

export interface Draft {
  id: string;
  at: number;
  goal: string;
  patch: AssignmentPatch;
  state: 'decision' | 'working' | 'returned' | 'filed';
  outcome?: LoopOutcome;
  filed?: string;
  changes: string[];
}

const key = ['assignment', 'drafts'];
export async function drafts(host: BotHost) {
  let read!: IDBRequest<Draft[] | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(key); });
  // A round may have been interrupted between preflight and delivery. A
  // replacement round always needs a fresh permission card.
  return (read.result ?? []).map(item => {
    if (item.state === 'working') item.state = 'decision';
    return item;
  });
}
export async function persist(host: BotHost, items: Draft[], valid: () => boolean) {
  let saved = false;
  await withStore(host, 'readwrite', store => {
    if (valid()) {
      store.put(items, key);
      saved = true;
    }
  }, 'strict');
  if (!saved) throw new Error('Removed');
}
