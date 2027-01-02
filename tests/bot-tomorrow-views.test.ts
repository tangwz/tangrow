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

for (const outcome of ['no receipt', 'paused', 'unverified'] as const) {
  test('task detail keeps a failed tomorrow attempt through redraw until retry · ' + outcome, async () => {
    const { registerTab } = await import('../src/bot/view');
    const file = {};
    const host = { followFile: () => ({ file, revision: 'digest' }), note: () => ({ revision: 'v1' }),
      registerIcon() {}, registerView() {}, ItemView: class {}, language: () => 'en' } as unknown as BotHost & ViewHost;
    const item = { path: 'Work.md', line: 3, status: ' ', label: 'Read ⏳ 2026-12-01' };
    const row = { ...item, id: 'row', raw: '- [ ] ' + item.label, list: 'today', since: '2026-12-01',
      plan: '2026-12-01', moves: 0, history: [] } as unknown as Follow;
    const change = { target: row.path, line: row.line, original: row.raw, replacement: '- [ ] Read ⏳ 2026-12-26' };
    let lines = [{ ...item, original: row.raw }];
    let attempts = 0;
    const actions = new FollowActions();
    const planTomorrow: TaskCards['planTomorrow'] = async (_request, _valid, saved) => {
      if (++attempts <= 2) {
        if (outcome === 'unverified') throw Error('private adapter error');
        if (outcome === 'paused') saved?.(String(attempts));
        return 'unchanged';
      }
      saved?.('3');
      return 'applied';
    };
    const tasks = {
      planTomorrow, taskLines: () => lines,
      list: () => attempts === 3 || (attempts && outcome === 'paused') ? [{ id: String(attempts),
        tomorrow: attempts === 3 ? 'confirmed' : 'unchanged', undoable: attempts === 3,
        edits: [{ change, paused: attempts !== 3 }] }] : []
    } as unknown as TaskCards;
    const followUps = { actions, tasks, today: '2026-12-25', find: () => row,
      tomorrow: (follow: Follow, day: string) => actions.capture(host, tasks, follow, day, () => true, () => {}) };
    const tab = registerTab(host, { followUps } as unknown as Bot);
    const render = (target = item) => {
      const root = new ViewElement();
      tab.taskActions(element(root), target, 'later');
      return root;
    };
    const reason = outcome === 'unverified' ? 'Could not confirm the change.' : 'The plan was not changed.';
    buttons(render(), 'Do it tomorrow')[0]!.click();
    await next();
    const retry = render();
    buttons(retry, 'Do it tomorrow')[0]!.click();
    await next();
    for (const detail of [retry, render(), render()]) {
      assert.equal(detail.text.split(reason).length, 2, detail.text);
      assert.doesNotMatch(detail.text, /private adapter error/u);
      assert.equal(buttons(detail, 'Undo').length, 0);
    }
    assert.ok(!render({ ...item, path: 'Other.md' }).text.includes(reason));
    lines.push({ ...lines[0]!, line: 4 });
    assert.ok(!render().text.includes(reason));
    lines = [];
    assert.ok(!render().text.includes(reason));
    lines = [{ ...item, original: '* [ ] ' + item.label }];
    assert.ok(!render().text.includes(reason));
    lines = [{ ...item, original: row.raw }];
    buttons(render(), 'Do it tomorrow')[0]!.click();
    await next();
    assert.equal(attempts, 3);
    const updated = { ...item, label: 'Read ⏳ 2026-12-26' };
    lines = [{ ...updated, original: change.replacement }];
    const detail = render(updated);
    assert.ok(!detail.text.includes(reason));
    assert.equal(buttons(detail, 'Undo').length, 1);
    tab.dispose();
  });
}

