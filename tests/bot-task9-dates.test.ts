import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, TaskCards } from '../src/bot/host';
import { followCard } from '../src/bot/view/follow-up';
import { translator } from '../src/bot/view/labels';
import { renderTaskCards } from '../src/bot/view/tasks';
import { EngineRuntime } from '../src/engine/runtime';
import { taskSubmissions } from '../src/engine/task-dialog';
import { taskReview, type TaskCard } from '../src/engine/task-review';
import type { EngineHost } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const path = 'Work/Review.md';
const original = '# Review\r\n- [ ] Read draft #work  ⏳ 2026-12-28 📅 2026-12-28 ^review  \r\nKeep me\r\n';
const t = translator(() => 'en');

function fixture(now: Date, request: NonNullable<BotHost['request']>) {
  let text = original;
  const writes: string[] = [];
  const engineHost: EngineHost & ValidationHost = {
    allowTaskEdit: file => file === path, read: async file => file === path ? text : null,
    replace: async (file, before, after) => {
      if (file !== path || before !== text) return false;
      writes.push(after);
      text = after;
      return true;
    },
    split: body => ({ body, fields: null }), serialize: (_, body) => body,
    saveRecord: async record => engine.saveRecord(record),
    create: async () => assert.fail(), trash: async () => assert.fail(), processFrontMatter: async () => assert.fail(),
    resolveLink: () => null, exists: file => file === path
  };
  const engine = new EngineRuntime({ host: engineHost, canUse: () => true, persist: async () => {}, now: () => now.getTime(),
    id: () => crypto.randomUUID(), device: () => 'local', notify() {}, locale: () => 'en' });
  const tasks: TaskCards = {
    ...taskReview(engine, engineHost, file => file === path),
    ...taskSubmissions(engine, class {} as unknown as typeof import('obsidian').Notice, async () => {}, k => k, () => undefined),
    manualRows: () => [], review: async () => assert.fail()
  };
  const db = new IDBFactory();
  const store = new Map<string, unknown>();
  const raw = () => text.split('\r\n')[1]!;
  const item = () => ({ path, line: 1, text: raw().slice('- [ ] '.length), done: false });
  const host: BotHost = {
    today: () => dayKey(now.getTime()), vaultId: () => 'task9', databases: () => db,
    loadLocal: k => structuredClone(store.get(k)), saveLocal: (k, v) => store.set(k, structuredClone(v)),
    automatic: { now: () => now, quiet: () => false, desktop: () => true, watch: () => () => {} },
    connections: () => [{ id: 'custom', model: 'fake', recipient: 'local', label: 'local', isDefault: true }],
    note: () => ({ exclusions: {} }), read: async () => assert.fail(), request,
    index: () => ({ ready: true, tasks: [item()], notes: [{ path, modified: 1 }], projects: [], original: raw,
      laterTag: 'later', exclusions: {} }),
    taskItems: () => [{ ...item(), key: 'row', label: item().text, display: parseTaskDisplay(item().text), status: ' ',
      pending: false, noteName: 'Review', modified: 1, projects: [], areas: [], inSortScope: false }]
  };
  const bot = createBot(host)!;
  Object.assign(host, app({ tasks } as BotHost['ui']));
  return { bot, tasks, writes, row: () => bot.followUps.find(host.taskItems!()[0]!)! };
}

function button(root: ViewElement, label: string) {
  const control = root.all().find(el => el.tag === 'button' && el.text === label);
  assert.ok(control && !control.disabled, label);
  return control;
}

test('76 · Wednesday plan, deadline and reminder on the same Monday task have independent previews, receipts and undo', async ctx => {
  const now = new Date(2026, 11, 28, 10);
  ctx.mock.method(Date, 'now', () => now.getTime());
  const request = ctx.mock.fn(async () => assert.fail('local only'));
  const { bot, tasks, writes, row } = fixture(now, request);
  ctx.after(() => bot.stop());
  bot.start();
  assert.ok(await bot.confirm(await bot.review(), { connection: 'custom', folders: [], memory: false, log: false }, false, true));
  const follow = bot.followUps;
  await ctx.waitFor(() => assert.ok(follow.visible));
  const id = row().id;

  function choose() {
    const root = new ViewElement();
    followCard(root as unknown as HTMLElement, follow, row(), t, true);
    const date = root.all().find(el => el.tag === 'input')!;
    date.value = '2026-12-30';
    date.dispatchEvent(new Event('input'));
    return root;
  }
  async function card(state: TaskCard['state']) {
    const entry = await ctx.waitFor(() => {
      const latest = tasks.list().at(-1);
      assert.ok(latest);
      assert.equal(latest.state, state);
      return latest;
    });
    const root = new ViewElement();
    renderTaskCards(root as unknown as HTMLElement, t, tasks, [entry]);
    return root;
  }
  async function rescan() {
    follow.invalidate();
    await follow.poll();
    assert.equal(row().id, id);
  }

  for (const [action, marker, dates] of [
    ['Plan for 2026-12-30', '⏳', '⏳ 2026-12-30 · 📅 2026-12-28 Unchanged · The plan is after the deadline. This will still be overdue. (2026-12-29)'],
    ['Change deadline to 2026-12-30', '📅', '⏳ 2026-12-28 Unchanged · 📅 2026-12-30']
  ] as const) {
    const start = writes.length;
    const before = row().moves;
    const menu = choose();
    assert.ok(menu.text.includes(marker === '⏳'
      ? 'Deadline stays 2026-12-28. · Later than the deadline. It will still be overdue.'
      : 'Plan stays 2026-12-28.'));
    button(menu, action).click();
    const review = await card('pending');
    assert.ok(review.text.includes(dates), review.text);
    assert.equal(writes.length, start);
    const box = review.all().find(el => el.attributes.type === 'checkbox')!;
    Object.assign(box, { checked: true });
    box.dispatchEvent(new Event('change'));
    button(review, 'Allow once').click();
    const receipt = await card('applied');
    assert.ok(receipt.text.includes(dates), receipt.text);
    const changed = original.replace(marker + ' 2026-12-28', marker + ' 2026-12-30');
    assert.deepEqual(writes.slice(start), [changed]);
    await rescan();
    assert.equal(row().moves, marker === '⏳' ? before + 1 : before);
    button(receipt, 'Undo').click();
    await card('undone');
    assert.deepEqual(writes.slice(start), [changed, original]);
    await rescan();
  }

  now.setDate(29);
  await rescan();
  const reminder = choose();
  const message = 'Remind me on 2026-12-30. Deadline stays 2026-12-28. No notes change. · Still overdue';
  assert.ok(reminder.text.includes(message));
  button(reminder, 'Remind me on 2026-12-30').click();
  await ctx.waitFor(() => assert.equal(row().reminder, '2026-12-30'));
  const undo = button(reminder, 'Undo reminder');
  // The collapsed picker also lists Wednesday. Check the receipt outside it.
  assert.ok(undo.parent!.children.some(el => el.textContent === message));
  assert.equal(follow.highlights[0]?.due, '2026-12-28');
  undo.click();
  await ctx.waitFor(() => assert.equal(row().reminder, undefined));
  assert.equal(writes.length, 4);
  assert.deepEqual(tasks.list().map(item => item.state), ['undone', 'undone']);
  assert.equal(request.mock.callCount(), 0);
});
