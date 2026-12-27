import assert from 'node:assert/strict';
import test from 'node:test';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import type { EngineRuns } from '../src/engine/runs';
import { taskHost } from './fixtures/task-host';

const complete = { kind: 'complete' } as const;
const due = { kind: 'due', date: '2026-12-31' } as const;
const tasks = ['One', 'Two'].map((label, line) => ({
  target: 'Plan.md', line, before: '- [ ] ' + label, action: { kind: 'plan', date: '2026-12-30' } as const
}));

async function fixture() {
  const { host, state, writes } = taskHost({ 'Plan.md': tasks.map(row => row.before).join('\n') });
  let saved: EngineRuns | undefined;
  let sequence = 0;
  const deps: EngineRuntimeDeps = {
    host: host as unknown as EngineRuntimeDeps['host'], persist: async () => { saved = runtime.toJSON(); },
    now: () => state.now, id: () => 'id' + ++sequence, locale: () => 'en', device: () => 'local',
    canUse: () => true, notify() {}
  };
  const runtime = new EngineRuntime(deps);
  const { proposal } = await runtime.submit(tasks);
  const id = proposal.id;
  const [first, second] = proposal.changes;
  runtime.check(id, new Set([first!.id]));
  const reload = () => {
    const other = new EngineRuntime(deps);
    other.load(saved);
    return other.proposal(id)!;
  };
  return { runtime, deps, reload, writes, id, first: first!.id, second: second!.id };
}

test('cancelling a failed task save restores the last saved action, selection and edit markers across later saves', async () => {
  for (const edited of [false, true]) {
    const { runtime, deps, reload, writes, id, first, second } = await fixture();
    if (edited) await runtime.edit(id, first, { action: due });
    const prior = runtime.proposal(id)!;
    const persist = deps.persist;
    deps.persist = async () => { throw Error('disk full'); };
    const editor = runtime.beginTaskEdit(id)!;
    await assert.rejects(editor.save(first, complete), /disk full/);
    editor.close();
    assert.deepEqual(runtime.proposal(id), prior);
    assert.deepEqual(runtime.checkedItems(id), new Set([first]));
    assert.equal(runtime.editUnsaved(id, first), false);
    assert.deepEqual(runtime.refusedEdits(id, [first]), []);
    deps.persist = persist;
    await runtime.edit(id, second, { action: due });
    const disk = reload();
    assert.deepEqual(disk.proposal.changes[0], prior.proposal.changes[0]);
    assert.deepEqual(disk.edited, [...prior.edited ?? [], second]);
    assert.deepEqual(writes, []);
  }
});

test('retrying after a save failure persists only the latest task choice', async () => {
  const { runtime, deps, reload, id, first } = await fixture();
  const persist = deps.persist;
  deps.persist = async () => { throw Error('disk full'); };
  const editor = runtime.beginTaskEdit(id)!;
  await assert.rejects(editor.save(first, complete));
  deps.persist = persist;
  await editor.save(first, due);
  editor.close();
  assert.equal(runtime.editRejection(id, first), undefined);
  const change = reload().proposal.changes[0]!;
  assert.ok(change.kind === 'edit-task');
  assert.deepEqual(change.action, due);
  assert.equal(change.after, '- [ ] One 📅 2026-12-31');
});

test('closing a saving editor keeps the lock until commit or rollback and rejects a second click', async () => {
  for (const success of [true, false]) {
    const { runtime, deps, reload, id, first } = await fixture();
    const { promise, resolve } = Promise.withResolvers<void>();
    const persist = deps.persist;
    const previous = runtime.proposal(id)!;
    deps.persistTaskEdit = transaction => transaction(async () => {
      await promise;
      if (!success) throw Error('interrupted');
      await persist();
    });
    const editor = runtime.beginTaskEdit(id)!;
    const committing = editor.save(first, complete);
    await assert.rejects(editor.save(first, due));
    editor.close();
    assert.equal(editor.saving, true);
    assert.equal(runtime.taskEditing(id), true);
    assert.equal(runtime.beginTaskEdit(id), undefined);
    runtime.check(id, new Set());
    await assert.rejects(runtime.apply(id, new Set([first]), previous.proposal));
    resolve();
    if (success) await committing;
    else await assert.rejects(committing, /interrupted/);
    assert.equal(runtime.taskEditing(id), false);
    assert.deepEqual(runtime.checkedItems(id), new Set([first]));
    assert.deepEqual(runtime.proposal(id), success ? reload() : previous);
    assert.deepEqual(reload().edited, success ? [first] : undefined);
    assert.equal(runtime.editUnsaved(id, first), false);
    await assert.rejects(editor.save(first, due));
  }
});
