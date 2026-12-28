import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyRuns, readEngineRuns, type StoredChangeSet } from '../src/engine/runs';

const now = Date.UTC(2026, 11, 26);
function entries(count: number, bot = false): StoredChangeSet[] {
  return Array.from({ length: count }, (_, index) => {
    const id = (bot ? 'b' : 'u') + index;
    return { ...(bot ? { source: 'bot' as const } : {}), device: 'local', proposalId: id,
      record: { version: 1, id, taskId: 'distill', taskVersion: 1, state: 'applied', appliedAt: new Date(now).toISOString(),
        changes: [{ kind: 'add-task', text: 'Test', target: 'A.md', id, sources: [], reason: '', confidence: 'high' }],
        items: { [id]: { status: 'done' } }, chain: { 'A.md': 'revision' }, broken: [], sources: {} } };
  });
}

function reload(changeSets: StoredChangeSet[]) {
  return readEngineRuns(JSON.parse(JSON.stringify({ ...emptyRuns(), changeSets })), now).changeSets;
}

test('legacy records survive unchanged and user and Bot quotas evict independently in either order', () => {
  const users = entries(51);
  const bot = entries(201, true);
  assert.deepEqual(reload(users.slice(1)), users.slice(1));
  assert.deepEqual(reload([...users, ...bot]), [...users.slice(1), ...bot.slice(1)]);
  assert.deepEqual(reload([...bot, ...users]), [...bot.slice(1), ...users.slice(1)]);
});

test('recovery records survive even above capacity without consuming the other quota', () => {
  const bot = entries(202, true);
  for (const entry of bot.slice(1)) entry.record.state = 'undoing';
  const users = entries(50);
  assert.deepEqual(reload([...bot, ...users]), [...bot.slice(1), ...users]);
});

test('assignment and collection credentials compete with other Bot groups only, including on restart', () => {
  const assignmentReceipts = Array.from({ length: 201 }, (_, i) => ({
    id: crypto.randomUUID(), device: 'local', at: now + i, digest: 'r:' + '1'.repeat(64)
  }));
  const users = entries(50);
  const changeSets = [...users, ...entries(200, true)];
  const saved = readEngineRuns({ ...emptyRuns(), assignmentReceipts, changeSets }, now + 201);
  assert.deepEqual(saved.assignmentReceipts, assignmentReceipts.slice(1));
  assert.deepEqual(saved.changeSets, users);
  const newer = entries(2, true);
  for (const item of newer) item.record.appliedAt = new Date(now + 300).toISOString();
  const next = readEngineRuns({ ...saved, changeSets: [...users, ...newer] }, now + 300);
  assert.deepEqual(next.assignmentReceipts, assignmentReceipts.slice(3));
  assert.deepEqual(next.changeSets, [...users, ...newer]);
});

test('live assignment recovery reserves only its Bot slot and never extends the seven-day window', () => {
  const pending = { device: 'local', id: crypto.randomUUID(), at: now, digest: 'r:' + '1'.repeat(64), reverting: true as const };
  const finished = { ...pending, id: crypto.randomUUID(), reverted: true as const };
  const newer = entries(200, true);
  const week = 7 * 86400000;
  for (const e of newer) e.record.appliedAt = new Date(now + 1000).toISOString();
  const users = entries(50);
  const data = { ...emptyRuns(), changeSets: [...users, ...newer], assignmentReceipts: [pending, finished] };
  const boundary = readEngineRuns(data, now + week);
  assert.deepEqual(boundary.assignmentReceipts, [pending]);
  assert.deepEqual(boundary.changeSets, [...users, ...newer.slice(1)]);
  const expired = readEngineRuns(JSON.parse(JSON.stringify(boundary)), now + week + 1);
  assert.deepEqual(expired.assignmentReceipts, []);
  assert.deepEqual(expired.changeSets, newer.slice(1));
});
