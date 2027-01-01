import { ACTIVITY_BUCKET_MS, normalizeActivityState, type EditingActivityState } from './activity';

/** One device's editing time in one UTC month, kept as a note so every device writes only its own file. */
export interface ActivityRecord { device: string; buckets: Map<number, number> }

const DAY = /^(\d{4}-\d{2}-\d{2})((?: \d{2}:\d{2}=\d+)+)$/;
/** Finished quarter hours stay in the local copy this long, so a late index never makes them disappear for a moment. */
const KEEP_LOCAL_MS = 60 * 60_000;

export function activityMonth(start: number): string { return new Date(start).toISOString().slice(0, 7); }

/** Reads `YYYY-MM-DD HH:MM=ms …` lines (UTC); anything unreadable or longer than its quarter hour is left out. */
export function parseActivityDays(value: unknown): Map<number, number> {
  const buckets = new Map<number, number>();
  for (const line of Array.isArray(value) ? value : []) {
    const match = typeof line === 'string' ? DAY.exec(line) : null;
    if (!match) continue;
    for (const entry of match[2]!.trim().split(' ')) {
      const [time, ms] = entry.split('=') as [string, string];
      const start = Date.parse(`${match[1]}T${time}:00Z`);
      const length = Number(ms);
      if (Number.isNaN(start) || start % ACTIVITY_BUCKET_MS || length <= 0 || length > ACTIVITY_BUCKET_MS) continue;
      buckets.set(start, Math.max(buckets.get(start) ?? 0, length));
    }
  }
  return buckets;
}

export function formatActivityDays(buckets: ReadonlyMap<number, number>): string[] {
  const days = new Map<string, string[]>();
  for (const [start, ms] of [...buckets].sort(([left], [right]) => left - right)) {
    const iso = new Date(start).toISOString();
    const day = days.get(iso.slice(0, 10)) ?? [];
    // Rounded up, so a copy read back is never shorter than the time already shown.
    day.push(`${iso.slice(11, 16)}=${Math.ceil(ms)}`);
    days.set(iso.slice(0, 10), day);
  }
  return [...days].map(([day, entries]) => `${day} ${entries.join(' ')}`);
}

export function readActivityRecord(fields: Record<string, unknown> | undefined): ActivityRecord | null {
  if (fields?.tangrow_kind !== 'activity' || typeof fields.tangrow_device !== 'string' || !fields.tangrow_device.trim()) return null;
  return { device: fields.tangrow_device, buckets: parseActivityDays(fields.tangrow_activity) };
}

/** Copies of one device's time describe the same minutes, so the longer one counts. */
export function mergeCopies(into: Map<number, number>, from: Iterable<readonly [number, number]>): Map<number, number> {
  for (const [start, ms] of from) into.set(start, Math.max(into.get(start) ?? 0, ms));
  return into;
}

/**
 * Editing time of all devices. `shared` is what versions before this one kept in `data.json`; `records` are the
 * devices' notes, this device's unfinished copy included. Different devices add up, to a quarter hour at most.
 */
export function combineActivity(shared: EditingActivityState, records: readonly ActivityRecord[], now = Date.now()): { state: EditingActivityState; devices: number } {
  const devices = new Map<string, Map<number, number>>();
  for (const { device, buckets } of records) {
    if (buckets.size) devices.set(device, mergeCopies(devices.get(device) ?? new Map(), buckets));
  }
  const total = new Map(shared.buckets.map(({ start, ms }) => [start, ms]));
  for (const buckets of devices.values()) {
    for (const [start, ms] of buckets) total.set(start, Math.min(ACTIVITY_BUCKET_MS, (total.get(start) ?? 0) + ms));
  }
  let startedAt = shared.startedAt;
  for (const start of total.keys()) startedAt = Math.min(startedAt, start);
  return { state: normalizeActivityState({ version: 1, startedAt, buckets: [...total].map(([start, ms]) => ({ start, ms })) }, now), devices: devices.size };
}

/** What stays in the local copy once everything in `state` is in this device's notes. */
export function pruneLocalActivity(state: EditingActivityState, now = Date.now()): EditingActivityState {
  return { ...state, buckets: state.buckets.filter(({ start }) => start + ACTIVITY_BUCKET_MS + KEEP_LOCAL_MS > now) };
}
