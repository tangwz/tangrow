import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import { signal } from '../src/bot/follow-up';
import type { BotHost } from '../src/bot/host';
import { budget } from '../src/bot/budget';
import { parseTaskDisplay } from '../src/task-display';
import { dayKey } from '../src/model';
import { taskChangeSaved } from '../src/bot-host/engine-hooks';
import { once } from 'node:events';
import { followCard, followQuestions } from '../src/bot/view/follow-up';
import { registerLabels, translator } from '../src/bot/view/labels';
import { trialSettings } from '../src/bot/view/trial';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

async function until(test: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('check-in not received');
}

async function fixture(count = 8, optIn = true, ownerTrial?: true) {
  const store = new Map<string, unknown>();
  const db = new IDBFactory();
  const watchers = new Set<() => void>();
  const state = { time: new Date(2026, 11, 25, 0, 1), quiet: false, ready: true, excluded: false };
  const tasks = Array.from({ length: count }, (_, line) => ({
    path: 'Inbox/Test.md', line, text: 'Task ' + line + ' 📅 2026-12-01', done: false
  }));
  const host: BotHost = {
    ownerTrial, today: () => dayKey(state.time.getTime()), databases: () => db, vaultId: () => 'synthetic',
    loadLocal: k => structuredClone(store.get(k)), saveLocal: (k, v) => store.set(k, structuredClone(v)),
    connections: () => [{ id: 'custom', recipient: 'sample', model: 'fake', label: 'fake', isDefault: true }],
    note: path => {
      const index = host.index();
      return index.ready && index.notes.some(note => note.path === path) ? { exclusions: index.exclusions } : null;
    },
    read: async () => assert.fail(), request: async () => assert.fail('must stay local'),
    index: () => ({ ready: state.ready, projects: [], notes: [{ path: tasks[0]?.path ?? 'Inbox/Test.md', modified: 1 }],
      tasks, laterTag: 'later', exclusions: { aiExcludedFolders: state.excluded ? ['Inbox'] : [] }, original: t => '- [ ] ' + t.text }),
    taskItems: () => tasks.filter(task => !task.done).map(task => ({
      ...task, label: task.text, key: String(task.line), noteName: 'Test', modified: 1, status: ' ', pending: false,
      display: parseTaskDisplay(task.text), projects: [], areas: [], inSortScope: false
    })),
    automatic: { now: () => state.time, quiet: () => state.quiet, desktop: () => true,
      watch(callback) { watchers.add(callback); return () => { watchers.delete(callback); }; } }
  };
  const bot = createBot(host)!;
  const consent = async (allow: boolean) => assert.ok(await bot.confirm(await bot.review(),
    { connection: 'custom', folders: [], memory: false, log: false }, false, allow));
  bot.start();
  assert.equal(watchers.size, 0);
  await consent(optIn);
  const f = bot.followUps;
  if (optIn) await until(() => f.visible);
  const tick = async (hours: number) => {
    state.time.setHours(state.time.getHours() + hours);
    f.invalidate();
    await f.poll();
    await until(() => f.visible);
  };
  const row = () => f.find(host.taskItems!()[0]!);
  return { host, state, bot, f, tasks, tick, row, consent, watchers };
}

test('check-ins need distinct consent, survive disabled briefs and exhausted model quota, and pause globally', async () => {
  const { host, state, bot, f, watchers, consent } = await fixture(1, false);
  assert.equal(watchers.size, 0);
  bot.briefs.configure({ brief: false });
  for (let i = 0; i < 20; i++) await budget(host, host.today(), { job: 'other', limit: () => 20, active: () => true });
  bot.briefs.configure({ limit: 20 });
  state.quiet = true;
  await consent(true);
  await until(() => f.visible);
  state.ready = false;
  f.invalidate();
  await f.poll();
  assert.equal(watchers.size, 1);
  assert.equal(f.question, undefined);
  state.ready = true;
  state.quiet = true;
  await until(() => { if (!f.visible) void f.poll(); return f.visible; });
  assert.equal(f.question, undefined);
  state.quiet = false;
  await f.poll();
  assert.ok(f.question);
  assert.equal((await budget(host, host.today())).used, 20);
  bot.briefs.configure({ questions: false });
  assert.equal(f.question, undefined);
  bot.briefs.setActive(false);
  assert.equal(watchers.size, 0);
  assert.equal(f.highlights.length, 0);
  bot.briefs.setActive(true);
  await until(() => f.visible);
  assert.equal(f.question, undefined);
  assert.equal(bot.briefs.settings.brief, false);
  await consent(false);
  assert.equal(watchers.size, 0);
  assert.equal(f.highlights.length, 0);
});

