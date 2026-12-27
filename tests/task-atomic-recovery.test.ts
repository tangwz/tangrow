import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskEditorBusy } from '../src/engine/apply';
import { taskHost } from './fixtures/task-host';

const first = { target: 'A.md', line: 0, before: '- [ ] Alpha', action: { kind: 'complete' } as const };
const second = { ...first, target: 'B.md', before: '- [ ] Beta' };

async function pausedBeforeSecondWrite() {
  const f = taskHost({ [first.target]: first.before, [second.target]: second.before });
  f.state.interrupt = record => Object.values(record.items).some(item => item.status === 'done');
  await assert.rejects(f.apply([first, second]), /interrupted/);
  f.state.interrupt = () => false;
  const runtime = f.restart();
  const saved = runtime.changeSets()[0]!.record;
  const [a, b] = saved.changes;
  assert.equal(saved.items[a!.id]!.status, 'writing');
  assert.ok(saved.items[a!.id]!.predicted);
  const replace = f.host.replaceTask;
  let blocked = 0;
  f.host.replaceTask = async (...args) => {
    if (args[0].target !== second.target) return replace(...args);
    blocked++;
    throw new TaskEditorBusy();
  };
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(blocked, 1);
  assert.equal(runtime.waitingForTasks, true);
  assert.deepEqual(f.writes, [first.target]);
  const waiting = f.restart().changeSets()[0]!.record;
  assert.equal(waiting.state, 'applying');
  assert.equal(waiting.items[a!.id]!.status, 'done');
  assert.deepEqual(waiting.items[b!.id], { status: 'pending' });
  f.host.replaceTask = replace;
  return { f, id: waiting.id, secondId: b!.id };
}

for (const [scenario, text] of [
  ['the user completed the task exactly as predicted', '- [x] Beta'],
  ['the original task is unchanged', second.before],
  ['the user changed the task text', '- [ ] Manual']
] as const) {
  test('a busy atomic write leaves no claim on the second file when ' + scenario, async () => {
    const { f, id, secondId } = await pausedBeforeSecondWrite();
    f.files.set(second.target, text);
    const runtime = f.restart();
    assert.deepEqual(await runtime.recover(), [id]);
    const record = runtime.changeSet(id)!.record;
    const unchanged = text === second.before;
    assert.equal(record.items[secondId]!.status, unchanged ? 'done' : 'paused');
    assert.deepEqual(f.writes, unchanged ? [first.target, second.target] : [first.target]);
    assert.equal((await runtime.undo(id)).undone.length, unchanged ? 2 : 1);
    assert.equal(f.files.get(first.target), first.before);
    assert.equal(f.files.get(second.target), text);
  });
}
