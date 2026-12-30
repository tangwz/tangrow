import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, TaskCards } from '../src/bot/host';
import { followCard } from '../src/bot/view/follow-up';
import { translator } from '../src/bot/view/labels';
import { splitCard } from '../src/bot/view/split';
import { applyAssignment } from '../src/engine/assignment';
import { EngineRuntime } from '../src/engine/runtime';
import { taskSubmissions } from '../src/engine/task-dialog';
import { taskReview } from '../src/engine/task-review';
import type { EngineHost } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const project = 'Work/Plan.md';
const overview = 'Work/Tasks.md';
const initial = '# Tasks\r\nKeep the last line';
const parent = (n: number) => '# Plan\r\n- [ ] Prepare report  #work ⏳ 2027-01-0' + n + '\r\nKeep this too\r\n';
const added = initial + '\r\n- [ ] Collect notes [[Work/Plan]]\r\n- [ ] Outline [[Work/Plan]]\r\n';
const t = translator(() => 'en');

async function fixture(ctx: TestContext) {
  const files = new Map([[project, parent(1)], [overview, initial], ['Work/Wait.md', '- [ ] Reply #等待']]);
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const now = new Date(2026, 11, 25);
  const sent: string[] = [];
  const io: EngineHost & ValidationHost = {
    read: async path => files.get(path) ?? null,
    replace: async (path, before, after, valid) => {
      if (files.get(path) !== before || (valid && !valid())) return false;
      files.set(path, after);
      return true;
    },
    allowTaskEdit: path => files.has(path), exists: path => files.has(path), resolveLink: () => null,
    split: body => ({ body, fields: null }), serialize: (_, body) => body,
    saveRecord: async record => engine.saveRecord(record),
    create: async () => assert.fail(), trash: async () => assert.fail(), processFrontMatter: async () => assert.fail()
  };
  const engine = new EngineRuntime({ host: io, persist: async () => {}, canUse: () => true, now: Date.now,
    device: () => 'test', notify() {}, locale: () => 'en', id: () => crypto.randomUUID() });
  const tasks: TaskCards = {
    ...taskReview(engine, io, path => files.has(path)),
    ...taskSubmissions(engine, class {} as unknown as typeof import('obsidian').Notice, async () => {}, key => key, () => undefined),
    manualRows: () => [], review: async () => assert.fail()
  };
  const raw = (path: string, line: number) => files.get(path)?.split(/\r?\n/)[line];
  const open = () => [...files].flatMap(([path, body]) => body.split(/\r?\n/).flatMap((lineText, line) =>
    lineText.startsWith('- [ ] ') ? [{ path, line, text: lineText.slice(6), done: false }] : []));
  const host: BotHost = {
    today: () => dayKey(now.getTime()), vaultId: () => 'synthetic', databases: () => db,
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'test', model: 'mock', recipient: 'local', label: 'test', isDefault: true }],
    automatic: { desktop: () => true, quiet: () => false, now: () => now, watch: () => () => {} },
    index: () => ({ ready: true, laterTag: 'later', exclusions: {}, tasks: open(),
      notes: [...files.keys()].map(path => ({ path, modified: 1 })), original: row => raw(row.path, row.line),
      projects: [{ name: 'Plan', path: 'Work', notePath: project, status: 'open', notes: [],
        tasks: open().filter(task => task.path === project) }] }),
    checkedChild: raw,
    taskItems: () => open().map(task => ({ ...task, key: task.path + task.line, noteName: 'Plan', status: ' ',
      modified: 1, pending: false, label: task.text, display: parseTaskDisplay(task.text), projects: [], areas: [], inSortScope: false })),
    note: () => ({ exclusions: {} }), read: async () => assert.fail('No ordinary folders granted'),
    request: async (_, req, dispatch) => {
      await dispatch();
      sent.push(req.system);
      return { json: { tasks: ['Collect notes', 'Outline'] }, usage: { input: 1, output: 1 } };
    },
    assignment: { destination: tag => ({ tag, overview, inbox: 'Inbox' }), overview: io.read,
      apply: (action, dest, valid) => applyAssignment(io, action, dest, valid) }
  };
  const bot = createBot(host)!;
  ctx.after(() => bot.stop());
  Object.assign(host, app({ tasks } as BotHost['ui']));
  bot.start();
  assert.ok(await bot.confirm(await bot.review(), { connection: 'test', folders: [], memory: false, log: false }, false, true));
  const follow = bot.followUps;
  await ctx.waitFor(() => assert.ok(follow.visible));
  // Day zero is four days after the waiting task first appeared.
  async function poll(dayOffset: number, hour: number, minute = 0) {
    now.setFullYear(2026, 11, 29 + dayOffset);
    now.setHours(hour, minute);
    follow.invalidate();
    await follow.poll();
    assert.ok(follow.visible);
  }
  async function moved() {
    await poll(0, 0);
    for (const n of [2, 3, 4]) {
      assert.equal(follow.question, undefined);
      files.set(project, parent(n));
      await poll(0, (n - 1) * 3);
    }
    const row = follow.question!;
    assert.equal(row.moves, 3);
    assert.equal(row.path, project);
    const root = new ViewElement();
    followCard(root as unknown as HTMLElement, follow, row, t);
    assert.match(root.text, /Rescheduled 3 times/);
    return root;
  }
  async function approveAndUndo(expected: string) {
    await ctx.waitFor(() => assert.equal(tasks.list()[0]?.state, 'pending'));
    const cards = tasks.list();
    assert.equal(cards.length, 1);
    const card = cards[0]!;
    assert.equal(card.edits.length, 1);
    assert.equal(files.get(project), parent(4));
    await tasks.apply(card.id, new Set([card.edits[0]!.change.id]));
    assert.equal(files.get(project), expected);
    assert.ok(tasks.list()[0]?.undoable);
    await tasks.undo(tasks.list()[0]!.id);
    assert.equal(files.get(project), parent(4));
  }
  const waiting = () => follow.find({ path: 'Work/Wait.md', line: 0, label: 'Reply #等待' });
  return { bot, files, tasks, follow, poll, moved, approveAndUndo, sent, waiting };
}