test('one question per three hours, five daily across restarts, no unanswered repeat for three days', async () => {
  const { host, f, tick, bot } = await fixture();
  assert.equal(f.highlights.length, 8);
  const first = f.question!;
  await tick(2);
  assert.equal(f.question?.id, first.id);
  await tick(1);
  assert.notEqual(f.question?.id, first.id);
  assert.ok(await f.respond(f.question!, 'ignore'));
  for (let i = 0; i < 6; i++) await tick(3);
  const asked = () => f.highlights.filter(r => r.asked);
  assert.equal(asked().length, 4);
  const restored = createBot(host)!;
  restored.start();
  await until(() => restored.followUps.visible);
  assert.equal(restored.followUps.highlights.filter(r => r.asked).length, 4);
  restored.stop();
  await tick(3);
  assert.equal(asked().length, 5);
  assert.notEqual(f.question?.id, first.id);
  await tick(48);
  assert.notEqual(f.question?.id, first.id); // two unseen tasks at the start of day four
  await tick(3);
  await tick(3);
  assert.equal(f.question?.id, first.id);
  assert.equal((await budget(host, host.today())).used, 0);
  await bot.remove();
  assert.equal(f.question, undefined);
});

test('snooze is local, reversible after restart, re-asks on its date and drops completed tasks', async () => {
  const { bot, host, tasks, f, tick } = await fixture(1);
  const question = f.question!;
  const original = structuredClone(tasks);
  assert.equal(await f.respond(question, 'snooze', host.today()), false);
  assert.ok(await f.respond(question, 'snooze', '2026-12-26'));
  assert.equal(f.highlights[0]?.due, '2026-12-01');
  const restored = createBot(host)!;
  restored.start();
  await until(() => restored.followUps.visible);
  assert.ok(await restored.followUps.respond(restored.followUps.question!, 'undo'));
  assert.equal(restored.followUps.question?.reminder, undefined);
  restored.stop();
  await tick(3);
  assert.ok(await f.respond(f.question!, 'snooze', '2026-12-26'));
  await tick(21);
  assert.equal(f.question?.asked, '2026-12-26');
  assert.equal(f.question?.reminder, undefined);
  assert.deepEqual(tasks, original);
  tasks[0]!.done = true;
  await tick(3);
  assert.equal(f.question, undefined);
  bot.stop();
});

test('line shifts, explicit renames and plan changes continue a timeline, stale edits and exclusions invalidate', async () => {
  const { f, row, tasks, tick, state } = await fixture(1);
  const task = tasks[0]!;
  const first = row()!;
  task.line = 7;
  task.text = 'Task 0 ⏳ 2027-01-01';
  await tick(0);
  f.renamed(task.path, 'Inbox/Renamed.md');
  task.path = 'Inbox/Renamed.md';
  for (let i = 2; i <= 4; i++) {
    task.text = 'Task 0 ⏳ 2027-01-0' + i;
    await tick(1);
  }
  assert.equal(row()?.moves, 3);
  assert.equal(row()?.id, first.id);
  assert.equal(signal(row()!, f.today), 'moved');
  assert.equal(await f.respond(first, 'ignore'), false);
  task.text = 'Task 0 Reworded ⏳ 2027-01-04';
  await tick(0);
  assert.equal(row()?.id, first.id);
  state.excluded = true;
  await tick(0);
  assert.equal(row(), undefined);
  state.excluded = false;
  await tick(0);
  assert.notEqual(row()?.id, first.id);
});

test('three days in Today and fourteen quiet days in Coming up are local follow-up signals', async () => {
  const { f, tasks, tick } = await fixture(2);
  tasks[0]!.text = 'Task 0 ⏳ 2026-12-25';
  tasks[1]!.text = 'Task 1 ⏳ 2027-02-01';
  await tick(0);
  assert.equal(f.highlights.length, 0);
  await tick(48);
  assert.equal(signal(f.highlights[0]!, f.today), 'today');
  await tick(12 * 24);
  assert.equal(signal(f.highlights[1]!, f.today), 'idle');
});

