import assert from 'node:assert/strict';
import test from 'node:test';
import { readLaterTag, readSettings } from '../src/model';
import type { WorkbenchArea, WorkbenchProject } from '../src/project-workbench-data';
import { buildTagTree } from '../src/tag-index';
import { TagSuggest } from '../src/tag-suggest';
import { quickPlanDays, taskList } from '../src/task-lists';
import { buildTaskViewData, readTagPreferences, readTaskViewState, readTasksSince, sortScopeStart, stampedDailyDate, type TaskNoteInfo } from '../src/task-view-data';
import type { TaskSummary } from '../src/types';
import type { SidebarUI } from '../src/ui';

const project = (path: string, tasks: TaskSummary[], extra: Partial<WorkbenchProject> = {}): WorkbenchProject => ({
  path, name: path.split('/').pop()!, notePath: null, status: 'open', notes: [], linkedCaptures: [], references: [],
  tasks: tasks.map((task) => ({ ...task, sourceKind: 'folder', sourceName: '' })), areaPath: null, ...extra
} as WorkbenchProject);

const area = (path: string, tasks: TaskSummary[], projects: WorkbenchArea['projects']): WorkbenchArea => ({
  path, name: path.split('/').pop()!, notePath: null, noteCount: 0, modified: null, recent: [],
  tasks: tasks.map((task) => ({ ...task, sourceKind: 'folder', sourceName: '' })), projects
});

test('the later tag defaults by language and rejects values that are not one tag', () => {
  assert.equal(readSettings({}).laterTag, '以后');
  assert.equal(readSettings({ language: 'en' }).laterTag, 'later');
  assert.equal(readSettings({ language: 'en', laterTag: '#someday' }).laterTag, 'someday');
  assert.equal(readSettings({ laterTag: 'has space' }).laterTag, '以后');
  assert.equal(readLaterTag('2024'), null);
  assert.equal(readLaterTag('状态/以后'), '状态/以后');
  assert.equal(readLaterTag(''), null);
});

test('task view data joins open tasks with existing project and area membership', () => {
  const tasks: TaskSummary[] = [
    { path: '20-Project/App/Plan.md', line: 2, text: 'Ship ⏳ 2026-12-08', done: false, status: ' ' },
    { path: '30-Area/Health.md', line: 4, text: 'Walk', done: false, status: '/' },
    { path: '10-Life/Journal/2026-12-03.md', line: 1, text: 'From the journal', done: false },
    { path: '10-Life/Journal/2026-11-20.md', line: 1, text: 'Old journal', done: false },
    { path: '00-Inbox/Idea.md', line: 0, text: '', done: false, labelPending: true },
    { path: '00-Inbox/Done.md', line: 0, text: 'Done', done: true },
    { path: 'Missing.md', line: 0, text: 'Gone', done: false }
  ];
  const notes: Record<string, TaskNoteInfo> = {
    '20-Project/App/Plan.md': { name: 'Plan', modified: 3, daily: null },
    '30-Area/Health.md': { name: 'Health', modified: 2, daily: null },
    '10-Life/Journal/2026-12-03.md': { name: '2026-12-03', modified: 1, daily: '2026-12-03' },
    '10-Life/Journal/2026-11-20.md': { name: '2026-11-20', modified: 1, daily: '2026-11-20' },
    '00-Inbox/Idea.md': { name: 'Idea', modified: 5, daily: null },
    '00-Inbox/Done.md': { name: 'Done', modified: 5, daily: null }
  };
  const app = project('20-Project/App', [tasks[0]!], { areaPath: '30-Area/Health' });
  const loose = project('20-Project/Loose', []);
  const archived = project('20-Project/Old', [], { status: 'archived' });
  const health = area('30-Area/Health', [tasks[1]!], [{ path: app.path, name: app.name, status: 'open' }, { path: archived.path, name: archived.name, status: 'archived' }]);
  const data = buildTaskViewData(tasks, { projects: [app, loose, archived], areas: [health] }, (path) => notes[path],
    { taskOverviewPath: '10-Life/Tasks.md', inboxFolder: '00-Inbox' }, '2026-12-08');
  assert.deepEqual(data.items.map((item) => item.path), tasks.slice(0, 5).map((task) => task.path));
  const [plan, walk, recent, old, pending] = data.items;
  assert.deepEqual(plan!.projects, [{ path: app.path, name: 'App' }]);
  assert.equal(plan!.display.scheduled?.toISOString().slice(0, 10), '2026-12-08');
  assert.deepEqual(walk!.areas, [{ path: health.path, name: 'Health' }]);
  assert.equal(walk!.status, '/');
  assert.equal(recent!.inSortScope, true, 'daily notes from a week before tracking began count');
  assert.equal(old!.inSortScope, false);
  assert.equal(pending!.pending, true);
  assert.equal(pending!.inSortScope, true);
  assert.equal(data.pending, 1);
  assert.deepEqual(data.areas, [{ path: health.path, name: 'Health', projects: [{ path: app.path, name: 'App' }] }]);
  assert.deepEqual(data.projects, [{ path: loose.path, name: 'Loose' }]);
  const today = new Date(2026, 11, 8, 9);
  assert.equal(taskList(recent!, today, '以后'), 'unsorted');
  assert.equal(taskList(old!, today, '以后'), 'ready');
  assert.equal(taskList(plan!, today, '以后'), 'today');
});

