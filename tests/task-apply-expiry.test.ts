import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareChangeSet, UNDO_WINDOW_MS } from '../src/engine/apply';
import { revisionOf } from '../src/engine/revision';
import { emptyRuns } from '../src/engine/runs';
import type { EngineHost } from '../src/engine/types';
import { taskHost } from './fixtures/task-host';

const target = 'Plan.md';
const before = '- [ ] Draft';
const row = { target, before, line: 0, action: { kind: 'plan', date: '2026-12-30' } as const };

for (const stage of ['queued', 'saving', 'atomic'] as const) {
  test('an initial confirmation that expires while ' + stage + ' requires a fresh review before writing', async () => {
    const f = taskHost({ [target]: before });
    const { proposal } = await f.engine.submit([row]);
    const expire = () => { f.state.now += UNDO_WINDOW_MS + 1; };
    if (stage === 'saving') f.state.interrupt = record => {
      if (record.items[record.changes[0]!.id]!.status === 'writing') expire();
      return false;
    };
    const host: Pick<EngineHost, 'replaceTask'> = f.host;
    const replace = f.host.replaceTask;
    if (stage === 'atomic') host.replaceTask = async (change, expected, next, _, allowed) => {
      expire();
      if (allowed && !allowed()) return false;
      return replace(change, expected, next);
    };
    const submit = () => f.engine.apply(proposal.id, new Set([proposal.changes[0]!.id]), proposal);
    const pending = submit();
    if (stage === 'queued') expire();
    await assert.rejects(pending, /expired.*review and confirm/iu);
    await assert.rejects(submit());
    assert.deepEqual(await f.restart().recover(), []);
    assert.deepEqual(f.writes, []);
    assert.equal(f.files.get(target), before);
    assert.deepEqual(f.engine.changeSets(), []);
    f.state.interrupt = () => false;
    host.replaceTask = replace;
    const fresh = await f.engine.submit([row]);
    assert.deepEqual(f.writes, []);
    await f.engine.apply(fresh.proposal.id, new Set([fresh.proposal.changes[0]!.id]), fresh.proposal);
    assert.deepEqual(f.writes, [target]);
  });
}

test('a second file cannot inherit more time from a successful first write', async () => {
  const f = taskHost({ [target]: before, 'Other.md': before });
  f.state.interrupt = record => {
    if (record.items[record.changes[0]!.id]!.status === 'done') f.state.now = Date.parse(record.appliedAt) + UNDO_WINDOW_MS + 1;
    return false;
  };
  await assert.rejects(f.apply([row, { ...row, target: 'Other.md' }]), /expired/);
  assert.deepEqual(await f.restart().recover(), []);
  assert.deepEqual(f.writes, [target]);
  assert.equal(f.files.get('Other.md'), before);
  assert.equal(f.files.get(target), before + ' ⏳ 2026-12-30');
});

test('an expired writing checkpoint waits for verification while unwritten tasks stop immediately', async () => {
  const f = taskHost({ [target]: before, 'Other.md': before });
  f.state.interrupt = record => Object.values(record.items).some(item => item.status === 'done');
  await assert.rejects(f.apply([row, { ...row, target: 'Other.md' }]), /interrupted/);
  f.state.interrupt = () => false;
  f.state.indexing = true;
  f.state.now += UNDO_WINDOW_MS + 1;
  const runtime = f.restart();
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(runtime.waitingForTask(target), true);
  assert.equal(runtime.waitingForTask('Other.md'), false);
  const next = f.restart();
  const { record } = next.changeSets()[0]!;
  assert.deepEqual(record.changes.map(change => record.items[change.id]!.status), ['writing', 'paused']);
  f.state.indexing = false;
  let notices = 0;
  assert.deepEqual(await next.recover(false, () => { notices++; }), [record.id]);
  assert.equal(notices, 1);
  assert.deepEqual(await f.restart().recover(), []);
  assert.deepEqual(f.writes, [target]);
  assert.equal(f.files.get('Other.md'), before);
});

test('unmarked ordinary and external change sets still finish their first application after seven days', async () => {
  for (const source of [undefined, 'external'] as const) {
    const f = taskHost({ [target]: before });
    Object.assign(f.host, { replace: async (path: string, expected: string, next: string) => {
      if (f.files.get(path) !== expected) return false;
      f.writes.push(path);
      f.files.set(path, next);
      return true;
    } });
    const now = new Date(f.state.now).toISOString();
    const record = prepareChangeSet({
      id: 'legacy', taskId: source ?? 'organize', taskVersion: 1, source, createdAt: now, dropped: [],
      revisions: { [target]: revisionOf(f.host, before) },
      changes: [{ id: 'add', kind: 'add-task', text: 'Read', target, reason: '', confidence: 'high', sources: [] }]
    }, new Set(['add']), { id: 'set', locale: 'en', now });
    f.state.now += UNDO_WINDOW_MS + 1;
    f.engine.load({ ...emptyRuns(), changeSets: [{ device: 'local', proposalId: 'legacy', record }] });
    assert.deepEqual(await f.engine.recover(), ['set']);
    assert.deepEqual(await f.restart().recover(), []);
    assert.deepEqual(f.writes, [target]);
    assert.match(f.files.get(target)!, /- \[ \] Read/u);
  }
});