test('a future-only task can be reminded without another trigger, including on a quiet restart', async () => {
  const { tasks, row, f, tick, host, state } = await fixture(1);
  tasks[0]!.text = 'Task 0 ⏳ 2027-01-01';
  await tick(0);
  assert.ok(await f.respond(row()!, 'snooze', '2026-12-26'));
  await tick(24);
  assert.equal(f.question?.history.at(-1)?.kind, 'reminder');
  state.quiet = true;
  const other = createBot(host)!;
  other.start();
  await until(() => other.followUps.visible);
  assert.equal(Boolean(other.followUps.question), false);
  state.quiet = false;
  await other.followUps.poll();
  assert.equal(other.followUps.question?.id, row()!.id);
  other.stop();
});

test('an unreadable neighbor, exclusion, and an unrelated replacement do not inherit or suppress questions', async () => {
  const { host, tasks, tick, f } = await fixture(3);
  const initial = f.question!;
  assert.ok(await f.respond(initial, 'ignore'));
  const items = host.taskItems!;
  host.taskItems = () => items().map((item, index) => ({ ...item, pending: index === 1 }));
  tasks[0]!.text = 'Replacement 📅 2026-12-01';
  await tick(3);
  assert.notEqual(f.question?.id, initial.id);
  assert.equal(f.highlights.length, 2);
  host.taskItems = items;
  tasks[0]!.text = '[[Excluded|Do not display]] 📅 2026-12-01';
  await tick(3);
  assert.ok(f.highlights.every(row => !row.raw.includes('display')));
});

test('linked note activity resets the idle window; thousands of active rows are checked together', async () => {
  const { host, tasks, f, tick } = await fixture(2500);
  tasks[0]!.text = 'Task 0 [[Public]] ⏳ 2027-02-01';
  const index = host.index;
  let modified = 2;
  host.index = () => ({ ...index(), notes: [...index().notes, { path: 'Public.md', modified }] });
  await tick(0);
  await tick(14 * 24);
  assert.equal(f.highlights.length, 2500);
  modified++;
  await tick(3);
  assert.equal(f.highlights.length, 2499);
  assert.equal(f.highlights.some(row => row.line === 0), false);
});

test('a pending relocated row survives reindex and scope changes suppress old cards immediately', async () => {
  const { f, host, tasks, tick, row } = await fixture(2);
  const initial = row()!;
  assert.ok(await f.respond(initial, 'snooze', '2026-12-28'));
  tasks[0]!.line = 10;
  const items = host.taskItems!;
  host.taskItems = () => items().map(item => ({ ...item, pending: item.line === 10 }));
  await tick(0);
  assert.equal(row(), undefined);
  host.taskItems = items;
  f.labelsReady();
  await until(() => f.visible);
  assert.equal(row()?.id, initial.id);
  assert.equal(row()?.reminder, '2026-12-28');
  const scope = { aiExcludedFolders: [], reportExcludedFolders: [], archiveFolder: '', supportFolder: '', laterTag: '' };
  f.observeScope(scope);
  f.observeScope({ ...scope, reportExcludedFolders: ['Inbox'] });
  assert.equal(f.question, undefined);
  assert.equal(f.highlights.length, 0);
});

test('two windows share one check-in slot without a second debit', async () => {
  const { f, host, state } = await fixture(4);
  const other = createBot(host)!;
  other.start();
  await until(() => other.followUps.visible);
  assert.equal(other.followUps.question?.id, f.question?.id);
  state.time.setHours(4);
  await Promise.all([f.poll(), other.followUps.poll()]);
  assert.equal(other.followUps.question?.id, f.question?.id);
  assert.equal(f.highlights.filter(row => row.asked).length, 2);
  other.stop();
});

test('ambiguous task moves and unrelated replacements start fresh without inheriting reminders', async () => {
  const { tasks, f, tick, row } = await fixture(2);
  tasks[1]!.text = tasks[0]!.text;
  await tick(0);
  const initial = row()!;
  assert.ok(await f.respond(initial, 'snooze', '2026-12-28'));
  tasks[0]!.line = 8;
  tasks[1]!.line = 9;
  await tick(0);
  assert.equal(row()?.reminder, undefined);
  assert.notEqual(row()?.id, initial.id);
});

