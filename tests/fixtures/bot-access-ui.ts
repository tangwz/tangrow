import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../../src/bot/entry';
import type { BotHost, ViewHost } from '../../src/bot/host';
import { parseTaskDisplay } from '../../src/task-display';
import { idlePile } from './bot-access-brief';
import { ViewElement } from './bot-view';
import { app } from './bot-app';

// The complete panel also needs a document for visibility, focus and the usage clock.
class PanelElement extends ViewElement {
  private readonly document = Object.assign(new EventTarget(), {
    defaultView: Object.assign(new EventTarget(), {
      IntersectionObserver: class { observe() {} disconnect() {} },
      setTimeout() {}, clearTimeout() {}
    })
  });
  get parentElement() { return this.parent as PanelElement | undefined; }
  get ownerDocument(): EventTarget { return this.parentElement?.ownerDocument ?? this.document; }
  get isConnected(): boolean { return !this.parentElement || this.parentElement.children.includes(this) && this.parentElement.isConnected; }
  style = {};
  dataset = {};
  override createEl(tag: string, options?: Parameters<ViewElement['createEl']>[1]) {
    const child = new PanelElement(tag, options);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  contains(item: ViewElement) { return this.all().includes(item); }
  querySelector(selector: string) {
    return selector.startsWith('.') ? this.all().find(el => el.attributes.class?.split(' ').includes(selector.slice(1)))
      : this.querySelectorAll(selector)[0];
  }
  removeClass(name: string) { this.toggleClass(name, false); }
}

export async function until(check: () => boolean, description: string) {
  for (let i = 0; i < 200 && !check(); i++) await setImmediate();
  assert.ok(check(), description);
}

interface Options {
  folders?: string[]; memory?: boolean; log?: boolean; journal?: boolean; autoMemory?: boolean;
  daily?: boolean; follow?: boolean; pile?: boolean; proactive?: boolean; calibrate?: boolean; excluded?: boolean;
}

export async function accessPanel(t: TestContext, options: Options = {}) {
  // Opening a panel with organizing enabled lazily loads its desktop IME support.
  if (options.pile || options.proactive) {
    const hooks = registerHooks({
      resolve: (name, context, next) => next(name === 'obsidian' ? new URL('../obsidian-mock.ts', import.meta.url).href : name, context)
    });
    t.after(() => hooks.deregister());
  }
  const root = new PanelElement();
  const bar = new PanelElement();
  let items: Parameters<NonNullable<ViewHost['menu']>>[1] = [];
  let view!: { onOpen(): Promise<void>; onClose(): Promise<void> };
  let reveals = 0;
  const listeners = new Set<() => void>();
  const ui = {
    ItemView: class { contentEl = root; }, registerIcon() {}, setIcon() {}, observeStatusBar() {},
    registerView(_: string, make: () => typeof view) { view = make(); },
    leaves: () => [{ view }], reveal: async () => { reveals++; },
    chat: () => ({ destroy() {} }), language: () => 'en',
    subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
    status: () => bar, menu(_: unknown, actions: typeof items) { items = actions; },
    tasks: { revision: () => 0, list: () => [] }
  } as unknown as ViewHost;
  const clock = new Date(2026, 11, 28, 8, options.daily ? 30 : 0);
  const connection = { id: 'local', recipient: 'test', label: 'Test', model: 'first', isDefault: true };
  const task = { path: 'Work/Tasks.md', line: 0, text: 'Submit invoice 📅 2026-12-27', done: false };
  const notes = [{ path: task.path, modified: 1 }, { path: 'Work/Report.md', modified: clock.getTime() - 120000,
    fields: { tangrow_kind: 'capture' } }];
  if (options.excluded) notes.push({ path: 'Helper/Bot memory.md', modified: 1 }, { path: 'Helper/Bot log/2026-12-27.md', modified: 1 });
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: options.excluded ? ['Helper'] : [] };
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const reads: string[] = [], writes: string[] = [], sent: string[] = [], models: string[] = [];
  const host: BotHost = {
    ...app(ui), ownerTrial: true, vaultId: () => 'test', today: () => '2026-12-28', databases: () => db,
    automatic: { now: () => clock, watch: () => () => {}, quiet: () => false, desktop: () => true },
    connections: () => [{ ...connection }],
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    index: () => ({ ready: true, notes, tasks: [task], projects: [], laterTag: 'later', original: t => '- [ ] ' + t.text, exclusions }),
    taskItems: () => [{ ...task, key: '1', label: task.text, display: parseTaskDisplay(task.text), status: ' ',
      pending: false, projects: [], areas: [], inSortScope: false, noteName: 'Tasks', modified: 1 }],
    note: path => notes.some(n => n.path === path) ? { revision: '1', exclusions } : null,
    read: async path => { reads.push(path); return { body: 'Invoice submitted', fields: null }; },
    memory: {
      path: day => day ? 'Helper/Bot log/' + day + '.md' : 'Helper/Bot memory.md',
      read: async path => { reads.push(path); return null; },
      submit: async path => { writes.push(path); return 'saved'; }, log: async row => { writes.push(row.path); },
      receipts: () => [], undo: async () => false, folder: async () => {}
    },
    pile: options.pile || options.proactive ? idlePile(() => exclusions, path => !!host.note(path), task.path) : undefined,
    assignment: options.proactive ? { destination: tag => ({ overview: task.path, inbox: 'Inbox', tag }),
      overview: async () => assert.fail(), apply: async () => assert.fail() } : undefined,
    request: async (to, req, dispatch) => {
      await dispatch();
      models.push(to.model);
      sent.push(req.messages[0]!.content);
      const json = Object.hasOwn(req.schema.properties ?? {}, 'order')
        ? { order: [1], planToday: [], prepare: [], possibleDone: [{ task: 1, source: 1 }] }
        : { action: 'finish', complete: true, blocks: [{ text: 'Found the answer' }] };
      return { usage: { input: 1, output: 1 }, json };
    }
  };
  const bot = createBot(host)!;
  const { folders = [], memory = false, log = false, journal, autoMemory, daily, follow, pile, proactive, calibrate } = options;
  assert.ok(await bot.confirm(await bot.review(), { connection: connection.id, folders, memory, log, journal, autoMemory },
    daily, follow, { pile, proactive, calibrate }));
  const tab = bot.tab!;
  t.after(async () => { await view.onClose(); await bot.questions.flush(); tab.dispose(); bot.stop(); });
  await view.onOpen();
  await bot.questions.load('main');
  reads.length = 0;

