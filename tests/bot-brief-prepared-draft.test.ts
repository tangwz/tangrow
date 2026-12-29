import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { drafts, persist, type Draft } from '../src/bot/drafts';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { results } from '../src/bot/view/brief';
import { registerLabels, translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

const path = 'Work/Plan.md';
const goals = ['汇总丁', '汇总甲', '汇总乙', '汇总丙', '汇总戊', '汇总己'];
const returnedAt = new Date(2026, 11, 28, 15, 17).getTime();

function prepared(line: number): Draft {
  const goal = goals[line]!;
  const original = '- [ ] ' + goal + ' ⏳ 2026-12-29';
  return {
    id: 'draft-' + line, at: returnedAt - 60000, returnedAt, changes: [], goal, state: 'returned',
    preparation: { day: '2026-12-28', source: 'tomorrow' },
    patch: { path, line, original, after: original, tag: 'bot', unchanged: true }
  };
}

async function reopen(ctx: TestContext, items: Draft[]) {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const tasks = goals.map((goal, line) => ({
    path, line, text: goal + ' ⏳ 2026-12-29', done: false
  }));
  let requests = 0;
  const host: BotHost = {
    databases: () => db, vaultId: () => 'brief-42', today: () => '2026-12-29',
    automatic: { now: () => new Date(2026, 11, 29, 9), desktop: () => true, quiet: () => true, watch: () => () => {} },
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'stub', recipient: 'fixture', model: 'mock', label: 'stub', isDefault: true }],
    index: () => ({ ready: true, laterTag: 'later', exclusions: {}, projects: [], tasks,
      notes: [{ path, modified: returnedAt }], original: task => '- [ ] ' + task.text }),
    note: () => ({ exclusions: {} }), read: async () => assert.fail('No note body needed'),
    assignment: {
      destination: tag => ({ overview: path, inbox: 'Inbox', tag }),
      overview: async () => assert.fail(), apply: async () => assert.fail('No task changes')
    },
    request: async (_, req, dispatch) => {
      await dispatch();
      requests++;
      assert.match(req.system, /^Rank/);
      return { usage: { input: 1, output: 1 }, json: { order: [], planToday: [], possibleDone: [] } };
    }
  };
  const first = createBot(host)!;
  const access = { connection: 'stub', folders: ['Work'], memory: false, log: false };
  assert.ok(await first.confirm(await first.review(access), access));
  const version = await persist(host, '', items, () => true);
  assert.equal(await first.briefs.refresh(true), 'prepared');
  first.stop();

  const bot = createBot(host)!;
  await bot.delegate.restore();
  const ownerDocument = Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  });
  const root = Object.assign(new ViewElement(), { ownerDocument, querySelector: () => null });
  registerLabels();
  const view = results(root as unknown as HTMLElement, bot, translator(() => 'zh-CN'), assert.fail, false);
  ctx.after(() => { view.destroy(); bot.stop(); });
  await ctx.waitFor(() => assert.match(root.text, /汇总丁/));
  const check = async () => {
    assert.equal(requests, 1);
    assert.equal((await drafts(host)).version, version);
    assert.deepEqual(bot.delegate.list.map(d => d.id), items.map(d => d.id));
  };
  return { root, bot, check, revoke() { local.delete('tangrow-bot-v1'); view.render(); } };
}

test('42 · the reopened brief identifies yesterday’s draft and actual return time once on its important task', async ctx => {
  const { root, bot, check, revoke } = await reopen(ctx, [prepared(0)]);
  assert.equal(root.text.split('汇总丁').length - 1, 1);
  assert.doesNotMatch(root.text, /已为你备好/);
  assert.match(root.text, /要紧.*汇总丁.*成果草稿.*2026-12-28 15:17.*已经交回/);
  bot.delegate.list[0]!.returnedAt = returnedAt + 60000;
  bot.delegate.dispatchEvent(new Event('change'));
  assert.match(root.text, /2026-12-28 15:18/);
  assert.doesNotMatch(root.text, /15:17/);
  await check();
  revoke();
  assert.doesNotMatch(root.text, /汇总丁|15:18|已经交回/);
});

test('42 · a folded draft keeps its timestamp when moved inline, without preparing it again', async ctx => {
  const { root, check } = await reopen(ctx, [prepared(5)]);
  assert.match(root.text, /已为你备好.*汇总己.*2026-12-28 15:17.*要紧/);
  root.querySelectorAll('button').find(b => 'aria-expanded' in b.attributes)!.click();
  assert.doesNotMatch(root.text, /已为你备好/);
  assert.match(root.text, /要紧.*汇总己.*2026-12-28 15:17/);
  assert.equal(root.text.split('15:17').length - 1, 1);
  await check();
});

test('42 · older drafts retain the original label and unfinished work has no delivery notice', async ctx => {
  const old = prepared(0);
  delete old.returnedAt;
  const { root, check } = await reopen(ctx, [old, { ...prepared(1), state: 'decision' }]);
  assert.equal(root.querySelectorAll('p').filter(p => p.text === '已经交回 · 请过目').length, 1);
  assert.doesNotMatch(root.text, /15:16|15:17|成果草稿/);
  await check();
});