test('task detail restores its own tomorrow receipt after redraw and reopening, without transferring it to another task', async () => {
  const { registerTab } = await import('../src/bot/view');
  const change = { target: 'Work.md', line: 3, original: '- [ ] Read ⏳ 2026-12-01', replacement: '- [ ] Read ⏳ 2026-12-26' };
  let undone = false;
  let lines = [{ path: 'Work.md', line: 3, original: change.replacement }];
  let undoCalls = 0;
  const tasks = { list: () => [{ id: 'receipt', tomorrow: 'confirmed', state: undone ? 'undone' : 'applied',
    undoable: !undone, edits: [{ change, restored: undone }] }], taskLines: () => lines,
    undo: async () => { undoCalls++; undone = true; return { undone: ['receipt'], skipped: [] }; } } as unknown as TaskCards;
  const actions = new FollowActions();
  actions.last = { id: 'receipt', result: 'applied', row: 'read' };
  const host = { ItemView: class {}, registerIcon() {}, registerView() {}, language: () => 'en' } as unknown as ViewHost;
  const tab = registerTab(host, { followUps: { actions, tasks, find: () => undefined } } as unknown as Bot);
  const row = { path: 'Work.md', line: 3, label: 'Read ⏳ 2026-12-26', status: ' ' };
  const actionStatus = new ViewElement();
  const render = (item = row) => {
    const root = new ViewElement();
    tab.taskActions(element(root), item, 'later', element(actionStatus));
    return root;
  };
  assert.equal(buttons(render({ ...row, label: 'Other ⏳ 2026-12-26' }), 'Undo').length, 0);
  assert.equal(buttons(render({ ...row, path: 'Else.md' }), 'Undo').length, 0);
  assert.equal(buttons(render({ ...row, line: 4 }), 'Undo').length, 0);
  assert.equal(buttons(render({ ...row, status: '/' }), 'Undo').length, 0);
  const beforeShift = render();
  lines = [{ path: 'Work.md', line: 3, original: '* [ ] Read ⏳ 2026-12-26' },
    { path: 'Work.md', line: 4, original: change.replacement }];
  assert.equal(buttons(render(), 'Undo').length, 0, 'same label at former line belongs to another task');
  buttons(beforeShift, 'Undo')[0]!.click();
  await next();
  assert.equal(undoCalls, 0, 'a stale detail cannot undo another row');
  const shifted = render({ ...row, line: 4 });
  assert.equal(buttons(shifted, 'Undo').length, 1, 'the original task shifted down');
  assert.match(shifted.text, /Line 5/u);
  lines = [...lines, { path: 'Work.md', line: 5, original: change.replacement }];
  assert.equal(buttons(render({ ...row, line: 4 }), 'Undo').length, 0, 'identical rows cannot be identified uniquely');
  assert.equal(buttons(render({ ...row, line: 5 }), 'Undo').length, 0);
  lines[2]!.original = change.original;
  assert.equal(buttons(render({ ...row, line: 4 }), 'Undo').length, 0, 'the original line already exists');
  lines = [];
  assert.equal(buttons(render(), 'Undo').length, 0, 'unavailable index');
  assert.equal(undoCalls, 0);
  lines = [{ path: 'Work.md', line: 3, original: change.replacement }];
  let detail = render();
  assert.match(detail.text, /Undo within 7 days/u);
  detail = render();
  assert.equal(buttons(detail, 'Undo').length, 1);
  buttons(detail, 'Undo')[0]!.click();
  await next();
  assert.ok(undone);
  assert.equal(actionStatus.textContent, 'Changes undone: 1. Skipped: 0.');
  lines = [{ path: 'Work.md', line: 3, original: change.original }];
  detail = render({ ...row, label: 'Read ⏳ 2026-12-01' });
  assert.match(detail.text, /Undo result/u);
  assert.equal(buttons(detail, 'Undo').length, 0);
  tab.dispose();
});

