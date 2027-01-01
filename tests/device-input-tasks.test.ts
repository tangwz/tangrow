import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { build } from 'esbuild';
import type { AccessState } from '../src/access';
import type { SidebarHost } from '../src/types';
import { memoryStorage, testWebLocks, type MockApp, type Plugin } from './obsidian-mock';
import { ViewElement } from './fixtures/bot-view';

const repository = path.resolve(import.meta.dirname, '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { resolveDir: repository, loader: 'ts', contents: `
    export { default as TangrowPlugin } from './src/main';
    export { TangrowEngineReview } from './src/engine/review-view';
    export { TangrowSidebar } from './src/sidebar';
    export { CapturePanel } from './src/capture-panel';
    export { TangrowTasks } from './src/task-view';
    export { createMockApp, Platform } from './tests/obsidian-mock';
  ` },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  alias: { obsidian: './tests/obsidian-mock.ts' }
});
const mod: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(mod, mod.exports, createRequire(import.meta.url));
const { TangrowPlugin, CapturePanel, TangrowTasks, TangrowEngineReview, TangrowSidebar, createMockApp, Platform } = mod.exports as {
  TangrowPlugin: new (app: MockApp) => SidebarHost & Plugin & Pick<import('../src/main').default, 'onload' | 'onunload'>;
  TangrowEngineReview: typeof import('../src/engine/review-view').TangrowEngineReview;
  TangrowSidebar: typeof import('../src/sidebar').TangrowSidebar;
  CapturePanel: typeof import('../src/capture-panel').CapturePanel;
  TangrowTasks: typeof import('../src/task-view').TangrowTasks;
  createMockApp: typeof import('./obsidian-mock').createMockApp;
  Platform: typeof import('obsidian').Platform;
};

// Each panel has a separate document. All keyboard and focus events are synthetic.
class Element extends ViewElement {
  dataset: Record<string, string> = {};
  ownerDocument = Object.assign(new EventTarget(), { activeElement: null as Element | null, defaultView: window });
  isConnected = true;
  selectionStart = 0;
  selectionEnd = 0;
  get parentElement() { return this.parent; }
  createEl(tag: string, options?: ConstructorParameters<typeof ViewElement>[1]) {
    const child = new Element(tag, options);
    child.parent = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }
  prepend(child: Element) { child.remove(); this.children.unshift(child); }
  contains(node: Element | null) { return !!node && this.all().includes(node); }
  getAttribute(key: string) { return this.attributes[key] ?? null; }
  removeAttribute(key: string) { delete this.attributes[key]; }
  removeClass(name: string) { this.toggleClass(name, false); }
  closest(selector: string) { return selector === '[data-task-key]' && this.dataset.taskKey ? this : null; }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] as Element | undefined; }
  focus() { this.ownerDocument.activeElement = this; }
  setSelectionRange(start: number, end: number) { this.selectionStart = start; this.selectionEnd = end; }
  input(value: string, inputType = 'insertText') {
    this.value = value;
    this.setSelectionRange(value.length, value.length);
    this.dispatchEvent(Object.assign(new Event('input'), { inputType, isComposing: inputType === 'insertCompositionText' }));
  }
  named(name: string) {
    const control = this.all().find(el => el.attributes['aria-label'] === name);
    assert.ok(control, name);
    return control;
  }
}

function setup(t: TestContext, state: AccessState = 'active') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const app = createMockApp();
  const plugin = new TangrowPlugin(app);
  Object.assign(plugin, { access: { canUse: () => state === 'active', snapshot: () => ({ state }), subscribe: () => () => {}, refresh() {} } });
  const mount = (surface: 'today' | 'sidebar' | 'window') => {
    const root = new Element();
    const panel = new CapturePanel(plugin, surface);
    panel.mount(root as unknown as HTMLElement);
    const field = root.querySelector('textarea')!;
    return { panel, field, save: root.named('保存速记'), options: () => root.all().filter(el => el.attributes.role === 'option') };
  };
  const captures = () => app.vault.getMarkdownFiles()
    .filter(file => app.metadataCache.getFileCache(file).frontmatter?.tangrow_kind === 'capture')
    .map(file => file.content.split(`\n# ${file.basename}\n\n`)[1]);
  return { plugin, app, mount, captures };
}