test('the sixteenth overdue task gets a turn before a cooldown repeat', async () => {
  const { bot, f, tick } = await fixture(16);
  for (let i = 0; i < 24; i++) await tick(3);
  assert.equal(f.highlights.filter(row => row.asked).length, 16);
  assert.equal(f.question?.line, 15);
  await tick(3);
  assert.equal(f.question?.line, 0);
  bot.stop();
});

test('local reminder undo survives plan and deadline edits and restart', async () => {
  const { bot, host, f, tick, tasks } = await fixture(1);
  assert.ok(await f.respond(f.question!, 'snooze', '2026-12-30'));
  tasks[0]!.text = 'Task 0 ⏳ 2026-12-28 📅 2026-12-02';
  await tick(3);
  bot.stop();
  const restored = createBot(host)!;
  restored.start();
  await until(() => restored.followUps.visible);
  const row = restored.followUps.find(host.taskItems!()[0]!)!;
  assert.equal(row.reminder, '2026-12-30');
  assert.equal(row.history.at(-1)?.kind, 'due');
  assert.ok(await restored.followUps.respond(row, 'undo'));
  assert.equal(restored.followUps.lookup(row)?.reminder, undefined);
  assert.equal(tasks[0]!.text, 'Task 0 ⏳ 2026-12-28 📅 2026-12-02');
  restored.stop();
});

test('project prompts rotate past the three-day cooldown across restart without displacing tasks', async () => {
  const { bot, f, host, tick, state, tasks } = await fixture(1);
  const index = host.index;
  const projects = Array.from({ length: 16 }, (_, i) => ({
    path: 'Work/Project' + i, name: 'Project' + i, notePath: null, tasks: [], notes: [], status: 'open'
  }));
  host.index = () => ({ ...index(), projects });
  assert.ok(f.question);
  tasks[0]!.done = true;
  await tick(24);
  assert.equal(f.projectQuestion?.name, 'Project0');
  for (let i = 0; i < 23; i++) await tick(3);
  assert.equal(f.projectQuestion?.name, 'Project14');
  bot.stop();
  state.time.setHours(state.time.getHours() + 3);
  const restored = createBot(host)!;
  restored.start();
  await until(() => restored.followUps.visible);
  assert.equal(restored.followUps.projectQuestion?.name, 'Project15');
  state.time.setHours(state.time.getHours() + 3);
  await restored.followUps.poll();
  assert.equal(restored.followUps.projectQuestion?.name, 'Project0');
  restored.stop();
});

test('ignore logs a single fixed fact across competing answers and restart, snooze and undo stay local', async () => {
  Object.assign(globalThis, { IDBKeyRange: (await import("fake-indexeddb")).IDBKeyRange });
  const { host, bot, f, row } = await fixture(1);
  const events: import('../src/engine/journal').JournalEvent[] = [];
  host.memory = {
    path: day => 'Helper/Bot 日志/' + day + '.md',
    log: async event => { events.push(event); }
  } as NonNullable<BotHost['memory']>;
  assert.ok(await bot.confirm(await bot.review(), { ...bot.grants!, journal: true }, false, true));
  await until(() => f.visible);
  assert.ok(await f.respond(row()!, 'snooze', '2026-12-26'));
  assert.ok(await f.respond(row()!, 'undo'));
  assert.equal(events.length, 0);
  const target = row()!;
  const answers = await Promise.all([f.respond(target, 'ignore'), f.respond(target, 'ignore')]);
  assert.equal(answers.filter(Boolean).length, 1);
  bot.stop();
  const fresh = createBot(host)!;
  await fresh.memory.logs.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event, 'ignored');
  assert.equal(events[0]?.day, host.today());
  assert.doesNotMatch(JSON.stringify(events), /Task 0|Inbox|Test.md/);
  fresh.stop();
});

