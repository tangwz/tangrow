import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { withStore } from '../src/bot/storage/database';
import { dayKey } from '../src/model';
import { results } from '../src/bot/view/brief';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

Object.assign(globalThis, { IDBKeyRange });
type Bot = NonNullable<ReturnType<typeof createBot>>;
const MEMORY = 'Helper/Bot 记忆.md';
const JOURNAL = 'Journal/2026-12-24.md';

// An automatic brief whose reply arrives while the user is busy.
async function waiting(options: { memory?: boolean; log?: boolean; hold?: boolean; failSave?: boolean; journal?: boolean; proactive?: boolean } = {}) {
  let reply = () => {};
  const events: string[] = [];
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const state = { date: new Date(2026, 11, 25, 8, 30), quiet: false, ready: true, modified: 1, connected: true, model: 'fixture', sent: 0 };
  const tasks = ['Send invoice 📅 2026-12-25', 'Draft outline 📅 2026-12-25', 'Call the bank 📅 2026-12-24']
    .map((text, line) => ({ path: 'Work/List.md', line, text, done: false }));
  const notes = new Map<string, { body: string; revision: string; fields?: Record<string, unknown> }>([
    ['Work/List.md', { body: '', revision: '1' }], ['Work/Project.md', { body: '# Project', revision: '1', fields: { status: 'active' } }],
    [MEMORY, { body: '## 你定的\n- Prefer mornings', revision: '1' }]
  ]);
  if (options.journal) notes.set(JOURNAL, { body: '## 建议的三件事\n- Call the bank', revision: '1' });
  if (options.proactive) notes.set('Captures/Note.md', { body: 'Invoice sent.', revision: '1', fields: { tangrow_kind: 'capture' } });
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: [] as string[] };
  const watchers = new Set<() => void>();
  const host: BotHost = {
    databases: () => db, vaultId: () => 'synthetic', today: () => dayKey(state.date.getTime()),
    yesterdayJournal: () => JOURNAL,
    ...(options.proactive ? { assignment: {} as NonNullable<BotHost['assignment']>, pile: {} as NonNullable<BotHost['pile']> } : {}),
    connections: () => state.connected ? [{ id: 'custom', recipient: 'test', model: state.model, label: 'test', isDefault: true }] : [],
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => { local.set(key, structuredClone(value)); },
    index: () => ({ ready: state.ready, laterTag: 'later', exclusions,
      notes: (state.ready ? [...notes] : []).map(([path, note]) => ({ path, fields: note.fields, modified: state.date.getTime() - (path === 'Work/Project.md' ? state.modified * 86400000 : path.startsWith('Captures/') ? 120_000 : 0) })),
      tasks, original: task => '- [ ] ' + task.text,
      projects: [{ name: 'Project', path: 'Work', notePath: 'Work/Project.md', status: 'open', tasks, notes: [{ path: 'Work/List.md' }] }] }),
    note: path => { const note = notes.get(path); return note ? { exclusions, fields: note.fields, revision: note.revision } : null; },
    read: async path => ({ fields: notes.get(path)?.fields ?? null, body: notes.get(path)!.body }),
    request: async (_, _request, dispatch) => {
      await dispatch();
      state.sent++;
      state.quiet = true;
      if (options.hold) await new Promise<void>(resolve => { reply = resolve; });
      if (options.failSave) { host.databases = () => { throw new Error('Storage is unavailable'); }; }
      return { usage: { input: 1, output: 1 }, json: { order: [1, 2, 3], planToday: [], firstTask: 2, firstStep: 'List three headings' } };
    },
    memory: {
      path: () => 'Helper/Bot log/2026-12-25.md', log: async row => { events.push(row.event); },
      receipts: () => [], read: async () => null, submit: async () => assert.fail(), undo: async () => false, folder: async () => {}
    },
    automatic: {
      now: () => state.date, desktop: () => true, quiet: () => state.quiet,
      watch(tick) { watchers.add(tick); return () => { watchers.delete(tick); }; }
    }
  };
  // Storage advances one step per turn of the event loop, and a busy machine makes few turns in a fixed time.
  const settle = async () => {
    for (let i = 0; i < 12; i++) {
      await new Promise(resolve => setTimeout(resolve, 2));
      for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
    }
  };
  const pulse = async () => { for (const tick of watchers) tick(); await settle(); };
  const open = async () => { const bot = createBot(host)!; bot.start(); await settle(); return bot; };
  const bot = createBot(host)!;
  const access = { connection: 'custom', folders: options.journal ? ['Journal'] : options.proactive ? ['Captures'] : [], memory: options.memory === true, log: false, journal: options.log === true };
  assert.ok(await bot.confirm(await bot.review(access), access, true, false, { proactive: options.proactive }));
  bot.start();
  for (let i = 0; i < 100 && !state.sent; i++) await settle();
  await settle();
  host.databases = () => db;
  assert.equal(state.sent, 1);
  assert.equal(bot.briefs.page(false), undefined);
  assert.equal(bot.briefs.unread, false);
  const stored = async (name: string) => {
    let read!: IDBRequest;
    await withStore(host, 'readonly', store => { read = store.get(['brief', name]); });
    return read.result;
  };
  const idle = async () => { state.quiet = false; await pulse(); await pulse(); };
  const titles = (target: Bot = bot) => target.briefs.page(true)?.visible.map(task => task.raw.replace(/^- \[ \] (.*?) 📅.*$/u, '$1'));
  return { events, reply: () => reply(), bot, host, db, state, tasks, notes, exclusions, local, pulse, idle, open, stored, titles, access, settle };
}