for (const outcome of ['unavailable', 'expired', 'index gap', 'different marker', 'replaced during gap'] as const) {
  test('task detail after a move · ' + outcome, async () => {
    const { detailAnswer } = await import('../src/bot/view/tomorrow');
    const change = { target: 'Work.md', line: 3, original: '- [ ] Read', replacement: '- [ ] Read ⏳ 2026-12-26' };
    const item = { path: change.target, line: 4, label: 'Read ⏳ 2026-12-26', status: ' ' };
    let reason: TaskCard['tomorrow'] = 'confirmed';
    let redacted = false, pruned = false, unchanged = true;
    let lines = [{ ...item, original: change.replacement }];
    const actions = new FollowActions();
    actions.last = { id: 'receipt', result: 'applied', row: 'read' };
    const tasks = {
      list: () => pruned ? [] : [{ id: 'receipt', tomorrow: reason, undoable: reason === 'confirmed',
        edits: redacted ? [] : [{ change, restored: false }] }],
      taskLines: () => lines,
      taskSnapshot: () => () => unchanged
    };
    const service = { actions, tasks } as unknown as FollowUps;
    const render = (status: ViewElement, row = item) => {
      const root = new ViewElement();
      detailAnswer(element(root), service, t, row, element(status));
      return root;
    };
    const status = new ViewElement();
    const switched = new ViewElement();
    assert.equal(buttons(render(status), 'Undo').length, 1);
    render(switched);
    render(switched, { ...item, path: 'Other.md' });
    if (outcome === 'different marker') {
      reason = 'unavailable';
      lines = [{ ...item, original: '* [ ] ' + item.label }, { ...item, line: 5, original: change.replacement }];
      assert.equal(render(status).text, '');
      assert.equal(status.text, '', 'a readable different row cannot inherit the warning');
    }
    if (outcome === 'index gap' || outcome === 'replaced during gap') {
      unchanged = outcome !== 'replaced during gap';
      lines = [];
      assert.equal(render(status).text, '');
      assert.equal(status.text, '');
    }
    reason = outcome === 'expired' ? 'expired' : 'unavailable';
    redacted = reason === 'unavailable';
    if (redacted) lines = [];
    const fresh = new ViewElement();
    render(fresh);
    assert.equal(fresh.text, '');
    if (redacted) {
      render(switched, { ...item, path: 'Other.md' });
      assert.equal(switched.text, '');
    }
    const root = render(status);
    assert.equal(buttons(root, 'Undo').length, 0);
    if (outcome === 'expired') {
      assert.match(root.text, /Line 5 · The 7-day undo period has expired/u);
      assert.doesNotMatch(root.text, /Line 4/u);
      assert.equal(status.text, 'The 7-day undo period has expired.');
      status.textContent = '';
      pruned = true;
      lines = [];
      assert.equal(render(status).text, '', 'never name an unverified row');
      lines = [{ ...item, original: change.replacement }];
      const settled = render(status);
      assert.match(settled.text, /Line 5 · The 7-day undo period has expired/u);
      assert.equal(buttons(settled, 'Undo').length, 0);
      assert.equal(render(new ViewElement()).text, '');
      lines = [{ ...item, original: '* [ ] ' + item.label }];
      assert.equal(render(status).text, '', 'a replacement row cannot inherit a pruned warning');
    } else if (outcome === 'different marker' || outcome === 'replaced during gap') {
      assert.equal(root.text, '');
      assert.equal(status.text, '', 'redaction cannot revive a previous row');
    } else {
      assert.equal(root.text, status.text);
      assert.equal(status.text, 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.');
    }
    status.textContent = '';
    const refreshed = render(status);
    if (outcome === 'unavailable' || outcome === 'index gap') {
      assert.equal(refreshed.text, root.text);
      assert.equal(render(status, { ...item, line: 6 }).text, '');
      assert.equal(render(status).text, '');
    }
    assert.equal(status.text, '');
  });
}

test('detail separates identical access announcements across recovery and new receipts', async () => {
  const { detailAnswer } = await import('../src/bot/view/tomorrow');
  const item = { path: 'Work.md', line: 3, label: 'Read ⏳ 2026-12-26', status: ' ' };
  const change = { target: item.path, line: item.line, original: '- [ ] Read', replacement: '- [ ] ' + item.label };
  const actions = new FollowActions();
  actions.last = { id: 'first', result: 'applied', row: 'read' };
  let allowed = true, indexed = true;
  const tasks = {
    list: () => [{ id: actions.last!.id, tomorrow: allowed ? 'confirmed' : 'unavailable',
      edits: allowed ? [{ change }] : [], undoable: allowed }],
    taskLines: () => indexed && allowed ? [{ ...item, original: change.replacement }] : [],
    taskSnapshot: () => () => indexed || undefined
  };
  const service = { actions, tasks } as unknown as FollowUps;
  const status = new ViewElement();
  const writes: string[] = [];
  let node: { text: string } | undefined;
  Object.defineProperties(status, {
    firstChild: { get: () => node },
    lastChild: { get: () => node },
    textContent: { get: () => node?.text ?? '', set: (text: string) => {
      writes.push(text);
      node = text ? { text } : undefined;
    } }
  });
  const render = () => detailAnswer(element(new ViewElement()), service, t, item, element(status));
  const warning = 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.';
  render();
  allowed = false;
  render();
  render();
  assert.deepEqual(writes, [warning]);
  for (const id of ['first', 'second']) {
    writes.length = 0;
    actions.last.id = id;
    allowed = true;
    render();
    render();
    indexed = false;
    render();
    allowed = false;
    render();
    assert.deepEqual(writes, [''], 'retire only the previous warning on verified confirmation');
    indexed = true;
    render();
    render();
    assert.deepEqual(writes, ['', warning]);
  }
  for (const result of ['Changes undone: 1. Skipped: 0.', warning]) {
    status.textContent = result;
    writes.length = 0;
    allowed = true;
    render();
    assert.deepEqual(writes, [], 'another result owns the live region');
    allowed = false;
    render();
  }
});

test('a hidden Candy pane cannot consume the exclusion warning before the task detail redraws', async () => {
  const { FollowUps } = await import('../src/bot/follow-up');
  const { detailAnswer, lastAnswer } = await import('../src/bot/view/tomorrow');
  const { taskReview } = await import('../src/engine/task-review');
  const { exclusionReason } = await import('../src/engine/context');
  const item = { path: 'Work/Read.md', line: 2, label: 'Read ⏳ 2026-12-26', status: ' ' };
  const change = { id: 'edit', kind: 'edit-task', target: item.path, line: item.line, original: '- [ ] Read',
    replacement: '- [ ] ' + item.label, edit: { kind: 'date' } };
  const record = { id: 'receipt', taskId: 'edit-task', state: 'applied', followUp: {}, changes: [change],
    items: { edit: { status: 'done' } }, appliedAt: new Date().toISOString() };
  const engine = { changeSets: () => [{ source: 'bot', record }], proposals: () => [],
    ownDevice: () => true, undoable: () => true, retryable: () => false };
  const aiExcludedFolders: string[] = [];
  const allowed = (path: string) => !exclusionReason(path, null, { aiExcludedFolders });
  const tasks = { ...taskReview(engine as never, {} as never, allowed),
    taskSnapshot: () => () => true,
    taskLines: () => allowed(item.path) ? [{ ...item, original: change.replacement }] : [] };
  const service = new FollowUps({ tasks } as unknown as BotHost, new EventTarget() as ConstructorParameters<typeof FollowUps>[1], {} as never);
  service.actions.last = { id: record.id, row: 'read', result: 'applied' };
  const sidebar = Object.assign(new ViewElement(), { checkVisibility: (): boolean => false });
  const status = new ViewElement();
  const paintSidebar = () => lastAnswer(element(new ViewElement()), service, t, service.actions.receipt(service.tasks), element(sidebar));
  const paintDetail = () => {
    const root = new ViewElement();
    detailAnswer(element(root), service, t, item, element(status));
    return root;
  };
  paintSidebar();
  assert.equal(buttons(paintDetail(), 'Undo').length, 1);
  // Settings invalidate follow-ups synchronously; the task view redraws on a timer.
  service.addEventListener('change', paintSidebar);
  Object.assign(service, { dirty: false });
  aiExcludedFolders.push(item.path);
  service.invalidate();
  assert.equal(tasks.list()[0]?.edits.length, 0);
  assert.equal(paintDetail().text, 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.');
  assert.equal(status.text, 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.');
  assert.equal(sidebar.text, '');
  status.textContent = '';
  sidebar.checkVisibility = () => true;
  paintSidebar();
  paintDetail();
  assert.equal(sidebar.text + status.text, '');
});

for (const source of ['main', 'brief']) for (const outcome of [
  'applied and undone', 'readback failure', 'unchanged', 'changed', 'duplicate', 'storage failure', 'expired', 'unavailable', 'external changes'
] as const) {
  test(source + ' tomorrow click leaves one receipt in each refreshed view · ' + outcome, async ctx => {
    const applied = outcome !== 'unchanged';
    const conflict = outcome === 'changed' || outcome === 'duplicate';
    const day = '2026-12-26';
    const row: Follow = { id: 'row', raw: '- [ ] Read ⏳ 2026-12-01', plan: '2026-12-01', path: 'Work.md', line: 3,
      list: 'today', title: 'Read', moves: 0, since: '2026-12-01', first: '2026-12-01', changed: '2026-12-01', history: [], linked: 0 };
    const key = taskKey(row);
    const change = { target: row.path, line: row.line, original: row.raw, replacement: row.raw.replace(row.plan!, day),
      edit: { kind: 'date', marker: '⏳', date: day, precise: true } };
    const file = {};
    const host = { followFile: () => ({ file, revision: 'digest' }), note: () => ({ revision: 'v1' }) } as unknown as BotHost;
    const deadline = Date.now() + 60_000;
    let external: TaskCard['tomorrow'];
    let whilePending: string[] = [];
    let undoing = false;
    let progress: ViewElement[] = [];
    let clicks = 0, revision = 0, attempted = false, navigated = false;
    const navigate = () => { navigated = true; };
    const tasks = {
      revision: () => revision, submit: navigate, review: navigate,
      list: () => {
        const undone = attempted && outcome === 'applied and undone';
        const expired = Date.now() >= deadline;
        const tomorrow = external ?? (expired ? 'expired' : attempted && conflict ? outcome : applied ? 'confirmed' : 'unchanged');
        return !clicks ? [] : [{ id: 'receipt', deadline, tomorrow, state: undoing ? 'undoing' : undone ? 'undone' : 'applied',
          undoable: applied && !undoing && !undone && tomorrow !== 'expired' && tomorrow !== 'unavailable',
          edits: external === 'unavailable' ? [] : [{ change, paused: !applied, restored: undone }] }];
      },
      async planTomorrow() { clicks++; refresh(); return applied ? 'applied' : 'unchanged'; },
      async undo(id: string) {
        const retry = attempted;
        if (outcome === 'applied and undone' || outcome === 'readback failure') {
          undoing = true;
          refresh();
          progress = [main, brief].flatMap(view => view.all().filter(node =>
            node.attributes.role === 'alert' || node.textContent === 'Undo in progress'));
          if (outcome === 'readback failure') {
            attempted = true;
            whilePending = [main, brief].map(view => view.querySelectorAll('.tangrow-bot-task-status')[0]!.text);
            throw Error('Unverified undo');
          }
          undoing = false;
        }
        attempted = id === 'receipt';
        if (outcome === 'expired') ctx.mock.method(Date, 'now', () => deadline);
        if (outcome === 'unavailable') external = 'unavailable';
        refresh();
        whilePending = [main, brief].map(view => view.querySelectorAll('.tangrow-bot-task-status')[0]!.text);
        if (retry || outcome === 'storage failure' || outcome === 'expired' || outcome === 'unavailable') throw Error('Undo rejected');
        return conflict ? { undone: [], skipped: [id] } : { undone: [id], skipped: [] };
      }
    } as unknown as TaskCards;
    const actions = new FollowActions();
    const follow = {
      actions, tasks, today: '2026-12-25', projects: [], splits: { receipts: () => [] },
      get question() { return clicks ? undefined : row; },
      get highlights() { return clicks ? [] : [row]; },
      tomorrow: (item: Follow, date: string) => actions.capture(host, tasks, item, date, () => true, refresh)
    } as unknown as FollowUps;
    const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, localSignals() {},
      page: () => ({ day: follow.today, keys: [key], visible: external === 'unavailable' ? [] : [{ ...row, key, group: 'ready' }], planToday: [], overdue: 0 }) });
    const bot = { briefs, followUps: follow, authorized: () => true, preview: () => ({ loading: false }) } as unknown as Bot;
    const questions = { subscribe: () => () => {}, load: async () => ({ turns: [], selected: [], draft: '' }),
      ready: () => true, label: () => '', failedFor: () => false, hasEarlier: () => false } as unknown as Questions;
    const ui = { tasks, setIcon() {} } as unknown as ViewHost;
    const main = new ViewElement();
    const brief = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
      activeElement: null as ViewElement | null,
      defaultView: { setTimeout, clearTimeout, IntersectionObserver: class { observe() {} disconnect() {} } } }) });
    const mountThread = (root: ViewElement) => new QuestionView(element(root), ui, questions, t, navigate, navigate, undefined, navigate,
      undefined, undefined, follow);
    const mountBrief = (root: ViewElement) => results(element(root), bot, t, navigate, false);
    const thread = mountThread(main);
    const page = mountBrief(brief);
    function refresh() {
      revision++;
      thread.refreshTasks();
      thread.refreshFollow();
      page.render();
    }
    async function assertNoReplay(message: string, undoable: boolean) {
      const fresh = source === 'main' ? new ViewElement() : Object.assign(new ViewElement(), { ownerDocument: brief.ownerDocument });
      const reopened = source === 'main' ? mountThread(fresh) : mountBrief(fresh);
      try {
        await next();
        const status = fresh.querySelectorAll('.tangrow-bot-task-status')[0]!;
        assert.equal(status.text, '');
        assert.ok(!fresh.all().some(el => el.attributes.role === 'alert' && el.text.includes(message)));
        assert.equal(buttons(fresh, 'Undo').length, undoable ? 1 : 0);
      } finally { reopened.destroy(); }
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
        const status = clicked.all().find(el => el.attributes['aria-live'] === 'polite' && el.attributes['aria-atomic'] === 'true')!;
        if (outcome === 'external changes') {
          for (const [reason, message, undoable] of [
            ['changed', 'This task has changed. Undo left it untouched.', true],
            ['duplicate', 'More than one task matches. Nothing was undone.', true],
            ['expired', 'The 7-day undo period has expired.', false],
            ['unavailable', 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.', false]
          ] as const) {
            external = reason;
            if (source === 'brief') page.render();
            refresh();
            assert.equal(status.text, message);
            assert.ok(clicked.all().includes(status));
            assert.equal((source === 'main' ? brief : main).querySelectorAll('.tangrow-bot-task-status')[0]!.text, '');
            assert.equal(buttons(clicked, 'Undo').length, undoable ? 1 : 0);
            if (external === 'unavailable') assert.doesNotMatch(clicked.text, /Work\.md|Read\b/);
            status.textContent = '';
            refresh();
            assert.equal(status.text, '');
            await assertNoReplay(message, undoable);
          }
          return;
        }
        buttons(clicked, 'Undo')[0]!.click();
        await next();
        assert.ok(attempted);
        assert.deepEqual(whilePending, ['', '']);
        assert.ok(status && clicked.all().includes(status));
        assert.doesNotMatch((clicked === main ? brief : main).text, /Changes undone/);
        if (outcome === 'readback failure') {
          const message = 'Could not confirm the change. Check the note before trying again.';
          assert.equal(status.text, message);
          assert.deepEqual(progress.map(node => node.text), [message, message]);
          for (const view of [main, brief]) {
            assert.doesNotMatch(view.text, /Undo in progress|Work\.md|Line 4/);
            assert.ok(!view.all().some(node => node.attributes.role === 'alert'));
          }
          await assertNoReplay(message, false);
          return;
        }
        if (outcome === 'storage failure' || outcome === 'expired' || outcome === 'unavailable') {
          const message = outcome === 'expired' ? 'The 7-day undo period has expired.'
            : 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.';
          assert.equal(status.text, message);
          for (const view of [main, brief])
            assert.ok(!view.all().some(el => el.attributes.role === 'alert' && el.text.includes(message)));
          await assertNoReplay(message, outcome === 'storage failure');
          return;
        }
        if (conflict) {
          const reason = outcome === 'changed' ? 'This task has changed. Undo left it untouched.' : 'More than one task matches. Nothing was undone.';
          for (const view of [main, brief]) {
            assert.ok(view.all().some(node => node.text === reason && node.attributes.role !== 'alert'), 'no competing conflict alert');
            assert.equal(buttons(view, 'Undo').length, 1);
          }
          assert.equal(status.text, 'Changes undone: 0. Skipped: 1. ' + reason);
          const retry = buttons(clicked, 'Undo')[0]!;
          retry.click();
          await next();
          assert.ok(!clicked.all().includes(retry), 'refresh replaced the retry card');
          assert.ok(clicked.all().includes(status));
          assert.equal(status.text, 'Action failed. Check the task and try again.');
          assert.doesNotMatch((clicked === main ? brief : main).text, /Action failed|Changes undone/);
          await assertNoReplay(reason, true);
          assert.equal(navigated, false);
          return;
        }
        assert.deepEqual(progress.map(node => node.text), ['Undo in progress', 'Undo in progress']);
        assert.ok(progress.every(node => !node.attributes.role));
        assert.equal(status.text, 'Changes undone: 1. Skipped: 0.');
        for (const view of [main, brief]) {
          assert.equal(view.text.split('Undo result').length - 1, 1);
          assert.match(view.text, /2026-12-26 → 2026-12-01/u);
          assert.equal(buttons(view, 'Undo').length, 0);
        }
        if (source === 'brief') {
          const previous = tasks.list()[0]!;
          const nextReceipt: TaskCard = { ...previous, id: 'next', state: 'applied', undoable: true,
            edits: previous.edits.map(edit => ({ ...edit, restored: false })) };
          ctx.mock.method(tasks, 'list', () => [previous, nextReceipt]);
          actions.last = { id: nextReceipt.id, row: 'next', result: 'applied' };
          page.render();
          assert.equal(buttons(brief, 'Undo').length, 1);
          assert.equal(status.text, 'Changes undone: 1. Skipped: 0.');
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
  const { failure, tomorrowReceipt, undoMessage } = await import('../src/bot/view/tomorrow');
  const { registerLabels } = await import('../src/bot/view/labels');
  registerLabels();
  const zh = translator(() => 'zh-CN');
  assert.equal(undoMessage(zh, { undone: [], skipped: ['edit'] }, 'changed'), '已撤销 0 项修改，跳过 1 项。 这条任务已被修改，撤销时保留了你的改动。');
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

for (const timing of ['before', 'after', 'switch', 'switch then remove']) test('brief expiry warning follows the initiating receipt · ' + timing, async ctx => {
  const actions = new FollowActions();
  const last = { id: 'receipt', row: 'row', result: 'applied' } as const;
  actions.last = last;
  const change = { target: 'Work.md', line: 1, original: '- [ ] Read', replacement: '- [ ] Read ⏳ 2026-12-26' };
  let expired = false;
  const deadline = Date.now() + 60_000;
  const tasks = {
    list: () => !actions.last ? [] : [{ id: actions.last.id, deadline: actions.last.id === last.id ? deadline : deadline + 60_000,
      state: 'applied', tomorrow: expired ? 'expired' : 'confirmed',
      undoable: !expired, edits: [{ change, restored: false }] }],
    async undo() {
      expired = true;
      ctx.mock.method(Date, 'now', () => deadline);
      if (timing === 'before') rollover();
      if (timing.startsWith('switch')) {
        expired = false;
        actions.last = { ...last, id: 'B' };
        page.render();
        if (timing === 'switch then remove') rollover();
      }
      throw Error('Expired');
    }
  };
  const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, page: () => undefined });
  const preview = { loading: false };
  const bot = { briefs, authorized: () => true, preview: () => preview,
    followUps: { tasks, actions, highlights: [], projects: [] } } as unknown as Bot;
  const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
    defaultView: { setTimeout, clearTimeout, IntersectionObserver: class { observe() {} disconnect() {} } } }) });
  const page = results(element(root), bot, t, () => {}, false);
  function rollover() {
    actions.last = undefined;
    page.render();
  }
  try {
    await next();
    const status = root.querySelectorAll('.tangrow-bot-task-status')[0]!;
    const announcements: string[] = [];
    let value = '';
    Object.defineProperty(status, 'textContent', { get: () => value, set(text: string) {
      value = text;
      if (text) announcements.push(text);
    } });
    buttons(root, 'Undo')[0]!.click();
    await next();
    const message = 'The 7-day undo period has expired.';
    if (timing.startsWith('switch')) {
      assert.ok(!root.all().some(node => node !== status && node.textContent.includes(message)));
      assert.deepEqual(announcements, []);
      return;
    }
    if (timing === 'after') {
      assert.equal(root.all().filter(node => node !== status && node.textContent.includes(message)).length, 1);
      rollover();
    }
    assert.equal(status.text, message);
    const visible = () => root.all().filter(node => node !== status && node.textContent === message);
    assert.equal(visible().length, 1);
    assert.ok(!visible()[0]!.attributes.role);
    assert.doesNotMatch(root.text, /Work\.md|Read\b/);
    for (const loading of [true, false]) {
      preview.loading = loading;
      page.render();
      assert.equal(root.text.includes('Loading the task index'), loading);
      assert.equal(visible().length, 1);
      assert.deepEqual(announcements, [message]);
    }
    briefs.active = false;
    page.render();
    assert.equal(visible().length, 1);
    assert.equal(status.text, message);
    assert.deepEqual(announcements, [message]);
    expired = false;
    actions.last = { ...last, id: 'new' };
    page.render();
    assert.equal(visible().length, 0);
    assert.equal(status.text, '');
    expired = true;
    page.render();
    assert.equal(status.text, message);
    preview.loading = true;
    page.render();
    assert.deepEqual(announcements, [message, message]);
    rollover();
    assert.equal(visible().length, 0);
  } finally { page.destroy(); }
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
