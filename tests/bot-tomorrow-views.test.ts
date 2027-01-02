import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bot } from '../src/bot/entry';
import { FollowActions } from '../src/bot/follow-action';
import type { Follow, FollowUps } from '../src/bot/follow-up';
import type { BotHost, TaskCards, ViewHost } from '../src/bot/host';
import type { Questions } from '../src/bot/questions';
import { taskKey } from '../src/bot/setup';
import { results } from '../src/bot/view/brief';
import { translator } from '../src/bot/view/labels';
import type { TaskCard } from '../src/engine/task-review';
import { QuestionView } from '../src/bot/view/question';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const t = translator(() => 'en');
const next = () => new Promise<void>(resolve => setImmediate(resolve));
const element = (view: ViewElement) => view as unknown as HTMLElement;
const buttons = (view: ViewElement, label: string) => view.querySelectorAll('button').filter(b => b.text === label);

function mockFocus(root: ViewElement, doc: { activeElement: ViewElement | null }, ctx: import('node:test').TestContext) {
  for (const node of root.all()) Object.assign(node, { ownerDocument: doc, contains: (el: ViewElement) => node.all().includes(el) });
  ctx.mock.method(ViewElement.prototype, 'focus', function (this: ViewElement) { doc.activeElement = this; });
}

for (const source of ['main', 'brief']) for (const applied of [true, false]) {
  test(source + ' tomorrow click leaves one receipt in each refreshed view · ' + (applied ? 'applied and undone' : 'unchanged'), async ctx => {
    const day = '2026-12-26';
    const row: Follow = { id: 'row', raw: '- [ ] Read ⏳ 2026-12-01', plan: '2026-12-01', path: 'Work.md', line: 3,
      list: 'today', title: 'Read', moves: 0, since: '2026-12-01', first: '2026-12-01', changed: '2026-12-01', history: [], linked: 0 };
    const key = taskKey(row);
    const change = { target: row.path, line: row.line, original: row.raw, replacement: row.raw.replace(row.plan!, day),
      edit: { kind: 'date', marker: '⏳', date: day, precise: true } };
    const file = {};
    const host = { followFile: () => ({ file, revision: 'digest' }), note: () => ({ revision: 'v1' }) } as unknown as BotHost;
    let clicks = 0, revision = 0, undone = false, navigated = false;
    const navigate = () => { navigated = true; };
    const tasks = {
      revision: () => revision, submit: navigate, review: navigate,
      list: () => !clicks ? [] : [{ id: 'receipt', tomorrow: applied ? 'confirmed' : 'unchanged',
        state: undone ? 'undone' : 'applied', undoable: applied && !undone, edits: [{ change, paused: !applied, restored: undone }] }],
      async planTomorrow() { clicks++; refresh(); return applied ? 'applied' : 'unchanged'; },
      async undo(id: string) { undone = id === 'receipt'; refresh(); }
    } as unknown as TaskCards;
    const actions = new FollowActions();
    const follow = {
      actions, tasks, today: '2026-12-25', projects: [], splits: { receipts: () => [] },
      get question() { return clicks ? undefined : row; },
      get highlights() { return clicks ? [] : [row]; },
      tomorrow: (item: Follow, date: string) => actions.capture(host, tasks, item, date, () => true, refresh)
    } as unknown as FollowUps;
    const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, localSignals() {},
      page: () => ({ day: follow.today, keys: [key], visible: [{ ...row, key, group: 'ready' }], planToday: [], overdue: 0 }) });
    const bot = { briefs, followUps: follow, authorized: () => true, preview: () => ({ loading: false }) } as unknown as Bot;
    const questions = { subscribe: () => () => {}, load: async () => ({ turns: [], selected: [], draft: '' }),
      ready: () => true, label: () => '', failedFor: () => false, hasEarlier: () => false } as unknown as Questions;
    const ui = { tasks, setIcon() {} } as unknown as ViewHost;
    const main = new ViewElement();
    const brief = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
      activeElement: null as ViewElement | null,
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } } }) });
    const thread = new QuestionView(element(main), ui, questions, t, navigate, navigate, undefined, navigate,
      undefined, undefined, follow);
    const page = results(element(brief), bot, t, navigate, false);
    function refresh() {
      revision++;
      thread.refreshTasks();
      thread.refreshFollow();
      page.render();
    }
    try {
      await next();
      const details = brief.querySelectorAll('details')[0]!;
      Object.assign(details, { open: true }).dispatchEvent(new Event('toggle'));
      const clicked = source === 'main' ? main : brief;
      const plan = buttons(clicked, 'Do it tomorrow')[0]!;
      if (clicked === brief) {
        mockFocus(brief, brief.ownerDocument, ctx);
        plan.focus();
      }
      plan.click();
      await next();
      refresh();
      assert.equal(clicks, 1);
      if (clicked === brief) assert.ok(brief.ownerDocument.activeElement === brief.querySelectorAll('h3')[0]);
      for (const view of [main, brief]) {
        const text = applied ? 'Undo within 7 days on this device.' : 'The plan was not changed.';
        assert.equal(view.text.split(text).length - 1, 1, view.text);
        if (applied) assert.match(view.text, /Work\.md · Line 4 · ⏳ 2026-12-01 → 2026-12-26/u);
        assert.doesNotMatch(view.text, /Return to this build|Allow once/u);
        assert.equal(buttons(view, 'Undo').length, applied ? 1 : 0);
      }
      if (applied) {
        buttons(clicked, 'Undo')[0]!.click();
        await next();
        assert.ok(undone);
        for (const view of [main, brief]) {
          assert.equal(view.text.split('Undo result').length - 1, 1);
          assert.match(view.text, /2026-12-26 → 2026-12-01/u);
          assert.equal(buttons(view, 'Undo').length, 0);
        }
      }
      assert.equal(navigated, false);
    } finally { page.destroy(); thread.destroy(); }
  });
}

