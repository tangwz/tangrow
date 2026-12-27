import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { dayKey } from '../src/model';
import { Budget, localRecord } from '../src/bot/budget';
import { DailyScheduler, due, revise, schedule, validSchedule } from '../src/bot/scheduler';
import { configure, load, save, type Authorization } from '../src/bot/store';
import type { BotHost } from '../src/bot/host';
import { taskHost } from './fixtures/task-host';

const date = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function storage(id = 'one', db = new IDBFactory()) {
  let value: unknown;
  return {
    vaultId: () => id, databases: () => db, loadLocal: () => structuredClone(value),
    saveLocal: (_key: string, next: unknown) => { value = structuredClone(next); }
  } as unknown as BotHost;
}

const connection = { id: 'codex', model: 'test', recipient: 'local', label: 'Fixture', isDefault: true };
const grants = { connection: 'codex', folders: [], memory: false, log: false };

test('local schedule is opt-in for earlier installations, validates updates and cannot overwrite newer consent', () => {
  const host = storage();
  const old = save(host, connection, grants);
  assert.equal(old.questions, true);
  assert.equal(validSchedule(old.briefing), false);
  assert.throws(() => configure(host, old, { proactive: true }, date(20, 7)));
  const current = save(host, connection, grants, undefined, schedule('new'));
  assert.deepEqual(current.briefing, { id: 'new', time: '08:30', proactive: true, daily: true, limit: 40 });
  assert.throws(() => configure(host, current, { time: '24:00' }, date(20, 7)));
  assert.throws(() => configure(host, current, { limit: 120 as 60 }, date(20, 7)));
  const stale = load(host) as Authorization;
  configure(host, current, { limit: 20 }, date(20, 7));
  assert.throws(() => configure(host, stale, { limit: 60 }, date(20, 7)));
  assert.equal((load(host) as Authorization).briefing!.limit, 20);
  assert.equal(load(storage('two')), null);
});

test('closing daily briefs before 09:00, restarting and resuming either switch never replays a missed day', () => {
  const host = storage();
  const initial = save(host, connection, grants, undefined, schedule('new'));
  configure(host, initial, { time: '09:00', daily: false }, date(21, 8));
  const restart = load(host) as Authorization;
  assert.equal(due(restart.briefing!, date(21, 9)), false);
  for (const daily of [false, true]) {
    configure(host, restart, { daily }, date(21, 10));
    configure(host, restart, { proactive: false }, date(21, 10));
    assert.equal(due(restart.briefing!, date(21, 11)), false);
    configure(host, restart, { proactive: true }, date(21, 11));
    const settings = (load(host) as Authorization).briefing!;
    assert.equal(settings.daily, daily);
    assert.equal(settings.time, '09:00');
    assert.equal(due(settings, date(21, 11)), false);
    assert.equal(due(settings, date(22, 8, 59)), false);
    assert.equal(due(settings, date(22, 9)), daily);
  }
  const future = revise(restart.briefing!, { time: '12:05' }, date(21, 11));
  assert.equal(due(future, date(21, 12, 5)), true);
});

test('resuming either switch and changing the time together uses the new time on this day and the next', () => {
  for (const key of ['daily', 'proactive'] as const) {
    const paused = { ...schedule('new'), [key]: false };
    const now = date(21, 10);
    const later = revise({ ...paused, time: '09:00' }, { [key]: true, time: '12:00' }, now);
    assert.equal(later.skip, undefined);
    assert.equal(due(later, now), false);
    assert.equal(due(later, date(21, 12)), true);
    assert.equal(due(later, date(22, 11, 59)), false);
    assert.equal(due(later, date(22, 12)), true);
    const earlier = revise({ ...paused, time: '12:00' }, { [key]: true, time: '09:00' }, now);
    assert.equal(earlier.skip, dayKey(now));
    assert.equal(due(earlier, now), false);
    assert.equal(due(earlier, date(21, 23, 59)), false);
    assert.equal(due(earlier, date(22, 8, 59)), false);
    assert.equal(due(earlier, date(22, 9)), true);
  }
});