test('a waiting brief stays hidden while busy, and its first step is only offered once it is shown', async () => {
  const f = await waiting();
  await f.pulse();
  await f.pulse();
  assert.equal(f.bot.briefs.page(false), undefined);
  assert.equal(await f.stored('latest'), undefined);
  assert.equal(await f.stored('first-steps'), undefined);
  await f.idle();
  assert.deepEqual(f.titles(), ['Call the bank', 'Send invoice', 'Draft outline']);
  assert.equal(f.bot.briefs.unread, true);
  assert.equal((await f.stored('first-steps')).length, 1);
  assert.equal(f.state.sent, 1);
  f.bot.stop();
});

test('becoming busy again just before the waiting brief is shown keeps it hidden', async () => {
  const f = await waiting();
  const databases = f.host.databases;
  let opened = 0;
  f.host.databases = () => { opened++; f.state.quiet = true; return databases(); };
  f.state.quiet = false;
  await f.pulse();
  assert.ok(opened > 0);
  f.host.databases = databases;
  assert.equal(f.bot.briefs.page(false), undefined);
  assert.equal(await f.stored('latest'), undefined);
  await f.idle();
  assert.equal(f.bot.briefs.unread, true);
  assert.equal(f.state.sent, 1);
  f.bot.stop();
});

for (const [change, apply] of Object.entries({
  'an excluded task folder': f => { f.exclusions.aiExcludedFolders.push('Work'); },
  'an excluded project note': f => { f.notes.get('Work/Project.md')!.fields = { status: 'active', tangrow_ai: false }; },
  'a changed model': f => { f.state.model = 'other'; },
  'changed memory': f => { f.notes.set(MEMORY, { body: '## 你定的\n- Prefer evenings', revision: '2' }); },
  'an excluded memory page': f => { f.notes.get(MEMORY)!.fields = { tangrow_ai: false }; },
  'a pause': f => { f.bot.briefs.setActive(false); },
  'a pause and resume': f => { f.bot.briefs.setActive(false); f.bot.briefs.setActive(true); },
  'a new brief time': f => { f.bot.briefs.configure({ time: '08:00' }); },
  'every task was deleted': f => { f.tasks.length = 0; },
  'midnight': f => { f.state.date = new Date(2026, 11, 26, 0, 1); }
} satisfies Record<string, (f: Awaited<ReturnType<typeof waiting>>) => void>)) {
  test('a waiting brief is never shown after ' + change, async () => {
    const f = await waiting({ memory: true });
    apply(f);
    await f.idle();
    assert.equal(f.bot.briefs.page(false), undefined);
    assert.equal(f.bot.briefs.unread, false);
    assert.equal(await f.stored('latest'), undefined);
    assert.equal(await f.stored('first-steps'), undefined);
    assert.equal(f.bot.briefs.busy, false);
    assert.equal(f.state.sent, 1);
    f.bot.stop();
  });
}

function openResults(bot: Bot) {
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }, visibilityState: 'hidden' });
  const root = Object.assign(new ViewElement(), { ownerDocument });
  return { root, page: results(root as unknown as HTMLElement, bot, translator(() => 'en'), () => {}, false) };
}

const ALL = ['Call the bank', 'Send invoice', 'Draft outline'];