for (const surface of ['sidebar', 'window'] as const) {
  test(`IME Enter precedes tag completion and both capture views save only one Markdown note (${surface}, #27, #79)`, async t => {
    const { app, plugin, mount, captures } = setup(t);
    app.vault.seedFile('标签.md', '---\ntags: ["生活/照片"]\n---\n');
    const current = mount(surface);
    const other = mount(surface === 'window' ? 'sidebar' : 'window');
    try {
      const { field, options, save } = current;
      field.focus();
      field.input('周末 #');
      assert.ok(options().length);
      field.dispatchEvent(new Event('compositionstart'));
      field.input('周末 #shenghuo', 'insertCompositionText');
      assert.equal(options().length, 0);
      assert.equal(save.disabled, true);
      const enter = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
      field.dispatchEvent(enter);
      assert.equal(enter.defaultPrevented, false);
      assert.equal(other.field.value, '周末 #');
      field.input('周末 #生活', 'insertFromComposition');
      field.dispatchEvent(new Event('compositionend'));
      field.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Enter', code: 'Enter' }));
      assert.equal(other.field.value, '周末 #生活');
      field.input('周末 #生活/');
      assert.deepEqual(options().map(el => el.children[0]?.text), ['#生活/照片']);
      field.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
      assert.equal(plugin.loadComposer().capture, '周末 #生活/照片 ');
      assert.equal(other.field.value, field.value);
      assert.deepEqual(captures(), []);
      assert.deepEqual([save.disabled, other.save.disabled], [false, false]);
      save.click();
      other.save.click();
      await setImmediate();
      assert.deepEqual(captures(), ['周末 #生活/照片\n']);
      assert.deepEqual([field.value, other.field.value], ['', '']);
    } finally { other.panel.destroy(); current.panel.destroy(); }
  });
}

test('iOS candidate survives a later outside tap and switching capture pages, through Markdown save (#27)', async t => {
  const { mount, captures } = setup(t);
  const desktop = Platform.isDesktopApp;
  Object.assign(Platform, { isIosApp: true, isDesktopApp: false });
  t.after(() => { Object.assign(Platform, { isDesktopApp: desktop }); Reflect.deleteProperty(Platform, 'isIosApp'); });
  const today = mount('today');
  try {
    const { field } = today;
    field.focus();
    field.input('周末');
    field.dispatchEvent(new Event('compositionstart'));
    field.input('周末pai', 'insertCompositionText');
    field.input('周末拍', 'insertFromComposition');
    field.dispatchEvent(new Event('compositionend'));
    t.mock.timers.tick(100);
    field.dispatchEvent(new Event('compositionstart'));
    field.input('周末拍zhao', 'insertCompositionText');
    const doc = field.ownerDocument;
    const at = (type: string, value: number) => Object.defineProperty(new Event(type), 'timeStamp', { value });
    doc.dispatchEvent(Object.assign(at('pointerdown', 100), { pointerId: 1 }));
    doc.activeElement = null;
    field.dispatchEvent(new Event('blur'));
    doc.dispatchEvent(Object.assign(at('pointerup', 105), { pointerId: 1 }));
    field.focus();
    field.dispatchEvent(at('focus', 110));
    field.input('周末拍zhao', 'insertFromComposition');
    field.dispatchEvent(new Event('compositionend'));
    field.dispatchEvent(new Event('blur'));
    t.mock.timers.tick(100);
  } finally { today.panel.destroy(); }
  const reopened = mount('sidebar');
  try {
    assert.equal(reopened.field.value, '周末拍');
    reopened.save.click();
    await setImmediate();
    assert.deepEqual(captures(), ['周末拍\n']);
  } finally { reopened.panel.destroy(); }
});