test('today and idle shortcuts only open a first-step preview or submit a single date for approval', async () => {
  const { host, f, tasks, tick, bot } = await fixture(2);
  const proposals: unknown[] = [];
  const previews: unknown[] = [];
  Object.assign(host, app({ tasks: { async submit(request: unknown) { proposals.push(request); } } } as unknown as BotHost['ui']));
  tasks[0]!.text = 'Read ⏳ 2026-12-25';
  tasks[1]!.text = 'Prepare ⏳ 2027-02-01';
  await tick(0);
  const card = (idx: number) => {
    const root = new ViewElement();
    followCard(root as unknown as HTMLElement, f, f.highlights[idx]!, s => s, false, (row, goal) => previews.push([row, goal]));
    return (label: string) => root.all().find(el => el.tag === 'button' && el.text === label)!.click();
  };
  await tick(48);
  const first = card(0);
  first('Help me take the first step');
  assert.deepEqual(previews, [[{ path: 'Inbox/Test.md', line: 0, original: '- [ ] Read ⏳ 2026-12-25' }, 'Help me take the first step · Read']]);
  assert.deepEqual(proposals, []);
  card(0)('Do it tomorrow');
  assert.equal(proposals.length, 1);
  await tick(12 * 24);
  card(1)('Plan for today');
  assert.deepEqual(proposals.at(-1), { path: 'Inbox/Test.md', line: 1, original: '- [ ] Prepare ⏳ 2027-02-01',
    status: ' ', label: tasks[1]!.text, edit: { kind: 'date', marker: '⏳', date: f.today } });
  const stale = card(1);
  tasks[1]!.text = 'Hand edited';
  stale('Plan for today');
  assert.equal(proposals.length, 2);
  bot.stop();
});

// Scripted intersections exercise the actual main-thread rendering and visibility guard.
function questionView(bot: NonNullable<ReturnType<typeof createBot>>, main = true) {
  const visible: (() => void)[] = [];
  class Observer {
    constructor(private notify: (entries: object[]) => void) {}
    observe(target: ViewElement) {
      visible.push(() => this.notify([{ target, isIntersecting: true, intersectionRect: { width: 120, height: 10 } }]));
    }
    disconnect() {}
  }
  const doc = Object.assign(new EventTarget(), { hidden: true, defaultView: { IntersectionObserver: Observer } });
  class Element extends ViewElement {
    ownerDocument = doc;
    isConnected = true;
    getClientRects() { return [1]; }
    override createEl(tag: string, options?: ConstructorParameters<typeof ViewElement>[1]) {
      const child = new Element(tag, options);
      child.parent = this;
      this.children.push(child);
      return child;
    }
  }
  const root = new Element() as unknown as HTMLElement;
  const service = bot.followUps;
  if (main) followQuestions(root, service, translator(() => 'en'));
  else followCard(root, service, service.question!, translator(() => 'en'));
  for (const display of visible) display();
  return { observed: visible.length, show() {
    assert.equal(visible.length, 1);
    const saved = once(bot.trial!.changes, 'change');
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    return saved;
  } };
}

test('proactive questions count only foreground main-thread displays, once across panes and restart', async t => {
  const { host, bot, f, tick } = await fixture(1, true, true);
  t.after(() => bot.stop());
  const other = createBot(host)!;
  other.start();
  t.after(() => other.stop());
  await until(() => other.followUps.visible);
  const stats = () => bot.trial!.read().then(s => s?.questions);
  assert.equal(f.questionId, other.followUps.questionId);
  assert.equal(questionView(bot, false).observed, 0);
  const first = questionView(bot), second = questionView(other);
  assert.equal(await stats(), undefined);
  await Promise.all([first.show(), second.show()]);
  await questionView(bot).show();
  assert.deepEqual(await stats(), [1, 0, 0, 0, 1]);
  const original = f.question!;
  const decisions = await Promise.all([f.respond(original, 'snooze', '2026-12-30'),
    other.followUps.respond(other.followUps.question!, 'snooze', '2026-12-30')]);
  assert.equal(decisions.filter(Boolean).length, 1);
  assert.deepEqual(await stats(), [1, 0, 1, 0, 0]);
  other.stop();
  await tick(24);
  const restored = createBot(host)!;
  restored.start();
  t.after(() => restored.stop());
  await until(() => restored.followUps.visible);
  await questionView(restored).show();
  const service = restored.followUps;
  assert.equal(service.questionId, original.questionId);
  assert.ok(await service.respond(service.question!, 'snooze', '2026-12-31'));
  assert.ok(await service.respond(service.question!, 'undo'));
  assert.deepEqual(await stats(), [1, 0, 1, 0, 0]);
  assert.ok(await service.respond(service.question!, 'undo'));
  assert.deepEqual(await stats(), [1, 0, 0, 0, 1]);
  await tick(48);
  assert.equal(f.question?.id, original.id);
  assert.notEqual(f.questionId, original.questionId);
  await questionView(bot).show();
  assert.ok(await f.respond(f.question!, 'ignore'));
  assert.deepEqual(await stats(), [2, 0, 0, 1, 1]);
  assert.equal((await budget(host, host.today())).used, 0);
});

