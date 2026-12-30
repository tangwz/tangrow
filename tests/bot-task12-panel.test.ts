import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { persist, type Draft } from '../src/bot/drafts';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { BotPanel } from '../src/bot/view/panel';
import { collected } from '../src/engine/assignment';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const path = 'Work/Tasks.md';
const day = '2026-12-29';

async function fixture(t: TestContext) {
  const doc = Object.assign(new EventTarget(), {
    activeElement: null as ViewElement | null, hidden: true,
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  });
  class Element extends ViewElement {
    ownerDocument = doc;
    dataset = {};
    isConnected = true;
    get parentElement() { return this.parent; }
    createEl(tag: string, options?: Parameters<ViewElement['createEl']>[1]) {
      const child = new Element(tag, options);
      child.parent = this;
      this.children.push(child);
      return child;
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0]; }
    contains(child: ViewElement) { return this.all().includes(child); }
    closest(selector: string) { return this.tag === selector ? this : null; }
    focus() { doc.activeElement = this; }
    removeClass(name: string) { this.toggleClass(name, false); }
  }
  const root = new Element();
  const status = new Element();
  const listeners = new Set<() => void>();
  const ui = {
    ItemView: class {}, registerView() {}, registerIcon() {}, language: () => 'zh-CN',
    observeStatusBar() {}, status: () => status,
    setIcon(el: HTMLElement, id: string) { el.setAttribute('data-icon', id); },
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    chat: () => ({ destroy() {} })
  } as unknown as ViewHost;

  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const drafts: Draft[] = ['汇总', '选方案', '列提纲'].map((goal, line) => ({
    id: String(line), goal, at: Date.now(), changes: [], state: line === 0 ? 'returned' : 'decision',
    patch: { path, line, tag: 'bot', original: '- [ ] ' + goal, after: '- [ ] ' + goal + ' #bot' }
  }));
  drafts[0]!.outcome = {
    state: 'done', blocks: [{ text: '汇总草稿', evidence: [] }], next: { owner: 'user', text: '定三组参数' },
    missing: '', listed: [], read: [], steps: [], requests: 1, usage: { input: 1, output: 1 }, dropped: 0
  };
  const lines = [...drafts.map(d => d.patch.after), '- [ ] 跟进样品', '- [ ] 普通任务'];
  const host: BotHost = {
    ...app(ui), today: () => day, vaultId: () => 'synthetic', databases: () => db,
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'test', model: 'fake', recipient: 'mock', isDefault: true, label: 'test' }],
    request: async () => assert.fail('Panel navigation must stay local'),
    note: () => ({ exclusions: {} }), read: async () => ({ fields: null, body: lines.join('\n') }),
    checkedChild: (file, line) => file === path && lines[line]?.startsWith('- [x]') ? lines[line] : undefined,
    index: () => ({ ready: true, projects: [], laterTag: 'later', exclusions: {}, notes: [{ path, modified: 0 }],
      tasks: lines.map((text, line) => ({ path, line, text, done: text.startsWith('- [x]') })),
      original: task => lines[task.line] }),
    assignment: {
      destination: tag => ({ tag, overview: path, inbox: 'Inbox' }), overview: async () => lines.join('\n'),
      async apply(action, _dest, valid) {
        assert.ok(valid() && action.kind === 'collect');
        lines[action.patch.line] = collected(action.patch, action.output);
      }
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), { connection: 'test', folders: [], memory: false, log: false }));
  await persist(host, '', drafts, () => true);
  await bot.delegate.restore();
  bot.briefs.start();
  const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0], ui, bot, new EventTarget());
  t.after(() => { panel.destroy(); bot.tab?.dispose(); bot.stop(); });
  const button = (name: string) => {
    const found = root.querySelectorAll('button').find(el => (el.attributes['aria-label'] || el.text) === name);
    assert.ok(found, name);
    return found;
  };
  panel.mount();
  button('任务 2').click();
  await setImmediate();
  return { root, status, bot, lines, button, notify: () => listeners.forEach(fn => fn()) };
}

async function waitFor(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await setImmediate();
  assert.ok(ready());
}

const returned = '汇总 · 已经交回 · 请过目 · 下一步 · 你 · 定三组参数';