for (const [state, heading] of [['not_started', '激活 Tangrow'], ['expired', '试用已到期'], ['needs_network', '请联网续期以恢复使用']] as const) {
  test(`read-only task details allow navigation but no edits or keyboard writes (${state}, #79)`, async t => {
    const { plugin, app } = setup(t, state);
    const body = '- [ ] 整理照片 #生活/照片 ⏳ 2020-01-01 📅 2020-01-02';
    const file = app.vault.seedFile('清单.md', body);
    const opened = t.mock.method(plugin, 'openNote', async () => {});
    const added = t.mock.method(plugin, 'openQuickAdd', () => {});
    const edited = t.mock.method(plugin, 'editTask');
    t.mock.method(plugin, 'openActivationSettings', () => {});
    const view = new TangrowTasks({} as never, plugin);
    const root = new Element();
    Object.assign(view, { contentEl: root });
    await view.onOpen();
    const required = t.mock.method(plugin, 'requireAccess');
    try {
      await setImmediate();
      t.mock.timers.tick(120);
      const banner = root.querySelector('.tangrow-tasks-banner');
      assert.equal(banner?.attributes.role, 'status');
      assert.ok(banner?.text.startsWith(heading));
      assert.match(banner.text, /可以浏览，暂不能修改任务/);
      root.querySelector('.tangrow-tasks-text')!.click();
      assert.equal(root.named('新建任务').disabled, true);
      assert.equal(root.querySelector('.tangrow-task-check')?.disabled, true);
      for (const name of ['选择计划日期', '选择截止日期', '添加标签', '移到以后', '移除标签 #生活/照片', '明天', '清除']) {
        assert.equal(root.named(name).disabled, true, name);
      }
      const detail = root.querySelector('.tangrow-tasks-detail')!;
      const enabled = detail.querySelectorAll('button, input').filter(el => !el.disabled);
      assert.deepEqual(enabled.map(el => el.text), ['在笔记中打开']);
      enabled[0]!.click();
      const row = root.querySelector('.tangrow-tasks-row')!;
      const list = root.querySelector('.tangrow-tasks-list')!;
      for (const key of [' ', 't', 'l', 'n']) {
        const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
        Object.defineProperty(event, 'target', { value: row });
        list.dispatchEvent(event);
        assert.ok(event.defaultPrevented, key);
      }
      await setImmediate();
      assert.equal(required.mock.callCount(), 4, 'each shortcut explains why nothing changed');
      assert.deepEqual(opened.mock.calls.map(call => call.arguments), [[file.path, 0]]);
      assert.equal(added.mock.callCount(), 0);
      assert.equal(edited.mock.callCount(), 0);
      assert.equal(file.content, body);
    } finally { await view.onClose(); }
  });
}

test('opening a system-link capture preserves the task filter and pending review (#79)', async t => {
  const { plugin, app, captures } = setup(t);
  Object.assign(window, { localStorage: memoryStorage(), navigator: { locks: testWebLocks() }, setInterval: () => 0, clearInterval() {} });
  const text = '- [ ] 整理照片 #生活/照片\n- [ ] 修改排版 #写作';
  const source = app.vault.seedFile('清单.md', text);
  const proposal = {
    id: 'fixture', taskId: 'distill-cards', taskVersion: 1, createdAt: new Date().toISOString(), dropped: [], revisions: {},
    changes: [{ id: 'card', kind: 'create-note', target: '待建卡片.md', objectId: 'card', fields: {}, body: '预览正文',
      reason: '合成提案', sources: [], confidence: 'high' }]
  };
  plugin.savedData = { settings: { externalCapture: true }, onboardingCompleted: true,
    engine: { ...plugin.engine.toJSON(), proposals: [{ proposal, sources: [], usage: null }] } };
  await plugin.onload();
  assert.ok(plugin.access.startTrial().ok);
  const tasks = new TangrowTasks({} as never, plugin);
  const review = new TangrowEngineReview({} as never, plugin);
  const sidebar = new TangrowSidebar({} as never, plugin);
  const show = t.mock.method(sidebar, 'showSection');
  Object.assign(app.workspace, { ensureSideLeaf: async () => ({ view: sidebar }) });
  const list = new Element();
  const preview = new Element();
  Object.assign(tasks, { contentEl: list });
  Object.assign(review, { contentEl: preview, registerDomEvent() {} });
  try {
    await tasks.onOpen();
    await review.onOpen();
    await setImmediate();
    list.all().find(el => el.tag === 'button' && el.text.startsWith('随时'))!.click();
    list.all().find(el => el.tag === 'button' && el.text.startsWith('其他笔记'))!.click();
    assert.match(list.text, /修改排版/);
    list.all().find(el => el.tag === 'button' && el.text.startsWith('#生活'))!.click();
    const checkViews = () => {
      assert.match(list.text, /整理照片/);
      assert.doesNotMatch(list.text, /修改排版/);
      assert.match(preview.text, /预览正文/);
      assert.equal(plugin.engine.pendingCount(), 1);
    };
    checkViews();
    plugin.protocolHandlers.get('tangrow-capture')!({ text: '外部速记', open: 'true' });
    await setImmediate();
    t.mock.timers.tick(120);
    assert.deepEqual(show.mock.calls.map(call => call.arguments), [['captures']]);
    assert.deepEqual(captures(), ['外部速记\n']);
    checkViews();
    assert.equal(source.content, text);
    assert.equal(app.vault.getAbstractFileByPath('待建卡片.md'), null);
  } finally {
    await tasks.onClose();
    await review.onClose();
    plugin.onunload();
  }
});

