import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot, type Bot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { results } from '../src/bot/view/brief';
import { translator } from '../src/bot/view/labels';
import { dayKey } from '../src/model';
import { ViewElement } from './fixtures/bot-view';

const plan = 'Work/Plan.md';
const capture = 'Work/Capture.md';
const yesterday = '2026-12-27';
const today = '2026-12-28';
const tomorrow = '2026-12-29';

interface Selection {
  prepare: number[];
  possibleDone: { task: number; source: number }[];
}

async function fixture(ctx: TestContext, lines: string[], reply: Selection, statement?: string) {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const now = new Date(2026, 11, 28, 9);
  const calls: string[] = [];
  const actions: string[] = [];
  const tasks = lines.map((text, line) => ({ text, line, path: plan, done: false }));
  const notes = [{ path: plan, modified: now.getTime() - 30 * 86400000 }];
  const captureFields = { tangrow_kind: 'capture' };
  const sources = statement ? [{ path: capture, modified: now.getTime() - 86400000, fields: captureFields }] : [];
  let quiet = false;
  const host: BotHost = {
    today: () => dayKey(now.getTime()), databases: () => db, vaultId: () => 'task9',
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ id: 'stub', recipient: 'synthetic', model: 'mock', label: 'test', isDefault: true }],
    automatic: { now: () => now, desktop: () => true, watch: () => () => {}, quiet: () => quiet },
    index: () => ({ ready: true, exclusions: {}, laterTag: 'later', projects: [], notes: [...notes, ...sources],
      tasks, original: task => '- [ ] ' + task.text }),
    note: path => ({ revision: 'one', exclusions: {}, fields: sources.find(source => source.path === path)?.fields }),
    read: async path => {
      if (path === plan) return { body: lines.map(line => '- [ ] ' + line).join('\n'), fields: null };
      return path === capture && statement ? { body: statement, fields: captureFields } : null;
    },
    pile: { preparing: job => job(), exclusive: job => job() } as NonNullable<BotHost['pile']>,
    assignment: {
      destination: tag => ({ overview: plan, inbox: 'Inbox', tag }), overview: async () => assert.fail(),
      apply: async action => { actions.push(action.kind); }
    },
    request: async (_, req, dispatch) => {
      await dispatch();
      calls.push(req.messages[0]!.content);
      return { usage: { input: 1, output: 1 }, json: req.system.startsWith('Rank')
        ? { order: [], planToday: [], firstTask: 0, firstStep: '', ...reply }
        : { action: 'finish', complete: true, blocks: [{ text: '合成草稿', evidence: [] }], missing: '' } };
    }
  };
  const bot = createBot(host)!;
  const grants = { connection: 'stub', folders: ['Work'], memory: false, log: false };
  assert.ok(await bot.confirm(await bot.review(grants), grants, true, false, { proactive: true }));
  async function open(current: Bot) {
    await current.delegate.restore();
    current.briefs.start();
    await ctx.waitFor(() => assert.equal(current.briefs.page(false)?.day, host.today()));
    // Drive preparation separately so we can inspect the first morning brief before the next job.
    quiet = true;
    current.start();
    quiet = false;
    const ownerDocument = Object.assign(new EventTarget(), {
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
    });
    const root = Object.assign(new ViewElement(), { ownerDocument });
    const view = results(root as unknown as HTMLElement, current, translator(() => 'en'), assert.fail, false);
    await ctx.waitFor(() => assert.match(root.text, /Refresh brief/));
    return { root, close() { view.destroy(); current.stop(); } };
  }
  return { bot, host, open, now, calls, actions };
}

test('21 · the brief cites the capture only for the invoice and remembers Not yet after reopening', async ctx => {
  const lines = ['提交发票 📅 ' + yesterday, '核对旧清单 ⏳ 2026-11-28'];
  const { bot, host, open, calls, actions } = await fixture(ctx, lines,
    { prepare: [], possibleDone: [{ task: 1, source: 1 }, { task: 2, source: 99 }] }, '发票交了');
  const { root, close } = await open(bot);
  try {
    const input = JSON.parse(calls[0]!);
    assert.deepEqual(input.tasks, lines.map((text, i) => ({ id: i + 1, raw: '- [ ] ' + text })));
    assert.deepEqual(input.statements, [{ source: 1, quote: '发票交了' }]);
    assert.deepEqual(bot.briefs.page(false)?.visible.map(t => t.completed?.path), [capture, undefined]);
    assert.equal(root.all().filter(el => el.textContent === 'Is this task finished?').length, 1);
    assert.ok(root.text.includes('发票交了 · ' + capture));
    root.querySelectorAll('button').find(b => b.text === 'Not yet')!.click();
    await ctx.waitFor(() => assert.doesNotMatch(root.text, /Is this task finished/));
  } finally { close(); }
  const restored = await open(createBot(host)!);
  try {
    assert.match(restored.root.text, /提交发票.*核对旧清单/u);
    assert.doesNotMatch(restored.root.text, /Is this task finished|发票交了/u);
    assert.equal(calls.length, 1);
    assert.deepEqual(actions, []);
  } finally { restored.close(); }
});