test('a successful reviewed answer counts once, undo restores the prior outcome, and the settings row is bilingual', async t => {
  const { bot, f, host } = await fixture(1, true, true);
  t.after(() => bot.stop());
  const stats = () => bot.trial!.read().then(s => s?.questions);
  await questionView(bot).show();
  const proposalId = crypto.randomUUID();
  const record = { id: crypto.randomUUID(), taskId: 'edit-task', changes: [{ id: 'one' }], state: 'applied',
    items: { one: { status: 'paused', undo: '' } } };
  const saved = () => taskChangeSaved(bot, record as unknown as Parameters<typeof taskChangeSaved>[1], proposalId);
  Object.assign(host, { tasks: { submit: async (_: unknown, cb: (id: string) => void) => cb(proposalId) } });
  const linked = once(bot.trial!.changes, 'change');
  assert.ok(await f.review(f.question!, { kind: 'status', done: true }));
  await linked;
  await saved();
  assert.deepEqual(await stats(), [1, 0, 0, 0, 1]);
  record.items.one.status = 'done';
  await saved();
  await saved();
  assert.deepEqual(await stats(), [1, 1, 0, 0, 0]);
  record.state = 'undone';
  record.items.one.undo = 'skipped';
  await saved();
  assert.deepEqual(await stats(), [1, 1, 0, 0, 0]);
  record.items.one.undo = 'done';
  await saved();
  assert.deepEqual(await stats(), [1, 0, 0, 0, 1]);
  registerLabels();
  for (const locale of ['zh-CN', 'en'] as const) {
    const body = new ViewElement();
    const release = trialSettings(body as unknown as HTMLElement, bot, translator(() => locale), {
      reload: assert.fail, failure: assert.fail, consent: assert.fail, memory: assert.fail
    });
    t.after(release);
    const expected = locale === 'en' ? 'Proactive questions · 1 shown, 0 handled, 0 snoozed, 0 ignored, 1 unanswered'
      : '主动提问 · 显示 1 个，处理 0 个，推迟 0 个，忽略 0 个，未回应 1 个';
    await until(() => body.all().some(el => el.textContent === expected));
  }
});

test('an empty project takes a question slot, and an unshown task cannot inflate the total', async t => {
  const { bot, f, host, tasks, tick } = await fixture(1, true, true);
  t.after(() => bot.stop());
  const index = host.index;
  host.index = () => ({ ...index(), projects: [{ path: 'Work/Project', name: 'Project', notePath: null,
    tasks: [], notes: [], status: 'open' }] });
  tasks[0]!.done = true;
  await tick(3);
  assert.ok(f.projectQuestion);
  assert.equal(await bot.trial!.read(), undefined);
  await questionView(bot).show();
  await tick(3);
  await questionView(bot).show();
  assert.deepEqual((await bot.trial!.read())?.questions, [1, 0, 0, 0, 1]);
});

for (const kind of ['ignore', 'snooze'] as const) test('an older pane answers its own question after a repeat · ' + kind, async t => {
  const { host, bot, tick } = await fixture(1, true, true);
  t.after(() => bot.stop());
  const old = createBot(host)!;
  old.start();
  t.after(() => old.stop());
  const f = old.followUps;
  await until(() => f.visible);
  const first = f.question!;
  await questionView(old).show();
  await tick(72);
  await questionView(bot).show();
  assert.equal(first.id, bot.followUps.question!.id);
  assert.notEqual(first.questionId, bot.followUps.questionId);
  assert.ok(await f.respond(first, kind, '2026-12-31'));
  assert.deepEqual((await bot.trial!.read())?.questions, kind === 'ignore' ? [2, 0, 0, 1, 1] : [2, 0, 1, 0, 1]);
  if (kind === 'snooze') {
    assert.ok(await f.respond(f.question!, 'undo'));
    assert.deepEqual((await bot.trial!.read())?.questions, [2, 0, 0, 0, 2]);
  }
});