test('opening and closing task details swaps one panel in place instead of redrawing every row (#324)', async t => {
  const { plugin, app } = setup(t);
  const lines = Array.from({ length: 200 }, (_, i) => `- [ ] 复核编号 ${String(i).padStart(3, '0')} ⏳ 2020-01-01`);
  app.vault.seedFile('清单.md', lines.join('\n'));
  const view = new TangrowTasks({} as never, plugin);
  const root = new Element();
  Object.assign(view, { contentEl: root });
  await view.onOpen();
  try {
    await setImmediate();
    t.mock.timers.tick(120);
    const rows = () => root.all().filter(el => el.attributes.class?.split(' ').includes('tangrow-tasks-row')) as Element[];
    const details = () => root.all().filter(el => el.attributes.class === 'tangrow-tasks-detail') as Element[];
    assert.equal(rows().length, 200);
    const drawn = rows();
    const reads = t.mock.method(plugin, 'taskViewData');
    const list = root.querySelector('.tangrow-tasks-list')!;
    const enter = (row: Element) => {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' });
      Object.defineProperty(event, 'target', { value: row });
      list.dispatchEvent(event);
      assert.ok(event.defaultPrevented);
    };
    const [first, second] = [drawn[0]!, drawn[1]!];
    const opened = (row: Element) => row.children.find(el => el.attributes.class === 'tangrow-tasks-text')!.attributes['aria-expanded'];
    enter(first);
    assert.deepEqual(details().map(el => el.dataset.detailKey), [first.dataset.taskKey]);
    assert.equal(first.parent!.children[first.parent!.children.indexOf(first) + 1], details()[0], 'the panel sits right after its row');
    assert.equal(opened(first), 'true');
    assert.equal(root.ownerDocument.activeElement, first);
    // Another row: the first panel goes, the second opens, and focus stays on the row that was acted on.
    enter(second);
    assert.deepEqual(details().map(el => el.dataset.detailKey), [second.dataset.taskKey]);
    assert.equal(second.parent!.children[second.parent!.children.indexOf(second) + 1], details()[0]);
    assert.deepEqual([opened(first), opened(second)], ['false', 'true']);
    enter(second);
    assert.deepEqual(details(), []);
    assert.equal(opened(second), 'false');
    assert.equal(root.ownerDocument.activeElement, second);
    assert.equal(reads.mock.callCount(), 0, 'no full redraw: the 200 rows were neither read again nor rebuilt');
    assert.ok(rows().every((row, i) => row === drawn[i]));
  } finally { await view.onClose(); }
});

function indexed(t: TestContext) {
  const { plugin, app } = setup(t);
  plugin.settings.language = 'en';
  const process = app.vault.process.bind(app.vault);
  // The host reads a note again shortly after each write.
  app.vault.process = async (file, transform) => {
    const content = await process(file, transform);
    queueMicrotask(() => app.metadataCache.trigger('changed', file, content));
    return content;
  };
  return { plugin, app };
}