test('stored task view preferences are validated and normalized', () => {
  assert.equal(readTasksSince('2026-12-08'), '2026-12-08');
  assert.equal(readTasksSince('2026-02-30'), null);
  // Tangrow stamps `journal: Daily`; the stamp names the day even when the filename no longer does.
  assert.equal(stampedDailyDate({ journal: 'Daily', 'journal-date': '2026-12-08' }), '2026-12-08');
  assert.equal(stampedDailyDate({ journal: ' daily ', 'journal-date': '2026-12-08' }), '2026-12-08');
  assert.equal(stampedDailyDate({ journal: 'Weekly', 'journal-date': '2026-12-08' }), null);
  assert.equal(stampedDailyDate({ 'journal-date': '2026-12-08' }), null);
  assert.equal(stampedDailyDate(undefined), null);
  assert.equal(readTasksSince(42), null);
  assert.equal(sortScopeStart('2026-03-03'), '2026-02-24');
  assert.deepEqual(readTagPreferences({ pinned: ['#Work', 'work', 3], expanded: ['A/B'], collapsed: 'yes' }), { pinned: ['work'], expanded: ['a/b'], collapsed: false });
  assert.deepEqual(readTagPreferences(null), { pinned: [], expanded: [], collapsed: false });
  assert.deepEqual(readTaskViewState({ list: 'later', collapsed: ['x', 'x'] }), { list: 'later', collapsed: ['x'] });
  assert.equal(readTaskViewState({ list: 'project:20-Project/App' }).list, 'project:20-Project/App');
  assert.equal(readTaskViewState({ list: 'done' }).list, 'today');
});

test('quick plan days pick tomorrow, the coming weekend and next Monday', () => {
  assert.deepEqual(quickPlanDays(new Date(2026, 11, 8, 9)), { today: '2026-12-08', tomorrow: '2026-12-09', weekend: '2026-12-12', nextWeek: '2026-12-14' });
  // On a Saturday the weekend is today; on a Sunday next week starts tomorrow.
  assert.equal(quickPlanDays(new Date(2026, 11, 12, 9)).weekend, '2026-12-12');
  assert.equal(quickPlanDays(new Date(2026, 11, 13, 23)).nextWeek, '2026-12-14');
  assert.equal(quickPlanDays(new Date(2026, 11, 31, 9)).tomorrow, '2027-01-01');
});

