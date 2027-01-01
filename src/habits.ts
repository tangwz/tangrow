import { dayKey, streak } from './model';
import type { HabitGoal, HabitPeriod } from './types';

export interface HabitProgress {
  done: number;
  /** The goal, or every day of a period too short for it, such as 31 a month in February. */
  target: number;
  met: boolean;
  /** Periods in a row that met the goal; the current one counts once it is met and never breaks the run before. */
  streak: number;
}

/** The first day of the week (Monday), month or year a `YYYY-MM-DD` day belongs to, moved by whole periods. */
function periodStart(day: string, period: HabitPeriod, offset = 0): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (period === 'week') date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7 + offset * 7);
  else if (period === 'month') date.setUTCMonth(date.getUTCMonth() + offset, 1);
  else date.setUTCFullYear(date.getUTCFullYear() + offset, 0, 1);
  return date.toISOString().slice(0, 10);
}

/** Progress in the current calendar week, month or year. `days` holds each checked-in day once. */
export function habitProgress(days: ReadonlySet<string>, goal: HabitGoal, time = Date.now()): HabitProgress {
  const today = dayKey(time);
  const counts = new Map<string, number>();
  for (const day of days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || day > today) continue;
    const start = periodStart(day, goal.period);
    counts.set(start, (counts.get(start) ?? 0) + 1);
  }
  const at = (offset: number): { done: number; target: number; met: boolean } => {
    const start = periodStart(today, goal.period, offset);
    const length = (Date.parse(periodStart(start, goal.period, 1)) - Date.parse(start)) / 86_400_000;
    const done = counts.get(start) ?? 0;
    const target = Math.min(goal.count, length);
    return { done, target, met: done >= target };
  };
  const current = at(0);
  let run = 0;
  while (at(-1 - run).met) run++;
  return { ...current, streak: run + (current.met ? 1 : 0) };
}

export function habitSummary(days: ReadonlySet<string>, goal: HabitGoal | undefined, time = Date.now()): { streak: number; progress?: HabitProgress } {
  if (!goal) return { streak: streak(days, time) };
  const progress = habitProgress(days, goal, time);
  return { streak: progress.streak, progress };
}

/** Message keys; `{done}/{target}` and `{count}` are filled in by the caller. */
export const PERIOD_PROGRESS: Record<HabitPeriod, string> = {
  week: '{done}/{target} this week', month: '{done}/{target} this month', year: '{done}/{target} this year'
};
export const PERIOD_STREAK: Record<HabitPeriod, readonly [one: string, many: string]> = {
  week: ['goal met {count} week in a row', 'goal met {count} weeks in a row'],
  month: ['goal met {count} month in a row', 'goal met {count} months in a row'],
  year: ['goal met {count} year in a row', 'goal met {count} years in a row']
};
