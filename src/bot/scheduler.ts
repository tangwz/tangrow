import { dayKey } from '../model';
import { budget, type Job, type Limit } from './budget';
import type { BotHost } from './host';
import { load, SCHEDULE_KEY } from './store';

export interface Schedule { setting?: import('./brief-settings').SettingReceipt; epoch?: string; briefEpoch?: string; active: boolean; brief: boolean; time: string; weekends: boolean; limit: Limit }
const defaults: Schedule = { active: true, brief: true, time: '08:30', weekends: true, limit: 40 };

function validate(value: Schedule) {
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
  dispatch(): Promise<void>;
  beforeDelivery?(verify: () => Promise<void>): Promise<void>;
}

export function schedule(host: BotHost) {
  try { return validate((host.loadLocal(SCHEDULE_KEY) ?? { ...defaults }) as Schedule); }
  catch {
    // Corrupt preferences must not start work or hide the removal controls.
    return { ...defaults, active: false, brief: false };
  }
}

export function changeSchedule(host: BotHost, patch: Partial<Schedule>,
  confirmed?: { record?: Omit<import('./brief-settings').SettingReceipt, 'epoch'> }) {
  const { active, brief, time, weekends, limit, epoch, briefEpoch, setting } = schedule(host);
  const next: Schedule = validate({
    active: patch.active ?? active, limit: patch.limit ?? limit,
    brief: active ? patch.brief ?? brief : brief,
    time: confirmed || (active && brief) ? patch.time ?? time : time,
    weekends: patch.weekends ?? weekends
  });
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
    return s.brief && (s.weekends || ![0, 6].includes(now.getDay())) && now.toTimeString().slice(0, 5) >= s.time;
  }

  // Caller supplies a tick on layout/index readiness, wake and clock changes.
  // Reserve at provider dispatch only. A failed send counts and is never
  // automatically replayed. Manual refresh bypasses this scheduler entirely.
  async tick<T>(job: Job, prepare: (permit: Permit) => Promise<T>): Promise<T | undefined> {
    const day = dayKey(this.clock.now().getTime());
    if (this.running || !this.eligible(job, day) || this.clock.quiet() || !this.host.index().ready) return;
    const controller = new AbortController();
    this.running = { job, controller };
    const { signal } = controller;
    const initial = this.settings();
    const auth = JSON.stringify(load(this.host));
    const valid = () => {
      if (signal.aborted || !this.eligible(job, day) || JSON.stringify(load(this.host)) !== auth) return false;
      const current = this.settings();
      return current.epoch === initial.epoch && (job !== 'brief' || current.briefEpoch === initial.briefEpoch);
    };
    const active = () => valid() && !this.clock.quiet();
    let attempted = false;
    let granted = false;
    const dispatch = async () => {
      if (attempted || !active()) throw new Deferred();
      attempted = true;
      granted = (await budget(this.host, day, { job, limit: () => this.settings().limit, active })).granted;
      if (!granted || !active()) throw new Deferred();
    };
    try {
      const usage = await budget(this.host, day);
      if (!active() || usage.used >= this.settings().limit || (job === 'brief' && usage.brief)
        || (job === 'knowledge' && usage.knowledge >= 12)) return;
      const result = await prepare({ day, signal, dispatch });
      if (granted && valid()) return result;
    } catch (error) {
      if (!(error instanceof Deferred) && !signal.aborted) throw error;
    } finally {
      this.running = undefined;
    }
  }
}

class Deferred extends Error {}