class FakeElement extends EventTarget {
  readonly children: FakeElement[] = [];
  readonly style: Record<string, string> = {};
  readonly offsetWidth = 144;
  readonly offsetHeight = 100;
  readonly isConnected = true;
  hidden = false;
  querySelector() { return null; }
  readonly attributes = new Map<string, string>();
  parentElement: FakeElement | null = null;
  textContent = '';
  constructor(readonly className = '') { super(); }
  createDiv(options: { cls?: string; text?: string; attr?: Record<string, string> } = {}): FakeElement {
    const child = new FakeElement(options.cls);
    child.textContent = options.text ?? '';
    for (const [key, value] of Object.entries(options.attr ?? {})) child.attributes.set(key, value);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createSpan(options: { cls?: string; text?: string } = {}): FakeElement { return this.createDiv(options); }
  empty(): void { for (const child of this.children.splice(0)) child.parentElement = null; }
  remove(): void {
    const siblings = this.parentElement?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
  }
  setAttribute(key: string, value: string): void { this.attributes.set(key, value); }
  removeAttribute(key: string): void { this.attributes.delete(key); }
}

class FakeField extends FakeElement {
  value = '';
  selectionStart: number | null = null;
  // Null keeps the selection collapsed at selectionStart.
  selectionEnd: number | null = null;
  readOnly = false;
  disabled = false;
  // Focused unless a test moves focus away.
  ownerDocument: { defaultView: null; activeElement: unknown; hasFocus?: () => boolean } = { defaultView: null, activeElement: this };
  setSelectionRange(start: number): void { this.selectionStart = start; }
}

function keydown(field: FakeField, key: string, extra: Record<string, unknown> = {}): Event {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key, isComposing: false, keyCode: 0, metaKey: false, ctrlKey: false, altKey: false, ...extra });
  field.dispatchEvent(event);
  return event;
}

const tagUI = { t: (source: string) => source, number: (value: number) => String(value) } as unknown as SidebarUI;

test('tag completion stays closed while an input method composes and inserts the chosen nested tag', async () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const tree = buildTagTree([['#工作/会议'], ['#工作/会议'], ['#工作/周报'], ['#reading']], []);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  const list = () => parent.children.find((child) => child.className === 'tangrow-tag-suggest');
  const type = (value: string) => {
    field.value = value;
    field.selectionStart = value.length;
    field.dispatchEvent(Object.assign(new Event('input'), { isComposing: false }));
  };

  field.dispatchEvent(new Event('compositionstart'));
  field.value = 'Note #工';
  field.selectionStart = field.value.length;
  field.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
  assert.equal(list(), undefined, 'no list while composing');
  const confirm = keydown(field, 'Enter', { isComposing: true, keyCode: 229 });
  assert.equal(confirm.defaultPrevented, false, 'Enter that confirms a composition is left to the input method');
  field.dispatchEvent(new Event('compositionend'));
  await Promise.resolve();
  assert.ok(list(), 'the list opens once the composition ends');

  type('Note #工作/');
  const options = list()!.children.filter((child) => child.className === 'tangrow-tag-suggest-item');
  assert.deepEqual(options.map((option) => option.children[0]?.textContent), ['#工作/会议', '#工作/周报']);
  assert.equal(keydown(field, 'Enter', { metaKey: true }).defaultPrevented, false, 'Mod+Enter still saves');
  keydown(field, 'ArrowDown');
  const inputs: string[] = [];
  field.addEventListener('input', () => inputs.push(field.value));
  assert.equal(keydown(field, 'Enter').defaultPrevented, true);
  assert.equal(field.value, 'Note #工作/周报 ');
  assert.equal(field.selectionStart, field.value.length);
  assert.deepEqual(inputs, ['Note #工作/周报 ']);
  assert.equal(list(), undefined);

  // With the caret inside an existing tag, a pick replaces the whole tag rather than leaving its tail behind.
  field.value = 'Note #工作/周报 done';
  field.selectionStart = 9;
  field.dispatchEvent(Object.assign(new Event('input'), { isComposing: false }));
  assert.ok(list());
  keydown(field, 'Enter');
  assert.equal(field.value, 'Note #工作/会议 done');

  // Picking a parent tag before an existing space leaves the caret right after it, where its children match.
  // The pick's own input event must not reopen the list, or the next Enter would add a child tag.
  field.value = 'Note #工 done';
  field.selectionStart = 7;
  field.dispatchEvent(Object.assign(new Event('input'), { isComposing: false }));
  keydown(field, 'Enter');
  assert.equal(field.value, 'Note #工作 done');
  assert.equal(list(), undefined, 'a pick does not reopen the list');

  // Moving the caret away closes the list, and a stale list never swallows Enter at the new caret.
  type('Note #read');
  assert.ok(list());
  field.selectionStart = 0;
  field.dispatchEvent(Object.assign(new Event('keyup'), { key: 'Home' }));
  assert.equal(list(), undefined);
  type('Note #read');
  field.selectionStart = 2;
  assert.equal(keydown(field, 'Enter').defaultPrevented, false);
  assert.equal(field.value, 'Note #read');
  assert.equal(list(), undefined);

  type('Note #read');
  assert.ok(list());
  assert.equal(keydown(field, 'Escape').defaultPrevented, true);
  assert.equal(list(), undefined);
  suggest.dispose();
  type('Note #read');
  assert.equal(list(), undefined, 'a disposed suggester no longer listens');
});