test('a finished brief is saved while busy, and the page says it is ready', async () => {
  const f = await waiting();
  const saved = await f.stored('waiting');
  assert.equal(saved.brief.tasks.length, 3);
  assert.equal(JSON.stringify(saved).includes('# Project'), false);
  assert.equal(f.bot.briefs.held, true);
  const { root, page } = openResults(f.bot);
  await f.settle();
  assert.match(root.text, /Today’s brief is ready\. It appears when you pause\./);
  assert.doesNotMatch(root.text, /Preparing|Prepare today|No results|no result/);
  await f.idle();
  assert.match(root.text, /Call the bank/);
  assert.doesNotMatch(root.text, /when you pause/);
  page.destroy();
  assert.equal(await f.stored('waiting'), undefined);
  f.bot.stop();
});

test('an open page switches from preparing to ready while the user is still busy', async () => {
  const f = await waiting({ hold: true });
  const { root, page } = openResults(f.bot);
  await f.settle();
  assert.match(root.text, /Preparing today’s brief/);
  f.reply();
  await f.settle();
  assert.match(root.text, /brief is ready/);
  assert.equal(f.bot.briefs.unread, false);
  page.destroy();
  f.bot.stop();
});

test('closing Obsidian keeps the waiting brief, which is shown after reopening without a new request', async () => {
  const f = await waiting({ memory: true });
  f.bot.stop();
  const again = await f.open();
  assert.equal(again.briefs.held, true);
  assert.equal(again.briefs.page(false), undefined);
  assert.equal(again.briefs.unfinished, false);
  await f.idle();
  assert.deepEqual(f.titles(again), ALL);
  assert.equal(again.briefs.unread, true);
  assert.equal(again.briefs.first.list.length, 1);
  assert.equal(f.state.sent, 1);
  again.stop();
});

test('two windows show one waiting brief once and record it once', async () => {
  const f = await waiting({ log: true });
  const other = await f.open();
  await f.idle();
  assert.deepEqual([f.titles(), f.titles(other)], [ALL, ALL]);
  assert.equal((await f.stored('first-steps')).length, 1);
  assert.deepEqual(f.events, ['brief']);
  assert.equal(f.state.sent, 1);
  f.bot.stop();
  other.stop();
});

test('reopening on another day, after a pause or after new access removes the waiting brief', async () => {
  for (const change of ['midnight', 'pause', 'access', 'renewed'] as const) {
    const f = await waiting();
    f.bot.stop();
    if (change === 'midnight') f.state.date = new Date(2026, 11, 26, 7, 0);
    const again = createBot(f.host)!;
    if (change === 'pause') again.briefs.setActive(false);
    // New access that still allows automatic work must not reuse a brief prepared under the old one.
    if (change === 'renewed') { f.state.date = new Date(2026, 11, 25, 7, 0); assert.ok(await again.confirm(await again.review(f.access), f.access, true)); }
    if (change === 'access') assert.ok(await again.confirm(await again.review(f.access), f.access, false));
    again.start();
    await f.idle();
    assert.equal(await f.stored('waiting'), undefined, change);
    assert.equal(await f.stored('latest'), undefined, change);
    assert.equal(again.briefs.page(false), undefined, change);
    assert.equal(again.briefs.busy, false, change);
    assert.equal(f.state.sent, 1, change);
    again.stop();
  }
});

for (const [change, apply] of Object.entries({
  'a pause': f => { f.bot.briefs.setActive(false); },
  'a new brief time': f => { f.bot.briefs.configure({ time: '08:00' }); },
  'midnight': f => { f.state.date = new Date(2026, 11, 26, 0, 1); }
} satisfies Record<string, (f: Awaited<ReturnType<typeof waiting>>) => void>)) {
  test('the saved copy is removed after ' + change + ', even while the user stays busy', async () => {
    const f = await waiting();
    apply(f);
    await f.pulse();
    assert.equal(await f.stored('waiting'), undefined);
    assert.equal(f.bot.briefs.held, false);
    f.bot.stop();
  });
}

for (const [change, apply, expected] of [
  ['a changed task is matched again', f => { f.tasks[1] = { ...f.tasks[1]!, text: 'Draft outline 📅 2026-12-26' }; }, ALL],
  ['a completed task is dropped', f => { f.tasks[0] = { ...f.tasks[0]!, done: true }; }, ['Call the bank', 'Draft outline']],
  ['a deleted task is dropped', f => { f.tasks.splice(2, 1); }, ['Send invoice', 'Draft outline']],
  ['a new task is not added', f => { f.tasks.push({ path: 'Work/List.md', line: 3, text: 'New errand 📅 2026-12-25', done: false }); }, ALL],
  ['an edited project note', f => { f.state.modified = 0; f.notes.set('Work/Project.md', { body: '# Changed', revision: '2', fields: { status: 'active' } }); }, ALL],
  ['a deleted project note', f => { f.notes.delete('Work/Project.md'); }, ALL]
] satisfies [string, (f: Awaited<ReturnType<typeof waiting>>) => void, string[]][]) {
  test('a waiting brief survives task and project edits: ' + change, async () => {
    for (const restart of [false, true]) {
      const f = await waiting();
      if (restart) f.bot.stop();
      apply(f);
      const bot = restart ? await f.open() : f.bot;
      await f.idle();
      assert.deepEqual(f.titles(bot), expected);
      assert.equal(bot.briefs.unread, true);
      assert.equal(f.state.sent, 1);
      bot.stop();
    }
  });
}

