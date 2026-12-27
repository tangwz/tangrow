import assert from 'node:assert/strict';
import test from 'node:test';
import { taskHost } from './fixtures/task-host';
import { TaskCards } from '../src/bot/view/task-cards';
import { registerLabels, translator } from '../src/bot/view/labels';
import type { TaskOperations, ViewHost } from '../src/bot/host';
import type { TaskRequest } from '../src/engine/types';
import { ViewElement } from './fixtures/bot-view';

const plan = (day: number) => ({ kind: 'plan' as const, date: '2026-12-' + day });
const rows: TaskRequest[] = [27, 28].map((day, line) =>
  ({ target: 'Plan.md', before: '- [ ] Same ⏳ 2026-12-' + day, line, action: plan(30) }));
const note = rows.map(r => r.before).join('\n');

test('two proposed results that would be identical must be separated before any write, even after restart', async () => {
  const f = taskHost({ 'Plan.md': note });
  const stored = await f.engine.submit(rows);
  const runtime = f.restart();
  const { proposal } = runtime.proposal(stored.proposal.id)!;
  const ids = proposal.changes.map(c => c.id);
  assert.deepEqual(await runtime.staleTargets(proposal), new Set(ids));
  await assert.rejects(runtime.apply(proposal.id, new Set(ids), proposal), /identical lines/);
  assert.equal(runtime.changeSets().length, 0);
  assert.deepEqual(f.writes, []);
  const single = new Set(ids.slice(1));
  runtime.check(proposal.id, single);
  assert.equal((await runtime.staleTargets(proposal)).size, 0);
  const { changeSetId } = await runtime.apply(proposal.id, single, proposal);
  assert.equal(f.files.get('Plan.md'), note.replace('12-28', '12-30'));
  await runtime.undo(changeSetId);
  assert.equal(f.files.get('Plan.md'), note);
});

test('review edits can introduce and remove a collision without changing either line on disk', async () => {
  const f = taskHost({ 'Plan.md': note });
  const { proposal } = await f.engine.submit([rows[0]!, { ...rows[1]!, action: plan(31) }]);
  const ids = proposal.changes.map(c => c.id);
  const edit = async (day: number) => {
    await f.engine.edit(proposal.id, ids[1]!, { action: plan(day) });
    return f.engine.proposal(proposal.id)!.proposal;
  };
  const duplicate = await edit(30);
  assert.deepEqual(await f.engine.staleTargets(duplicate), new Set(ids));
  await assert.rejects(f.engine.apply(proposal.id, new Set(ids), duplicate), /identical lines/);
  assert.deepEqual(f.writes, []);
  const fixed = await edit(29);
  assert.equal((await f.engine.staleTargets(fixed)).size, 0);
  const result = await f.engine.apply(proposal.id, new Set(ids), fixed);
  assert.equal(result.summary.done.length, 2);
  await f.engine.undo(result.changeSetId);
  assert.equal(f.files.get('Plan.md'), note);
});

test('the same result in separate notes is valid and a new external duplicate still stops its own write', async () => {
  const requests = [rows[0]!, { ...rows[1]!, target: 'Other.md', line: 0 }];
  for (const external of [false, true]) {
    const f = taskHost({ 'Plan.md': rows[0]!.before, 'Other.md': rows[1]!.before });
    const { proposal } = await f.engine.submit(requests);
    assert.equal((await f.engine.staleTargets(proposal)).size, 0);
    if (external) f.files.set('Other.md', rows[1]!.before + '\n- [ ] Same ⏳ 2026-12-30');
    const original = new Map(f.files);
    const result = await f.engine.apply(proposal.id, new Set(proposal.changes.map(c => c.id)), proposal);
    assert.equal(result.summary.done.length, external ? 1 : 2);
    await f.engine.undo(result.changeSetId);
    assert.deepEqual(f.files, original);
  }
});

test('the approval card explains a collision and follows the checked subset in shared review', async () => {
  registerLabels();
  const f = taskHost({ 'Plan.md': note });
  const { proposal } = await f.engine.submit(rows);
  const ids = proposal.changes.map(c => c.id);
  const root = Object.assign(new ViewElement(), { ownerDocument: {} });
  const ops = {
    revision: () => 0, today: () => '2026-12-27', receipts: () => [], pending: () => [{ proposal, ids }]
  } as unknown as TaskOperations;
  const cards = new TaskCards(root as unknown as HTMLElement, ops, { language: () => 'zh-CN' } as ViewHost, translator(() => 'zh-CN'));
  const allow = () => root.all().find(el => el.textContent === '允许这一次')!;
  assert.equal(allow().disabled, true);
  assert.match(root.text, /完全相同/);
  ids.pop();
  cards.refresh(true);
  assert.equal(allow().disabled, false);
  assert.doesNotMatch(root.text, /完全相同/);
});