for (const outcome of ['restored', 'changed', 'moved focus'] as const) {
  test('brief keeps Undo through metadata refresh and respects focus during undo · ' + outcome, async ctx => {
    const doc = Object.assign(new EventTarget(), { activeElement: null as ViewElement | null,
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } } });
    const root = Object.assign(new ViewElement(), { ownerDocument: doc });
    const actions = new FollowActions();
    actions.last = { id: 'a', row: 'row', result: 'applied' };
    let attempted = false;
    const elsewhere = new ViewElement('input');
    const change = { target: 'Work.md', line: 0, original: '- [ ] Read ⏳ 2026-12-25', replacement: '- [ ] Read ⏳ 2026-12-26' };
    const tasks = {
      list: () => [{ id: 'a', state: attempted && outcome !== 'changed' ? 'undone' : 'applied',
        tomorrow: attempted && outcome === 'changed' ? 'changed' : 'confirmed', undoable: !attempted || outcome === 'changed',
        edits: [{ change, restored: attempted && outcome !== 'changed' }] }],
      async undo(id: string) {
        assert.equal(id, 'a');
        if (outcome === 'moved focus') elsewhere.focus();
        await next();
        attempted = true;
        page.render();
        return outcome === 'changed' ? { undone: [], skipped: [id] } : { undone: [id], skipped: [] };
      }
    };
    let loading = false;
    const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, page: () => undefined });
    const bot = { briefs, followUps: { actions, tasks, highlights: [], projects: [] },
      authorized: () => true, preview: () => ({ loading }) } as unknown as Bot;
    const page = results(element(root), bot, t, () => {}, false);
    ctx.after(() => page.destroy());
    await next();
    const undo = buttons(root, 'Undo')[0]!;
    mockFocus(root, doc, ctx);
    undo.focus();
    loading = true;
    page.render();
    assert.ok(doc.activeElement === buttons(root, 'Undo')[0], 'focus should still be on the live Undo');
    doc.activeElement.click();
    await next();
    assert.ok(attempted);
    loading = false;
    page.render();
    if (outcome === 'moved focus') return assert.equal(doc.activeElement, elsewhere);
    assert.ok(root.all().includes(doc.activeElement));
    assert.match(doc.activeElement.text, outcome === 'changed' ? /This task has changed/ : /Undo result/);
    briefs.approved = false;
    page.render();
    assert.equal(doc.activeElement, root.querySelectorAll('h3')[0]);
    assert.doesNotMatch(root.text, /Work\.md/);
  });
}