test('74 · opening a return only clears Results, with one decision, live work, a follow-up and an ordinary task', async t => {
  const { root, status, bot, lines, button } = await fixture(t);
  t.mock.getter(bot.followUps, 'highlights', () => [{
    path, line: 3, raw: lines[3]!, title: '跟进样品', list: 'today', linked: 0, id: 'follow',
    first: day, changed: day, since: day, moves: 0, reminder: day, history: []
  }]);
  // Simulate live progress after restore, which converts interrupted work to decisions.
  button('选方案 · 等我决定').focus();
  t.mock.getter(bot.delegate, 'busy', () => true);
  bot.delegate.list.find(d => d.goal === '选方案')!.state = 'working';
  bot.delegate.dispatchEvent(new Event('change'));
  assert.equal(root.ownerDocument.activeElement, button('选方案 · 正在处理'));
  const badges = (unread: boolean) => {
    assert.equal(button('任务 1').text, '1');
    assert.equal(button(unread ? '成果 1' : '成果').text, unread ? '1' : '');
    assert.equal(status.querySelector('.tangrow-bot-decisions')?.text, '1');
    assert.match(status.querySelector('button')!.attributes['aria-label']!, /等我决定 · 1$/);
  };
  const groups = () => {
    assert.deepEqual(root.querySelectorAll('h4').map(el => el.text), ['等我决定', '正在处理', '已经交回']);
    const list = root.all().find(el => el.attributes.class?.split(' ').includes('tangrow-bot-assignments'));
    assert.deepEqual(list?.querySelectorAll('button').map(el => el.text),
      ['交给糖果…', '列提纲 · 等我决定', '选方案 · 正在处理', returned]);
    assert.doesNotMatch(root.text, /跟进样品|普通任务/);
  };
  groups();
  badges(true);
  button('成果 1').click();
  await waitFor(() => root.text.includes('本机跟进 · 1 件'));
  badges(true);
  button(returned).click();
  await waitFor(() => bot.delegate.unread === 0);
  assert.match(root.text, /汇总草稿/);
  badges(false);
  button('任务 1').click();
  groups();
  badges(false);
});

test('77 · first opening an unread return keeps the full heading while another assignment is working', async t => {
  const { root, bot, lines, button } = await fixture(t);
  const service = bot.delegate;
  const before = [...lines];
  const grants = bot.grants;
  const mark = t.mock.method(service, 'mark');
  t.mock.getter(service, 'busy', () => true);
  service.list.find(d => d.goal === '选方案')!.state = 'working';
  service.dispatchEvent(new Event('change'));
  assert.ok(button('选方案 · 正在处理'));
  assert.equal(button('成果 1').text, '1');
  button(returned).click();
  const firstHeading = root.querySelector('h4');
  await waitFor(() => service.unread === 0);
  const check = () => {
    const heading = root.querySelector('h4')!;
    assert.equal(heading.attributes['aria-label'], returned);
    assert.equal(heading.text, returned);
    assert.deepEqual(heading.querySelectorAll('span').map(span => span.attributes['data-icon']).filter(Boolean), ['file-text']);
    assert.match(root.text, /汇总草稿/);
    assert.equal(button('成果').text, '');
  };
  check();
  service.dispatchEvent(new Event('change'));
  check();
  assert.equal(root.querySelector('h4'), firstHeading);
  button('任务').click();
  button(returned).click();
  check();
  assert.equal(mark.mock.callCount(), 1);
  assert.deepEqual(lines, before);
  assert.deepEqual(bot.grants, grants);
});

test('77 · live progress updates the visible and accessible heading together', async t => {
  const { root, bot, button } = await fixture(t);
  const service = bot.delegate;
  const item = service.list.find(d => d.goal === '选方案')!;
  item.state = 'working';
  t.mock.getter(service, 'busy', () => true);
  service.dispatchEvent(new Event('change'));
  button('选方案 · 正在处理').click();
  const updated: Draft = { ...item, preparation: { day, source: 'tag', step: 2 } };
  const latest = service.list.map(d => d.id === item.id ? updated : d);
  t.mock.getter(service, 'list', () => latest);
  service.dispatchEvent(new Event('change'));
  const heading = root.querySelector('h4')!;
  const expected = '选方案 · 正在准备草稿 · 第 2 步，最多 6 步';
  assert.equal(heading.text, expected);
  assert.equal(heading.attributes['aria-label'], expected);
  assert.ok(button('停止'));
  assert.equal(service.unread, 1);
});

test('77 · the task name, state, next step and icon follow open, save, completion and reopening', async t => {
  const { root, bot, lines, button, notify } = await fixture(t);
  function indicator(el: ViewElement, name: string, done = false) {
    assert.equal(el.attributes['aria-label'], name);
    assert.equal(el.text, name);
    const icon = el.querySelectorAll('span').find(span => span.attributes['data-icon'])!;
    assert.equal(icon.attributes['aria-hidden'], 'true');
    assert.equal(icon.attributes['data-icon'], done ? 'circle-check' : 'file-text');
    assert.equal(icon.attributes.class!.includes('tangrow-bot-completed'), done);
  }
  const detail = () => root.querySelector('h4')!;
  indicator(button(returned), returned);
  button(returned).click();
  await waitFor(() => bot.delegate.unread === 0);
  indicator(detail(), returned);
  button('收进笔记库…').click();
  button('收进笔记库').click();
  await waitFor(() => !!detail()?.text.includes('已收进笔记库'));
  const filed = '汇总 · 已收进笔记库 · 下一步 · 你 · 定三组参数';
  indicator(detail(), filed);
  const original = lines[0]!;
  lines[0] = '- [x] 其他任务';
  notify();
  indicator(detail(), filed);
  lines[0] = original.replace('[ ]', '[x]');
  notify();
  indicator(detail(), '汇总 · 任务已完成 · 暂无下一步', true);
  lines[0] = original;
  notify();
  indicator(detail(), filed);
});
