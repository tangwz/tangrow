import assert from 'node:assert/strict';
import test from 'node:test';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import type { ChangeSetRecord } from '../src/engine/types';
import { taskHost } from './fixtures/task-host';

const rows = ['A', 'B'].map(name => ({
  target: name + '.md', before: '- [ ] ' + name, line: 0, action: { kind: 'plan', date: '2026-12-30' } as const
}));
const original = Object.fromEntries(rows.map(row => [row.target, row.before]));
const progress = (record: ChangeSetRecord) => record.changes.map(change => record.items[change.id]!.undo);

async function interrupted() {
  const f = taskHost(original);
  const { changeSetId: id } = await f.apply(rows);
  f.state.interrupt = record => progress(record).includes('done');
  await assert.rejects(f.engine.undo(id), /interrupted/);
  assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md']);
  const saves: ChangeSetRecord[] = [];
  f.state.interrupt = record => { saves.push(structuredClone(record)); return false; };
  return { f, id, saves };
}

for (const blocked of ['indexing', 'busy'] as const) {
  for (const after of [false, true]) {
    test('manual continuation during ' + blocked + (after ? ' after expiry' : ' just before expiry') + ' survives another restart', async () => {
      const { f, id, saves } = await interrupted();
      const start = f.state.now;
      f.state.now = start + UNDO_WINDOW_MS + Number(after);
      f.state[blocked] = true;
      const runtime = f.restart();
      assert.deepEqual(await runtime.recover(), []);
      assert.deepEqual(saves.map(progress), [['pending', 'writing']]);
      saves.length = 0;
      for (let i = 0; i < 3; i++) {
        const result = await runtime.undo(id);
        assert.equal(result.pending?.length, 2);
        assert.equal(runtime.changeSet(id)?.record.state, 'undoing');
        assert.equal(runtime.waitingForTasks, true);
        assert.equal(runtime.undoable(runtime.changeSet(id)!), true);
      }
      assert.equal(saves.length, 0);
      f.state.now++;
      const again = f.restart();
      const { record } = again.changeSet(id)!;
      assert.equal(record.appliedAt, new Date(start).toISOString());
      assert.deepEqual(progress(record), ['pending', 'writing']);
      assert.deepEqual(await again.recover(), []);
      assert.equal(saves.length, 0);
      f.state[blocked] = false;
      assert.deepEqual(await again.recover(true), [id]);
      assert.deepEqual(saves.map(progress), [['pending', 'done'], ['writing', 'done'], ['done', 'done'], ['done', 'done']]);
      assert.equal(saves.at(-1)?.state, 'undone');
      assert.equal(again.waitingForTasks, false);
      assert.equal(again.changeSet(id), undefined);
      assert.deepEqual(await f.restart().recover(), []);
      assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md', 'A.md']);
      assert.deepEqual(Object.fromEntries(f.files), original);
    });
  }
}

test('manual progress before startup recovery tracks only the remaining task and manual completion clears it', async () => {
  const { f, id, saves } = await interrupted();
  f.state.now += UNDO_WINDOW_MS + 1;
  const runtime = f.restart();
  f.host.taskIndexPending = change => change.target === 'A.md';
  const [a, b] = runtime.changeSet(id)!.record.changes;
  assert.deepEqual(await runtime.undo(id), { undone: [b!.id], skipped: [], pending: [a!.id] });
  assert.equal(runtime.waitingForTask('B.md'), false);
  assert.equal(runtime.waitingForTask('A.md'), true);
  assert.deepEqual(saves.map(progress), [[undefined, 'done'], ['pending', 'done']]);
  saves.length = 0;
  await runtime.undo(id);
  assert.deepEqual(await runtime.recover(true), []);
  assert.equal(saves.length, 0);
  f.host.taskIndexPending = () => false;
  assert.deepEqual((await runtime.undo(id)).undone, [a!.id, b!.id]);
  assert.equal(runtime.waitingForTasks, false);
  assert.equal(runtime.waitingForTask('A.md'), false);
  assert.deepEqual(await runtime.recover(true), []);
  assert.deepEqual(await f.restart().recover(), []);
  assert.equal(saves.length, 3);
  assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md', 'A.md']);
  assert.deepEqual(Object.fromEntries(f.files), original);
});

test('a first manual undo paused after one success still waits for a user to continue', async () => {
  const f = taskHost(original);
  const { changeSetId: id } = await f.apply(rows);
  f.host.taskIndexPending = change => change.target === 'A.md';
  assert.equal((await f.engine.undo(id)).pending?.length, 1);
  const runtime = f.restart();
  const { record } = runtime.changeSet(id)!;
  assert.equal(record.state, 'applied');
  assert.deepEqual(progress(record), ['pending', 'done']);
  assert.equal(runtime.waitingForTasks, false);
  f.host.taskIndexPending = () => false;
  assert.deepEqual(await runtime.recover(), []);
  assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md']);
  await runtime.undo(id);
  assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md', 'A.md']);
  assert.deepEqual(Object.fromEntries(f.files), original);
});
