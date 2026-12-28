import { AgentSetupBlocked } from '../engine/providers/types';
import { digest } from '../engine/chat';
import { dayKey } from '../model';
import { budget, releaseUnsent, updateBriefRetry, type Job, type Limit } from './budget';
import { briefAccess, localBriefTool } from './brief-access';
import type { BotHost } from './host';
import { load, SCHEDULE_KEY } from './store';

export interface Schedule {
  setting?: import('./brief-settings').SettingReceipt;
  questions?: boolean;
  questionEpoch?: string;
  epoch?: string;
  briefEpoch?: string;
  skipBriefDay?: string;
  active: boolean;
  brief: boolean;
  time: string;
  weekends: boolean;
  limit: Limit;
}
const defaults: Schedule = { active: true, brief: true, time: '08:30', weekends: true, limit: 40 };

function validate(value: Schedule) {
  if (value.skipBriefDay !== undefined && (typeof value.skipBriefDay !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value.skipBriefDay))) throw new Error('Invalid brief day');
  if (value.questions !== undefined && typeof value.questions !== 'boolean') throw new Error('Invalid follow-up schedule');
  if (typeof value.active !== 'boolean' || typeof value.brief !== 'boolean' || typeof value.weekends !== 'boolean'
    || typeof value.time !== 'string' || ![20, 40, 60].includes(value.limit) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new Error('Invalid Bot schedule');
  return value;
}

interface Clock {
  now(): Date;
  desktop(): boolean;
  quiet(): boolean;
}

export interface Permit {
  day: string;
  signal: AbortSignal;
  dispatch(check?: () => void): Promise<void>;
  step?(): Promise<void>;
  /** Takes over the checks before delivery: the brief is kept until the user can see it. */
  hold?(receipt: import('./brief-waiting').Receipt): void;
}

export function schedule(host: BotHost) {
  try {
    const current = host.loadLocal(SCHEDULE_KEY);
    if (current != null) return validate(current as Schedule);
    const access = host.ownerTrial && load(host, true);
    const previous = access && access !== 'removing' && access.legacySettings?.briefing;
    if (!previous || typeof previous !== 'object') return { ...defaults };
    const { proactive, daily, time, limit } = previous as Record<string, unknown>;
    return validate({ ...defaults, active: proactive, brief: daily, time, limit } as Schedule);
  }
  catch {
    // Corrupt preferences must not start work or hide the removal controls.
    return { ...defaults, active: false, brief: false };
  }
}

export function changeSchedule(host: BotHost, patch: Partial<Schedule>,
  confirmed?: { record?: Omit<import('./brief-settings').SettingReceipt, 'epoch'> }) {
  const { active, brief, time, weekends, limit, epoch, briefEpoch, questions, questionEpoch, setting, skipBriefDay } = schedule(host);
  const next: Schedule = validate({
    questions: active ? patch.questions ?? questions : questions,
    active: patch.active ?? active, limit: patch.limit ?? limit,
    brief: active ? patch.brief ?? brief : brief,
    time: confirmed || (active && brief) ? patch.time ?? time : time,
    weekends: patch.weekends ?? weekends
  });
  // Only an explicit resume skips a missed slot. A normal late startup
  // can still prepare today's brief. No budget reservation is needed to skip.
  const now = host.automatic?.now();
  if (now) {
    const today = dayKey(now.getTime());
    const reached = now.toTimeString().slice(0, 5) >= next.time;
    if (skipBriefDay === today && (time === next.time || reached)) next.skipBriefDay = today;
    if ((!active || !brief) && next.active && next.brief && reached) {
      const auth = load(host);
      if (auth && auth !== 'removing' && auth.automaticBrief) next.skipBriefDay = today;
    }
  }
  next.questionEpoch = questions !== next.questions ? crypto.randomUUID() : questionEpoch;
  next.epoch = active !== next.active ? crypto.randomUUID() : epoch;
  next.briefEpoch = brief !== next.brief || time !== next.time || weekends !== next.weekends ? crypto.randomUUID() : briefEpoch;
  if (confirmed?.record && next.briefEpoch) next.setting = { ...confirmed.record, epoch: next.briefEpoch };
  else if (!confirmed && setting && setting.epoch === next.briefEpoch && next[setting.key] === setting.after) next.setting = setting;
  host.saveLocal(SCHEDULE_KEY, next);
  return next;
}

export class Scheduler {
  private running?: { job: Job; controller: AbortController };
  private stopped = false;

  constructor(private host: BotHost, private clock: Clock) {}

  settings() {
    const value = schedule(this.host);
    return { ...value, briefDisabled: !value.active, timeDisabled: !value.active || !value.brief };
  }

  change(patch: Partial<Schedule>) {
    const { time, weekends } = this.settings();
    const next = changeSchedule(this.host, patch);
    if (!next.active || (this.running?.job === 'brief' && (!next.brief || time !== next.time || weekends !== next.weekends))) {
      this.running?.controller.abort();
    }
  }

  stop() {
    this.stopped = true;
    this.running?.controller.abort();
  }

  private eligible(job: Job, day: string) {
    const now = this.clock.now();
    if (this.stopped || !this.clock.desktop() || day !== dayKey(now.getTime()) || this.host.today() !== day) return false;
    const auth = load(this.host);
    if (!auth || auth === 'removing') return false;
    const s = this.settings();
    if (!s.active || job !== 'brief') return s.active;
    return s.brief && s.skipBriefDay !== day && (s.weekends || ![0, 6].includes(now.getDay())) && now.toTimeString().slice(0, 5) >= s.time;
  }

