import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { LocalHistory } from '../src/engine/local-history';
import { revisionOfParts } from '../src/engine/revision';
import { emptyRuns, type StoredChangeSet, type StoredRuns } from '../src/engine/runs';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import { taskPatch } from '../src/engine/task-patch';

const now = Date.UTC(2026, 11, 26, 4);
const target = 'Work/Tasks.md';
const patch = taskPatch(0, '- [ ] Send report', { kind: 'date', marker: '⏳', date: '2026-12-27', precise: true })!;
const before = revisionOfParts(null, '', patch.original);
const predicted = revisionOfParts(null, '', patch.replacement);

for (const state of ['applying', 'undoing'] as const) for (const shortcut of [false, true]) {
  test(`ordinary save during ${state} · older owner build ${shortcut ? 'never replays tomorrow' : 'resumes approved edits'}`, async () => {
    const undo = state === 'undoing';
    const receipt: StoredChangeSet = {
      source: 'bot', device: 'here', proposalId: 'proposal',
      record: {
        version: 1, taskId: 'edit-task', taskVersion: 1, id: 'edit', state, appliedAt: new Date(now).toISOString(),
        changes: [{ ...patch, target, id: 'task', kind: 'edit-task', sources: [], reason: '', confidence: 'high' }],
        items: { task: undo ? { status: 'done', seq: 1, before, predicted, after: predicted, undo: 'writing' }
          : { status: 'writing', before, predicted } },
        chain: { [target]: undo ? predicted : before }, sources: {}, broken: [],
        ...(shortcut ? { followUp: { created: now - 1000, expected: undo ? before : predicted } } : {})
      }
    };
    const factory = new IDBFactory();
    const open = () => new LocalHistory(factory, 'vault', () => true, () => 'here');
    let data: { engine: StoredRuns; isolatedHistory?: string } = { engine: emptyRuns() };
    const read = async () => structuredClone(data);
    const write = async (snapshot: typeof data) => { data = structuredClone(snapshot); };
    const history = open();
    await history.restore(await read(), read, write, () => false);
    const engine = { ...emptyRuns(), changeSets: [receipt] };
    await history.save({ engine }, 'bot', async () => assert.fail('private save wrote plugin data'));
    await history.save({ engine }, undefined, write);
    assert.deepEqual(data.engine.changeSets, []);

    const reopened = open();
    const loaded = await reopened.restore(await read(), read, write, () => false);
    assert.ok(loaded);
    assert.deepEqual(loaded.changeSets, [receipt]);
    // An older reader drops unknown fields before deciding which changes to resume.
    const entry = loaded.changeSets[0] as StoredChangeSet;
    Reflect.deleteProperty(entry.record, 'followUp');
    const initial = undo ? patch.replacement : patch.original;
    let text = initial, writes = 0;
    const host: EngineRuntimeDeps['host'] = {
      read: async () => text, split: body => ({ body, fields: null }), serialize: (_, body) => body,
      allowTaskEdit: () => true, taskNow: () => now, exists: () => true, resolveLink: link => link,
      replace: async (_, expected, next, valid) => {
        if (text !== expected || valid && !valid()) return false;
        writes++;
        text = next;
        return true;
      },
      saveRecord: record => runtime.saveRecord(record),
      create: async () => assert.fail(), trash: async () => assert.fail(), processFrontMatter: async () => assert.fail()
    };
    const runtime = new EngineRuntime({ host, persist: async () => {}, notify() {}, canUse: () => true,
      device: () => 'here', now: () => now, locale: () => 'en', id: () => assert.fail() });
    runtime.verifyOnly = id => reopened.held(id);
    runtime.load(loaded);
    assert.equal(runtime.changeSet('edit')?.record.state, state);
    await runtime.recover();
    assert.equal(writes, shortcut ? 0 : 1);
    assert.equal(text, shortcut ? initial : undo ? patch.original : patch.replacement);
    assert.equal(reopened.held('edit'), shortcut);
  });
}