test('every Tangrow completion inserts the next occurrence in the same write, and requests already waiting follow the moved lines', async t => {
  const { plugin, app } = indexed(t);
  const body = '- [ ] A 🔁 every week 📅 2026-12-10\n- [ ] B\n- [ ] C 🔁 every day ⏳ 2026-12-10 ^c\n';
  const file = app.vault.seedFile('清单.md', body);
  await Promise.all([
    plugin.completeTask(file.path, 0, 'A 🔁 every week 📅 2026-12-10'),
    plugin.editTask(file.path, { line: 1, status: ' ', label: 'B' }, { kind: 'tag', tag: 'x', present: true }),
    plugin.editTask(file.path, { line: 2, status: ' ', label: 'C 🔁 every day ⏳ 2026-12-10 ^c' }, { kind: 'status', done: true })
  ]);
  assert.equal(file.content, '- [ ] A 🔁 every week 📅 2026-12-17\n- [x] A 🔁 every week 📅 2026-12-10\n- [ ] B #x\n'
    + '- [ ] C 🔁 every day ⏳ 2026-12-11\n- [x] C 🔁 every day ⏳ 2026-12-10 ^c\n');
  assert.equal(app.vault.processedPaths.length, 3, 'one write for each request');
  await plugin.editTask(file.path, { line: 1, status: 'x', label: 'A 🔁 every week 📅 2026-12-10' }, { kind: 'status', done: false });
  assert.match(file.content, /^- \[ \] A 🔁 every week 📅 2026-12-10\n- \[ \] B #x\n/);
});

test('a completed repeating task that is replanned or tagged still takes its next occurrence back (review)', async t => {
  const { plugin, app } = indexed(t);
  const file = app.vault.seedFile('清单.md', '- [ ] A 🔁 every week ⏳ 2026-12-10\n');
  await plugin.completeTask(file.path, 0);
  const planned = await plugin.editTask(file.path, { line: 1, status: 'x', label: 'A 🔁 every week ⏳ 2026-12-10' }, { kind: 'date', marker: '⏳', date: '2026-12-11' });
  const tagged = await plugin.editTask(file.path, { line: 1, status: 'x', label: planned.label }, { kind: 'tag', tag: '以后', present: true });
  await plugin.editTask(file.path, { line: 1, status: 'x', label: tagged.label }, { kind: 'status', done: false });
  assert.equal(file.content, '- [ ] A #以后 🔁 every week ⏳ 2026-12-11\n');
});

test('completed repeating tasks with the same text each take back their own next occurrence (review)', async t => {
  const { plugin, app } = indexed(t);
  const label = 'A 🔁 every week 📅 2026-12-10';
  const body = `# One\n- [ ] ${label}\n# Two\n  - [ ] ${label}\n`;
  const file = app.vault.seedFile('清单.md', body);
  const reopen = (line: number) => plugin.editTask(file.path, { line, status: 'x', label }, { kind: 'status', done: false });
  await plugin.completeTask(file.path, 1);
  await plugin.completeTask(file.path, 4);
  await reopen(2);
  await reopen(4);
  assert.equal(file.content, body);
  // A completion undone in the note leaves its record behind; it never blocks a later one.
  await plugin.completeTask(file.path, 1);
  file.content = body;
  await plugin.completeTask(file.path, 3);
  await reopen(4);
  assert.equal(file.content, body);
  file.content = body.replace('[ ]', '[x]');
  await reopen(1);
  assert.equal(file.content, body);
});

test('the report completes, moves to in progress and restores a repeating task with its next occurrence', async t => {
  const { plugin, app } = indexed(t);
  const body = '# Plan\n- [ ] A 🔁 every week 📅 2026-12-10\n- [ ] B\n';
  const file = app.vault.seedFile('清单.md', body);
  const text = 'A 🔁 every week 📅 2026-12-10';
  const change = (line: number, status: string, next: ' ' | '/' | 'x' | '-') =>
    plugin.updateReportStatus({ kind: 'task', task: { path: file.path, name: '清单', line, text, status }, status: next });
  const done = '# Plan\n- [ ] A 🔁 every week 📅 2026-12-17\n- [x] A 🔁 every week 📅 2026-12-10\n- [ ] B\n';
  await change(1, ' ', 'x');
  assert.equal(file.content, done);
  await change(2, 'x', ' ');
  assert.equal(file.content, body);
  await change(1, ' ', 'x');
  await change(2, 'x', '/');
  assert.equal(file.content, body.replace('[ ] A', '[/] A'));
  await change(1, '/', '-');
  assert.equal(file.content, body.replace('[ ] A', '[-] A'), 'cancelling ends the series without a next occurrence');
});

test('an unreadable repeat rule is never completed, and a late index does not block later writes', async t => {
  const { plugin, app } = setup(t);
  plugin.settings.language = 'en';
  const body = '- [ ] A 🔁 every blue moon\n- [ ] B 🔁 every day 📅 2026-12-10\n- [ ] C\n';
  const file = app.vault.seedFile('清单.md', body);
  await assert.rejects(plugin.completeTask(file.path, 0), /cannot read this repeat rule/);
  await assert.rejects(plugin.updateReportStatus({ kind: 'task', task: { path: file.path, name: '清单', line: 0, text: 'A 🔁 every blue moon', status: ' ' }, status: 'x' }), /cannot read/);
  assert.equal(file.content, body);
  const first = plugin.completeTask(file.path, 1);
  const second = plugin.completeTask(file.path, 2, 'C');
  await setImmediate();
  assert.ok(file.content.includes('- [ ] C'), 'the second write waits for the index');
  t.mock.timers.tick(1500);
  await Promise.all([first, second]);
  assert.match(file.content, /- \[x\] C\n$/);
});
