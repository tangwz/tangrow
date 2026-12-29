import type { BotHost } from '../src/bot/host';
import { BriefPlan } from '../src/bot/brief-plan';
import { budget, type Job } from '../src/bot/budget';
import { readGrant, storedVersion, type BriefScope } from '../src/bot/gate';
import { changeSchedule, schedule, type Permit, type Schedule } from '../src/bot/scheduler';
import { dayKey } from '../src/model';

// The product no longer has this driver: briefs use BriefPlan, the other work charges the budget itself.
// Older tests still ask it for permits, to charge the budget or to run a brief without the panel.
export class Scheduler extends BriefPlan {
  constructor(host: BotHost, clock: Pick<NonNullable<BotHost['automatic']>, 'now' | 'desktop' | 'quiet'>) { super(host, clock, () => schedule(host)); }

  settings() {
    const value = schedule(this.host);
    return { ...value, briefDisabled: !value.active, timeDisabled: !value.active || !value.brief };
  }

  change(patch: Partial<Schedule>) {
    const next = changeSchedule(this.host, patch);
    if (!next.active) this.controller?.abort();
    this.recheck?.();
  }

  override async tick<T>(job: Job, prepare: (permit: Permit) => Promise<T>, spent?: (pending: boolean) => Promise<void>,
    beginBrief?: () => BriefScope | undefined): Promise<T | undefined> {
    if (job === 'brief') return super.tick(job, prepare, spent, beginBrief);
    const day = dayKey(this.clock.now().getTime());
    const initial = this.settings(), auth = storedVersion(this.host);
    const vault = this.host.vaultId();
    const valid = () => !this.stopped && !this.controller?.signal.aborted && this.clock.desktop() && vault === this.host.vaultId()
      && this.host.today() === day && dayKey(this.clock.now().getTime()) === day && !!readGrant(this.host)
      && storedVersion(this.host) === auth && this.settings().active && this.settings().epoch === initial.epoch;
    const active = () => valid() && !this.clock.quiet();
    if (this.controller || !active() || !this.host.index().ready) return;
    const { signal } = this.controller = new AbortController();
    let steps = 0;
    const step = async () => {
      if (job !== 'other' || steps >= 6 || !active()) throw new Deferred();
      steps++;
      granted = (await budget(this.host, day, { job, limit: () => this.settings().limit, active })).granted;
      if (!granted || !active()) throw new Deferred();
    };
    let attempted = false;
    let granted = false;
    const dispatch = async (check?: () => void) => {
      if (attempted || !active()) throw new Deferred();
      attempted = true;
      granted = (await budget(this.host, day, { job, limit: () => this.settings().limit, active })).granted;
      if (!granted) throw new Deferred();
      if (!active()) throw new Deferred();
      try { check?.(); } catch (error) { granted = false; throw error; }
    };
    try {
      const usage = await budget(this.host, day);
      if (!active() || usage.used >= this.settings().limit
        || (job === 'knowledge' && usage.knowledge >= 12)) return;
      const result = await prepare({ day, signal, dispatch, step: job === 'other' ? step : undefined });
      if (granted && valid()) return result;
    } catch (error) {
      if (!(error instanceof Deferred) && !signal.aborted) throw error;
    } finally {
      this.controller = undefined;
    }
  }
}

class Deferred extends Error {}
