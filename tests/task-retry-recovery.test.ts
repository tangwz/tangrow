import assert from 'node:assert/strict';
import test from 'node:test';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import type { ChangeSetRecord } from '../src/engine/types';
import { taskHost } from './fixtures/task-host';

const first = { target: 'A.md', line: 0, before: '- [ ] Alpha', action: { kind: 'complete' } as const };
const second = { ...first, target: 'B.md', before: '- [ ] Beta' };
const original = { [first.target]: first.before, [second.target]: second.before };
type Stage = 'pending' | 'writing' | 'landed';

async function interruptRetry(stage: Stage, partial: boolean) {
  const f = taskHost(original);
  const replace = f.host.replaceTask;
  f.host.replaceTask = async (...args) => {
    if (args[0].target === second.target) throw Error('offline');
    return replace(...args);
  };
  const { changeSetId } = await f.apply(partial ? [first, second] : [second]);
  f.host.replaceTask = replace;
  const entry = f.engine.changeSet(changeSetId)!;
  const id = entry.record.changes.at(-1)!.id;
  assert.equal(entry.record.items[id]!.pause, 'error');
  const started = f.state.now;
  f.state.now += UNDO_WINDOW_MS - 100;
  const save = f.host.saveRecord;
  f.host.saveRecord = async record => {
    const status = record.items[id]!.status;
    if (stage === 'pending' && status === 'writing' || stage === 'landed' && status === 'done') throw Error('interrupted');
    await save(record);
    if (stage === 'writing' && status === 'writing') throw Error('interrupted');
  };
  await assert.rejects(f.engine.retry(changeSetId), /interrupted/);
  f.host.saveRecord = save;
  const saved = f.restart().changeSet(changeSetId)!.record;
  assert.equal(saved.retrying, true);
  assert.equal(saved.appliedAt, new Date(started).toISOString());
  assert.equal(saved.items[id]!.status, stage === 'pending' ? 'pending' : 'writing');
  return { f, started, changeSetId, id };
}

for (const stage of ['pending', 'writing', 'landed'] as const) {
  for (const expired of [false, true]) {
    test('retry restart at ' + stage + (expired ? ' one millisecond after expiry' : ' at the inclusive deadline'), async () => {
      for (const partial of [false, true]) {
        const { f, started, changeSetId, id } = await interruptRetry(stage, partial);
        const saved: ChangeSetRecord[] = [];
        f.state.interrupt = record => { saved.push(structuredClone(record)); return false; };
        f.state.now = started + UNDO_WINDOW_MS + Number(expired);
        assert.deepEqual(await f.restart().recover(), [changeSetId]);
        const finished = saved.at(-1)!;
        assert.equal(finished.state, 'applied');
        assert.equal(finished.retrying, undefined);
        const written = !expired || stage === 'landed';
        assert.equal(finished.items[id]!.status, written ? 'done' : 'paused');
        const again = f.restart();
        assert.deepEqual(await again.recover(), []);
        assert.equal(f.writes.filter(path => path === first.target).length, Number(partial));
        assert.equal(f.writes.filter(path => path === second.target).length, Number(written));
        assert.equal(f.files.get(second.target), written ? '- [x] Beta' : second.before);
        if (expired) assert.equal(again.changeSet(changeSetId), undefined);
        else {
          assert.equal(again.undoable(again.changeSet(changeSetId)!), true);
          await again.undo(changeSetId);
          assert.deepEqual(Object.fromEntries(f.files), original);
        }
      }
    });
  }
}

test('a retry awaiting metadata cannot outlive the original deadline', async () => {
  const { f, started } = await interruptRetry('writing', true);
  f.state.indexing = true;
  assert.deepEqual(await f.engine.recover(), []);
  assert.equal(f.engine.waitingForTasks, true);
  f.state.indexing = false;
  f.state.now = started + UNDO_WINDOW_MS + 1;
  await f.engine.recover(true);
  assert.deepEqual(f.writes, [first.target]);
  assert.equal(f.files.get(second.target), second.before);
});

test('an unmarked original application still resumes after seven days without replaying a completed write', async () => {
  const f = taskHost(original);
  f.state.interrupt = record => Object.values(record.items).some(item => item.status === 'done');
  await assert.rejects(f.apply([first, second]), /interrupted/);
  f.state.interrupt = () => false;
  f.state.now += UNDO_WINDOW_MS + 1;
  const runtime = f.restart();
  assert.equal(runtime.changeSets()[0]!.record.retrying, undefined);
  assert.equal((await runtime.recover()).length, 1);
  assert.deepEqual(f.writes, [first.target, second.target]);
});
