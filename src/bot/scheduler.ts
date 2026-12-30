import { dayKey } from '../model';
import type { Limit } from './budget';
import { readGrant } from './gate';
import type { BotHost } from './host';
import { load, SCHEDULE_KEY, storeSchedule } from './store';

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
      if (readGrant(host)?.automaticBrief) next.skipBriefDay = today;
    }
  }
  next.questionEpoch = questions !== next.questions ? crypto.randomUUID() : questionEpoch;
  next.epoch = active !== next.active ? crypto.randomUUID() : epoch;
  next.briefEpoch = brief !== next.brief || time !== next.time || weekends !== next.weekends ? crypto.randomUUID() : briefEpoch;
  if (confirmed?.record && next.briefEpoch) next.setting = { ...confirmed.record, epoch: next.briefEpoch };
  else if (!confirmed && setting && setting.epoch === next.briefEpoch && next[setting.key] === setting.after) next.setting = setting;
  // Turning work off outlives a kill. Its time and limit are saved as before.
  storeSchedule(host, next, active && !next.active || brief && !next.brief || questions !== false && next.questions === false);
  return next;
}
