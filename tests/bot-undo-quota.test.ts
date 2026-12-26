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
