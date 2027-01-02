import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bot } from '../src/bot/entry';
import { FollowActions } from '../src/bot/follow-action';
import { results } from '../src/bot/view/brief';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

const t = translator(() => 'en');
const next = () => new Promise<void>(resolve => setImmediate(resolve));
const element = (view: ViewElement) => view as unknown as HTMLElement;
const buttons = (view: ViewElement, label: string) => view.querySelectorAll('button').filter(b => b.text === label);

function enter(log: ViewElement, repeat = false) {
  const key = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', repeat });
  log.dispatchEvent(key);
  assert.ok(key.defaultPrevented, 'Enter must work without a host-generated click and suppress the default click');
}

for (const pendingUndo of [false, true]) {
  test('brief keeps today’s log button across redraw · ' + (pendingUndo ? 'during undo' : 'without a receipt'), async ctx => {
    const doc = Object.assign(new EventTarget(), { activeElement: null as ViewElement | null,
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } } });
    ctx.mock.method(ViewElement.prototype, 'focus', function (this: ViewElement) { doc.activeElement = this; });
    const root = Object.assign(new ViewElement(), { ownerDocument: doc });
    const actions = new FollowActions();
    if (pendingUndo) actions.last = { id: 'a', row: 'row', result: 'applied' };
    let undone = false;
    let loading = false;
    let overdue = 0;
    let attempts = 0;
    let exists = true;
    const change = { target: 'Work.md', line: 0, original: '- [ ] Read ⏳ 2026-12-25', replacement: '- [ ] Read ⏳ 2026-12-26' };
    const tasks = {
      list: () => [{ id: 'a', state: undone ? 'undone' : 'applied', tomorrow: 'confirmed', undoable: !undone,
        edits: [{ change, restored: undone }] }],
      async undo(id: string) {
        await next();
        undone = true;
        page.render();
        return { undone: [id], skipped: [] };
      }
    };
    const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, localSignals() {},
      page: () => ({ day: '2026-12-25', keys: [], visible: [], planToday: [], overdue }) });
    const grants = { log: true };
    const bot = { briefs, grants, memory: { previousLog() {} }, async openLog() { attempts++; return !loading && exists; },
      followUps: { actions, tasks, highlights: [], projects: [] }, authorized: () => true, preview: () => ({ loading }) } as unknown as Bot;
    const page = results(element(root), bot, t, assert.fail, false);
    ctx.after(() => page.destroy());
    await next();
    const logs = () => buttons(root, 'Open today’s log');
    for (const node of root.all()) Object.assign(node, { contains: (el: ViewElement) => node.all().includes(el) });
    const log = logs()[0]!;
    if (pendingUndo) buttons(root, 'Undo')[0]!.click();
    log.focus();
    loading = true;
    page.render();
    assert.ok(doc.activeElement === logs()[0], 'the log must stay mounted while the index loads');
    enter(log);
    enter(log, true);
    await next();
    assert.match(root.text, /Loading the task index/);
    assert.doesNotMatch(root.text, /No log available today/);
    assert.equal(attempts, 0);
    loading = false;
    overdue++;
    page.render();
    await next();
    assert.equal(undone, pendingUndo);
    assert.equal(logs().length, 1);
    assert.ok(doc.activeElement === logs()[0], 'the focused log button must stay mounted');
    assert.equal(attempts, 1, 'one Enter during loading should open once when ready');
    enter(log);
    enter(log, true);
    await next();
    assert.equal(attempts, 2);
    assert.doesNotMatch(root.text, /No log available today/);
    exists = false;
    log.click();
    await next();
    assert.match(root.text, /No log available today/);
    assert.equal(attempts, 3);

    loading = true;
    page.render();
    enter(log);
    const elsewhere = new ViewElement('input');
    elsewhere.focus();
    loading = false;
    overdue++;
    page.render();
    assert.equal(doc.activeElement, elsewhere);
    assert.equal(attempts, 3);
    log.focus();
    loading = true;
    page.render();
    enter(log);
    grants.log = false;
    page.render();
    assert.equal(logs().length, 0);
    loading = false;
    grants.log = true;
    page.render();
    log.click();
    await next();
    assert.equal(attempts, 3);
    assert.notEqual(logs()[0], log);
  });
}