test('inline suggestions follow the caret in their own window across wrapping, scrolling and resizing', () => {
  const parent = Object.assign(new FakeElement(), { clientWidth: 260 });
  const pane = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ top: 50, bottom: 500 }) });
  let screenTop = 100;
  const field = Object.assign(new FakeField(), {
    parentElement: parent, closest: () => pane, getBoundingClientRect: () => ({ top: screenTop }),
    clientWidth: 250, clientHeight: 120, clientLeft: 1, clientTop: 1, offsetLeft: 2, offsetTop: 3,
    scrollLeft: 0, scrollTop: 0
  });
  const caret = { left: 72, top: 42, height: 16 };
  let resize: (() => void) | undefined;
  let mirrors = 0;
  let measured = 0;
  Object.assign(field.ownerDocument, {
    defaultView: {
      innerHeight: 800,
      getComputedStyle: () => ({ padding: '13px 44px 13px 13px', lineHeight: '22px' }),
      addEventListener(type: string, listener: () => void) { if (type === 'resize') resize = listener; },
      removeEventListener(type: string, listener: () => void) { if (type === 'resize' && resize === listener) resize = undefined; }
    },
    body: { appendChild(mirror: FakeElement) {
      assert.equal(mirror.style.width, `${field.clientWidth}px`);
      assert.equal(mirror.style.padding, '13px 44px 13px 13px');
      mirrors++;
    } },
    createElement: () => Object.assign(new FakeElement(), { appendChild: (text: string) => text, remove: () => mirrors-- }),
    createTextNode: (value: string) => value,
    createRange: () => ({
      setStart(text: string, offset: number) {
        assert.equal(text, field.value, 'the tag suffix contributes to wrapping');
        assert.equal(offset, field.selectionStart);
      },
      collapse() {},
      getBoundingClientRect() { measured++; return { ...caret }; }
    })
  });
  const tree = buildTagTree([['#生活/照片'], ['#生活/相册']]);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  field.value = '第一行\n周末 #生活/旧标签';
  field.selectionStart = field.value.indexOf('旧');
  field.dispatchEvent(new Event('input'));
  let list = parent.children[0]!;
  assert.equal(list.style.left, '75px');
  assert.equal(list.style.top, '66px');
  assert.equal(mirrors, 0);
  field.scrollLeft = 5;
  field.scrollTop = 22;
  field.dispatchEvent(new Event('scroll'));
  assert.equal(list.style.left, '70px');
  assert.equal(list.style.top, '44px');
  assert.equal(measured, 1, 'scrolling reuses the measured text');

  screenTop = 420;
  pane.dispatchEvent(new Event('scroll'));
  assert.equal(list.style.top, '-80px', 'flip above when the pane ends before the window');
  parent.clientWidth = field.clientWidth = 180;
  caret.left = 155;
  caret.top += 22;
  field.dispatchEvent(new Event('click'));
  assert.equal(list.style.left, '36px', 'fit inside a narrow composer');
  assert.equal(list.style.top, '-58px');
  // A window resize, including one that arrives just after the list opened (#133), keeps it open at the new caret.
  const before = measured;
  parent.clientWidth = field.clientWidth = 250;
  caret.left = 72;
  resize!();
  assert.equal(suggest.open, true);
  assert.equal(measured, before + 1, 'a resize measures the caret again');
  assert.equal(list.style.left, '70px');
  // So does a leaf resize from Obsidian, which sends no window event.
  caret.left = 100;
  suggest.reposition();
  assert.equal(measured, before + 2);
  assert.equal(list.style.left, '98px');
  assert.equal(parent.children[0], list, 'the same list stays open');

  // An input event may reach the plugin before the browser scrolls a long paste into view.
  screenTop = 100;
  caret.top = 300;
  field.dispatchEvent(new Event('input'));
  assert.equal(suggest.open, false);
  field.scrollTop = 210;
  field.dispatchEvent(new Event('scroll'));
  assert.equal(suggest.open, true);
  assert.equal(list.style.top, '114px');
  field.scrollTop = 0;
  field.dispatchEvent(new Event('scroll'));
  assert.equal(list.hidden, true);
  assert.equal(keydown(field, 'Enter').defaultPrevented, false);
  assert.equal(resize, undefined);
  assert.equal(mirrors, 0);
  suggest.dispose();
});