function button(root: ViewElement, text: string) {
  const found = root.all().find(el => el.tag === 'button' && el.text === text);
  assert.ok(found && !found.disabled, text);
  return found;
}

test('18 · three reschedules with no folders trigger only local follow-up and a reversible Later proposal', async ctx => {
  const { moved, approveAndUndo, files, sent } = await fixture(ctx);
  const root = await moved();
  const before = new Map(files);
  button(root, 'Move to Later').click();
  await approveAndUndo(parent(4).replace(' ⏳', ' #later ⏳'));
  assert.deepEqual(files, before);
  assert.deepEqual(sent, []);
});

for (const choice of ['Keep as parent · No change', 'Move to Later', 'Mark complete']) {
  test((choice.startsWith('Keep') ? '40' : '41') + ' · split after three reschedules · ' + choice, async ctx => {
    const { bot, files, tasks, follow, moved, poll, approveAndUndo, sent } = await fixture(ctx);
    const root = await moved();
    const start = button(root, 'Break it down');
    const card = Object.assign(start.parent!, { isConnected: true });
    start.click();
    const add = await ctx.waitFor(() => button(card, 'Add as task'));
    assert.deepEqual(card.all().filter(el => el.tag === 'pre').map(el => el.text), added.split('\r\n').slice(2, 4));
    assert.equal(files.get(overview), initial);
    const options = card.all().filter(el => el.attributes.type === 'radio');
    assert.equal(options.find(el => Reflect.get(el, 'checked'))?.parent?.text, 'Keep as parent · No change');
    const option = options.find(el => el.parent?.text === choice);
    assert.ok(option);
    if (choice !== 'Keep as parent · No change') {
      Object.assign(option, { checked: true });
      option.dispatchEvent(new Event('change'));
    }
    add.click();
    await ctx.waitFor(() => assert.match(card.text, /0 of 2 subtasks done/));
    assert.equal(files.get(overview), added);
    assert.equal(files.get(project), parent(4));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /^Break the selected/);
    if (choice !== 'Keep as parent · No change') {
      await approveAndUndo(choice === 'Move to Later' ? parent(4).replace(' ⏳', ' #later ⏳') : parent(4).replace('[ ]', '[x]'));
      assert.equal(files.get(overview), added);
      button(card, 'Undo').click();
      await ctx.waitFor(() => assert.equal(files.get(overview), initial));
      return;
    }
    assert.equal(tasks.list().length, 0);
    const row = { path: project, line: 1, original: parent(4).split('\r\n')[1]! };
    function detail() {
      const view = new ViewElement();
      splitCard(view as unknown as HTMLElement, bot.splits, row, t);
      return view;
    }
    for (const count of [1, 2]) {
      files.set(overview, files.get(overview)!.replace('[ ]', '[x]'));
      await poll(0, 9 + count * 3);
      assert.match(detail().text, new RegExp(count + ' of 2 subtasks done'));
      assert.equal(detail().text.includes('Is this task done?'), count === 2);
    }
    await poll(3, 9);
    assert.equal(follow.question, undefined);
    button(detail(), 'Leave it for now').click();
    await ctx.waitFor(() => assert.doesNotMatch(detail().text, /Is this task done/));
    assert.equal(files.get(project), parent(4));
    assert.equal(sent.length, 1);
  });
}

test('43 · a four-day waiting tag does not consume one of five daily questions or bypass cooldown', async ctx => {
  const { follow, files, sent, poll, waiting } = await fixture(ctx);
  files.set(project, Array.from({ length: 8 }, (_, i) => '- [ ] Item ' + i + ' 📅 2026-12-28').join('\n'));
  const before = new Map(files);
  await poll(0, 0);
  assert.equal(follow.highlights.length, 8);
  const first = follow.question!;
  await poll(0, 2, 59);
  assert.equal(follow.question?.id, first.id);
  await poll(0, 3);
  const ignored = follow.question!;
  assert.notEqual(ignored.id, first.id);
  assert.ok(await follow.respond(ignored, 'ignore'));
  for (const [day, total] of [5, 3, 0, 4].entries()) {
    for (let hour = day === 0 ? 6 : 0; hour < 24; hour += 3) {
      await poll(day, hour);
      assert.equal(follow.lookup(ignored)?.ignored, true);
      assert.notEqual(follow.question?.id, ignored.id);
      if (day < 3) assert.equal(follow.lookup(first)?.asked, '2026-12-29');
      if (day === 3 && hour === 0) assert.equal(follow.question?.id, first.id);
      assert.equal(waiting()?.first, '2026-12-25');
      assert.equal(waiting()?.asked, undefined);
      // Ignoring the second question removes it from highlights, but still consumes its slot.
      const asked = follow.highlights.filter(row => row.asked === follow.today);
      assert.equal(asked.length + Number(day === 0), Math.min(total, hour / 3 + 1));
    }
  }
  assert.deepEqual(files, before);
  assert.deepEqual(sent, []);
});