test('21 · a planned date alone lets the brief ask about the invoice, but an undated invoice is omitted', async ctx => {
  for (const planned of [true, false]) {
    // Keep another task in scope so both briefs can return the same capture.
    const lines = ['核对旧清单 ⏳ 2026-11-28', planned ? '提交发票 ⏳ ' + yesterday : '提交发票'];
    const { bot, open, calls, actions } = await fixture(ctx, lines,
      { prepare: [], possibleDone: planned ? [{ task: 2, source: 1 }] : [] }, '发票交了');
    const { root, close } = await open(bot);
    try {
      assert.equal(calls.length, 1);
      const input = JSON.parse(calls[0]!);
      const included = planned ? lines : lines.slice(0, 1);
      assert.deepEqual(input.tasks, included.map((text, i) => ({ id: i + 1, raw: '- [ ] ' + text })));
      assert.deepEqual(input.statements, [{ source: 1, quote: '发票交了' }]);
      const invoice = bot.briefs.page(false)?.visible.find(t => t.raw.includes('提交发票'));
      if (planned) {
        assert.ok(invoice);
        assert.equal(invoice.planned, yesterday);
        assert.equal(invoice.due, null);
        assert.equal(invoice.completed?.path, capture);
        assert.ok(root.text.includes('发票交了 · ' + capture));
      } else assert.equal(invoice, undefined);
      assert.equal(root.all().filter(el => el.textContent === 'Is this task finished?').length, planned ? 1 : 0);
      assert.deepEqual(actions, []);
    } finally { close(); }
  }
});

test('42 · three tasks today and two tomorrow use one brief and three drafts, visible on next startup', async ctx => {
  const lines = ['汇总甲', '汇总乙', '汇总丙', '汇总丁', '汇总戊'].map((name, i) => name + ' ⏳ ' + (i < 3 ? today : tomorrow));
  const { bot, host, open, now, calls, actions } = await fixture(ctx, lines, { prepare: [1, 2, 3, 4, 5], possibleDone: [] });
  const { close } = await open(bot);
  const checkAt = async (hour: number, minute: number, expected: number[]) => {
    now.setHours(hour, minute);
    for (let i = 0; i < 4; i++) await bot.proactive.tick();
    assert.deepEqual(bot.delegate.list.map(d => d.patch.line).sort(), expected);
    assert.deepEqual(calls.slice(1).map(content => lines.findIndex(line => content.includes(line))), expected);
    assert.equal((await bot.briefs.usage()).used, 1 + expected.length);
  };
  try {
    assert.deepEqual(JSON.parse(calls[0]!).tasks, lines.map((text, i) => ({ id: i + 1, raw: '- [ ] ' + text })));
    await checkAt(9, 0, [0, 1]);
    await checkAt(14, 59, [0, 1]);
    await checkAt(15, 0, [0, 1, 3]);
    await checkAt(18, 0, [0, 1, 3]);
    assert.ok(bot.delegate.list.every(d => d.state === 'returned' && d.patch.original === d.patch.after));
    assert.equal(bot.delegate.list.find(d => d.patch.line === 3)?.preparation?.source, 'tomorrow');
  } finally { close(); }

  now.setDate(29);
  now.setHours(9);
  const restart = createBot(host)!;
  const restored = await open(restart);
  try {
    assert.equal(calls.length, 5);
    assert.equal(JSON.parse(calls[4]!).day, tomorrow);
    assert.equal(restart.delegate.unread, 3);
    assert.match(restored.root.text, /汇总丁[^汇]*Draft ready · Please review/u);
    for (let i = 0; i < 3; i++) await restart.proactive.tick();
    assert.deepEqual(calls.slice(5).map(content => lines.findIndex(line => content.includes(line))), [2, 4]);
    assert.deepEqual([...new Set(actions)], ['verify']);
  } finally { restored.close(); }
});
