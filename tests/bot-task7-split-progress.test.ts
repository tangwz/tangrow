import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, TaskCards, ViewHost } from '../src/bot/host';
import { taskKey } from '../src/bot/setup';
import type { Group } from '../src/bot/split';
import { changeSplits, readSplits } from '../src/bot/storage/splits';
import { save } from '../src/bot/store';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const parent = { path: 'Work/Plan.md', line: 1, original: '- [ ] 写报告' };
const children = ['收集资料', '列提纲'].map((title, line) => ({
  path: 'Work/Tasks.md', line, original: '- [ ] ' + title + ' [[Work/Plan]]'
}));
const question = '这件做完了吗？';

async function fixture(ctx: TestContext, options: Partial<Group> = {}) {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const connection = { id: 'test', model: 'mock', recipient: 'local', label: 'test', isDefault: true };
  const proposals: Parameters<TaskCards['submit']>[0][] = [];
  const lines = [parent, ...children].map(row => ({ ...row }));
  const host: BotHost = {
    vaultId: () => 'synthetic', databases: () => db, today: () => '2026-12-29',
    loadLocal: key => local.get(key), saveLocal: (key, value) => local.set(key, value),
    connections: () => [connection], note: () => ({ exclusions: {} }),
    request: async () => assert.fail('rendering must not request a model'),
    read: async () => assert.fail('rendering must not read note bodies'),
    assignment: {
      destination: tag => ({ tag, overview: 'Work/Tasks.md', inbox: 'Inbox' }),
      overview: async () => assert.fail(), apply: async () => assert.fail('unexpected write')
    },
    ...app({
      ItemView: class {}, registerIcon() {}, registerView() {}, language: () => 'zh-CN',
      tasks: { list: () => [], submit: async (proposal: Parameters<TaskCards['submit']>[0]) => { proposals.push(proposal); } }
    } as unknown as ViewHost),
    index: () => ({
      ready: true, laterTag: 'later', projects: [], exclusions: {},
      notes: ['Work/Plan.md', 'Work/Tasks.md'].map(path => ({ path, modified: 1 })),
      tasks: lines.filter(row => row.original.startsWith('- [ ]')).map(({ path, line, original }) =>
        ({ path, line, text: original.slice(6), done: false })),
      original: row => lines.find(item => taskKey(item) === taskKey(row))?.original
    }),
    checkedChild: (path, line) => lines.find(row => row.path === path && row.line === line)?.original
  };
  save(host, connection, { connection: connection.id, folders: [], memory: false, log: false }, true);
  // Existing local split records can predate optional first-step, dismissal and date fields.
  const group: Group = { id: 'split', parent, children, tag: 'bot', at: 1, length: 0, before: '', missing: false, ...options };
  await changeSplits(host, () => [group]);
  const bot = createBot(host)!;
  ctx.after(() => { bot.tab!.dispose(); bot.stop(); });
  await bot.splits.restore();
  const hint = (expanded?: { path: string; line: number }) => bot.tab!.taskHints(expanded).get(taskKey(parent));
  function detail() {
    const view = new ViewElement();
    bot.tab!.taskActions(view as unknown as HTMLElement, { ...parent, status: ' ', label: '写报告' }, 'later');
    return view;
  }
  function finish(index: number) {
    lines[index]!.original = lines[index]!.original.replace('[ ]', '[x]');
  }
  return { bot, host, hint, detail, group, finish, lines, proposals, local };
}

test('40 · a collapsed parent shows current progress and one completion question until dismissed', async ctx => {
  const { bot, host, hint, detail, group, finish, lines, proposals } = await fixture(ctx, { self: true });
  assert.match(hint() ?? '', /0\/2/);
  finish(1);
  assert.match(hint(children[0]) ?? '', /1\/2/);
  assert.doesNotMatch(hint()!, /做完了吗/);
  finish(2);
  for (let i = 0; i < 2; i++) {
    assert.match(hint() ?? '', /2\/2/);
    assert.equal(hint()!.split(question).length, 2);
    assert.equal(hint(parent), undefined);
    assert.equal(detail().text.split(question).length, 2);
  }
  assert.deepEqual(await readSplits(host), [group]);
  const card = detail();
  card.querySelectorAll('button').find(el => el.text === '先放着')!.click();
  await ctx.waitFor(() => assert.ok(bot.splits.group(parent)?.dismissed));
  await bot.splits.restore();
  assert.doesNotMatch(hint() ?? '', /做完了吗/);
  assert.doesNotMatch(detail().text, /做完了吗/);
  assert.equal(proposals.length, 0);
  assert.deepEqual(lines[0], parent);
});

test('40 · marking the parent still uses the existing review only from expanded details', async ctx => {
  const { hint, detail, finish, proposals, lines } = await fixture(ctx);
  finish(1);
  finish(2);
  assert.ok(hint()?.includes(question));
  assert.equal(proposals.length, 0);
  detail().querySelectorAll('button').find(el => el.text === '勾完成')!.click();
  await ctx.waitFor(() => assert.equal(proposals.length, 1));
  assert.deepEqual(proposals[0]!.edit, { kind: 'status', done: true });
  assert.equal(proposals[0]!.path, parent.path);
  assert.equal(proposals[0]!.line, parent.line);
  assert.deepEqual(lines[0], parent);
});

test('40 · a stale child, replaced parent or lost access cannot leave a progress hint', async ctx => {
  const { hint, lines, local } = await fixture(ctx);
  assert.ok(hint());
  for (const row of lines) {
    const before = row.original;
    row.original = '- [ ] 另一项';
    assert.equal(hint(), undefined);
    row.original = before;
  }
  assert.ok(hint());
  local.clear();
  assert.equal(hint(), undefined);
});

test('40 · the brief’s single first step keeps its own hint', async ctx => {
  const { bot, hint } = await fixture(ctx, { first: true, children: children.slice(0, 1) });
  assert.equal(hint(), undefined);
  ctx.mock.method(bot.relays, 'firstFor', () => [{ row: parent, step: { text: '先列提纲' }, progress: 0 }]);
  assert.match(hint() ?? '', /先列提纲/);
  assert.equal(hint(parent), hint());
});
