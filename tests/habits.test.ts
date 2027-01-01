import assert from 'node:assert/strict';
import test from 'node:test';
import { habitProgress, habitSummary } from '../src/habits';
import { readSettings } from '../src/model';
import { aggregateReport } from '../src/report-data';
import { DEFAULT_SETTINGS } from '../src/types';

const at = (day: string) => new Date(`${day}T12:00:00`).getTime();
const progress = (days: string[], period: 'week' | 'month' | 'year', count: number, today: string) => habitProgress(new Set(days), { period, count }, at(today));

test('a weekly goal counts Monday to Sunday, across a year boundary', () => {
  // 2026-12-28 is a Monday and 2027-01-03 a Sunday.
  const days = ['2026-12-27', '2026-12-28', '2027-01-01', '2027-01-03'];
  assert.deepEqual(progress(days, 'week', 3, '2027-01-03'), { done: 3, target: 3, met: true, streak: 1 });
  assert.deepEqual(progress(days, 'week', 3, '2027-01-02'), { done: 2, target: 3, met: false, streak: 0 }, 'later days do not count yet');
  assert.deepEqual(progress(days, 'week', 3, '2027-01-04'), { done: 0, target: 3, met: false, streak: 1 }, 'a new week keeps the run before it');
  assert.equal(progress(days, 'week', 3, '2027-01-11').streak, 0, 'a missed week ends it');
});

test('a monthly goal is capped by the length of each month', () => {
  const month = (year: number, number: number, length: number) => Array.from({ length }, (_, index) => `${year}-${String(number).padStart(2, '0')}-${String(index + 1).padStart(2, '0')}`);
  const days = [...month(2027, 1, 31), ...month(2027, 2, 28), ...month(2027, 3, 30)];
  assert.deepEqual(progress(days, 'month', 31, '2027-02-28'), { done: 28, target: 28, met: true, streak: 2 });
  assert.deepEqual(progress(days, 'month', 31, '2027-03-31'), { done: 30, target: 31, met: false, streak: 2 });
  assert.equal(progress(month(2028, 2, 28), 'month', 31, '2028-02-29').target, 29);
});

test('a yearly goal and its run follow calendar years; unreadable days are skipped', () => {
  const days = ['2025-06-01', '2025-06-02', '2026-01-01', '2026-12-31', 'someday', '2026-99-01'];
  assert.deepEqual(progress(days, 'year', 2, '2026-12-31'), { done: 2, target: 2, met: true, streak: 2 });
  assert.deepEqual(progress(days, 'year', 366, '2026-12-31'), { done: 2, target: 365, met: false, streak: 0 });
});

test('a habit without a goal keeps its daily streak', () => {
  assert.deepEqual(habitSummary(new Set(['2026-12-30', '2026-12-31']), undefined, at('2027-01-01')), { streak: 2 });
});

test('stored goals are read only within their limits, and older definitions stay daily', () => {
  const habits = [
    { id: 'a', name: 'A' }, { id: 'b', name: 'B', goal: { period: 'week', count: 3, extra: 1 } },
    { id: 'c', name: 'C', goal: { period: 'week', count: 8 } }, { id: 'd', name: 'D', goal: { period: 'day', count: 1 } }, { id: 'e', name: 'E', goal: 'x' }
  ];
  assert.deepEqual(readSettings({ habits }).habits, [
    { id: 'a', name: 'A' }, { id: 'b', name: 'B', goal: { period: 'week', count: 3 } }, { id: 'c', name: 'C' }, { id: 'd', name: 'D' }, { id: 'e', name: 'E' }
  ]);
});

test('the report keeps goals out of the daily numbers and counts each day once', () => {
  const day = (id: string, date: string, path: string) => ({ path, name: path, extension: 'md', created: at('2026-01-01'), modified: at('2026-01-01'), size: 1,
    frontmatter: { tangrow_kind: 'habit', tangrow_habit_id: id, tangrow_day: date } }) as never;
  const settings = { ...DEFAULT_SETTINGS, habits: [{ id: 'daily', name: 'Daily' }, { id: 'run', name: 'Run', goal: { period: 'week' as const, count: 2 } }] };
  const { habits } = aggregateReport([day('daily', '2026-12-30', 'a.md'), day('run', '2026-12-30', 'b.md'), day('run', '2026-12-30', 'b (conflict).md'),
    day('run', '2026-12-28', 'c.md')], settings, at('2026-12-30'));
  assert.equal(habits.todayCompleted, 1);
  assert.equal(habits.target, 1);
  assert.deepEqual(habits.days.at(-1), { day: '2026-12-30', completed: 1, target: 1 });
  assert.deepEqual(habits.goals, [{ id: 'run', period: 'week', done: 2, target: 2, met: true, streak: 1 }]);
});
