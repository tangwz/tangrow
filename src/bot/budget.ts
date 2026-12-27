import type { BotHost } from './host';
import { withStore } from './threads';
import { load } from './store';

export type Limit = 20 | 40 | 60;
export type Job = 'brief' | 'knowledge' | 'other';
interface Usage { used: number; knowledge: number; brief: boolean; reservation?: string }

// An interrupted release may be retried only by this live controller.
const unsent = new WeakMap<BotHost, { day: string; reservation: string; vault: string }>();

// Array keys cannot collide with string thread IDs. The transaction serializes
// different windows, and removal deletes this ledger with the rest of Bot.
export async function budget(host: BotHost, day: string, reserve?: {
  job: Job; reservation?: string; limit(): Limit; active(): boolean;
}) {
  const pending = unsent.get(host);
  if (pending && pending.day === day && pending.vault === host.vaultId()) {
    await releaseUnsent(host, day, pending.reservation, pending.vault);
  }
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
      if (reserve.job === 'brief') {
        usage.brief = true;
        if (reserve.reservation) usage.reservation = reserve.reservation;
        else delete usage.reservation;
      }
      if (reserve.job === 'knowledge') usage.knowledge++;
      store.put(usage, key);
      granted = true;
    };
  }, reserve ? 'strict' : 'default');
  const { reservation: _, ...visible } = usage;
  return { ...visible, granted };
}

// Only the caller that observed a refusal before the provider handoff may
// return this slot. Unknown or dispatched claims stay charged across restarts.
export async function releaseUnsent(host: BotHost, day: string, reservation: string, vault: string) {
  const current = () => {
    if (host.vaultId() !== vault) return false;
    const auth = load(host);
    return !!auth && auth !== 'removing';
  };
  if (!current()) return;
  unsent.set(host, { day, reservation, vault });
  await withStore(host, 'readwrite', store => {
    const key = ['budget', day];
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value = read.result;
      if (!current() || !value?.brief || value.reservation !== reservation || !(value.used > 0)) return;
      value.used--;
      value.brief = false;
      delete value.reservation;
      store.put(value, key);
    };
  }, 'strict', current);
  if (unsent.get(host)?.reservation === reservation) unsent.delete(host);
}
