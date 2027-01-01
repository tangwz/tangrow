import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { TangrowTasks as TasksClass } from '../src/task-view';
import { parseTaskDisplay } from '../src/task-display';
import type { TaskEdit, TaskLineRef } from '../src/task-edit';
import { editRecurringTaskLine, type GeneratedTask } from '../src/task-recurrence';
import type { TaskItem } from '../src/task-lists';
import { ViewElement } from './fixtures/bot-view';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { contents: "export { TangrowTasks } from './src/task-view'; export * from './tests/obsidian-mock';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  plugins: [{ name: 'mock-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: path.join(repository, 'tests/obsidian-mock.ts') }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const { TangrowTasks, notices } = moduleObject.exports as { TangrowTasks: typeof TasksClass; notices: string[] };

const NOTE = 'Tasks.md';

interface Internals {
  mounted: boolean;
  render(): void;
  renderDetail(parent: HTMLElement, item: TaskItem, done: boolean, today: Date): void;
  items(data: unknown): TaskItem[];
  write(shown: TaskItem, edit: TaskEdit): Promise<void>;
}

/** A task view over one note; rendering only reads the rows, as the real render does before drawing them. */
function setup(initial: string) {
  let content = initial;
  let gate: Promise<void> = Promise.resolve();
  const generated = new Map<string, GeneratedTask>();
  const host = {
    settings: { language: 'en' as const, laterTag: '以后', showComingSoon: true },
    access: { canUse: () => true },
    requireAccess: () => true,
    loadTaskViewState: () => ({ list: 'today', collapsed: [] }),
    taskViewData: () => ({
      items: content.split('\n').flatMap((line, index): TaskItem[] => {
        const match = /^- \[(.)\] (.*)$/u.exec(line);
        return match ? [{ key: `${NOTE}\u0000${index}`, path: NOTE, line: index, noteName: 'Tasks', modified: 0, status: match[1]!, label: match[2]!,
          pending: false, display: parseTaskDisplay(match[2]!), projects: [], areas: [], inSortScope: true }] : [];
      }),
      areas: [], projects: [], pending: 0
    }),
    editTask: async (_path: string, ref: TaskLineRef, edit: TaskEdit) => {
      await gate;
      const result = editRecurringTaskLine(content, ref, edit, new Date(2026, 11, 10), generated.has(ref.label) ? [generated.get(ref.label)!] : []);
      if (result.generated) generated.set(result.label, result.generated);
      content = result.content;
      return result;
    }
  };
  const view = new TangrowTasks({} as never, host as never) as unknown as Internals;
  let rows: TaskItem[] = [];
  view.mounted = true;
  view.render = () => { rows = view.items(host.taskViewData()); };
  view.render();
  return {
    view,
    row: (label: string) => rows.find((row) => row.label === label)!,
    content: () => content,
    setContent: (next: string) => { content = next; },
    hold: () => { let release!: () => void; gate = new Promise((resolve) => { release = resolve; }); return () => { gate = Promise.resolve(); release(); }; }
  };
}

function detailDates() {
  const label = 'A ⏳ 2026-12-10';
  const { view, row } = setup(`- [ ] ${label}`);
  const writes: TaskEdit[] = [];
  view.write = async (_item, edit) => { writes.push(edit); };
  class DateInput extends EventTarget {
    ownerDocument = { defaultView: globalThis };
    validity = { badInput: false };
    private date = '';
    get value() { return this.date; }
    // In Chromium even assigning '' again discards the partially filled segments.
    set value(value: string) { this.date = value; this.validity.badInput = false; }
    partial() { this.value = ''; this.validity.badInput = true; }
  }
  const dates: DateInput[] = [];
  const parent = {
    dataset: {},
    createDiv() { return this; },
    createSpan() {},
    createEl(tag: string, options: { type?: string }) {
      if (options.type !== 'date') return new ViewElement(tag);
      const input = new DateInput();
      dates.push(input);
      return input;
    }
  };
  view.renderDetail(parent as unknown as HTMLElement, row(label), false, new Date());
  return { plan: dates[0]!, due: dates[1]!, writes };
}

test('blur restores a deleted date segment without writing, even on a second blur', () => {
  const { plan, writes } = detailDates();
  plan.partial();
  plan.dispatchEvent(new Event('blur'));
  assert.equal(plan.value, '2026-12-10');
  plan.dispatchEvent(new Event('blur'));
  assert.deepEqual(writes, []);
});

test('blurring an out-of-range date restores the latest date committed in the same field', () => {
  const { plan, writes } = detailDates();
  plan.value = '2027-01-02';
  plan.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.deepEqual(writes, [{ kind: 'date', marker: '⏳', date: '2027-01-02' }]);
  plan.value = '3020-01-01';
  plan.dispatchEvent(new Event('blur'));
  assert.equal(plan.value, '2027-01-02');
  assert.equal(writes.length, 1);
});

test('blurring a partial date in a previously empty field discards the remaining segments', () => {
  const { due, writes } = detailDates();
  due.partial();
  due.dispatchEvent(new Event('blur'));
  assert.equal(due.value, '');
  assert.equal(due.validity.badInput, false);
  assert.deepEqual(writes, []);
});

test('the timer and Enter leave partial dates editable', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { plan, writes } = detailDates();
  plan.partial();
  plan.dispatchEvent(new Event('change'));
  t.mock.timers.tick(800);
  assert.equal(plan.validity.badInput, true);
  plan.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.equal(plan.validity.badInput, true);
  assert.deepEqual(writes, []);
});

