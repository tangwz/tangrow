import { dayKey } from '../model';

export interface Schedule {
  id: string;
  proactive: boolean;
  daily: boolean;
  time: string;
  limit: 20 | 40 | 60;
  skip?: string;
}

export type Preference = Partial<Pick<Schedule, 'proactive' | 'daily' | 'time' | 'limit'>>;

export function schedule(id: string): Schedule {
  return { id, proactive: true, daily: true, time: '08:30', limit: 40 };
}

export function validSchedule(value: Schedule | undefined): value is Schedule {
  return !!value && typeof value.id === 'string' && !!value.id && typeof value.proactive === 'boolean'
    && typeof value.daily === 'boolean' && typeof value.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value.time)
    && [20, 40, 60].includes(value.limit) && (value.skip === undefined || typeof value.skip === 'string');
}

function reached(time: string, now: number) {
  const date = new Date(now);
  const [hours, minutes] = time.split(':').map(Number);
  return date.getHours() * 60 + date.getMinutes() >= hours! * 60 + minutes!;
}

export function revise(previous: Schedule, patch: Preference, now: number): Schedule {
  const next = { ...previous, ...patch };
  if (!validSchedule(next) || Object.keys(patch).some(key => !['daily', 'proactive', 'limit', 'time'].includes(key))) {
    throw new Error('Invalid schedule');
  }
  if (next.time !== previous.time && !reached(next.time, now)) delete next.skip;
  if (next.proactive && next.daily && (!previous.proactive || !previous.daily) && reached(next.time, now)) {
    next.skip = dayKey(now);
  }
  return next;
}

export function due(settings: Schedule, now: number) {
  return settings.proactive && settings.daily && settings.skip !== dayKey(now) && reached(settings.time, now);
}

export interface BriefClock {
  desktop: boolean;
  now(): number;
  quiet(): boolean;
  listen(wake: () => void): () => void;
}

export class DailyScheduler {
  private stopListening?: () => void;
  private checking?: { day: string };
  private again = false;
  private handled?: string;
  private missed?: { day: string; time: string };

  constructor(private clock: BriefClock, private settings: () => Schedule | undefined,
    private check: (day: string) => Promise<boolean>, private refresh: () => void) {}

  start(resuming = false) {
    if (this.stopListening) return;
    const settings = this.settings();
    if (!settings) return;
    if (resuming) {
      const now = this.clock.now();
      if (due(settings, now)) this.missed = { day: dayKey(now), time: settings.time };
    }
    this.stopListening = this.clock.listen(this.wake);
    this.wake();
  }

  stop() {
    this.stopListening?.();
    this.stopListening = undefined;
    this.checking = undefined;
    this.again = false;
    this.handled = undefined;
    this.missed = undefined;
  }

  wake = () => {
    if (!this.stopListening) return;
    this.refresh();
    if (!this.stopListening) return;
    const settings = this.settings();
    const now = this.clock.now();
    const today = dayKey(now);
    if (this.checking?.day === today) { this.again = true; return; }
    if (this.missed?.day === today && settings) {
      if (settings.time === this.missed.time || reached(settings.time, now)) return;
      this.missed = undefined;
    }
    if (!this.clock.desktop || !settings || !due(settings, now) || this.handled === today) return;
    const checking = this.checking = { day: today };
    void this.check(today).then(done => {
      if (done && this.checking === checking) this.handled = today;
    }).catch(() => {}).finally(() => {
      if (this.checking !== checking) return;
      this.checking = undefined;
      if (this.again) { this.again = false; this.wake(); }
    });
  };
}
