import { dayKey } from '../model';
import type { Schedule } from './scheduler';

type Candidate = { id: string; changedAt?: number } & (
  | { kind: 'brief'; day: string }
  | { kind: 'pile'; sourceDay: string }
  | { kind: 'proactive' | 'follow-up' }
);

interface Entry {
  kind: Candidate['kind'];
  day: string;
  state: 'todo' | 'preparing' | 'sent' | 'ready' | 'waiting' | 'done' | 'stopped' | 'unknown';
  due?: number;
}

export interface PlanInput {
  now: number;
  settings: Pick<Schedule, 'active' | 'brief' | 'weekends' | 'skipBriefDay' | 'time' | 'limit'>;
  /** What was charged today. */
  usage: { used: number; knowledge: number };
  quiet: boolean;
  desktop: boolean;
  /** Work that some window holds the lock for. Its record exists before it starts. */
  running: ReadonlySet<string>;
  records: ReadonlyMap<string, Entry>;
  candidates: readonly Candidate[];
}

export interface WorkPlan {
  /** Local check-ins and finished results. They do not wait for the model. */
  poll: string[];
  show: string[];
  model?: string;
  /** Unsent briefs and follow-ups expire because their IDs include the day. */
  stop: string[];
  unknown: string[];
}

const minute = 60_000;
const interval = 180 * minute;
const order = ['follow-up', 'brief', 'proactive', 'pile'];

/** Decides what to do now. The clock asks again soon, so this never says when to come back. */
export function plan({ now, settings, usage, quiet, desktop, running, records, candidates }: PlanInput): WorkPlan {
  const date = new Date(now);
  const today = dayKey(now);
  const enabled = settings.active && desktop;
  const visible = enabled && !quiet;
  const started = (settings.weekends || ![0, 6].includes(date.getDay())) && date.toTimeString().slice(0, 5) >= settings.time;
  let brief = settings.brief && settings.skipBriefDay !== today;
  const result: WorkPlan = { poll: [], show: [], stop: [], unknown: [] };

  // Sources may no longer report expired work or requests with an unknown outcome.
  const closed = new Set<string>();
  let tried = false;
  for (const id of [...records.keys()].sort()) {
    const { kind, day, state } = records.get(id)!;
    const pending = state === 'todo' || state === 'preparing';
    const expired = day < today && (kind === 'brief' || kind === 'follow-up');
    if (!pending || expired) closed.add(id);
    if (kind === 'brief' && day === today && !pending) tried = true;
    if (running.has(id)) continue;
    // The request may have been charged and answered. Never offer it again.
    if (state === 'sent') result.unknown.push(id);
    if (pending && expired) result.stop.push(id);
    if (state === 'ready' && visible && (kind !== 'brief' || brief && day === today)) result.show.push(id);
  }
  if (!enabled) return result;
  brief &&= !tried;

  // A time from a clock that ran ahead must not hold work back until the clock catches up.
  const held = new Set<string>();
  for (const { id, kind, changedAt = 0 } of candidates) {
    const due = records.get(id)?.due ?? 0;
    if (changedAt <= now && now - changedAt < minute) held.add(id);
    if (due > now && due - now <= (kind === 'follow-up' ? interval : minute)) held.add(id);
  }
  const free = visible && usage.used < settings.limit && ![...running].some(id => records.get(id)?.kind !== 'follow-up');
  const jobs = [...new Map(candidates.map(job => [job.id, job])).values()]
    .filter(({ id }) => !running.has(id) && !closed.has(id) && !held.has(id))
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.id < b.id ? -1 : 1));
  for (const job of jobs) {
    if (job.kind === 'follow-up') result.poll.push(job.id);
    else if (!free || result.model !== undefined) break;
    else if (job.kind === 'proactive'
      || started && job.kind === 'brief' && brief && job.day === today
      || started && job.kind === 'pile' && job.sourceDay < today && usage.knowledge < 12) result.model = job.id;
  }
  return result;
}
