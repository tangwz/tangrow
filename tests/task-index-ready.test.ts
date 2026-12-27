import assert from 'node:assert/strict';
import test from 'node:test';
import { taskHost } from './fixtures/task-host';
import type { TaskRequest } from '../src/engine/types';

const first: TaskRequest = { target: 'Plan.md', before: '- [ ] First', line: 0, action: { kind: 'complete' } };
const second = { ...first, before: '- [ ] Second', line: 1 };
const initial = first.before + '\n' + second.before;

async function interrupted() {
  const f = taskHost({ 'Plan.md': initial });
  f.state.interrupt = record => Object.values(record.items).some(item => item.status === 'done');
  await assert.rejects(f.apply([first, second]), /interrupted/);
  f.state.interrupt = () => false;
  f.state.indexing = true;
  return f;
}

test('startup waits for task metadata and idle editors before recognizing an interrupted result exactly once', async () => {
  const f = await interrupted();
  const runtime = f.restart();
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(runtime.waitingForTasks, true);
  assert.equal(runtime.changeSets()[0]!.record.state, 'applying');
  f.state.indexing = false;
  f.state.busy = true;
  assert.deepEqual(await runtime.recover(true), []);
  assert.equal(f.writes.length, 1);
  f.state.busy = false;
  f.files.set(first.target, f.files.get(first.target)! + '\nManual');
  const [id] = await runtime.recover(true);
  assert.ok(id);
  assert.equal(runtime.waitingForTasks, false);
  assert.deepEqual(await runtime.recover(true), []);
  assert.equal(f.writes.length, 2);
  assert.equal((await runtime.undo(id)).undone.length, 2);
  assert.equal(f.files.get(first.target), initial + '\nManual');
});

test('after indexing the engine still checks the original position, existence and permission', async () => {
  for (const mode of ['changed', 'gone', 'forbidden']) {
    const f = await interrupted();
    const runtime = f.restart();
    await runtime.recover();
    if (mode === 'gone') f.files.clear();
    if (mode === 'changed') f.files.set(first.target, 'Offset\n' + initial);
    if (mode === 'forbidden') f.state.allowed = false;
    f.state.indexing = false;
    await runtime.recover(true);
    assert.equal(runtime.changeSets()[0]!.record.state, 'applied');
    assert.equal(runtime.undoable(runtime.changeSets()[0]!), false);
    assert.equal(runtime.waitingForTasks, false);
    assert.equal(f.writes.length, 1);
  }
});

test('undo waits through an index gap and never reverts a changed row when metadata comes back', async () => {
  for (const changed of [false, true]) {
    const f = taskHost({ 'Plan.md': initial });
    const { changeSetId } = await f.apply([first, second]);
    f.state.indexing = true;
    const result = await f.engine.undo(changeSetId);
    assert.equal(result.pending?.length, 2);
    assert.equal(result.skipped.length, 0);
    const runtime = f.restart();
    assert.equal(runtime.undoable(runtime.changeSets()[0]!), true);
    if (changed) f.files.set(first.target, f.files.get(first.target)!.replace('First', 'Manual'));
    f.state.indexing = false;
    assert.equal((await runtime.undo(changeSetId)).undone.length, changed ? 1 : 2);
    assert.equal(f.files.get(first.target), changed ? '- [x] Manual\n' + second.before : initial);
  }
});

test('interrupted undo stays recoverable until the index is ready, with no second reversal of the finished line', async () => {
  const f = taskHost({ 'Plan.md': initial });
  const { changeSetId } = await f.apply([first, second]);
  f.state.interrupt = record => Object.values(record.items).some(item => item.undo === 'done');
  await assert.rejects(f.engine.undo(changeSetId), /interrupted/);
  f.state.interrupt = () => false;
  f.state.indexing = true;
  const runtime = f.restart();
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(f.writes.length, 3);
  f.state.indexing = false;
  assert.deepEqual(await runtime.recover(true), [changeSetId]);
  assert.equal(f.files.get(first.target), initial);
  assert.equal(f.writes.length, 4);
});
