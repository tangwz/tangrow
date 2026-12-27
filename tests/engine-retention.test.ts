import assert from 'node:assert/strict';
import test from 'node:test';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import { emptyRuns, readEngineRuns, type StoredChangeSet } from '../src/engine/runs';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';

const now = Date.parse('2026-12-26T10:00:00Z');
const iso = new Date(now).toISOString();
function entry(id: string, bot = false): StoredChangeSet {
  return { device: 'local', proposalId: id, ...(bot ? { source: 'bot' as const } : {}), record: {
    version: 1, id, taskId: 'example', taskVersion: 1, state: 'applied', appliedAt: iso,
    changes: [{ id: 'a', kind: 'add-task', target: 'Tasks.md', text: 'Read', reason: '', sources: [], confidence: 'high' }],
    items: { a: { status: 'done', seq: 1 } }, chain: { 'Tasks.md': 'rev' }, broken: [], sources: {}
  } };
}
const own = Array.from({ length: 50 }, (_, i) => entry('own-' + i));
const bot = Array.from({ length: 200 }, (_, i) => entry('bot-' + i, true));
const reload = (entries: StoredChangeSet[], at = now) =>
  readEngineRuns(JSON.parse(JSON.stringify({ ...emptyRuns(), changeSets: entries })), at).changeSets;

test('v1 credentials without a source keep their own 50 places across Bot writes and restarts', () => {
  const legacy = readEngineRuns({ version: 1, changeSets: own, usage: { month: '2026-12', input: 7, output: 1 } }, now);
  assert.deepEqual(legacy.changeSets, own);
  assert.equal(legacy.usage?.input, 7);
  for (const order of [[...own, ...bot], [...bot, ...own]]) {
    assert.deepEqual(reload(order), order);
    const next = [...order, entry('next', true), entry('last')];
    const kept = next.filter(({ record }) => !['own-0', 'bot-0'].includes(record.id));
    assert.deepEqual(reload(reload(next)), kept);
    assert.deepEqual(reload(next, now + UNDO_WINDOW_MS), kept);
    assert.deepEqual(reload(next, now + UNDO_WINDOW_MS + 1), []);
  }
});

test('recovery and pending external summaries survive both full quotas and the seven-day window', () => {
  const active = Array.from({ length: 51 }, (_, i) => {
    const item = entry('active-' + i);
    item.record.state = 'applying';
    return item;
  });
  const undo = entry('undo', true);
  undo.record.state = 'undoing';
  const pending = entry('external');
  const pinned = [...active, undo, pending];
  const digest = 'r:' + '1'.repeat(64);
  const value = { ...emptyRuns(), changeSets: [...pinned, ...bot, ...own], external: { archived: [], submissions: [
    { key: digest, path: 'Inbox/1.json', digest, submissionId: null, proposalId: 'external', createdAt: iso, batches: [], dropped: [] }
  ] } };
  const loaded = readEngineRuns(value, now);
  assert.deepEqual(loaded.changeSets, value.changeSets);
  assert.deepEqual(readEngineRuns(loaded, now + UNDO_WINDOW_MS + 1).changeSets, pinned);
});

test('a resumed write evicts only its oldest peer and a stale button cannot undo that peer', async () => {
  for (const isBot of [false, true]) {
    let clock = now;
    const host = { saveRecord: async record => runtime.saveRecord(record) } as EngineRuntimeDeps['host'];
    const runtime: EngineRuntime = new EngineRuntime({
      host, persist: async () => {}, canUse: () => false, device: () => 'local', now: () => clock,
      locale: () => 'en', id: () => 'id', notify() {}
    });
    const last = entry('resume', isBot);
    last.record.state = 'applying';
    runtime.load({ ...emptyRuns(), changeSets: [...own, ...bot, last] });
    const oldest = runtime.changeSet(isBot ? 'bot-0' : 'own-0')!;
    const peer = runtime.changeSet(isBot ? 'own-0' : 'bot-0')!;
    assert.ok(runtime.undoable(oldest));
    assert.deepEqual(await runtime.recover(), ['resume']);
    assert.equal(runtime.undoable(oldest), false);
    await assert.rejects(runtime.undo(oldest.record.id), /no longer available/);
    assert.ok(runtime.undoable(peer));
    assert.deepEqual(runtime.changeSets().reverse(), runtime.toJSON().changeSets);
    runtime.load(runtime.toJSON());
    assert.equal(runtime.changeSet(oldest.record.id), undefined);
    assert.ok(runtime.undoable(peer));
    clock += UNDO_WINDOW_MS + 1;
    assert.equal(runtime.undoable(peer), false);
    assert.equal(runtime.toJSON().changeSets.length, 0);
  }
});