  function button(label: string) {
    return root.querySelectorAll('button').find(item => (item.attributes['aria-label'] ?? item.text) === label);
  }
  function click(label: string) {
    const action = button(label);
    assert.ok(action && !action.disabled, label);
    action.click();
  }
  function expand(label: string) {
    const summary = root.querySelectorAll('summary').find(el => el.text === label);
    assert.ok(summary?.parent, label);
    Object.assign(summary.parent, { open: true });
    summary.parent.dispatchEvent(new Event('toggle'));
  }
  function input(label: string) {
    const el = root.querySelectorAll('label').find(item => item.text.startsWith(label))?.querySelectorAll('input')[0];
    assert.ok(el, label);
    return el as ViewElement & { checked: boolean };
  }
  function check(label: string, on: boolean) {
    const el = input(label);
    assert.equal(el.disabled, false, label);
    el.checked = on;
    el.dispatchEvent(new Event('change'));
  }
  function field(label = 'Message Bot…') {
    return root.querySelectorAll('textarea').find(item => item.attributes['aria-label'] === label);
  }
  function type(value: string, label?: string) {
    const el = field(label);
    assert.ok(el && !el.disabled, label ?? 'Message Bot…');
    el.value = value;
    el.dispatchEvent(new Event('input'));
  }
  function ask(value: string) { type(value); click('Send question'); }
  function changeModel() {
    connection.model = 'second';
    for (const refresh of [...listeners]) refresh();
  }
  function menu() {
    bar.querySelector('button')!.click();
    return items;
  }
  return { bot, host, tab, task, root, reads, writes, sent, models, button, click, expand, input, check, field, type, ask, changeModel, menu,
    reveals: () => reveals };
}
