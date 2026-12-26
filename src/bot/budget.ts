import type { BotHost } from './host';
import { withStore } from './threads';

export type Limit = 20 | 40 | 60;
export type Job = 'brief' | 'knowledge' | 'other';
interface Usage { used: number; knowledge: number; brief: boolean }

// Array keys cannot collide with string thread IDs. The transaction serializes
// different windows, and removal deletes this ledger with the rest of Bot.
export async function budget(host: BotHost, day: string, reserve?: {
  job: Job; limit(): Limit; active(): boolean;
}) {
  let granted = false;
  let usage: Usage = { used: 0, knowledge: 0, brief: false };
  await withStore(host, reserve ? 'readwrite' : 'readonly', store => {
    const key = ['budget', day];
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result !== undefined) usage = read.result;
      if (!reserve || !reserve.active() || !(usage.used < reserve.limit())) return;
      if (reserve.job === 'brief' && usage.brief) return;
      if (reserve.job === 'knowledge' && !(usage.knowledge < 12)) return;
      usage.used++;
      if (reserve.job === 'brief') usage.brief = true;
      if (reserve.job === 'knowledge') usage.knowledge++;
      store.put(usage, key);
      granted = true;
    };
  }, reserve ? 'strict' : 'default');
  return { ...usage, granted };
}
