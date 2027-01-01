import assert from 'node:assert/strict';
import test from 'node:test';
import { activityMonth, combineActivity, formatActivityDays, parseActivityDays, pruneLocalActivity, readActivityRecord } from '../src/activity-records';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2027-01-02T12:07:00Z');
const MINUTE = 60_000;
const legacy = (buckets: Array<[string, number]> = []) => ({ version: 1 as const, startedAt: at('2026-12-01T00:00:00Z'), buckets: buckets.map(([iso, ms]) => ({ start: at(iso), ms })) });
const record = (device: string, buckets: Array<[string, number]>) => ({ device, buckets: new Map(buckets.map(([iso, ms]) => [at(iso), ms])) });
const sum = (state: { buckets: Array<{ ms: number }> }) => state.buckets.reduce((total, { ms }) => total + ms, 0);

test('day lines read back exactly and skip anything unreadable', () => {
  const buckets = new Map([[at('2027-01-01T23:45:00Z'), 900_000], [at('2027-01-01T08:15:00Z'), 41_200.5], [at('2027-01-02T00:00:00Z'), 5]]);
  const lines = formatActivityDays(buckets);
  assert.deepEqual(lines, ['2027-01-01 08:15=41201 23:45=900000', '2027-01-02 00:00=5']);
  assert.deepEqual(formatActivityDays(parseActivityDays(lines)), lines);
  assert.deepEqual([...parseActivityDays(['2027-01-01 08:10=5', '2027-01-01 25:00=5', '2027-01-01 08:15=900001', '2027-13-01 08:15=5', 'x', 3, '2027-01-01 08:15=5 08:15=9'])],
    [[at('2027-01-01T08:15:00Z'), 9]]);
  assert.equal(parseActivityDays('2027-01-01 08:15=5').size, 0);
  assert.equal(activityMonth(at('2027-01-01T00:00:00Z')), '2027-01');
  assert.equal(readActivityRecord({ tangrow_kind: 'habit', tangrow_device: 'a' }), null);
  assert.equal(readActivityRecord({ tangrow_kind: 'activity' }), null);
});

test('copies of one device count once, devices add up, and a quarter hour never exceeds itself', () => {
  const slot = '2027-01-02T10:00:00Z';
  const copies = combineActivity(legacy(), [record('a', [[slot, 5 * MINUTE]]), record('a', [[slot, 7 * MINUTE]]), record('b', [[slot, 2 * MINUTE]]), record('c', [])], NOW);
  assert.equal(sum(copies.state), 9 * MINUTE);
  assert.equal(copies.devices, 2);
  assert.equal(sum(combineActivity(legacy([[slot, 10 * MINUTE]]), [record('a', [[slot, 9 * MINUTE]])], NOW).state), 15 * MINUTE);
  const early = combineActivity(legacy(), [record('a', [['2026-11-01T00:00:00Z', MINUTE]])], NOW);
  assert.equal(early.state.startedAt, at('2026-11-01T00:00:00Z'));
  assert.equal(sum(early.state), MINUTE);
});

test('the local copy keeps only the last hour once it is saved', () => {
  const state = legacy([['2027-01-02T10:30:00Z', 1], ['2027-01-02T11:00:00Z', 2], ['2027-01-02T12:00:00Z', 3]]);
  assert.deepEqual(pruneLocalActivity(state, NOW).buckets.map(({ ms }) => ms), [2, 3]);
});