test('exclusions, memory and the connection are checked again after reopening', async () => {
  for (const [name, apply] of Object.entries({
    folder: f => { f.exclusions.aiExcludedFolders.push('Work'); },
    note: f => { f.notes.get('Work/Project.md')!.fields = { tangrow_ai: false }; },
    memory: f => { f.notes.set(MEMORY, { body: '## 你定的\n- Prefer evenings', revision: '2' }); },
    model: f => { f.state.model = 'other'; }
  } satisfies Record<string, (f: Awaited<ReturnType<typeof waiting>>) => void>)) {
    const f = await waiting({ memory: true });
    f.bot.stop();
    apply(f);
    const again = await f.open();
    await f.idle();
    assert.equal(again.briefs.page(false), undefined, name);
    assert.equal(await f.stored('latest'), undefined, name);
    assert.equal(await f.stored('waiting'), undefined, name);
    again.stop();
  }
});

test('a connection or index that is still loading after reopening only postpones the waiting brief', async () => {
  for (const key of ['connected', 'ready'] as const) {
    const f = await waiting({ memory: true });
    f.bot.stop();
    f.state[key] = false;
    const again = await f.open();
    await f.idle();
    assert.equal(again.briefs.unread, false, key);
    assert.ok(await f.stored('waiting'), key);
    f.state[key] = true;
    await f.pulse();
    assert.deepEqual(f.titles(again), ALL, key);
    assert.equal(f.state.sent, 1, key);
    again.stop();
  }
});

test('if the brief cannot be saved, it still waits in memory for today', async () => {
  const f = await waiting({ failSave: true });
  assert.equal(await f.stored('waiting'), undefined);
  assert.equal(f.bot.briefs.held, true);
  await f.idle();
  assert.deepEqual(f.titles(), ALL);
  assert.equal(f.bot.briefs.unread, true);
  assert.equal(f.state.sent, 1);
  f.bot.stop();
});

test('a manual brief from another window replaces the waiting one', async () => {
  const f = await waiting();
  const other = createBot(f.host)!;
  f.state.quiet = false;
  assert.equal(await other.briefs.refresh(), 'prepared');
  assert.equal(await f.stored('waiting'), undefined);
  const prepared = (await f.stored('latest')).preparedAt;
  f.state.date = new Date(f.state.date.getTime() + 60_000);
  await f.idle();
  assert.equal((await f.stored('latest')).preparedAt, prepared);
  assert.deepEqual(f.titles(), ALL);
  assert.equal(f.bot.briefs.busy, false);
  assert.equal(f.state.sent, 2);
  f.bot.stop();
  other.stop();
});

test('removing Bot deletes the waiting brief', async () => {
  const f = await waiting();
  await f.bot.remove();
  assert.equal((await f.db.databases()).length, 0);
  assert.equal(f.bot.briefs.held, false);
});

test('a changed or excluded Journal page withdraws a waiting brief that used it', async () => {
  for (const [name, apply, shown] of [
    ['unchanged', () => {}, true],
    ['changed', f => { f.notes.set(JOURNAL, { body: '## 建议的三件事\n- Something else', revision: '2' }); }, false],
    ['excluded', f => { f.exclusions.aiExcludedFolders.push('Journal'); }, false]
  ] satisfies [string, (f: Awaited<ReturnType<typeof waiting>>) => void, boolean][]) {
    const f = await waiting({ journal: true });
    assert.ok((await f.stored('waiting')).pages.some((page: { path: string }) => page.path === JOURNAL));
    apply(f);
    await f.idle();
    assert.equal(!!f.bot.briefs.page(false), shown, name);
    f.bot.stop();
  }
});

test('an excluded note whose statement was sent withdraws the waiting brief', async () => {
  for (const excluded of [false, true]) {
    const f = await waiting({ proactive: true });
    assert.ok((await f.stored('waiting')).sources.includes('Captures/Note.md'));
    if (excluded) f.exclusions.aiExcludedFolders.push('Captures');
    await f.idle();
    assert.equal(!!f.bot.briefs.page(false), !excluded);
    f.bot.stop();
  }
});
