import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { parseTaskDisplay } from '../src/task-display';
import { createBot, type Bot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { BotPanel } from '../src/bot/view/panel';
import { ViewElement } from './fixtures/bot-view';

function fixture() {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const watchers = new Set<() => void>();
  const connections = [{ id: 'custom', label: 'First', model: 'stub', recipient: 'offline', isDefault: true }];
  const effects: string[] = [];
  const task = { path: 'Work/Plan.md', text: 'Review plan #bot 📅 2026-12-24', done: false, line: 0 };
  const index = {
    ready: true, notes: [{ path: task.path, modified: 1 }], tasks: [task],
    projects: [], laterTag: 'later', exclusions: {}, original: () => '- [ ] ' + task.text
  };
  const host: BotHost = {
    ownerTrial: true, today: () => '2026-12-28', vaultId: () => 'setup',
    connections: () => connections,
    loadLocal: key => structuredClone(local.get(key)),
    saveLocal: (key, value) => {
      effects.push('save');
      if (value === null) local.delete(key);
      else local.set(key, structuredClone(value));
    },
    databases: () => { effects.push('database'); return db; },
    request: async () => { effects.push('request'); return assert.fail('must stay local'); },
    automatic: {
      now: () => new Date(2026, 11, 28, 9), desktop: () => true, quiet: () => false,
      watch(callback) {
        effects.push('watch');
        watchers.add(callback);
        return () => { watchers.delete(callback); };
      }
    },
    index: () => index,
    taskItems: () => [{
      ...task, label: task.text, display: parseTaskDisplay(task.text), key: '0', noteName: 'Plan',
      modified: 1, status: ' ', pending: false, projects: [], areas: [], inSortScope: false
    }],
    note: () => ({ exclusions: {} }),
    read: async () => { effects.push('read body'); return null; }
  };
  return { host, index, connections, effects, watchers, local, db };
}

test('72 · first setup waits for the index, discards cancelled daily help and never confirms a replacement connection', async t => {
  const { host, index, connections, effects } = fixture();
  index.ready = false;
  const bot = createBot(host)!;
  const root = Object.assign(new ViewElement(), {
    ownerDocument: { activeElement: null }, contains: () => false, removeClass() {},
    querySelector: (selector: string) => root.querySelectorAll(selector)[0] ?? null
  });
  const view: Partial<ViewHost> = {
    language: () => 'en', setIcon() {}, observeStatusBar: () => undefined, subscribe: () => () => {},
    chat: () => ({ mount() {}, destroy() {}, refresh() {}, startConversation() {}, showConversations() {} })
  };
  const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
    view as ViewHost, bot, new EventTarget());
  t.after(() => { panel.destroy(); bot.stop(); });
  bot.start();
  panel.mount();
  const button = (name: string) => {
    const element = root.querySelectorAll('button').find(el => el.text === name);
    assert.ok(element, name);
    return element;
  };
  const checkbox = (text: string) => root.querySelectorAll('label').find(el => el.text.startsWith(text))!
    .querySelectorAll('input')[0]! as ViewElement & { checked: boolean };

  button('Set up Bot').click();
  assert.match(root.text, /Loading the task index/);
  assert.doesNotMatch(root.text, /Review plan|no tasks to handle|Agree and set up/);
  assert.ok(button('Help me prepare for today').disabled);
  index.ready = true;
  button('Check again').click();
  assert.match(root.text, /Review plan/);
  button('Help me prepare for today').click();
  await setImmediate();
  assert.equal(checkbox('Help me every day').checked, false);
  checkbox('Help me every day').checked = true;
  checkbox('Help me every day').dispatchEvent(new Event('change'));
  assert.ok(checkbox('Check tasks locally').checked);
  const cancelled = button('Agree and set up');
  button('Back').click();
  button('Maybe later').click();
  cancelled.click();
  await setImmediate();
  assert.equal(bot.established, false);
  button('Set up Bot').click();
  button('Help me prepare for today').click();
  await setImmediate();
  assert.equal(checkbox('Help me every day').checked, false);
  assert.equal(checkbox('Check tasks locally').checked, false);
  assert.equal(button('Agree and set up').disabled, false);
  connections.length = 0;
  button('Agree and set up').click();
  await setImmediate();
  button('Review again').click();
  await setImmediate();
  assert.match(root.text, /No available connection/);
  assert.ok(button('Agree and set up').disabled);
  connections.push({ id: 'other', label: 'Second', model: 'stub', recipient: 'other', isDefault: false });
  button('Check again').click();
  await setImmediate();
  assert.match(root.text, /Second/);
  assert.equal(root.querySelectorAll('select')[0]!.value, '');
  assert.ok(button('Agree and set up').disabled);
  assert.equal(bot.grants, null);
  assert.deepEqual(effects, []);
});