test('a complete date entered after restoration writes once at 800 ms', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { plan, writes } = detailDates();
  plan.partial();
  plan.dispatchEvent(new Event('blur'));
  assert.equal(plan.value, '2026-12-10');
  assert.deepEqual(writes, []);
  plan.value = '2027-01-02';
  plan.dispatchEvent(new Event('change'));
  t.mock.timers.tick(799);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(writes, [{ kind: 'date', marker: '⏳', date: '2027-01-02' }]);
  plan.dispatchEvent(new Event('blur'));
  assert.equal(writes.length, 1);
});

test('blur still commits a complete date and an explicitly cleared picker', () => {
  const { plan, writes } = detailDates();
  plan.value = '2027-01-02';
  plan.dispatchEvent(new Event('blur'));
  plan.value = '';
  plan.dispatchEvent(new Event('blur'));
  assert.deepEqual(writes, [
    { kind: 'date', marker: '⏳', date: '2027-01-02' },
    { kind: 'date', marker: '⏳', date: null }
  ]);
});

test('an edit queued behind a refused one never lands on another task moved to the same line', async () => {
  notices.length = 0;
  const { view, row, content, setContent, hold } = setup('- [ ] C\n- [ ] A\n- [ ] B');
  const shown = row('A');
  const release = hold();
  const first = view.write(shown, { kind: 'tag', tag: '以后', present: true });
  const second = view.write(shown, { kind: 'status', done: true });
  await new Promise((resolve) => setImmediate(resolve));
  // While the first write waits, the line above is deleted in the note: B now sits at A's old line, and is read there.
  setContent('- [ ] A\n- [ ] B');
  view.render();
  release();
  await Promise.all([first, second]);
  assert.equal(content(), '- [ ] A\n- [ ] B', 'neither A nor B is changed');
  assert.equal(notices.length, 2, 'both edits are refused as changed');
});

test('consecutive edits from an older row each pass, and a row read after an outside undo is taken as it is', async () => {
  notices.length = 0;
  const { view, row, content, setContent, hold } = setup('- [ ] A');
  const stale = row('A');
  const release = hold();
  const first = view.write(stale, { kind: 'tag', tag: 'x', present: true });
  // Rows drawn again while the write waits still hold the task before it.
  view.render();
  const redrawn = row('A');
  assert.notEqual(redrawn, stale);
  const second = view.write(stale, { kind: 'date', marker: '⏳', date: '2026-12-10' });
  const third = view.write(redrawn, { kind: 'status', done: true });
  release();
  await Promise.all([first, second, third]);
  assert.equal(content(), '- [x] A #x ⏳ 2026-12-10');
  assert.deepEqual(notices, []);
  // The note is put back by hand; the row read now is the task as it is, and an edit from it applies.
  setContent('- [ ] A');
  view.render();
  await view.write(row('A'), { kind: 'tag', tag: 'y', present: true });
  assert.equal(content(), '- [ ] A #y');
  assert.deepEqual(notices, []);
});

test('completing a repeating task keeps the rows below it, and edits from rows drawn earlier, on their own tasks', async () => {
  notices.length = 0;
  const initial = '- [ ] Top\n- [ ] R 🔁 every week 📅 2026-12-10\n- [ ] B\n- [ ] C';
  const { view, row, content } = setup(initial);
  const [drawn, below, last] = [row('R 🔁 every week 📅 2026-12-10'), row('B'), row('C')];
  await view.write(below, { kind: 'tag', tag: 'x', present: true });
  await view.write(drawn, { kind: 'status', done: true });
  assert.equal(content(), '- [ ] Top\n- [ ] R 🔁 every week 📅 2026-12-17\n- [x] R 🔁 every week 📅 2026-12-10\n- [ ] B #x\n- [ ] C');
  await view.write(below, { kind: 'tag', tag: 'y', present: true });
  await view.write(last, { kind: 'status', done: true });
  assert.match(content(), /- \[ \] B #x #y\n- \[x\] C$/);
  // The row drawn before completion still stands for the completed task, not for the occurrence now on its old line.
  await view.write(drawn, { kind: 'status', done: false });
  assert.equal(content(), '- [ ] Top\n- [ ] R 🔁 every week 📅 2026-12-10\n- [ ] B #x #y\n- [x] C');
  await view.write(below, { kind: 'tag', tag: 'y', present: false });
  assert.match(content(), /- \[ \] B #x\n/);
  assert.deepEqual(notices, []);
});

test('two quick presses on a repeating task complete and restore it', async () => {
  notices.length = 0;
  const initial = '- [ ] R 🔁 every day 📅 2026-12-10\n- [ ] B';
  const { view, row, content, hold } = setup(initial);
  const shown = row('R 🔁 every day 📅 2026-12-10');
  const release = hold();
  const writes = [view.write(shown, { kind: 'status', done: true }), view.write(shown, { kind: 'status', done: false })];
  release();
  await Promise.all(writes);
  assert.equal(content(), initial);
  assert.deepEqual(notices, []);
});

test('undo is refused in the view after the next occurrence was changed there', async () => {
  notices.length = 0;
  const { view, row, content } = setup('- [ ] R 🔁 every day 📅 2026-12-10');
  const shown = row('R 🔁 every day 📅 2026-12-10');
  await view.write(shown, { kind: 'status', done: true });
  await view.write(row('R 🔁 every day 📅 2026-12-11'), { kind: 'tag', tag: 'x', present: true });
  const before = content();
  await view.write(shown, { kind: 'status', done: false });
  assert.equal(content(), before);
  assert.match(notices.join(), /next occurrence has changed/);
});
