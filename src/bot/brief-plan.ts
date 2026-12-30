import { AgentSetupBlocked, ProviderError } from '../engine/providers/types';
import { digest } from '../engine/chat';
import { dayKey } from '../model';
import { budget, releaseUnsent, updateBriefRetry } from './budget';
import { briefAccess, readGrant, running, storedVersion, type BriefScope } from './gate';
import { localBriefTool, retryDue } from './brief-access';
import type { Retry } from './storage/budget';
import type { BotHost } from './host';
import type { Permit, Schedule } from './scheduler';
import { windowLock } from './window-lock';
import { readBriefs } from './storage/briefs';
import { plan } from './work-plan';

type Clock = Omit<NonNullable<BotHost['automatic']>, 'watch'>;
export const briefLock = (host: BotHost) => host.pile && windowLock('tangrow:brief:' + host.vaultId());

// Probe inside preparing. The caller must leave it before joining the queue.
export async function otherBrief(host: BotHost, signal: AbortSignal) {
  const lock = briefLock(host);
  // Shared probes must not make two idle producers wait for each other.
  if (lock && !await lock(async held => !!held, { ifAvailable: true, mode: 'shared' })) {
    return () => lock(async () => {}, { signal, mode: 'shared' });
  }
}

class Deferred extends Error {}

export class BriefPlan {
  protected controller?: AbortController;
  protected stopped = false;
  recheck?: () => void;
  private preparing;

  constructor(protected host: BotHost, protected clock: Clock, private settingsNow: () => Schedule) {
    this.preparing = host.pile?.preparing?.bind(host.pile);
  }

  stop() { this.stopped = true; this.controller?.abort(); }

