import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskCards } from '../src/bot/view/task-cards';
import type { TaskOperations, ViewHost } from '../src/bot/host';
import type { Proposal, TaskRequest } from '../src/engine/types';
import { taskChange } from '../src/engine/validate';
import { taskSummary } from '../src/task-summary';
import { ViewElement } from './fixtures/bot-view';

const task = { target: 'Review.md', line: 2, before: '- [ ] Review [[notes]] ⏳ 2028-02-27 📅 2028-02-28' };
const today = '2028-02-28';
const plan = { kind: 'plan', date: '2028-03-01' } as const;

test('task previews, edited dates and receipts distinguish an unchanged deadline from a moved deadline', () => {
  const change = taskChange({ ...task, action: plan }, 'one')!;
  assert.match(taskSummary(change, today, 'zh-CN'), /2028-03-01.*截止不变（2028-02-28）.*仍会逾期（2028-02-29 起）/);
  assert.match(taskSummary(change, today, 'zh-CN', true), /已排到 2028-03-01.*截止不变.*仍会逾期/);
  assert.match(taskSummary(change, '2028-02-29', 'en', true), /Still overdue since 2028-02-29/);
  const edited = taskChange({ ...task, action: { kind: 'due', date: plan.date } }, 'one')!;
  assert.equal(taskSummary(edited, today, 'en'), 'Set due date to 2028-03-01 · Plan unchanged · 2028-02-27');
  const done = taskChange({ ...task, action: { kind: 'complete' } }, 'one')!;
  assert.doesNotMatch(taskSummary(done, '2028-03-03', 'zh-CN', true), /逾期/);
  const undated = taskChange({ ...task, before: '- [ ] Text \x60📅 2020-01-01\x60', action: { kind: 'later', tag: 'Later' } }, 'two')!;
  assert.match(taskSummary(undated, today, 'zh-CN'), /#Later.*未安排.*无截止/);
});

class Element extends ViewElement {
  isConnected = true;
  ownerDocument = {};
  scrollIntoView() {}
  removeAttribute(key: string) { delete this.attributes[key]; }
  get childElementCount() { return this.children.length; }
  override createEl(...args: ConstructorParameters<typeof ViewElement>) {
    const child = new Element(...args);
    this.children.push(child);
    return child;
  }
}

function fixture() {
  const root = new Element();
  const submissions: TaskRequest[][] = [];
  const applied: string[][] = [];
  let pending: Proposal | undefined;
  const unexpected = () => assert.fail('unrequested operation');
  const ops: TaskOperations = {
    track: unexpected, target: unexpected, dismiss: unexpected, review: unexpected, undo: unexpected, retry: unexpected,
    revision: () => 1, today: () => today, laterTag: () => 'Later', receipts: () => [],
    targets: () => [task, { ...task, line: 4, before: '- [ ] Other' }],
    preview: request => taskChange(request, 'preview'),
    submit: async requests => {
      submissions.push(requests);
      return pending = {
        id: 'set', taskId: 'bot-task-edit', taskVersion: 1, source: 'bot', changes: requests.map((request, i) => taskChange(request, 'line' + i)!),
        dropped: [], revisions: {}, createdAt: today + 'T00:00:00Z'
      };
    },
    pending: () => pending ? [{ proposal: pending, ids: pending.changes.map(change => change.id) }] : [],
    apply: async (proposal, ids) => {
      assert.deepEqual(proposal, pending);
      applied.push(ids);
      pending = undefined;
    }
  };
  const cards = new TaskCards(root as unknown as HTMLElement, ops, { language: () => 'en' } as ViewHost, k => k);
  const control = (text: string) => root.all().find(el => el.textContent === text)!;
  return { root, cards, control, submissions, applied };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('a single task is a local diff until the explicit action and a double click applies it once', async () => {
  const { root, cards, control, submissions, applied } = fixture();
  cards.begin({ kind: 'later', task });
  assert.ok(root.text.includes(task.before));
  assert.match(root.text, /#Later/);
  control('Cancel').click();
  assert.equal(submissions.length, 0);
  cards.begin({ kind: 'complete', task });
  const confirm = control('Mark complete');
  confirm.click();
  confirm.click();
  await tick();
  assert.deepEqual(submissions, [[{ ...task, action: { kind: 'complete' } }]]);
  assert.deepEqual(applied, [['line0']]);
});

test('a batch previews both task lines and needs a separate approval before it is applied', async () => {
  const { root, cards, control, submissions, applied } = fixture();
  cards.begin({ kind: 'plan', task });
  const picker = root.all().find(el => el.tag === 'details')!;
  Object.assign(picker, { open: true });
  picker.dispatchEvent(new Event('toggle'));
  const other = root.all().find(el => el.attributes.type === 'checkbox')!;
  Object.assign(other, { checked: true });
  other.dispatchEvent(new Event('change'));
  assert.equal(root.all().filter(el => el.tag === 'ins').length, 2);
  assert.equal(submissions.length, 0);
  control('Preview {count} changes').click();
  await tick();
  assert.equal(submissions[0]?.length, 2);
  assert.equal(applied.length, 0);
  control('Allow once').click();
  await tick();
  assert.deepEqual(applied, [['line0', 'line1']]);
});
