import assert from 'node:assert/strict';
import test from 'node:test';
import { taskHost } from './fixtures/task-host';
import { taskOperations } from '../src/engine/task-operations';
import type { ChangeSetRecord } from '../src/engine/types';

const tasks = ['A', 'B'].map(name => ({
  target: name + '.md', before: '- [ ] ' + name, line: 0, action: { kind: 'complete' } as const
}));
const original = Object.fromEntries(tasks.map(row => [row.target, row.before]));

for (const condition of ['indexing', 'busy'] as const) {
  test('stable interrupted undo while ' + condition + ' makes no duplicate saves and retains partial progress', async () => {
    const f = taskHost(original);
    const { changeSetId } = await f.apply(tasks);
    f.state.interrupt = record => Object.values(record.items).some(item => item.undo === 'writing');
    await assert.rejects(f.engine.undo(changeSetId), /interrupted/);
    const saved: ChangeSetRecord[] = [];
    f.state.interrupt = record => { saved.push(structuredClone(record)); return false; };
    f.state[condition] = true;
    const runtime = f.restart();
    await runtime.recover();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.state, 'undoing');
    assert.deepEqual(Object.values(saved[0]!.items).map(item => item.undo), ['pending', 'pending']);
    saved.length = 0;
    for (let i = 0; i < 20; i++) await runtime.recover(true);
    assert.equal(saved.length, 0);
    assert.deepEqual(f.writes, ['A.md', 'B.md']);
    assert.equal(runtime.waitingForTask('A.md'), true);
    assert.equal(runtime.waitingForTask('Other.md'), false);
    f.state[condition] = false;
    f.host.taskIndexPending = change => change.target === 'B.md';
    await runtime.recover(true);
    assert.deepEqual(saved.map(record => Object.values(record.items).map(item => item.undo)), [['writing', 'pending'], ['done', 'pending']]);
    assert.equal(runtime.waitingForTask('A.md'), false);
    assert.equal(runtime.waitingForTask('B.md'), true);
    const resumed = f.restart();
    await resumed.recover();
    assert.equal(saved.length, 2);
    f.host.taskIndexPending = () => false;
    assert.deepEqual(await resumed.recover(true), [changeSetId]);
    assert.equal(saved.at(-1)!.state, 'undone');
    assert.equal(resumed.waitingForTasks, false);
    assert.deepEqual(f.writes, ['A.md', 'B.md', 'A.md', 'B.md']);
    assert.deepEqual(Object.fromEntries(f.files), original);
  });
}

test('an undo write with a lost acknowledgement keeps its writing checkpoint until verification', async () => {
  const f = taskHost(original);
  const { changeSetId } = await f.apply(tasks);
  f.state.interrupt = record => Object.values(record.items).some(item => item.undo === 'done');
  await assert.rejects(f.engine.undo(changeSetId), /interrupted/);
  let saves = 0;
  f.state.interrupt = () => { saves++; return false; };
  f.state.indexing = true;
  const engine = f.restart();
  await engine.recover();
  const checkpoint = engine.changeSet(changeSetId)!.record;
  assert.equal(Object.values(checkpoint.items).some(item => item.undo === 'writing'), true);
  saves = 0;
  await engine.recover(true);
  assert.equal(saves, 0);
  f.state.indexing = false;
  await engine.recover(true);
  assert.deepEqual(f.writes, ['A.md', 'B.md', 'B.md', 'A.md']);
  assert.deepEqual(Object.fromEntries(f.files), original);
});

test('task recovery coalesces in-flight events, schedules one trailing pass and stops on unload', async t => {
  const timers = new Map<number, () => Promise<void>>();
  const listeners = new Map<string, (file?: { path: string }) => void>();
  let sequence = 0;
  const win = {
    setTimeout(run: () => Promise<void>, delay: number) {
      assert.equal(delay, 80);
      timers.set(++sequence, run);
      return sequence;
    },
    clearTimeout(token: number) { timers.delete(token); }
  };
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  t.after(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const events = {
    on(event: string, listener: () => void) { listeners.set(event, listener); return event; },
    offref(event: string) { listeners.delete(event); },
    iterateAllLeaves() {}
  };
  function fire() {
    assert.equal(timers.size, 1);
    const [id, run] = [...timers.entries()][0]!;
    timers.delete(id);
    return run();
  }
  let calls = 0;
  let barrier = Promise.withResolvers<void>();
  const engine = {
    waitingForTasks: true, waitingForTask: (path: string) => path === 'A.md',
    async recover(deferred: boolean) { assert.equal(deferred, true); calls++; await barrier.promise; }
  };
  const operations = taskOperations({
    app: { workspace: events, metadataCache: events, vault: events }, host: {}, engine,
    refresh() {}, enabled: () => true
  } as unknown as Parameters<typeof taskOperations>[0]);
  const stop = operations.track();
  const burst = () => {
    for (let i = 0; i < 20; i++) {
      listeners.get('changed')!({ path: 'A.md' });
      listeners.get('resolved')!();
      listeners.get('layout-change')!();
    }
  };
  listeners.get('changed')!({ path: 'Other.md' });
  assert.equal(timers.size, 0);
  burst();
  const active = fire();
  burst();
  assert.equal(calls, 1);
  assert.equal(timers.size, 0);
  barrier.resolve();
  await active;
  await fire();
  assert.equal(calls, 2);
  assert.equal(timers.size, 0);
  barrier = Promise.withResolvers<void>();
  burst();
  const closing = fire();
  burst();
  stop();
  barrier.resolve();
  await closing;
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
  const detach = operations.track();
  burst();
  detach();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});