test('layout, index readiness, repeated wakes, skipped days and the local clock only schedule today', async () => {
  let now = date(21, 8, 29);
  let ready = false;
  let wakes = 0;
  let active = false;
  const calls: string[] = [];
  const settings = schedule('id');
  const scheduler = new DailyScheduler({
    now: () => now, desktop: true, quiet: () => false, listen: () => { wakes++; return () => { wakes--; }; }
  }, () => active ? settings : undefined, async day => {
    if (!ready) return false;
    calls.push(day);
    return true;
  }, () => {});
  scheduler.start();
  assert.equal(wakes, 0);
  active = true;
  scheduler.start();
  scheduler.start();
  assert.equal(wakes, 1);
  ready = true;
  scheduler.wake();
  assert.deepEqual(calls, []);
  ready = false;
  now = date(21, 8, 30);
  scheduler.wake();
  await settle();
  assert.deepEqual(calls, []);
  ready = true;
  for (let n = 0; n < 10; n++) scheduler.wake();
  await settle();
  now = date(24, 0, 2);
  scheduler.wake();
  now = date(24, 16);
  scheduler.wake();
  await settle();
  assert.deepEqual(calls, [dayKey(date(21, 8)), dayKey(date(24, 16))]);
  scheduler.stop();
  now = date(25, 12);
  scheduler.wake();
  assert.equal(wakes, 0);
  assert.equal(calls.length, 2);
});

test('a mobile clock cannot start a background request', async () => {
  let requests = 0;
  const scheduler = new DailyScheduler({
    desktop: false, quiet: () => false, now: () => date(21, 11), listen: () => () => {}
  }, () => schedule('id'), async () => { requests++; return true; }, () => {});
  scheduler.start();
  scheduler.wake();
  await settle();
  assert.equal(requests, 0);
  scheduler.stop();
});

test('two windows atomically debit one local day before sending, including failure and a clock rollback', async () => {
  const db = new IDBFactory();
  const host = storage('one', db);
  const a = new Budget(host);
  const b = new Budget(storage('one', db));
  const other = new Budget(storage('two', db));
  const day = dayKey(date(21, 12));
  assert.equal(await a.reserve(day, 40, () => false), false);
  assert.equal((await a.read(day)).count, 0);
  const result = await Promise.all([a.reserve(day, 40, () => true), b.reserve(day, 40, () => true)]);
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal((await b.read(day)).count, 1);
  assert.equal((await other.read(day)).count, 0);
  assert.equal(await b.reserve(dayKey(date(22, 12)), 40, () => true), true);
  assert.equal(await new Budget(host).reserve(day, 40, () => true), false);
  await a.report(day, { input: 13, output: 9 }, () => true);
  await b.report(day, { input: 13, output: 9 }, () => true);
  assert.equal((await b.read(day)).tokens, 22);
  assert.equal((await a.read(day)).reported, 1);
});

test('the daily limit is checked inside the transaction and broken storage fails closed', async () => {
  const host = storage();
  const budget = new Budget(host);
  const day = '2026-12-21';
  await localRecord(host, 'usage/' + day, () => ({ count: 40, tokens: 100, reported: 20 }));
  assert.equal(await budget.reserve(day, 40, () => true), false);
  assert.equal(await budget.reserve(day, 60, () => true), true);
  assert.equal((await budget.read(day)).count, 41);
  await localRecord(host, 'usage/' + day, () => ({ count: -1 }));
  await assert.rejects(budget.reserve(day, 40, () => true));
  host.databases = () => undefined;
  await assert.rejects(budget.reserve(day, 40, () => true));
});

test('background calls never hold the foreground lock and both lanes retain actual usage', async () => {
  const f = taskHost({});
  const prompt = { system: '', messages: [], schema: {}, maxTokens: 10 };
  const signal = new AbortController().signal;
  const answer = { json: {}, usage: { input: 1, output: 2 } };
  for (const first of [true, false]) {
    let release!: () => void;
    const pending = f.engine.chat(prompt, { id: 'anthropic', generate: async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return answer;
    } }, signal, undefined, first ? 'bot' : 'chat', first);
    assert.equal(f.engine.generating, !first);
    await f.engine.chat(prompt, { id: 'anthropic', generate: async () => answer }, signal, undefined, first ? 'chat' : 'bot', !first);
    assert.equal(f.engine.generating, !first);
    release();
    await pending;
    await settle();
    assert.equal(f.engine.generating, false);
  }
  assert.deepEqual(f.engine.toJSON().usageLedger.map(entry => entry.taskId).sort(), ['bot', 'bot', 'chat', 'chat']);
});