  // A local check-in has no provider dispatch and consumes no model quota.
  // Revalidate inside the IndexedDB transaction and before displaying a question.
  localCheck() {
    const day = this.host.today();
    const initial = this.settings();
    const grants = load(this.host);
    const valid = () => {
      const state = this.settings();
      const current = load(this.host);
      return !!grants && grants !== 'removing' && !!grants.briefConsent && grants.followUps === true
        && !!current && current !== 'removing' && current.followUps === true && current.briefConsent === grants.briefConsent
        && this.eligible('other', day) && initial.active && state.epoch === initial.epoch;
    };
    const canAsk = () => valid() && initial.questions !== false && this.settings().questionEpoch === initial.questionEpoch
      && !this.clock.quiet();
    return { day, valid, canAsk };
  }

  // Caller supplies a tick on layout/index readiness, wake and clock changes.
  // Each dispatch uses a daily slot. Only a confirmed transient failure
  // before local launch can schedule a second attempt, never an unknown send.
  // Manual refresh bypasses the scheduler.
  async tick<T>(job: Job, prepare: (permit: Permit) => Promise<T>, spent?: (pending: boolean) => Promise<void>): Promise<T | undefined> {
    const day = dayKey(this.clock.now().getTime());
    if (this.running || !this.eligible(job, day) || this.clock.quiet()) return;
    const index = this.host.index();
    if (!index.ready) return;
    const controller = new AbortController();
    this.running = { job, controller };
    const { signal } = controller;
    const initial = this.settings();
    const auth = JSON.stringify(load(this.host));
    const vault = this.host.vaultId();
    const exclusions = job === 'brief' ? JSON.stringify(index.exclusions) : '';
    const localScope = () => {
      const grants = briefAccess(this.host)?.grants;
      if (grants?.automaticBrief !== true || !localBriefTool(grants.connection)) return;
      // Lookup-only folders are not a grant to read them in the background.
      return digest(JSON.stringify([vault, day, grants.briefConsent, grants.connection, grants.recipient, grants.model,
        grants.folders, grants.memory, grants.log, grants.proactive, initial.epoch, initial.briefEpoch, initial.time, initial.weekends, exclusions]));
    };
    const sameExclusions = () => JSON.stringify(this.host.index().exclusions) === exclusions;
    let claim: string | undefined;
    let reservation: string | undefined;
    let used = 0;
    const valid = () => {
      if (signal.aborted || vault !== this.host.vaultId() || !this.eligible(job, day) || JSON.stringify(load(this.host)) !== auth) return false;
      const current = this.settings();
      return current.epoch === initial.epoch && (job !== 'brief' || current.briefEpoch === initial.briefEpoch);
    };
    const active = () => valid() && !this.clock.quiet() && (!claim || !!localScope());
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
      reservation = job === 'brief' ? crypto.randomUUID() : undefined;
      const charged = await budget(this.host, day, { job, reservation, claim, limit: () => this.settings().limit, active });
      granted = charged.granted;
      used = charged.used;
      if (!granted) throw new Deferred();
      try {
        if (!active() || (claim && (!sameExclusions() || used > this.settings().limit))) throw new Deferred();
        check?.();
      } catch (error) {
        granted = false;
        if (reservation) {
          await releaseUnsent(this.host, day, reservation, vault);
        }
        throw error;
      }
    };
    try {
      const usage = await budget(this.host, day);
      used = usage.used;
      if (job === 'brief' && usage.brief && active()) {
        const pending = usage.pending;
        if (!pending) { await spent?.(false); return; }
        const scope = localScope();
        const eligible = !!scope && pending.scope === scope && used < this.settings().limit;
        if (eligible && this.clock.now().getTime() < pending.due) { await spent?.(true); return; }
        // Consume the opportunity *before* preparation. A busy provider,
        // closed window, empty task set or failed recheck must not loop.
        const ticket = eligible ? crypto.randomUUID() : undefined;
        const won = await updateBriefRetry(this.host, day, { kind: 'claim', from: pending.from, claim: ticket }, valid);
        if (!ticket || !won) { await spent?.(false); return; }
        claim = ticket;
      }
      if (!active() || usage.used >= this.settings().limit
        || (job === 'knowledge' && usage.knowledge >= 12)) return;
      const result = await prepare({ day, signal, dispatch, step: job === 'other' ? step : undefined });
      if (granted && valid()) return result;
    } catch (error) {
      if (error instanceof AgentSetupBlocked && job === 'brief' && granted && reservation && !claim
        && valid()) {
        const due = this.clock.now().getTime() + 60_000;
        const scope = localScope();
        const pending = !!scope && dayKey(due) === day && used < this.settings().limit
          && await updateBriefRetry(this.host, day, { kind: 'record', from: reservation, scope, due },
            () => valid() && localScope() === scope && sameExclusions());
        if (active()) await spent?.(pending);
        return;
      }
      if (claim && granted && active()) await spent?.(false);
      if (!(error instanceof Deferred) && !signal.aborted) throw error;
    } finally {
      this.running = undefined;
      if (claim && !granted && valid()) await spent?.(false);
    }
  }
}

class Deferred extends Error {}
