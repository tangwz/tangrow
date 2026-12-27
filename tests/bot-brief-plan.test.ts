import assert from 'node:assert/strict';
import test from 'node:test';
import { planCard, preparePlan, submitPlan } from '../src/bot/view/plan';
import { ViewElement } from './fixtures/bot-view';
import type { ViewHost } from '../src/bot/host';
import type { TaskOperations, TaskTarget } from '../src/bot/host';
import { taskChange } from '../src/engine/validate';
import { taskSummary } from '../src/task-summary';
import { taskHost } from './fixtures/task-host';

const day = '2026-12-27';
const target = 'Review.md';
const first = '- [ ] Original  [[Plan]] #work ⏳ 2026-12-25 📅 2026-12-26 ^keep  ';
const second = '- [ ] More 📅 2026-12-28';
const third = '- [ ] Unchecked 📅 2026-12-26';
const original = [first, second, third, 'No changes here.'].join('\r\n');
function fixture() {
  const f = taskHost({ [target]: original });
  let receipt = '';
  const tasks = {
    today: () => day,
    target: (path: string, line: number) => {
      const before = f.files.get(path)?.split('\r\n')[line];
      return before ? { target: path, line, before } : undefined;
    },
    preview: request => taskChange(request, 'preview'),
    submit: async requests => (await f.engine.submit(requests)).proposal,
    apply: async (proposal, ids) => { receipt = (await f.engine.apply(proposal.id, new Set(ids), proposal)).changeSetId; }
  } as TaskOperations;
  const rows: TaskTarget[] = [first, second, third].map((before, line) => ({ target, line, before }));
  return { f, tasks, rows, undo: () => f.engine.undo(receipt) };
}

test('brief selection is a real plan-only task change with the original due date, warning and byte-exact undo', async () => {
  const { f, tasks, rows, undo } = fixture();
  const selected = rows.slice(0, 2);
  const { changes } = preparePlan(tasks, day, selected);
  assert.equal(changes.length, 2);
  assert.match(taskSummary(changes[0]!, day, 'zh-CN'), /截止不变.*仍已逾期/u);
  assert.match(taskSummary(changes[0]!, day, 'en', true), /Due date unchanged.*Still overdue/u);
  assert.equal(f.writes.length, 0);
  const result = await submitPlan(tasks, day, selected, () => true);
  assert.equal(result.ids.length, 2);
  assert.equal(result.conflicts.length, 0);
  assert.equal(f.files.get(target), original.replace(first, first.replace('12-25', '12-27')).replace(second, changes[1]!.after));
  await undo();
  assert.equal(f.files.get(target), original);
});

test('hand edits pause only the changed row, and planning the current version is a separate confirmation', async () => {
  const { f, tasks, rows, undo } = fixture();
  const edited = original.replace('Original', 'My edits');
  f.files.set(target, edited);
  const { conflicts, ids } = await submitPlan(tasks, day, rows.slice(0, 2), () => true);
  assert.equal(ids.length, 1);
  assert.equal(conflicts.length, 1);
  const { before, now } = conflicts[0]!;
  assert.equal(before.before, first);
  assert.equal(now?.before, first.replace('Original', 'My edits'));
  assert.ok(f.files.get(target)?.startsWith(now!.before + '\r\n'));
  await undo();
  assert.equal(f.files.get(target), edited);
  const fresh = await submitPlan(tasks, day, [now!], () => true);
  assert.equal(fresh.ids.length, 1);
  assert.equal(f.files.get(target), edited.replace('12-25', '12-27'));
  await undo();
  assert.equal(f.files.get(target), edited);
});

test('day changes, removal during confirmation, stale tasks and an empty selection do not authorize a write', async () => {
  const { f, tasks, rows } = fixture();
  await assert.rejects(submitPlan(tasks, day, [], () => true));
  await assert.rejects(submitPlan(tasks, '2026-12-28', rows, () => true));
  let active = true;
  const submit = tasks.submit;
  tasks.submit = async requests => { const proposal = await submit(requests); active = false; return proposal; };
  await assert.rejects(submitPlan(tasks, day, rows, () => active));
  f.files.delete(target);
  assert.equal((await submitPlan(tasks, day, rows, () => true)).conflicts.length, 3);
  assert.deepEqual(f.writes, []);
});

test('the current-version hint belongs to its preview and each undo stays with the corresponding receipt', async () => {
  for (const cancel of [false, true]) {
    const { f, tasks, rows } = fixture();
    const edited = original.replace('Original', 'My edit');
    tasks.receipts = () => f.engine.changeSets().map(entry => ({ record: entry.record, undoable: true, retryable: false }));
    tasks.undo = async id => { await f.engine.undo(id); };
    const ui = { language: () => 'en' } as unknown as ViewHost;
    const root = new ViewElement();
    const button = (parent: ViewElement, name: string) => parent.all().find(el => el.tag === 'button' && el.textContent === name)!;
    const apply = async (card: ViewElement, action: string) => {
      const element = Object.assign(card, { isConnected: true, inert: false });
      button(card, action).click();
      for (let n = 0; element.inert && n < 100; n++) await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(element.inert, false);
    };
    planCard(root as unknown as HTMLElement, tasks, day, rows.slice(0, 2), ui, key => key, () => true, () => {});
    const card = root.children[0]!;
    f.files.set(target, edited);
    await apply(card, 'Apply');
    button(card, 'Use current version').click();
    const nested = button(card, 'Apply').parent!.parent!;
    assert.match(nested.text, /Check the current task before applying/);
    await apply(nested, cancel ? 'Cancel' : 'Apply');
    assert.doesNotMatch(root.text, /Check the current task before applying/);
    if (!cancel) {
      await apply(nested, 'Undo');
      assert.match(nested.text, /Undone/);
    }
    await apply(card, 'Undo');
    assert.equal(f.files.get(target), edited);
    assert.equal(card.children.at(-1)?.text, 'Return to brief');
    assert.equal(card.children.filter(child => child.attributes.role === 'status' && child.text === 'Undone').length, 1);
  }
});

test('a changed proposal cannot redirect a confirmed plan to a different line or a deadline', async () => {
  const { f, tasks, rows } = fixture();
  const submit = tasks.submit;
  tasks.submit = async requests => {
    const proposal = await submit(requests);
    proposal.changes[0] = taskChange({ ...rows[1]!, action: { kind: 'due', date: day } }, 'other')!;
    return proposal;
  };
  await assert.rejects(submitPlan(tasks, day, [rows[0]!], () => true));
  assert.deepEqual(f.writes, []);
});

test('an edit newer than the cached index pauses only that row at final confirmation', async () => {
  const { f, tasks, rows, undo } = fixture();
  const edited = original.replace('Original', 'Just edited');
  f.files.set(target, edited);
  tasks.target = (_, line) => rows[line];
  tasks.planTargets = async selected => selected.map(row => ({ ...row, before: edited.split('\r\n')[row.line]! }));
  const result = await submitPlan(tasks, day, rows.slice(0, 2), () => true);
  assert.equal(result.ids.length, 1);
  assert.equal(result.conflicts[0]!.now?.before, first.replace('Original', 'Just edited'));
  assert.ok(f.files.get(target)?.startsWith(result.conflicts[0]!.now!.before));
  await undo();
  assert.equal(f.files.get(target), edited);
});
