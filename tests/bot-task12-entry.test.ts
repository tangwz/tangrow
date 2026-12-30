import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import type { WorkspaceLeaf } from 'obsidian';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { Scheduler } from './bot-scheduler';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

// Results observes visibility, but the fixture has no layout or real viewport.
class PanelElement extends ViewElement {
  constructor(readonly ownerDocument: EventTarget, ...args: ConstructorParameters<typeof ViewElement>) {
    super(...args);
  }
  override createEl(...args: Parameters<ViewElement['createEl']>) {
    const child = new PanelElement(this.ownerDocument, ...args);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  contains() { return false; }
  removeClass() {}
}

function fixture(t: TestContext) {
  const win = Object.assign(new EventTarget(), {
    IntersectionObserver: class { observe() {} disconnect() {} }, setTimeout() {}, clearTimeout() {}
  });
  const root = new PanelElement(Object.assign(new EventTarget(), { defaultView: win, activeElement: null }));
  const sessions = new ViewElement();
  const bar = new PanelElement(root.ownerDocument);
  let menu: Parameters<NonNullable<ViewHost['menu']>>[1] = [];
  let make!: Parameters<ViewHost['registerView']>[1];
  const leaves: WorkspaceLeaf[] = [];
  const reveals: WorkspaceLeaf[] = [];
  type View = { onOpen(): Promise<void>; onClose(): Promise<void> };
  function restoreLeaf() {
    const leaf = {} as WorkspaceLeaf;
    leaves.push(leaf);
    return Object.assign(leaf, {
      isDeferred: true,
      async loadIfDeferred() {
        if (!leaf.isDeferred) return;
        Object.assign(leaf, { isDeferred: false, view: make(leaf) });
        await (leaf.view as unknown as View).onOpen();
      }
    });
  }
  const ui: ViewHost = {
    ItemView: class { contentEl = root; } as unknown as ViewHost['ItemView'],
    language: () => 'zh-CN', observeStatusBar: () => undefined, setIcon() {}, registerIcon() {},
    subscribe: () => () => {}, openSettings: assert.fail, back: assert.fail, revealSource: assert.fail,
    registerView(_, factory) { make = factory; },
    leaves: () => leaves,
    async createLeaf() {
      const leaf = restoreLeaf();
      await leaf.loadIfDeferred();
      return leaf;
    },
    async reveal(leaf) { reveals.push(leaf); },
    status: () => bar.createDiv() as unknown as HTMLElement,
    menu(_, actions) { menu = actions; },
    chat: (_, actions) => ({
      mount(parent) { parent.createDiv({ text: 'Ordinary chat fixture' }); },
      showConversations() { actions.sessions(sessions as unknown as HTMLElement); },
      destroy() {}, refresh() {}, startConversation() {}
    })
  };
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const clock = { now: () => new Date(2026, 11, 26, 9), desktop: () => true, quiet: () => false, watch: () => () => {} };
  const task = { path: 'Work/Tasks.md', line: 0, text: 'Review outline 📅 2026-12-25', done: false };
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: [] };
  let requests = 0;
  const host: BotHost = {
    ...app(ui), ownerTrial: true, automatic: clock, today: () => '2026-12-26',
    databases: () => db, vaultId: () => 'task12',
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'custom', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true }],
    index: () => ({ ready: true, projects: [], tasks: [task], original: row => '- [ ] ' + row.text,
      notes: [{ path: task.path, modified: 1 }], laterTag: 'later', exclusions }),
    note: path => path === task.path ? { exclusions } : null, read: async () => null,
    async request(_, __, dispatch) {
      requests++;
      await dispatch();
      return { usage: { input: 1, output: 1 }, json: { order: [1], possibleDone: [], planToday: [] } };
    }
  };
  const bot = createBot(host)!;
  const tab = bot.tab!;
  t.after(async () => {
    for (const leaf of leaves) if (!leaf.isDeferred) await (leaf.view as unknown as View).onClose();
    tab.dispose();
    bot.stop();
  });
  async function establish(automatic = false) {
    const grant = { connection: 'custom', folders: [], memory: false, log: false };
    assert.ok(await bot.confirm(await bot.review(grant), grant, automatic));
  }
  function click(name: string) {
    const button = root.querySelectorAll('button').find(b => (b.attributes['aria-label'] ?? b.text) === name);
    assert.ok(button && !button.disabled, name);
    button.click();
  }
  return { bot, tab, root, sessions, bar, leaves, reveals, restoreLeaf, click, establish, scheduler: new Scheduler(host, clock),
    get menu() { return menu; }, get requests() { return requests; } };
}

