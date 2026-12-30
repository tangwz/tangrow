import type { Brief } from '../brief';
import type { BotHost } from '../host';
import { deleteWaiting, getLatest, getWaiting } from './briefs';
import { withStore, type SharedTransaction } from './database';

export interface Retry {
  reason: 'local-files' | 'network';
  from: string;
  scope: string;
  /** Earliest local retry, or the start of the failed network request. */
  due: number;
  offline?: true;
  claim?: string;
}
interface Usage {
  used: number; knowledge: number; brief: boolean; reservation?: string; tokens?: number; reported?: number;
  retry?: Retry; retried?: true; manual?: true;
}

const budgetKey = (day: string) => ['budget', day];
const legacyKey = (day: string) => 'usage/' + day;

function legacyUsage(value: unknown, usage: Usage) {
  if (value === undefined) return { count: 0, brief: false, tokens: 0, reported: 0 };
  if (!value || typeof value !== 'object') return null;
  const { count, tokens, reported, brief, mirrored = 0, ownerBrief } = value as Record<string, unknown>;
  if (typeof count !== 'number' || typeof tokens !== 'number' || typeof reported !== 'number'
    || ![count, tokens, reported].every(n => Number.isSafeInteger(n) && n >= 0)
    || count > 60 || reported > count || brief !== undefined && brief !== true) return null;
  // An array-only window can refund its brief without touching this copy.
  // It can release just one slot. Other decreases remain invalid.
  const refunded = ownerBrief === true && !usage.brief;
  if (typeof mirrored !== 'number' || !Number.isSafeInteger(mirrored) || mirrored < 0 || mirrored > usage.used + Number(refunded)
    || mirrored > count - reported || (ownerBrief !== undefined && (ownerBrief !== true || !brief || !mirrored))) return null;
  return { count: count - mirrored, brief: brief === true && !ownerBrief, tokens, reported };
}

// The earlier scheduler reads only the string key and preserves extra fields.
// Reflect the new count there for admission, then subtract that same portion
// on reads. Never take ownership of an earlier scheduler's brief or refund.
function mirror(store: IDBObjectStore, day: string, legacy: IDBRequest, usage: Usage, prior: { count: number; brief: boolean }) {
  if (prior.brief) return;
  const value = { tokens: 0, reported: 0, ...legacy.result, count: prior.count + usage.used, mirrored: usage.used };
  if (usage.brief) {
    value.brief = true;
    value.ownerBrief = true;
  } else {
    delete value.brief;
    delete value.ownerBrief;
  }
  store.put(value, legacyKey(day));
}

// Array keys cannot collide with string thread IDs. The transaction serializes
// different windows, and removal deletes this ledger with the rest of Bot.
export async function updateBudget(host: BotHost, day: string,
  reserve: (usage: Usage, previous: { count: number; brief: boolean }, shared: SharedTransaction) => boolean) {
  let granted = false;
  let previous = { count: 0, brief: false, tokens: 0, reported: 0 };
  let usage: Usage = { used: 0, knowledge: 0, brief: false };
  await withStore(host, 'readwrite', store => {
    const key = budgetKey(day);
    const legacy = store.get(legacyKey(day));
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result !== undefined) usage = read.result;
      const prior = legacyUsage(legacy.result, usage);
      if (!prior) { store.transaction.abort(); return; }
      previous = prior;
      // A day started before this upgrade may have only the array ledger.
      if ((usage.used > 0 || legacy.result?.ownerBrief) && !prior.brief && (legacy.result?.mirrored !== usage.used
        || !!legacy.result?.ownerBrief !== usage.brief)) mirror(store, day, legacy, usage, prior);
      if (!reserve(usage, previous, store)) return;
      mirror(store, day, legacy, usage, prior);
      store.put(usage, key);
      granted = true;
    };
  }, 'strict');
  return { usage, previous, granted };
}

export function changeRetry(host: BotHost, day: string, checkLatest: boolean, current: () => boolean,
  change: (value: Usage, latest: () => Brief | undefined) => boolean) {
  return withStore(host, 'readwrite', store => {
    const key = budgetKey(day);
    // Another window may have prepared a manual brief before our first
    // reservation existed. Check that same store in this transaction.
    const latest = checkLatest ? getLatest(store) : undefined;
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value: Usage = read.result ?? { used: 0, knowledge: 0, brief: false };
      if (change(value, () => latest?.result)) store.put(value, key);
    };
  }, 'strict', current);
}

export function takeWaitingBrief(host: BotHost, brief: Brief, id: string, ready: () => boolean,
  deliver: (usage: Usage | undefined, mine: boolean, shared: SharedTransaction) => void) {
  return withStore(host, 'readwrite', store => {
    const usage: IDBRequest<Usage | undefined> = store.get(budgetKey(brief.day));
    const waiting = getWaiting(store);
    waiting.onsuccess = () => {
      if (!ready()) return;
      const mine = waiting.result?.id === id;
      if (mine) deleteWaiting(store);
      deliver(usage.result, mine, store);
    };
  }, 'strict');
}

export function measured({ used, tokens, reported }: Usage) {
  if (!Number.isSafeInteger(used) || used < 0) return;
  if (tokens === undefined && reported === undefined) return { tokens: 0, reported: 0 };
  if (tokens === undefined || reported === undefined || !Number.isSafeInteger(tokens) || tokens < 0
    || !Number.isSafeInteger(reported) || reported < 0 || reported > used) return;
  return { tokens, reported };
}

export function changeUsage(host: BotHost, day: string, current: () => boolean,
  change: (value: Usage | undefined) => 'partial' | 'full' | undefined, partialStored: () => void) {
  return withStore(host, 'readwrite', store => {
    const key = budgetKey(day);
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value = read.result;
      const report = change(value);
      if (!report) return;
      store.put(value, key);
      if (report === 'partial') store.transaction.addEventListener('complete', partialStored);
    };
  }, 'strict', current);
}

export function refundBudget(host: BotHost, day: string, current: () => boolean,
  matches: (value: Usage) => boolean, refund: (value: Usage, shared: SharedTransaction) => void) {
  return withStore(host, 'readwrite', store => {
    const key = budgetKey(day);
    const legacy = store.get(legacyKey(day));
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value = read.result;
      if (!current() || !value || !matches(value)) return;
      const prior = legacyUsage(legacy.result, value);
      if (!prior) { store.transaction.abort(); return; }
      refund(value, store);
      mirror(store, day, legacy, value, prior);
      store.put(value, key);
    };
  }, 'strict', current);
}