test('17 · removing Bot after a paused restart clears local reminders but keeps the tagged task available for fresh consent', async t => {
  const { host, effects, watchers, local, db } = fixture();
  const choice = { connection: 'custom', folders: [], memory: false, log: false };
  let currentBot: Bot | undefined;
  t.after(() => currentBot?.stop());
  function open() {
    currentBot?.stop();
    currentBot = createBot(host)!;
    currentBot.start();
    return currentBot;
  }
  async function reminder(bot: Bot) {
    const follow = bot.followUps;
    while (!follow.visible) await once(follow, 'change');
    assert.ok(follow.question);
    return follow.question;
  }
  const first = open();
  assert.ok(await first.confirm(await first.review(), choice));
  assert.equal(watchers.size, 0);
  assert.ok(await first.confirm(await first.review(), choice, false, true));
  const original = await reminder(first);
  assert.ok(await first.followUps.respond(original, 'snooze', '2026-12-30'));
  assert.equal(first.followUps.question?.reminder, '2026-12-30');
  first.briefs.setActive(false);

  const paused = open();
  assert.equal(paused.followUps.choice, true);
  assert.equal(paused.briefs.settings.active, false);
  assert.equal(watchers.size, 0);
  const stale = await paused.review();
  await paused.remove();
  assert.equal(await paused.confirm(stale, choice, false, true), false);
  assert.equal(local.size, 0);
  assert.deepEqual(await db.databases(), []);
  const fresh = open();
  assert.equal(fresh.established, false);
  assert.equal(fresh.followUps.choice, false);
  const preview = await fresh.review();
  assert.equal(preview.tasks[0]?.raw, '- [ ] Review plan #bot 📅 2026-12-24');
  assert.ok(await fresh.confirm(preview, choice, false, true));
  const current = await reminder(fresh);
  assert.notEqual(current.id, original.id);
  assert.equal(current.reminder, undefined);
  assert.ok(!effects.includes('request'));
});

test('38 · an unconfigured owner session stays idle across a day of vault changes and a restart', async t => {
  const { host, effects } = fixture();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 11, 28, 7) });
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  const intervals = t.mock.method(globalThis, 'setInterval');
  // Enable the optional services so the idle check exercises their consent gates.
  host.pile = {} as NonNullable<BotHost['pile']>;
  host.assignment = {} as NonNullable<BotHost['assignment']>;
  host.automatic!.now = () => new Date();
  host.today = () => new Date().toISOString().slice(0, 10);
  const index = t.mock.method(host, 'index');
  const tasks = t.mock.fn(host.taskItems!);
  host.taskItems = tasks;
  for (const hours of [25, 1]) {
    const bot = createBot(host)!;
    try {
      bot.start();
      for (let i = 0; i < hours; i++) {
        bot.proactive.modified('Work/Plan.md');
        await bot.piles.renamed('Work/Plan.md', 'Work/Updated.md');
        await bot.projectRenamed('Projects', 'Projects/Old', 'Projects/New', true, () => true);
        bot.projectDeleted('Projects', 'Projects/New', true);
        t.mock.timers.tick(3_600_000);
        await setImmediate();
      }
      assert.equal(bot.established, false);
    } finally { bot.stop(); }
  }
  assert.equal(host.today(), '2026-12-29');
  assert.equal(timeouts.mock.callCount(), 0);
  assert.equal(intervals.mock.callCount(), 0);
  assert.equal(index.mock.callCount(), 0);
  assert.equal(tasks.mock.callCount(), 0);
  assert.deepEqual(effects, []);
});
