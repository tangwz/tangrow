import type { BotHost } from './host';
import { providerUsage } from '../engine/providers/usage';
import type { ProviderUsage } from '../engine/providers/types';
import { withStore } from './storage/database';
import type { Waiting } from './brief-waiting';
import { load } from './store';

export type Limit = 20 | 40 | 60;
export type Job = 'brief' | 'knowledge' | 'other';
interface Retry { reason: 'local-files'; from: string; scope: string; due: number; claim?: string }
interface Usage {
  used: number; knowledge: number; brief: boolean; reservation?: string; tokens?: number; reported?: number;
  retry?: Retry; retried?: true; manual?: true;
}
interface Reservation { job: Job; reservation?: string; claim?: string; limit(): Limit; active(): boolean }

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
  store.put(value, 'usage/' + day);
}

// An interrupted release may be retried only by this live controller.
const unsent = new WeakMap<BotHost, { day: string; reservation: string; vault: string }>();

// Array keys cannot collide with string thread IDs. The transaction serializes
// different windows, and removal deletes this ledger with the rest of Bot.
async function ledger(host: BotHost, day: string, reserve?: Reservation) {
  const pending = unsent.get(host);
  if (pending && pending.day === day && pending.vault === host.vaultId()) {
    await releaseUnsent(host, day, pending.reservation, pending.vault);
  }
  let granted = false;
  let previous = { count: 0, brief: false, tokens: 0, reported: 0 };
  let usage: Usage = { used: 0, knowledge: 0, brief: false };
  await withStore(host, 'readwrite', store => {
    const key = ['budget', day];
    const legacy = store.get('usage/' + day);
    const read = store.get(key);
    read.onsuccess = () => {
      if (read.result !== undefined) usage = read.result;
      const prior = legacyUsage(legacy.result, usage);
      if (!prior) { store.transaction.abort(); return; }
      previous = prior;
      // A day started before this upgrade may have only the array ledger.
      if ((usage.used > 0 || legacy.result?.ownerBrief) && !prior.brief && (legacy.result?.mirrored !== usage.used
        || !!legacy.result?.ownerBrief !== usage.brief)) mirror(store, day, legacy, usage, prior);
      if (!reserve || !reserve.active() || !(usage.used + previous.count < reserve.limit())) return;
      if (reserve.job === 'brief') {
        if (previous.brief || usage.retried) return;
        if (reserve.claim) {
          if (usage.manual || !usage.brief || !usage.retry || usage.retry.claim !== reserve.claim || usage.retry.from !== usage.reservation) return;
          usage.retried = true;
          delete usage.retry;
        } else if (usage.brief) return;
      }
      if (reserve.job === 'knowledge' && !(usage.knowledge < 12)) return;
      usage.used++;
      if (reserve.job === 'brief') {
        usage.brief = true;
        if (reserve.reservation) usage.reservation = reserve.reservation;
        else delete usage.reservation;
      }
      if (reserve.job === 'knowledge') usage.knowledge++;
      mirror(store, day, legacy, usage, prior);
      store.put(usage, key);
      granted = true;
    };
  }, 'strict');
  return { usage, previous, granted };
}

export async function budget(host: BotHost, day: string, reserve?: Reservation) {
  const { usage, previous, granted } = await ledger(host, day, reserve);
  const retry = !previous.brief && usage.brief && !usage.retried && !usage.manual && usage.retry;
  const pending = retry && retry.reason === 'local-files' && retry.from && retry.from === usage.reservation && retry.claim === undefined
    && Number.isSafeInteger(retry.due) && retry.due > 0 ? retry : undefined;
  return { used: usage.used + previous.count, knowledge: usage.knowledge, brief: usage.brief || previous.brief, granted,
    ...(pending ? { pending } : {}) };
}

// Keep brief=true in both ledgers, including between attempts. A claim
// is single-use even if preparation is interrupted or no longer eligible.
type RetryAction =
  | { kind: 'manual' }
  | { kind: 'record'; from: string; scope: string; due: number }
  | { kind: 'claim'; from: string; claim?: string };

export async function updateBriefRetry(host: BotHost, day: string, action: RetryAction, current: () => boolean) {
  let updated = false;
  await withStore(host, 'readwrite', store => {
    const key = ['budget', day];
    // Another window may have prepared a manual brief before our first
    // reservation existed. Check that same store in this transaction.
    const latest = action.kind !== 'manual' ? store.get(['brief', 'latest']) : undefined;
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value: Usage = read.result ?? { used: 0, knowledge: 0, brief: false };
      if (!current() || value.manual) return;
      // A manual attempt can precede the first reservation or interrupt
      // an in-flight retry. It never charges quota or blocks the first slot.
      if (action.kind === 'manual' || latest?.result?.day === day) {
        delete value.retry;
        value.manual = true;
      } else if (!value.brief || value.retried || action.from !== value.reservation) return;
      else if (action.kind === 'record') {
        if (value.retry) return;
        value.retry = { reason: 'local-files', from: action.from, scope: action.scope, due: action.due };
      } else {
        if (!value.retry || value.retry.from !== action.from || value.retry.claim !== undefined) return;
        if (action.claim) value.retry.claim = action.claim;
        else delete value.retry;
      }
      store.put(value, key);
      updated = !value.manual;
    };
  }, 'strict', current);
  return updated;
}

// An automatic brief that is finished but not shown yet.
export const WAITING_BRIEF = ['brief', 'waiting'];

function granted(host: BotHost) {
  const grants = load(host);
  return !!grants && grants !== 'removing';
}

export function saveWaitingBrief(host: BotHost, waiting: Waiting, current: () => boolean) {
  return withStore(host, 'readwrite', store => { store.put(waiting, WAITING_BRIEF); }, 'strict', current);
}

