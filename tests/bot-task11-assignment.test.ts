import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { assignments } from '../src/bot/view/assignments';
import { translator } from '../src/bot/view/labels';
import { applyAssignment } from '../src/engine/assignment';
import type { EngineHost } from '../src/engine/types';
import { ViewElement } from './fixtures/bot-view';

const path = 'Work/Plan.md';
const original = '# Plan\r\n- [ ] 准备一下 ⏳ 2026-12-26  \r\nOther text\r\n';
const tagged = original.replace('准备一下', '准备一下 #bot');
const grants = { connection: 'test', folders: ['Work'], memory: false, log: false };

async function fixture() {
  let note = original;
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const requests: string[] = [];
  const engine: EngineHost = {
    allowTaskEdit: file => file === path,
    read: async file => file === path ? note : null,
    split: body => ({ body, fields: null }),
    replace: async (file, before, after, valid) => {
      if (file !== path || note !== before || !valid?.()) return false;
      note = after;
      return true;
    },
    create: async () => assert.fail(), trash: async () => assert.fail(),
    processFrontMatter: async () => assert.fail(), saveRecord: async () => assert.fail(), serialize: () => assert.fail()
  };
  const host: BotHost = {
    today: () => '2026-12-26', vaultId: () => 'task11', databases: () => db,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ id: 'test', label: 'Offline', isDefault: true, recipient: 'offline', model: 'mock' }],
    index: () => ({
      ready: true, notes: [{ path, modified: 1 }], exclusions: {}, projects: [], laterTag: 'later',
      tasks: [{ path, line: 1, text: '准备一下', done: false }], original: () => note.split('\r\n')[1]
    }),
    note: () => ({ exclusions: {} }), read: async () => ({ fields: null, body: note }),
    assignment: {
      destination: tag => ({ overview: 'Work/Overview.md', inbox: 'Inbox', tag }),
      overview: engine.read, apply: (action, dest, valid) => applyAssignment(engine, action, dest, valid)
    },
    request: async (_, request, dispatch) => {
      await dispatch();
      requests.push(JSON.stringify(request.messages));
      return { usage: { input: 1, output: 1 }, json: {
        action: 'finish', complete: false, missing: '先做哪一份？',
        blocks: [{ text: '再问一个问题？', evidence: [] }], options: ['短提纲', '短提纲', '详细报告', '其他']
      } };
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), grants));
  const row = bot.delegate.candidates('准备一下')[0]!;
  return { bot, row, requests, get note() { return note; }, edit(value: string) { note = value; } };
}

test('09 · cancelling an external action and selecting a clarification never authorize sending', async t => {
  const f = await fixture();
  t.after(() => f.bot.stop());
  const root = new ViewElement();
  const view: Partial<ViewHost> = { setIcon() {} };
  const open = (goal: string, row?: typeof f.row) => assignments(
    root as unknown as HTMLElement, f.bot, view as ViewHost, translator(() => 'en'), goal, row);
  async function shown(text: string) {
    for (let i = 0; i < 100 && !root.text.includes(text); i++) await setImmediate();
    assert.ok(root.text.includes(text), text + ' in ' + root.text);
  }
  const click = async (label: string) => {
    const button = root.querySelectorAll('button').find(el => el.text === label);
    assert.ok(button && !button.disabled, label + ' in ' + root.text);
    button.click();
    await setImmediate();
  };

  const close = open('把提纲发给同事');
  await click('None of these · Add a new task');
  await shown('I can only prepare content. I cannot use external services or send it for you.');
  await click('Cancel');
  close();
  assert.equal(f.note, original);
  assert.equal(f.requests.length, 0);

  t.after(open('准备一下', f.row));
  await shown('Work/Plan.md · 2');
  assert.match(root.text, /Only add the tag\. No new task/);
  assert.equal(f.note, original);
  assert.equal(f.requests.length, 0);
  await click('Add tag and start');
  await shown('先做哪一份？');
  assert.equal(f.note, tagged);
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(f.requests[0]!, /把提纲发给同事/);
  assert.deepEqual(root.text.match(/[?？]/gu), ['？']);
  assert.deepEqual(root.querySelectorAll('button').map(el => el.text).filter(text => text.startsWith('Choose · ')),
    ['Choose · 短提纲', 'Choose · 详细报告']);
  await click('Choose · 短提纲');
  await shown('Your selection · 短提纲');
  assert.equal(f.requests.length, 1);
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...grants, folders: [] }));
  await click('Start');
  await shown('Check the task, access and destination again');
  assert.equal(f.requests.length, 1);
  assert.equal(f.note, tagged);
});

test('36 · assignment undo preserves a later paragraph edit and refuses an edited task line', async t => {
  for (const sameLine of [false, true]) {
    const f = await fixture();
    t.after(() => f.bot.stop());
    const plan = await f.bot.delegate.preview('准备一下', f.row);
    const { draft } = await plan.decide('once', []);
    assert.ok(draft);
    assert.equal(f.note, tagged);
    const edited = sameLine ? tagged.replace('准备一下', '手改任务') : tagged.replace('Other text', '手改正文');
    f.edit(edited);
    if (sameLine) await assert.rejects(f.bot.delegate.undo(draft));
    else await f.bot.delegate.undo(draft);
    assert.equal(f.note, sameLine ? edited : original.replace('Other text', '手改正文'));
    assert.equal(f.requests.length, 1);
  }
});