test('a new composition closes suggestions and disposal cancels a queued post-composition refresh', async () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const tree = buildTagTree([['#生活/照片']]);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  field.value = '#';
  field.dispatchEvent(new Event('input'));
  assert.equal(suggest.open, true);
  assert.equal(keydown(field, 'Enter', { keyCode: 229 }).defaultPrevented, false);
  assert.equal(keydown(field, 'Enter', { isComposing: true }).defaultPrevented, false);
  field.dispatchEvent(new Event('compositionstart'));
  assert.equal(suggest.open, false);
  field.value = '#生活/';
  field.dispatchEvent(new Event('compositionend'));
  suggest.dispose();
  await Promise.resolve();
  assert.equal(parent.children.length, 0);
});

test('the single-line task tag picker keeps whole-value completion and mouse selection', () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const picked: string[] = [];
  const tree = buildTagTree([['#生活/照片']]);
  const suggest = new TagSuggest(field as unknown as HTMLInputElement, () => tree, tagUI, 'value', (tag) => picked.push(tag));
  field.value = '生活/';
  field.dispatchEvent(new Event('input'));
  const list = parent.children[0]!;
  assert.deepEqual(list.style, {});
  const click = new Event('mousedown', { cancelable: true });
  list.children[0]!.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.deepEqual(picked, ['生活/照片']);
  assert.equal(suggest.open, false);
  suggest.dispose();
});

