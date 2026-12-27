import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskCards } from '../src/bot/view/task-cards';
import { registerLabels, translator } from '../src/bot/view/labels';
import type { TaskOperations, ViewHost } from '../src/bot/host';
import type { Proposal } from '../src/engine/types';
import { taskChange } from '../src/engine/validate';
import { unchangedDateSummary } from '../src/task-summary';
import { ViewElement } from './fixtures/bot-view';

const monday = '2026-12-28';
const sunday = '2026-12-27';
const task = { target: 'Weekly.md', line: 2, before: '- [ ] 整理评审记录 ⏳ 2026-12-28 📅 2026-12-28' };
registerLabels();

function view(locale: 'zh-CN' | 'en', proposal?: Proposal) {
  const root = Object.assign(new ViewElement(), { ownerDocument: {}, isConnected: true });
  const unexpected = () => assert.fail('no engine operations during preview');
  const ops: TaskOperations = {
    revision: () => 0, today: () => sunday, laterTag: () => 'Later', receipts: () => [],
    preview: request => taskChange(request, 'preview'),
    pending: () => proposal ? [{ proposal, ids: proposal.changes.map(change => change.id) }] : [],
    track: unexpected, target: unexpected, targets: unexpected, dismiss: unexpected, review: unexpected,
    undo: unexpected, retry: unexpected, submit: unexpected, apply: unexpected
  };
  const cards = new TaskCards(root as unknown as HTMLElement, ops, { language: () => locale } as ViewHost, translator(() => locale));
  return { cards, root };
}

test('the two approval actions are followed by a separate guarantee bubble in both languages', () => {
  const changes = Array.from({ length: 4 }, (_, line) => taskChange({
    ...task, line, before: task.before + line, action: { kind: 'complete' }
  }, 'row' + line)!);
  for (const locale of ['zh-CN', 'en'] as const) {
    const { root } = view(locale, {
      id: 'group', taskId: 'bot-task-edit', taskVersion: 1, source: 'bot', changes, dropped: [], revisions: {}, createdAt: sunday
    });
    const [card, bubble] = root.children[0]!.children;
    assert.equal(card!.all().filter(el => el.tag === 'ins').length, 4);
    assert.deepEqual(card!.all().filter(el => el.tag === 'button').map(el => el.textContent),
      locale === 'zh-CN' ? ['展开审阅', '允许这一次'] : ['Expand review', 'Allow once']);
    assert.match(bubble!.attributes.class!, /tangrow-bot-bubble/);
    assert.equal(bubble!.text, locale === 'zh-CN' ? '你点了才会写进笔记库。' : 'I’ll only write to your vault when you confirm.');
    assert.ok(!card!.text.includes(bubble!.text));
  }
});

test('Sunday opening a Monday plan or deadline shows the unchanged line until a real date edit', t => {
  t.mock.method(ViewElement.prototype, 'createEl', function (this: ViewElement, ...args: ConstructorParameters<typeof ViewElement>) {
    const el = Object.assign(new ViewElement(...args), { scrollIntoView() {} });
    this.children.push(el);
    return el;
  });
  for (const kind of ['plan', 'due'] as const) {
    for (const locale of ['zh-CN', 'en'] as const) {
      const { root, cards } = view(locale);
      cards.begin({ task, kind });
      const date = root.all().find(el => el.attributes.type === 'date')!;
      const confirm = () => root.all().find(el => el.attributes.class?.includes('is-primary'))!;
      assert.equal(date.value, monday);
      assert.ok(root.text.includes(task.before));
      assert.match(root.text, locale === 'zh-CN' ? /计划不变.*截止不变.*日期没有变/ : /Plan unchanged.*Due date unchanged.*The date is unchanged/);
      assert.doesNotMatch(root.text, /无法改动|No valid change/);
      assert.equal(confirm().disabled, true);
      confirm().click();
      date.value = '2026-12-30';
      date.dispatchEvent(new Event('input'));
      assert.equal(confirm().disabled, false);
      assert.equal(root.all().filter(el => el.tag === 'ins').length, 1);
      date.value = monday;
      date.dispatchEvent(new Event('input'));
      assert.equal(confirm().disabled, true);
    }
  }
});

test('invalid dates, repeated fields, completed lines and literal text do not count as unchanged dates', () => {
  for (const [line, date] of [
    [task.before, '2026-02-31'], [task.before + ' ⏳ 2026-12-27', monday], [task.before.replace('[ ]', '[x]'), monday],
    ['- [ ] Code \x60⏳ 2026-12-28\x60', monday], [task.before, '']
  ] as const) assert.equal(unchangedDateSummary(line, 'plan', date, sunday, 'zh-CN'), undefined);
});