  async tick<T>(job: 'brief', prepare: (permit: Permit) => Promise<T>, spent?: (pending: boolean, reason?: Retry['reason']) => Promise<void>,
    beginBrief?: () => BriefScope | undefined, save?: (result: T) => Promise<void>): Promise<T | undefined> {
    const { host, clock, settingsNow } = this;
    const day = dayKey(clock.now().getTime());
    const due = (usage?: Awaited<ReturnType<typeof budget>>, delivered = false) => {
      const now = clock.now().getTime(), retry = retryDue(clock, usage?.pending);
      return plan({ now, desktop: clock.desktop(), settings: settingsNow(), quiet: !!usage && clock.quiet(), running: new Set(),
        usage: usage ?? { used: 0, knowledge: 0 },
        records: new Map([[job, { kind: job, day, state: delivered ? 'done' : usage?.brief && !retry ? 'sent' : 'todo', due: retry }]]),
        candidates: retry && now < retry ? [] : [{ kind: job, id: job, day }]
      }).model === job;
    };
    const eligible = () => !this.stopped && host.today() === day && !!readGrant(host) && due();
    if (this.controller || !eligible() || clock.quiet()) return;
    const index = host.index();
    if (!index.ready) return;
    const scope = beginBrief?.(), initial = settingsNow(), vault = host.vaultId();
    const auth = scope ? undefined : storedVersion(host);
    const exclusions = JSON.stringify(index.exclusions);
    const { signal } = this.controller = new AbortController();
    const retryScope = (reason: Retry['reason']) => {
      const grants = briefAccess(host)?.grants;
      if (grants?.automaticBrief !== true || (reason === 'local-files' && !localBriefTool(grants.connection))) return;
      // Lookup-only folders are not a grant to read them in the background.
      return digest(JSON.stringify([vault, day, grants.briefConsent, grants.connection, grants.recipient, grants.model,
        grants.folders, grants.memory, grants.log, grants.proactive, initial.epoch, initial.briefEpoch, initial.time, initial.weekends, exclusions]));
    };
    const sameExclusions = () => JSON.stringify(host.index().exclusions) === exclusions;
    let claim: string | undefined, reservation: string | undefined;
    let retry: Retry | undefined;
    let dispatchedAt = 0, offlineAtDispatch = false;
    let used = 0, granted = false;
    const authorized = () => {
      if (signal.aborted || vault !== host.vaultId()) return false;
      if (scope ? !scope.current() : storedVersion(host) !== auth) return false;
      return running(settingsNow, initial).brief;
    };
    const valid = () => authorized() && eligible();
    const active = () => valid() && !clock.quiet() && (!retry || retryScope(retry.reason) === retry.scope && !!retryDue(clock, retry));
    const limit = () => settingsNow().limit;
    const dispatch = async (check?: () => void) => {
      if (reservation || !active()) throw new Deferred();
      reservation = crypto.randomUUID();
      const charged = await budget(host, day, { job, reservation, claim, limit, active });
      granted = charged.granted;
      used = charged.used;
      if (!granted) throw new Deferred();
      try {
        if (!active() || (claim && (!sameExclusions() || used > limit()))) throw new Deferred();
        check?.();
        dispatchedAt = clock.now().getTime();
        offlineAtDispatch = clock.online?.() === false;
      } catch (error) {
        granted = false;
        await releaseUnsent(host, day, reservation, vault);
        throw error;
      }
    };
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    signal.addEventListener('abort', () => release(), { once: true });
    this.recheck = () => { if (!authorized()) this.controller?.abort(); };
    try {
      const lock = briefLock(host);
      if (lock && this.preparing) {
        // Keep the brief lock past the producer callback, never the other way round.
        const take = () => new Promise<boolean>((resolve, reject) => {
          if (signal.aborted) return resolve(false);
          void lock(async held => { resolve(!!held); if (held) await done; }, { ifAvailable: true }).catch(reject);
        });
        while (!await Promise.race([this.preparing(take), done])) {
          if (!valid()) return;
          await lock(async () => {}, { signal, mode: 'shared' });
          if (!valid()) return;
        }
        if (!valid() || !host.index().ready) return;
      }
      const usage = await budget(host, day);
      used = usage.used;
      if (!active()) return;
      // A foreground refresh in another window can finish without charging the ledger.
      const latest = lock && !usage.brief ? (await readBriefs(host)).brief : undefined;
      const { pending } = usage;
      if (pending) {
        const scope = retryScope(pending.reason);
        const eligible = !!scope && pending.scope === scope && used < limit();
        if (eligible && !due(usage)) {
          if (pending.reason === 'network' && !pending.offline && clock.online?.() === false) {
            await updateBriefRetry(host, day, { kind: 'offline', from: pending.from }, valid);
          }
          await spent?.(true, pending.reason);
          return;
        }
        // Claim before reading tasks. Even an interrupted retry is single-use.
        const ticket = eligible ? crypto.randomUUID() : undefined;
        const won = await updateBriefRetry(host, day, { kind: 'claim', from: pending.from, claim: ticket },
          () => valid() && (!ticket || pending.reason !== 'network' || !clock.quiet() && !!retryDue(clock, pending)));
        if (!ticket || !won) {
          // A lost connection or a quiet period can defer the claim inside the transaction.
          if (ticket && pending.reason === 'network' && (!retryDue(clock, pending) || clock.quiet())) return;
          await spent?.(false);
          return;
        }
        claim = ticket;
        retry = pending;
      }
      if (!active()) return;
      const delivered = latest?.day === day && latest.consent === readGrant(host)?.briefConsent && Array.isArray(latest.tasks);
      if (!due(usage, delivered)) {
        if (usage.brief || delivered) await spent?.(false);
        return;
      }
      const result = await prepare({ day, signal, dispatch });
      if (granted && valid()) { await save?.(result); return result; }
    } catch (error) {
      // Local exits (including CLI timeouts) are ambiguous. A later outage
      // cannot turn an online tool failure into a network retry.
      const network = error instanceof ProviderError && error.code === 'network';
      const offline = network && (offlineAtDispatch || clock.online?.() === false);
      const reason = error instanceof AgentSetupBlocked ? 'local-files'
        : network && (error.networkSource === 'transport' || (error.networkSource === 'agent' && offline)) ? 'network' : undefined;
      if (reason && granted && reservation && !claim && valid()) {
        const due = reason === 'network' ? dispatchedAt : clock.now().getTime() + 60_000;
        const scope = retryScope(reason);
        const pending = !!scope && dayKey(due) === day && used < limit()
          && await updateBriefRetry(host, day, { kind: 'record', reason, from: reservation, scope, due,
            offline: offline || undefined },
            () => valid() && retryScope(reason) === scope && sameExclusions());
        if (active()) await spent?.(pending, reason);
        return;
      }
      if (claim && granted && valid() && !clock.quiet()) await spent?.(false);
      if (!(error instanceof Deferred) && !signal.aborted) throw error;
    } finally {
      release();
      this.controller = this.recheck = undefined;
      if (claim && !granted && valid()) await spent?.(false);
    }
  }
}
