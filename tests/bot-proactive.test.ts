import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { budget } from '../src/bot/budget';
import { dayKey } from '../src/model';
import { drafts } from '../src/bot/drafts';

const path = 'Work/Plan.md';
async function fixture(rows: string[], options = { autoTag: true, proactive: true }, folders = ['Work']) {
  const state = { now: new Date(2026, 11, 25, 9), quiet: true, denied: false, loop: false, pressure: 0, before: () => {} };
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const calls: string[] = [];
  const actions: string[] = [];
  const reads: string[] = [];
  let queue = Promise.resolve();
  const host: BotHost = {
    today: () => dayKey(state.now.getTime()), databases: () => db, vaultId: () => 'test-automatic',
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'stub', recipient: 'mock', model: 'fake', label: 'test', isDefault: true }],
    automatic: { now: () => state.now, desktop: () => true, quiet: () => state.quiet, watch: () => () => {} },
    pile: {
      waiting: () => [{ id: 'pending', count: state.pressure, created: state.now.getTime() }],
      preparing: job => {
        const task = queue.then(job);
        queue = task.then(() => {}, () => {});
        return task;
      },
      exclusive: job => job()
    } as NonNullable<BotHost['pile']>,
    assignment: {
      destination: tag => ({ overview: path, inbox: 'Inbox', tag }), overview: async () => assert.fail(),
      apply: async (act, _, valid) => {
        actions.push(act.kind);
        assert.equal(act.kind, 'verify');
        assert.ok(valid());
        assert.equal(act.patch.after, '- [ ] ' + rows[act.patch.line]);
      }
    },
    index: () => ({ ready: true, projects: [], laterTag: 'later', notes: [path, 'Private/Secret.md'].map(path => ({ path, modified: 0 })),
      tasks: rows.map((text, line) => ({ path, line, done: false, text })),
      exclusions: { aiExcludedFolders: state.denied ? ['Private', 'Work'] : ['Private'] }, original: t => '- [ ] ' + rows[t.line] }),
    note: () => ({ exclusions: host.index().exclusions, revision: 'test' }),
    read: async p => { reads.push(p); return { fields: null, body: '' }; },
    request: async (_, req, dispatch, background) => {
      const brief = req.system.startsWith('Rank');
      if (!brief) { assert.ok(background); state.before(); }
      await dispatch();
      calls.push(brief ? 'brief' : req.messages[0]!.content);
      return { usage: { input: 1, output: 1 }, json: brief ? { order: [], planToday: [], prepare: [1, 2, 3, 5, 6] }
        : state.loop ? { action: 'look', calls: [{ tool: 'tasks', query: 'find' }] }
        : { action: 'finish', complete: true, blocks: [{ text: 'Draft', evidence: [] }], missing: '' } };
    }
  };
  const bot = createBot(host)!;
  const confirm = async (f: string[]) => assert.ok(await bot.confirm(await bot.review(),
    { connection: 'stub', folders: f, memory: false, log: false }, false, false, options));
  await confirm(folders);
  bot.start();
  await bot.delegate.restore();
  state.quiet = false;
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) await bot.proactive.tick(); };
  return { bot, calls, actions, reads, host, state, tick, confirm };
}

test('one brief picks two preparations before 15 and holds a slot for tomorrow across windows and restarts', async () => {
  const rows = ['Outline A', 'Research B', 'Summarize C', 'Phone D', 'Outline E', 'Outline F']
    .map((label, i) => label + ' ⏳ 2026-12-' + (i < 4 ? 25 : 26));
  const { bot, host, calls, actions, state, tick } = await fixture(rows);
  await bot.briefs.refresh();
  await tick(4);
  assert.deepEqual(bot.delegate.list.map(d => d.patch.line), [1, 0]);
  state.now.setHours(15);
  const other = createBot(host)!;
  other.start();
  await tick(3);
  await other.proactive.tick();
  const saved = (await drafts(host)).items;
  assert.deepEqual(saved.map(d => d.patch.line), [4, 1, 0]);
  assert.ok(saved.every(d => d.state === 'returned' && d.patch.original === d.patch.after));
  assert.equal(calls.length, 4);
  assert.equal((await budget(host, host.today())).used, 3);
  assert.deepEqual([...new Set(actions)], ['verify']);
  bot.stop(); other.stop();
  state.now.setDate(26);
  const restart = createBot(host)!;
  await restart.delegate.restore();
  assert.equal(restart.delegate.unread, 3);
  await restart.delegate.mark(restart.delegate.list[0]!);
  assert.equal(restart.delegate.unread, 2);
  assert.equal(restart.delegate.list.length, 3);
});

test('handwriting without permanent scope waits locally, never even verifies a file, ignores old tags and unsafe links', async () => {
  const rows = ['Outline #bot', 'Do not send [[Secret]] #bot'];
  const { tick, calls, actions, reads, bot, confirm, state } = await fixture(rows, { autoTag: true, proactive: false }, []);
  await tick(2);
  assert.equal(bot.delegate.count, 1);
  assert.equal(bot.delegate.list[0]?.preparation?.missing, true);
  assert.deepEqual([...reads, ...actions, ...calls], []);
  state.quiet = true;
  await confirm(['Work']);
  bot.delegate.rename('assistant');
  rows.push('Old #bot', 'New #assistant');
  state.quiet = false;
  await tick(3);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /New #assistant/u);
  assert.doesNotMatch(calls[0]!, /Secret/u);
});

test('editing, quiet time, backlog, pause, exclusion and changed original gate dispatch', async () => {
  const rows = ['Outline #bot'];
  const { tick, bot, state, calls } = await fixture(rows);
  bot.proactive.modified(path);
  state.now.setSeconds(59);
  await tick();
  state.now.setMinutes(1);
  state.quiet = true;
  await tick();
  bot.briefs.configure({ active: false });
  state.quiet = false;
  await tick();
  state.pressure = 11;
  bot.briefs.configure({ active: true });
  await bot.piles.tick();
  await tick(2);
  assert.equal(calls.length, 0);
  state.pressure = 0;
  state.denied = true;
  await tick();
  state.denied = false;
  state.before = () => { rows[0] = 'Changed'; };
  await tick();
  assert.deepEqual(calls, []);
  assert.equal(bot.delegate.unread, 0);
});

test('six steps use shared budget and interruption never auto-replays a partial assignment', async () => {
  const { state, tick, bot, host, calls } = await fixture(['Outline #bot']);
  state.loop = true;
  await tick(2);
  assert.equal(calls.length, 6);
  assert.equal((await budget(host, host.today())).used, 6);
  assert.equal(bot.delegate.count, 1);
  bot.stop();
  const restart = createBot(host)!;
  restart.start();
  await restart.delegate.restore();
  await restart.proactive.tick();
  assert.equal(calls.length, 6);
});

test('no opt-in means no work even with an eligible tag and explicit brief refresh', async () => {
  const { bot, calls, tick } = await fixture(['Outline #bot ⏳ 2026-12-25'], { autoTag: false, proactive: false });
  await bot.briefs.refresh();
  await tick();
  assert.deepEqual(calls, ['brief']);
  assert.deepEqual(bot.delegate.list, []);
});
