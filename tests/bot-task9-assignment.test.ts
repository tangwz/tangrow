import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { assignments } from '../src/bot/view/assignments';
import { translator } from '../src/bot/view/labels';
import { QuestionView } from '../src/bot/view/question';
import { relayCard } from '../src/bot/view/relay';
import { applyAssignment } from '../src/engine/assignment';
import type { EngineHost } from '../src/engine/types';
import { parseTaskDisplay } from '../src/task-display';
import { ViewElement } from './fixtures/bot-view';

const overview = 'Work/Tasks.md';
const goal = '给第二章列个提纲';
const today = '2026-12-28';
const t = translator(() => 'en');

async function fixture(ctx: TestContext, day = today) {
  const original = '- [ ] 给第二章列提纲 ⏳ ' + day;
  const before = '# Tasks\r\n' + original + '\r\nTail';
  const files = new Map([[overview, before]]);
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const overviewAtDispatch: string[] = [];
  const engine: EngineHost = {
    read: async path => files.get(path) ?? null,
    allowTaskEdit: () => true,
    split: body => ({ body, fields: null }),
    serialize: (fields, body) => JSON.stringify(fields) + body,
    processFrontMatter: async () => assert.fail(), saveRecord: async () => assert.fail(), trash: async () => assert.fail(),
    create: async (path, body, valid) => {
      assert.ok(valid?.() && !files.has(path));
      files.set(path, body);
    },
    replace: async (path, current, next, valid) => {
      if (!valid?.() || files.get(path) !== current) return false;
      files.set(path, next);
      return true;
    }
  };
  const lines = () => files.get(overview)!.split('\r\n');
  const host: BotHost = {
    vaultId: () => 'synthetic', today: () => today, databases: () => db,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ id: 'test', recipient: 'mock', model: 'fake', label: 'test', isDefault: true }],
    assignment: {
      destination: tag => ({ overview, inbox: 'Inbox', tag }), overview: engine.read,
      apply: (action, dest, guard) => applyAssignment(engine, action, dest, guard)
    },
    index: () => ({
      ready: true, projects: [], laterTag: 'later', exclusions: {},
      notes: [...files.keys()].map(path => ({ path, modified: 1 })),
      tasks: lines().flatMap((raw, line) => raw.startsWith('- [ ] ')
        ? [{ path: overview, line, text: raw.slice(6), done: false }] : []),
      original: task => lines()[task.line]
    }),
    taskItems: () => host.index().tasks.map(task => ({
      ...task, key: String(task.line), label: task.text, display: parseTaskDisplay(task.text),
      projects: [], areas: [], pending: false, noteName: 'Tasks', modified: 1, status: ' ', inSortScope: true
    })),
    note: () => ({ exclusions: {}, revision: 'fixture' }),
    read: async path => ({ fields: null, body: files.get(path)! }),
    request: async (_, _request, dispatch) => {
      await dispatch();
      overviewAtDispatch.push(files.get(overview)!);
      return { usage: { input: 1, output: 1 }, json: { action: 'finish', complete: true, missing: '',
        blocks: [{ text: '合成提纲', evidence: [] }], nextOwner: 'bot', nextStep: '展开要点' } };
    }
  };
  const bot = createBot(host)!;
  ctx.after(() => bot.stop());
  assert.ok(await bot.confirm(await bot.review(), { connection: 'test', folders: ['Work'], memory: false, log: false }));
  return { bot, original, before, files, overviewAtDispatch };
}

function button(root: ViewElement, label: string) {
  const control = root.all().find(el => el.tag === 'button' && el.text === label);
  assert.ok(control && !control.disabled, label + ': ' + root.text);
  return control;
}