test('Enter keeps a tag typed in full even when a longer tag shares its prefix; moving to an option still picks it (#346)', () => {
  const tree = buildTagTree([['#生活/照片', '#生活/照片整理'], ['#生活/照片整理']]);
  {
    const parent = new FakeElement();
    const field = new FakeField();
    field.parentElement = parent;
    const picked: string[] = [];
    const suggest = new TagSuggest(field as unknown as HTMLInputElement, () => tree, tagUI, 'value', (tag) => picked.push(tag));
    for (const typed of ['#生活/照片', '生活/照片']) {
      field.value = typed;
      field.dispatchEvent(new Event('input'));
      const options = parent.children[0]!.children.filter((child) => child.className === 'tangrow-tag-suggest-item');
      assert.deepEqual(options.map((option) => option.children[0]?.textContent), ['#生活/照片整理'], 'the longer tag is still offered');
      assert.ok(options.every((option) => option.attributes.get('aria-selected') === 'false'), 'but not chosen for the user');
      assert.equal(keydown(field, 'Enter').defaultPrevented, true);
      assert.equal(field.value, '生活/照片');
    }
    assert.deepEqual(picked, ['生活/照片', '生活/照片']);
    field.value = '生活/照片';
    field.dispatchEvent(new Event('input'));
    keydown(field, 'ArrowDown');
    keydown(field, 'Enter');
    assert.deepEqual(picked.at(-1), '生活/照片整理', 'choosing the longer tag with the keyboard still works');
    field.value = '生活/照';
    field.dispatchEvent(new Event('input'));
    keydown(field, 'Enter');
    assert.equal(picked.at(-1), '生活/照片整理', 'a short prefix still completes to the top option, the most used');
    suggest.dispose();
  }
  {
    const parent = new FakeElement();
    const field = new FakeField();
    field.parentElement = parent;
    const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
    field.value = '核对照片归档 #生活/照片';
    field.selectionStart = field.value.length;
    field.dispatchEvent(Object.assign(new Event('input'), { isComposing: false }));
    keydown(field, 'Enter');
    assert.equal(field.value, '核对照片归档 #生活/照片 ');
    field.value = '#生活/照片整理 done';
    field.selectionStart = '#生活/照片'.length;
    field.dispatchEvent(Object.assign(new Event('input'), { isComposing: false }));
    keydown(field, 'Enter');
    assert.equal(field.value, '#生活/照片整理 done', 'a caret inside a longer tag does not cut it to the prefix');
    suggest.dispose();
  }
});

for (const order of ['blur-end', 'end-blur', 'end-microtask-blur'] as const) {
  test(`a field that lost focus does not reopen completions when a composition ends (${order}, #130)`, async () => {
    const field = new FakeField();
    field.parentElement = new FakeElement();
    const tree = buildTagTree([['#life/travel']], []);
    const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
    try {
      field.value = '#life/';
      field.selectionStart = field.value.length;
      field.dispatchEvent(new Event('compositionstart'));
      field.value += 't';
      field.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
      assert.equal(suggest.open, false);
      const blur = () => { field.ownerDocument.activeElement = null; field.dispatchEvent(new Event('blur')); };
      if (order === 'blur-end') blur();
      field.dispatchEvent(new Event('compositionend'));
      if (order === 'end-microtask-blur') {
        await Promise.resolve();
        assert.equal(suggest.open, true, 'a focused field still opens once the composition ends');
      }
      if (order !== 'blur-end') blur();
      await Promise.resolve();
      assert.equal(suggest.open, false);
      // Hosts that write the confirmed text after compositionend send an ordinary input event too.
      field.dispatchEvent(new Event('input'));
      assert.equal(suggest.open, false);
    } finally { suggest.dispose(); }
  });
}

test('a window that lost focus keeps completions closed although the field stays its active element (#135)', async () => {
  const field = new FakeField();
  field.parentElement = new FakeElement();
  const tree = buildTagTree([['#life/photos']], []);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  try {
    field.value = 'Weekend #life/';
    field.selectionStart = field.value.length;
    field.dispatchEvent(new Event('compositionstart'));
    field.value += 'p';
    field.selectionStart = field.value.length;
    field.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
    // Switching windows blurs the field but leaves it as the document's activeElement.
    field.ownerDocument.hasFocus = () => false;
    field.dispatchEvent(new Event('blur'));
    field.dispatchEvent(new Event('compositionend'));
    await Promise.resolve();
    assert.equal(suggest.open, false);
    field.dispatchEvent(new Event('input'));
    assert.equal(suggest.open, false);
    field.ownerDocument.hasFocus = () => true;
    field.dispatchEvent(new Event('input'));
    assert.equal(suggest.open, true, 'typing reopens the list once the window has focus again');
  } finally { suggest.dispose(); }
});

