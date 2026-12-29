import type { BotHost } from './host';
import { providerUsage } from '../engine/providers/usage';
import type { ProviderUsage } from '../engine/providers/types';
import { removeWaiting } from './storage/briefs';
import type { SharedTransaction } from './storage/database';
import { changeRetry, changeUsage, measured, refundBudget, takeWaitingBrief, updateBudget } from './storage/budget';
import type { Waiting } from './brief-waiting';
import { load } from './store';

export type Limit = 20 | 40 | 60;
export type Job = 'brief' | 'knowledge' | 'other';
interface Reservation {
  job: Job; reservation?: string; claim?: string; limit(): Limit; active(): boolean;
  stagePile?(shared: SharedTransaction): void; stageDraft?(shared: SharedTransaction): void;
}

// An interrupted release may be retried only by this live controller.
const unsent = new WeakMap<BotHost, { day: string; reservation: string; vault: string }>();

async function ledger(host: BotHost, day: string, reserve?: Reservation) {
  const pending = unsent.get(host);
  if (pending && pending.day === day && pending.vault === host.vaultId()) {
    await releaseUnsent(host, day, pending.reservation, pending.vault);
  }
  return updateBudget(host, day, (usage, previous, shared) => {
    if (!reserve || !reserve.active() || !(usage.used + previous.count < reserve.limit())) return false;
    if (reserve.job === 'brief') {
      if (previous.brief || usage.retried) return false;
      if (reserve.claim) {
        if (usage.manual || !usage.brief || !usage.retry || usage.retry.claim !== reserve.claim || usage.retry.from !== usage.reservation) return false;
        usage.retried = true;
        delete usage.retry;
      } else if (usage.brief) return false;
    }
    if (reserve.job === 'knowledge' && !(usage.knowledge < 12)) return false;
    if (reserve.job === 'other') reserve.stageDraft?.(shared);
    usage.used++;
    if (reserve.job === 'brief') {
      usage.brief = true;
      if (reserve.reservation) usage.reservation = reserve.reservation;
      else delete usage.reservation;
    }
    if (reserve.job === 'knowledge') {
      usage.knowledge++;
      reserve.stagePile?.(shared);
    }
    return true;
  });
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
  await changeRetry(host, day, action.kind !== 'manual', current, (value, latest) => {
    if (!current() || value.manual) return false;
    // A manual attempt can precede the first reservation or interrupt
    // an in-flight retry. It never charges quota or blocks the first slot.
    if (action.kind === 'manual' || latest()?.day === day) {
      delete value.retry;
      value.manual = true;
    } else if (!value.brief || value.retried || action.from !== value.reservation) return false;
    else if (action.kind === 'record') {
      if (value.retry) return false;
      value.retry = { reason: 'local-files', from: action.from, scope: action.scope, due: action.due };
    } else {
      if (!value.retry || value.retry.from !== action.from || value.retry.claim !== undefined) return false;
      if (action.claim) value.retry.claim = action.claim;
      else delete value.retry;
    }
    updated = !value.manual;
    return true;
  });
  return updated;
}

export { saveWaitingBrief, WAITING_BRIEF } from './storage/briefs';

function granted(host: BotHost) {
  const grants = load(host);
  return !!grants && grants !== 'removing';
}

export function removeWaitingBrief(host: BotHost, id: string) {
  return removeWaiting(host, id, () => granted(host));
}

// The manual action and this delivery use the same store. A retry that
// was already handed off stays charged but cannot replace a manual result.
// A saved brief is delivered once: whoever removes the waiting copy shows it.
export type Delivery = 'wait' | 'replaced' | 'saved';
export async function deliverAutomaticBrief(host: BotHost, { id, brief }: Waiting, saved: boolean, ready: () => boolean,
  write: (shared: SharedTransaction) => void): Promise<Delivery> {
  let outcome: Delivery = 'wait';
  await takeWaitingBrief(host, brief, id, ready, (usage, mine, shared) => {
    if ((usage?.retried && usage.manual) || (saved && !mine)) { outcome = 'replaced'; return; }
    write(shared);
    outcome = 'saved';
  });
  return outcome;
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
  await changeUsage(host, day, current, value => {
    if (!value || !current()) return;
    const previous = measured(value);
    if (!previous || previous.reported >= value.used) return;
    const tokens = previous.tokens + (added.input ?? 0) + (added.output ?? 0);
    if (!Number.isSafeInteger(tokens)) return;
    const full = added.input !== undefined && added.output !== undefined;
    value.tokens = tokens;
    value.reported = previous.reported + Number(full || progress.partialStored);
    return full ? 'full' : 'partial';
  }, () => { progress.partialStored = true; });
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
  await refundBudget(host, day, current, value => !!value.brief && value.reservation === reservation && value.used > 0, value => {
    value.used--;
    // A refused second handoff releases only that extra slot.
    value.brief = value.retried === true;
    delete value.retry;
    delete value.reservation;
  });
  if (unsent.get(host)?.reservation === reservation) unsent.delete(host);
}