export function removeWaitingBrief(host: BotHost, id: string) {
  return withStore(host, 'readwrite', store => {
    const read: IDBRequest<Waiting | undefined> = store.get(WAITING_BRIEF);
    read.onsuccess = () => { if (read.result?.id === id) store.delete(WAITING_BRIEF); };
  }, 'strict', () => granted(host));
}

// The manual action and this delivery use the same store. A retry that
// was already handed off stays charged but cannot replace a manual result.
// A saved brief is delivered once: whoever removes the waiting copy shows it.
export type Delivery = 'wait' | 'replaced' | 'saved';
export async function deliverAutomaticBrief(host: BotHost, { id, brief }: Waiting, saved: boolean, ready: () => boolean,
  write: (store: IDBObjectStore) => void): Promise<Delivery> {
  let outcome: Delivery = 'wait';
  await withStore(host, 'readwrite', store => {
    const usage: IDBRequest<Usage | undefined> = store.get(['budget', brief.day]);
    const waiting: IDBRequest<Waiting | undefined> = store.get(WAITING_BRIEF);
    waiting.onsuccess = () => {
      if (!ready()) return;
      const mine = waiting.result?.id === id;
      if (mine) store.delete(WAITING_BRIEF);
      if ((usage.result?.retried && usage.result.manual) || (saved && !mine)) { outcome = 'replaced'; return; }
      write(store);
      outcome = 'saved';
    };
  }, 'strict');
  return outcome;
}

function measured({ used, tokens, reported }: Usage) {
  if (!Number.isSafeInteger(used) || used < 0) return;
  if (tokens === undefined && reported === undefined) return { tokens: 0, reported: 0 };
  if (tokens === undefined || reported === undefined || !Number.isSafeInteger(tokens) || tokens < 0
    || !Number.isSafeInteger(reported) || reported < 0 || reported > used) return;
  return { tokens, reported };
}

export async function dailyUsage(host: BotHost, day: string) {
  const { usage, previous } = await ledger(host, day);
  const current = measured(usage);
  const used = usage.used + previous.count;
  const tokens = previous.tokens + (current?.tokens ?? 0);
  const reported = previous.reported + (current?.reported ?? 0);
  const available = tokens > 0 || reported > 0 || (current && usage.tokens !== undefined);
  return available && Number.isSafeInteger(tokens) ? { used, tokens, reported } : { used, tokens: undefined, reported: 0 };
}

async function recordUsage(host: BotHost, day: string, vault: string, consent: string,
  added: { input?: number; output?: number }, progress: { partialStored: boolean }) {
  const current = () => {
    if (host.vaultId() !== vault) return false;
    const auth = load(host);
    return !!auth && auth !== 'removing' && auth.briefConsent === consent;
  };
  await withStore(host, 'readwrite', store => {
    const key = ['budget', day];
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value = read.result;
      if (!value || !current()) return;
      const previous = measured(value);
      if (!previous || previous.reported >= value.used) return;
      const tokens = previous.tokens + (added.input ?? 0) + (added.output ?? 0);
      if (!Number.isSafeInteger(tokens)) return;
      const full = added.input !== undefined && added.output !== undefined;
      value.tokens = tokens;
      value.reported = previous.reported + Number(full || progress.partialStored);
      store.put(value, key);
      if (!full) store.transaction.addEventListener('complete', () => { progress.partialStored = true; });
    };
  }, 'strict', current);
}

export function requestWithUsage(host: BotHost): BotHost['request'] {
  const send = host.request;
  if (!send) return;
  return async (connection, request, dispatch, background) => {
    if (!background) return send.call(host, connection, request, dispatch, background);
    const day = host.today();
    const vault = host.vaultId();
    const auth = load(host);
    let dispatched = false;
    let notified = false;
    const progress = { inputSeen: false, outputSeen: false, partialStored: false };
    function report(raw?: ProviderUsage) {
      const usage = providerUsage(raw?.inputReported === false ? undefined : raw?.input,
        raw?.outputReported === false ? undefined : raw?.output, raw?.costUsd);
      if (!dispatched || !auth || auth === 'removing' || !auth.briefConsent) return usage;
      const input = !progress.inputSeen && usage.inputReported !== false ? usage.input : undefined;
      const output = !progress.outputSeen && usage.outputReported !== false ? usage.output : undefined;
      if (input === undefined && output === undefined) return usage;
      progress.inputSeen ||= input !== undefined;
      progress.outputSeen ||= output !== undefined;
      void recordUsage(host, day, vault, auth.briefConsent, { input, output }, progress).catch(() => {});
      return usage;
    }
    const result = await send.call(host, connection, {
      ...request, onUsage: raw => {
        if (!dispatched || (progress.inputSeen && progress.outputSeen)) return;
        const usage = report(raw);
        if (notified) return;
        notified = true;
        request.onUsage?.(usage);
      }
    }, () => {
      const handoff = dispatch();
      void handoff.then(() => { dispatched = true; }, () => {});
      return handoff;
    }, true);
    return { json: result.json, usage: report(result.usage) };
  };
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
    const legacy = store.get('usage/' + day);
    const read: IDBRequest<Usage | undefined> = store.get(key);
    read.onsuccess = () => {
      const value = read.result;
      if (!current() || !value?.brief || value.reservation !== reservation || !(value.used > 0)) return;
      const prior = legacyUsage(legacy.result, value);
      if (!prior) { store.transaction.abort(); return; }
      value.used--;
      // A refused second handoff releases only that extra slot.
      value.brief = value.retried === true;
      delete value.retry;
      delete value.reservation;
      mirror(store, day, legacy, value, prior);
      store.put(value, key);
    };
  }, 'strict', current);
  if (unsent.get(host)?.reservation === reservation) unsent.delete(host);
}
