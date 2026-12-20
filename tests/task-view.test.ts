import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { TangrowTasks as TasksClass } from '../src/task-view';
import { parseTaskDisplay } from '../src/task-display';
import { editTaskLine, type TaskEdit, type TaskLineRef } from '../src/task-edit';
import type { TaskItem } from '../src/task-lists';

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
  items(data: unknown): TaskItem[];
  write(shown: TaskItem, edit: TaskEdit): Promise<void>;
}

/** A task view over one note; rendering only reads the rows, as the real render does before drawing them. */
function setup(initial: string) {
  let content = initial;
  let gate: Promise<void> = Promise.resolve();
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
      const result = editTaskLine(content, ref, edit);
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
