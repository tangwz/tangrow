import type { ProviderUsage } from '../engine/providers/types';
import type { BotHost } from './host';
import { withStore } from './threads';

export interface DailyUsage {
  count: number;
  tokens: number;
  reported: number;
  brief?: true;
  briefReported?: true;
  reservation?: string;
}

export function localRecord<T>(host: BotHost, key: string, update?: (current?: T) => T | null | undefined, existingVault?: string) {
  let result: T | undefined;
  return withStore(host, update ? 'readwrite' : 'readonly', store => {
    const read = store.get(key);
    read.onsuccess = () => {
      result = read.result;
      if (!update) return;
      let next: T | null | undefined;
      try { next = update(result); }
      catch { store.transaction.abort(); return; }
      if (next === undefined) return;
      if (next === null) store.delete(key);
      else store.put(next, key);
      result = next ?? undefined;
    };
  }, existingVault).then(() => result);
}

function checked(value?: DailyUsage) {
  if (value === undefined) return { count: 0, tokens: 0, reported: 0 };
  if (!value || ![value.count, value.tokens, value.reported].every(n => Number.isSafeInteger(n) && n >= 0)
    || value.count > 60 || value.reported > value.count || value.brief !== undefined && value.brief !== true) {
    throw new Error('Invalid daily usage');
  }
  return value;
}

export class Budget {
  constructor(private host: BotHost) {}

  async read(day: string): Promise<DailyUsage> {
    return checked(await localRecord<DailyUsage>(this.host, 'usage/' + day));
  }

  async reserve(day: string, limit: number, current: () => boolean, reservation?: string) {
    let granted = false;
    await localRecord<DailyUsage>(this.host, 'usage/' + day, value => {
      const usage: DailyUsage = checked(value);
      if (usage.brief || usage.count >= limit || ![20, 40, 60].includes(limit) || !current()) return;
      granted = true;
      return { ...usage, count: usage.count + 1, brief: true, ...(reservation ? { reservation } : {}) };
    });
    return granted;
  }

  async settle(day: string, reservation: string, sent: boolean, vault: string) {
    await localRecord<DailyUsage>(this.host, 'usage/' + day, value => {
      if (!value?.brief || value.reservation !== reservation) return;
      delete value.reservation;
      if (!sent && !value.briefReported) {
        delete value.brief;
        value.count--;
      }
      return value;
    }, vault);
  }

  async report(day: string, usage: ProviderUsage, current: () => boolean) {
    await localRecord<DailyUsage>(this.host, 'usage/' + day, value => {
      if (!value?.brief || value.briefReported || !current()) return;
      const tokens = usage.input + usage.output;
      if (!Number.isSafeInteger(tokens) || tokens < 0) return;
      return { ...value, briefReported: true, tokens: value.tokens + tokens,
        reported: value.reported + Number(usage.inputReported !== false && usage.outputReported !== false) };
    });
  }
}
