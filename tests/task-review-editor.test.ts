import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import { taskChange } from '../src/engine/validate';
import { emptyRuns } from '../src/engine/runs';
import type { Proposal } from '../src/engine/types';

function fixture() {
  const host = { taskAllowed: () => true, taskEnabled: () => true } as unknown as EngineRuntimeDeps['host'];
  const runtime = new EngineRuntime({
    host, id: () => 'test', now: () => 0, device: () => 'local', locale: () => 'en',
    canUse: () => true, persist: async () => {}, notify() {}
  });
  const changes = ['One', 'Two'].map((title, line) => taskChange({
    target: 'Review.md', line, before: '- [ ] ' + title, action: { kind: 'plan', date: '2026-12-30' }
  }, title)!);
  const proposal: Proposal = { id: 'group', changes, taskId: 'bot-task-edit', taskVersion: 1, source: 'bot',
    createdAt: new Date(0).toISOString(), revisions: {}, dropped: [] };
  runtime.load({ ...emptyRuns(), proposals: [{ proposal, sources: [], usage: null }] });
  return { runtime, proposal: runtime.proposal('group')!.proposal };
}

test('an open task editor prevents another review and an old approval from discarding its draft', async () => {
  const { runtime, proposal } = fixture();
  const id = proposal.id;
  const selected = new Set(['One', 'Two']);
  runtime.check(id, selected);
  const edit = runtime.beginTaskEdit(id)!;
  assert.ok(edit);
  assert.equal(runtime.beginTaskEdit(id), undefined);
  runtime.check(id, new Set(['One']));
  assert.deepEqual(runtime.checkedItems(id), selected);
  await assert.rejects(runtime.apply(id, selected, proposal));
  await assert.rejects(runtime.dismiss(id));
  await assert.rejects(runtime.edit(id, 'Two', { action: { kind: 'complete' } }));
  await edit.save('Two', { kind: 'due', date: '2026-12-31' });
  edit.close();
  assert.equal(runtime.taskEditing(id), false);
  const saved = runtime.proposal(id)!.proposal.changes[1]!;
  assert.ok(saved.kind === 'edit-task' && saved.after.includes('📅 2026-12-31'));
  await assert.rejects(runtime.apply(id, selected, proposal));
  assert.deepEqual(runtime.changeSets(), []);
  const next = runtime.beginTaskEdit(id)!;
  edit.close();
  assert.equal(runtime.taskEditing(id), true);
  next.close();
  assert.deepEqual(runtime.proposal(id)!.proposal.changes[1], saved);
});

test('queued approvals and dismissals recheck the active editor at execution', async () => {
  const { runtime, proposal } = fixture();
  const apply = runtime.apply(proposal.id, new Set(['One', 'Two']), proposal);
  const dismiss = runtime.dismiss(proposal.id);
  const edit = runtime.beginTaskEdit(proposal.id)!;
  await Promise.all([assert.rejects(apply), assert.rejects(dismiss)]);
  edit.close();
  assert.deepEqual(runtime.proposal(proposal.id)!.proposal, proposal);
  assert.deepEqual(runtime.changeSets(), []);
});

test('review shortcuts leave native controls in any window to handle their own keys', async () => {
  const bundle = await build({ entryPoints: ['src/engine/review-view.ts'], write: false, bundle: true,
    format: 'cjs', platform: 'node', alias: { obsidian: path.resolve('tests/obsidian-mock.ts') } });
  const mod = { exports: {} as { TangrowEngineReview?: { prototype: { onKey(event: unknown): void } } } };
  new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(mod, mod.exports, createRequire(import.meta.url));
  const review = mod.exports.TangrowEngineReview!.prototype;
  for (const target of [{ tagName: 'SELECT' }, { tagName: 'BUTTON' }, { tagName: 'OPTION' },
    { tagName: 'svg', closest: () => ({ tagName: 'button' }) }, { isContentEditable: true }]) {
    for (const key of [' ', 'j', 'k', 'e', 'Enter']) {
      review.onKey.call({}, { target, key, ctrlKey: key === 'Enter', preventDefault: () => assert.fail('native shortcut intercepted') });
    }
  }
});
