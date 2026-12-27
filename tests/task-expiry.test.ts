import assert from 'node:assert/strict';
import test from 'node:test';
import { taskHost } from './fixtures/task-host';
import { TaskCards } from '../src/bot/view/task-cards';
import { registerLabels, translator } from '../src/bot/view/labels';
import type { TaskOperations, ViewHost } from '../src/bot/host';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import { ViewElement } from './fixtures/bot-view';

const task = { target: 'Plan.md', before: '- [ ] One', line: 0, action: { kind: 'complete' } as const };

async function failed() {
  const f = taskHost({ [task.target]: task.before });
  f.state.offline = true;
  const { changeSetId } = await f.apply([task]);
  const entry = f.engine.changeSets()[0]!;
  assert.equal(f.engine.retryable(entry), true);
  assert.equal(f.engine.undoable(entry), false);
  f.state.offline = false;
  return { f, changeSetId, entry };
}

test('a failed group expires after seven days even without any successful writes', async () => {
  const { f, changeSetId, entry } = await failed();
  f.state.now += UNDO_WINDOW_MS;
  assert.equal(f.engine.retryable(entry), true);
  f.state.now++;
  assert.equal(f.engine.retryable(entry), false);
  await assert.rejects(f.engine.retry(changeSetId), /expired/);
  assert.deepEqual(f.writes, []);
  assert.equal(f.files.get(task.target), task.before);
});

test('a retry that expires while queued or saving its write intent cannot edit a note', async () => {
  for (const queued of [true, false]) {
    const { f, entry, changeSetId } = await failed();
    f.state.now += UNDO_WINDOW_MS;
    if (!queued) f.state.interrupt = record => {
      if (Object.values(record.items).some(item => item.status === 'writing')) f.state.now++;
      return false;
    };
    const pending = f.engine.retry(changeSetId);
    if (queued) f.state.now++;
    await assert.rejects(pending, /expired/);
    assert.deepEqual(f.writes, []);
    assert.equal(f.engine.retryable(entry), false);
  }
});

test('a retry within the window has an undo record and a stale card cannot repeat it', async () => {
  const { f, entry, changeSetId } = await failed();
  await f.engine.retry(changeSetId);
  assert.equal(f.engine.retryable(entry), false);
  assert.equal(f.engine.undoable(entry), true);
  await f.engine.undo(changeSetId);
  assert.equal(f.files.get(task.target), task.before);
});

function timerWindow() {
  const calls = new Map<number, { callback: () => void; delay: number }>();
  let token = 0;
  return {
    calls, setTimeout(callback: () => void, delay: number) { calls.set(++token, { callback, delay }); return token; },
    clearTimeout(id: number) { calls.delete(id); }
  };
}

function cards(receipts: TaskOperations['receipts']) {
  registerLabels();
  const win = timerWindow();
  let migrated: ((win: ReturnType<typeof timerWindow>) => void) | undefined;
  const root = Object.assign(new ViewElement(), {
    ownerDocument: { defaultView: win },
    onWindowMigrated(listener: (win: ReturnType<typeof timerWindow>) => void) {
      migrated = listener;
      return () => { migrated = undefined; };
    }
  });
  const ops = { today: () => '2026-12-27', revision: () => 1, receipts, pending: () => [] } as unknown as TaskOperations;
  const instance = new TaskCards(root as unknown as HTMLElement, ops, { language: () => 'zh-CN' } as ViewHost, translator(() => 'zh-CN'));
  return { root, instance, win, migrate: (next: typeof win) => { root.ownerDocument.defaultView = next; migrated?.(next); } };
}

test('an all-failed card refreshes once at expiry, clears its own window and explains why retry is gone', async t => {
  const { f, entry } = await failed();
  f.state.now += UNDO_WINDOW_MS - 1000;
  t.mock.method(Date, 'now', () => f.state.now);
  const view = cards(() => [{ record: entry.record, undoable: false, retryable: f.engine.retryable(entry) }]);
  assert.match(view.root.text, /重试失败/);
  assert.equal(view.win.calls.size, 1);
  const second = timerWindow();
  view.migrate(second);
  assert.equal(view.win.calls.size, 0);
  assert.equal(second.calls.size, 1);
  const timer = [...second.calls.values()][0]!;
  assert.equal(timer.delay, 1001);
  f.state.now += timer.delay;
  timer.callback();
  assert.match(view.root.text, /重试期限已过/);
  assert.doesNotMatch(view.root.text, /重试失败/);
  assert.equal(second.calls.size, 0);
  view.instance.destroy();
});

test('destroy clears the timer where it was created and interrupted undo never schedules a past deadline', async t => {
  const { f, entry } = await failed();
  t.mock.method(Date, 'now', () => f.state.now);
  const view = cards(() => [{ record: entry.record, undoable: false, retryable: true }]);
  view.root.ownerDocument.defaultView = timerWindow();
  view.instance.destroy();
  assert.equal(view.win.calls.size, 0);
  await f.engine.retry(entry.record.id);
  f.state.interrupt = record => Object.values(record.items).some(item => item.undo === 'done');
  await assert.rejects(f.engine.undo(entry.record.id), /interrupted/);
  f.state.now += UNDO_WINDOW_MS + 1;
  const current = f.engine.changeSets()[0]!;
  assert.equal(current.record.state, 'undoing');
  assert.equal(f.engine.undoable(current), true);
  const undo = cards(() => [{ record: current.record, undoable: true, retryable: false }]);
  assert.equal(undo.win.calls.size, 0);
  assert.match(undo.root.text, /撤销/);
  f.state.interrupt = () => false;
  await f.engine.undo(current.record.id);
  assert.equal(f.files.get(task.target), task.before);
});