for (const choice of ['existing', 'not this task', 'new'] as const) {
  test('46 · main thread assignment preview and explicit start · ' + choice, async ctx => {
    const { bot, original, before, files, overviewAtDispatch } = await fixture(ctx);
    const thread = new ViewElement();
    const card = new ViewElement();
    const ui = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
    const view = new QuestionView(thread as unknown as HTMLElement, ui, bot.questions, t, () => {}, () => {},
      undefined, undefined, undefined, (seed, draft, target) => {
        const close = assignments(card as unknown as HTMLElement, bot, ui, t, seed, target, false, undefined, draft);
        ctx.after(() => close());
      }, undefined, undefined, undefined, undefined, bot);
    ctx.after(() => view.destroy());
    await bot.questions.load('main');
    const other = '核对午间活动清单';
    const input = thread.all().find(el => el.tag === 'textarea')!;
    input.value = choice === 'new' ? '/交办 ' + other : goal;
    input.dispatchEvent(new Event('input'));
    thread.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();

    const unchanged = () => {
      assert.deepEqual([...files], [[overview, before]]);
      assert.deepEqual(overviewAtDispatch, []);
      assert.equal(bot.delegate.list.length, 0);
    };
    if (choice === 'new') {
      unchanged();
      button(card, 'None of these · Add a new task').click();
    } else {
      await ctx.waitFor(() => button(card, 'Add tag and start'));
      assert.match(card.text, /Only add the tag\. No new task\./);
      assert.deepEqual(card.querySelectorAll('pre').map(el => el.text), [original, '+ ' + original.replace(' ⏳', ' #bot ⏳')]);
      unchanged();
      if (choice === 'not this task') button(card, 'Not this task').click();
    }
    const reuse = choice === 'existing';
    const start = await ctx.waitFor(() => button(card, reuse ? 'Add tag and start' : 'Create and start'));
    const append = '- [ ] ' + (choice === 'new' ? other : goal) + ' #bot';
    const expected = reuse ? before.replace(' ⏳', ' #bot ⏳') : before + '\r\n' + append + '\r\n';
    if (!reuse) {
      assert.match(card.text, /End of task overview/);
      assert.deepEqual(card.querySelectorAll('pre').map(el => el.text), ['+ ' + append]);
    }
    unchanged();
    start.click();
    await ctx.waitFor(() => button(card, 'Review before saving'));
    assert.deepEqual([...files], [[overview, expected]]);
    assert.deepEqual(overviewAtDispatch, [expected]);
    assert.equal(bot.delegate.list.length, 1);
  });
}

for (const day of [today, '2026-12-31']) {
  test('44 · reply on the relay card, remove and restore the user step · ' + day, async ctx => {
    const { bot, files, overviewAtDispatch } = await fixture(ctx, day);
    const [row] = bot.delegate.outlineMatches(goal);
    assert.ok(row);
    const { draft } = await (await bot.delegate.preview(goal, row)).decide('once', []);
    await bot.delegate.collection(draft!).approve();
    const saved = [...files];
    const main = new ViewElement();
    relayCard(main as unknown as HTMLElement, bot.relays, bot.relays.list[0]!, t);
    const reply = async (text: string) => {
      const input = main.all().find(el => el.attributes.placeholder === 'Reply to replace the next step')!;
      input.value = text;
      input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
      await ctx.waitFor(() => assert.ok(main.text.includes(' · ' + text)));
      assert.deepEqual([...files], saved);
      assert.equal(overviewAtDispatch.length, 1);
    };
    await reply('先把第二节和第三节的顺序调一下');
    button(main, 'Start');
    const own = '顺序我自己来调';
    await reply(own);
    assert.ok(!main.all().some(el => el.tag === 'button' && el.text === 'Start'));
    const question = day === today ? 'Do it now?' : 'Plan for today?';
    assert.ok(main.text.includes(question));
    const details = new ViewElement();
    relayCard(details as unknown as HTMLElement, bot.relays, bot.relays.list[0]!, t, true);
    button(details, 'No thanks').click();
    await ctx.waitFor(() => assert.match(details.text, /Next step removed/));
    assert.equal(bot.relays.list[0]!.relay?.next, undefined);
    assert.deepEqual([...files], saved);
    button(details, 'Restore previous step').click();
    await ctx.waitFor(() => assert.ok(details.text.includes(question)));
    assert.ok(details.text.includes('Next step · You · ' + own));
    assert.deepEqual([...files], saved);
    assert.equal(overviewAtDispatch.length, 1);
  });
}