test('67 · before setup, the assistant opens ordinary chat with setup in the conversation list', async t => {
  const f = fixture(t);
  f.bot.start();
  assert.equal(f.tab.today(), undefined);
  assert.equal(f.leaves.length, 0);
  assert.equal(f.bar.childElementCount, 0);
  assert.equal(f.tab.label, '糖果');
  await f.tab.open();
  assert.match(f.root.text, /Ordinary chat fixture/);
  assert.equal(f.root.querySelector('nav'), null);
  f.click('对话');
  const setup = f.sessions.querySelectorAll('button');
  assert.deepEqual(setup.map(b => b.text), ['建立糖果']);
  setup[0]!.click();
  assert.match(f.root.text, /Review outline/);
  assert.equal(f.bot.established, false);
  assert.equal(f.requests, 0);
});

test('30 · opening a restored Bot tab focuses its header and keeps existing focus on repeated open', async t => {
  const f = fixture(t);
  await f.establish();
  f.bot.start();
  const restored = f.restoreLeaf();
  const doc = Object.assign(f.root.ownerDocument, { activeElement: new ViewElement('button') });
  Object.assign(f.root, { contains: (el: ViewElement) => f.root.all().includes(el) });
  t.mock.method(ViewElement.prototype, 'focus', function (this: ViewElement) { doc.activeElement = this; });
  await f.tab.open();
  assert.equal(restored.isDeferred, false);
  assert.equal(doc.activeElement.attributes['aria-label'], '对话');
  assert.ok(f.root.all().includes(doc.activeElement));
  const field = f.root.querySelector('textarea')!;
  field.focus();
  await f.tab.open();
  assert.equal(doc.activeElement, field);
  assert.equal(f.leaves.length, 1);
  assert.ok(f.reveals.every(leaf => leaf === restored));
  assert.equal(f.requests, 0);
});

test('66 · Today loads a deferred tab and the desktop menu and standard open action reuse it', async t => {
  const f = fixture(t);
  await f.establish();
  f.bot.start();
  assert.equal(f.tab.today(), undefined);
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  const restored = f.restoreLeaf();
  const today = f.tab.today()!;
  assert.equal(today.label, '今日简报 · 1 件要紧');
  await today.open();
  assert.equal(restored.isDeferred, false);
  assert.equal(f.root.querySelector('h3')?.text, '成果');
  f.bar.querySelector('button')!.click();
  const open = f.menu.find(item => item.label === f.tab.command);
  assert.ok(open);
  open.run();
  await new Promise(resolve => setImmediate(resolve));
  await f.tab.open();
  assert.equal(f.leaves.length, 1);
  assert.equal(f.reveals.length, 3);
  assert.ok(f.reveals.every(leaf => leaf === restored));
  assert.match(f.root.text, /Review outline/);
  assert.equal(f.requests, 1);
});

test('68 · one page groups eight settings and the main thread can skip then restore Saturday briefs', async t => {
  const f = fixture(t);
  await f.establish(true);
  await f.tab.openSettings();
  assert.deepEqual(f.root.querySelectorAll('h3').map(el => el.text), ['糖果设置']);
  const rows = f.root.all().filter(el => el.attributes.class?.split(' ').includes('tangrow-bot-setting'));
  const names = rows.map(row => {
    const first = row.querySelectorAll('label, h4, input, select')[0]!;
    return first.attributes['aria-label'] ?? first.text;
  });
  assert.deepEqual(names.sort(), ['主动帮忙', '能看哪些文件夹', '每日简报', '主动提问 · 每天最多 5 个',
    '记忆', '每天的日志', '标签名字', '每日后台请求上限'].sort());
  assert.doesNotMatch(f.root.text, /全部设置/);
  f.click('上一步');
  await f.bot.questions.load('main');
  const input = f.root.querySelector('textarea')!;
  input.value = '周末别准备简报';
  input.dispatchEvent(new Event('input'));
  f.click('发送问题');
  assert.equal(f.bot.briefs.settings.weekends, true);
  f.click('确认修改设置');
  assert.equal(f.bot.briefs.settings.weekends, false);
  let attempts = 0;
  const tick = () => f.scheduler.tick('brief', async () => { attempts++; });
  await tick();
  assert.equal(attempts, 0);
  assert.match(f.root.text, /周末不准备简报/);
  f.click('改回去');
  assert.equal(f.bot.briefs.settings.weekends, true);
  await tick();
  assert.equal(attempts, 1);
  assert.equal(f.requests, 0);
});