test('selected text leaves no tag to complete, for the mouse as for Enter (#134)', () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const tree = buildTagTree([['#life/photos'], ['#life/photos-sorting']], []);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  const text = 'Weekend #life/ph';
  const open = () => {
    field.value = text;
    field.selectionStart = text.length;
    field.selectionEnd = null;
    field.dispatchEvent(new Event('input'));
    assert.equal(suggest.open, true);
    return parent.children[0]!.children.find((child) => child.className === 'tangrow-tag-suggest-item')!;
  };
  const selectAll = () => { field.selectionStart = 0; field.selectionEnd = text.length; };
  try {
    open();
    selectAll();
    field.dispatchEvent(new Event('select'));
    assert.equal(suggest.open, false, 'selecting text closes the list');

    // Without a select event, a click on an old option and Enter agree: neither writes the tag.
    const option = open();
    selectAll();
    option.dispatchEvent(new Event('mousedown', { cancelable: true }));
    assert.equal(field.value, text);
    assert.equal(suggest.open, false);
    open();
    selectAll();
    assert.equal(keydown(field, 'Enter').defaultPrevented, false, 'Enter keeps its ordinary meaning');
    assert.equal(field.value, text);
    assert.equal(suggest.open, false);

    // A click that leaves text selected does not open a list either.
    field.dispatchEvent(new Event('click'));
    assert.equal(suggest.open, false);
  } finally { suggest.dispose(); }
});

test('an option from a list that was redrawn or replaced does nothing (#136)', () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const tree = buildTagTree([['#life/travel'], ['#life/tea'], ['#work/ideas']], []);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  const type = (value: string) => {
    field.value = value;
    field.selectionStart = value.length;
    field.dispatchEvent(new Event('input'));
  };
  const options = () => parent.children[0]!.children.filter((child) => child.className === 'tangrow-tag-suggest-item');
  try {
    type('Weekend #life/');
    const redrawn = options()[0]!;
    keydown(field, 'ArrowDown');
    redrawn.dispatchEvent(new Event('mousedown', { cancelable: true }));
    assert.equal(field.value, 'Weekend #life/');
    assert.equal(suggest.open, true, 'an option the list no longer holds leaves the list open');

    const old = options()[0]!;
    keydown(field, 'Escape');
    type('Weekday #work/');
    assert.equal(options()[0]!.children[0]!.textContent, '#work/ideas');
    old.dispatchEvent(new Event('mousedown', { cancelable: true }));
    assert.equal(field.value, 'Weekday #work/');
    assert.equal(suggest.open, true, 'the current list stays open');
    options()[0]!.dispatchEvent(new Event('mousedown', { cancelable: true }));
    assert.equal(field.value, 'Weekday #work/ideas ');
  } finally { suggest.dispose(); }
});

test('an option built for text the owner has since replaced does not write into the new text (#131)', () => {
  const parent = new FakeElement();
  const field = new FakeField();
  field.parentElement = parent;
  const tree = buildTagTree([['#life/photos']], []);
  const suggest = new TagSuggest(field as unknown as HTMLTextAreaElement, () => tree, tagUI);
  try {
    field.value = 'Weekend #life/';
    field.selectionStart = field.value.length;
    field.dispatchEvent(new Event('input'));
    const option = parent.children[0]!.children.find((child) => child.className === 'tangrow-tag-suggest-item')!;
    // A save clears the field by assigning its value, which sends no input event.
    field.value = '';
    field.selectionStart = 0;
    const inputs: string[] = [];
    field.addEventListener('input', () => inputs.push(field.value));
    option.dispatchEvent(new Event('mousedown', { cancelable: true }));
    assert.equal(field.value, '');
    assert.deepEqual(inputs, []);
    assert.equal(suggest.open, false);
  } finally { suggest.dispose(); }
});