test('tomorrow alerts explain the reason in both languages, without offering approval', async () => {
  const { failure, tomorrowReceipt } = await import('../src/bot/view/tomorrow');
  const { registerLabels } = await import('../src/bot/view/labels');
  registerLabels();
  const zh = translator(() => 'zh-CN');
  for (const [reason, enText, zhText] of [
    ['changed', 'task has changed', '任务已被修改'], ['duplicate', 'More than one task', '多条相同'],
    ['expired', '7-day undo period has expired', '已过 7 天'], ['history', 'could not read your organizing history', '无法读取整理记录'],
    ['unavailable', 'note and access', '笔记和授权'], ['unverified', 'Could not confirm', '无法确认'],
    ['unchanged', 'unsaved edits', '未保存的编辑']
  ] as const) {
    for (const language of [t, zh]) {
      const root = new ViewElement();
      tomorrowReceipt(element(root), language, {} as TaskCards, {
        id: 'proof', state: 'applied', edits: [], tomorrow: reason, undoable: false
      });
      assert.ok(root.text.includes(language === t ? enText : zhText), root.text);
      assert.ok(root.all().some(node => node.attributes.role === 'alert' && node.text === failure(language, reason)));
      assert.deepEqual(root.querySelectorAll('button'), []);
    }
  }
});

test('a receipt that offers no undo names the note and line to check', async () => {
  const { tomorrowReceipt } = await import('../src/bot/view/tomorrow');
  const change = { target: 'Work/Bills.md', line: 4, original: '- [ ] Pay ⏳ 2026-12-25', replacement: '- [ ] Pay ⏳ 2026-12-26' };
  for (const tomorrow of ['unverified', 'unchanged', 'expired'] as const) {
    const root = new ViewElement();
    tomorrowReceipt(element(root), t, {} as TaskCards, { id: 'proof', state: 'applied', tomorrow, undoable: false,
      edits: [{ change, paused: true, restored: false }] } as unknown as TaskCard);
    assert.ok(root.all().some(node => node.attributes.role === 'alert' && node.text.startsWith('Work/Bills.md · Line 5 · ')), root.text);
  }
});

test('a late metadata refresh cannot attach an old receipt to a newly confirmed click', async () => {
  const actions = new FollowActions();
  const host = { followFile: () => ({ file: host, revision: 'bytes' }), note: () => ({ revision: 'current' }) } as unknown as BotHost;
  const row = { path: 'Read.md', raw: '- [ ] Read', line: 0, id: 'read' } as Follow;
  const tasks: Pick<TaskCards, 'planTomorrow' | 'list'> = {
    planTomorrow: async (_, __, saved) => { saved?.('new'); return 'applied'; },
    list: () => [{ id: 'new', state: 'applied', edits: [], tomorrow: 'unavailable', undoable: false }]
  };
  const click = actions.capture(host, tasks as TaskCards, row, '2027-01-01', () => true, () => {});
  assert.equal(await click!(), 'applied');
  assert.equal(actions.receipt(tasks as TaskCards)?.id, 'new');
});

test('invalid dates and dates without clear field boundaries require review', async () => {
  const { tomorrowLine } = await import('../src/task-tomorrow');
  for (const label of ['Read 📅 2026-02-29', 'Read⏳ 2026-12-01', 'Read ⏳ 2026-12-01.']) {
    assert.equal(tomorrowLine('- [ ] ' + label, '2026-12-26'), undefined, label);
  }
});

test('a card loses its authority if the follow-up was refreshed or a different question now applies', async () => {
  const { FollowUps } = await import('../src/bot/follow-up');
  for (const mode of ['refresh', 'different question']) {
    const row = { path: 'A.md', line: 1, id: 'r', raw: '- [ ] Read', list: 'today', since: '2026-12-01', moves: 0 } as Follow;
    const file = {};
    const host = { today: () => '2026-12-25', followFile: () => ({ file, revision: 'bytes' }), note: () => ({ revision: 'current' }),
      ...app({ tasks: { list: () => [], planTomorrow: async () => 'applied' } }) } as unknown as BotHost;
    const service = new FollowUps(host, new EventTarget() as ConstructorParameters<typeof FollowUps>[1], {} as never);
    Object.assign(service, { current: () => true, lookup: () => row, check: () => ({ valid: () => true }) });
    const click = service.tomorrow(row, '2026-12-26')!;
    if (mode === 'refresh') service.invalidate();
    else row.moves = 3;
    assert.equal(await click(), 'unchanged');
  }
});

test('direct editing requires an open task, a valid day and an unambiguous, actual change', async () => {
  const { tomorrowLine } = await import('../src/task-tomorrow');
  for (const text of ['- [x] Read', '- [ ]  ', 'Read', '- [ ] Read ⏳ 2026-12-26', '- [ ] Read ✅ 2026-12-25',
    '- [ ] Read `code`', '- [ ] Read [scheduled:: 2026-12-25]', '- [ ] Read %% hidden %%']) {
    assert.equal(tomorrowLine(text, '2026-12-26'), undefined, text);
  }
  assert.equal(tomorrowLine('- [ ] Read', '2026-02-29'), undefined);
});
