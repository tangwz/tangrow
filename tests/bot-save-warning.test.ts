import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import type { Authorization } from '../src/bot/store';
import { Threads } from '../src/bot/threads';
import { registerLabels } from '../src/bot/view/labels';
import { BotPanel } from '../src/bot/view/panel';
import type { DraftComposition } from '../src/draft-composition';
import { ViewElement } from './fixtures/bot-view';

const grant: Authorization = { version: 1, questions: true, connection: 'test', model: 'mock', recipient: 'local',
  folders: ['Notes'], memory: false, log: false };

function storage(): BotHost {
  const db = new IDBFactory();
  return {
    databases: () => db, vaultId: () => 'warnings', today: () => '2026-12-29',
    loadLocal: key => key === 'tangrow-bot-v1' ? grant : null, saveLocal() {},
    connections: () => [{ id: 'test', model: 'mock', recipient: 'local', label: 'Mock', isDefault: true }],
    index: () => ({ ready: true, notes: [], projects: [], tasks: [], laterTag: '', original: () => undefined,
      exclusions: { supportFolder: 'Support' } }),
    note: () => null, read: async () => null,
    request: async (_, _request, dispatch) => {
      await dispatch();
      return { json: { action: 'finish', complete: true, blocks: [{ text: '已回答' }] }, usage: { input: 2, output: 1 } };
    }
  };
}

function beforeCommit(t: TestContext, run: (tx: IDBTransaction) => void) {
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function(this: IDBObjectStore, value: unknown, key: IDBValidKey) {
    const write = put.call(this, value, key);
    if (key === 'chat/A' || Array.isArray(key) && key[0] === 'main-thread' && key[1] === 'draft') {
      write.addEventListener('success', () => run(this.transaction));
    }
    return write;
  });
}

for (const key of ['main', 'chat/A']) {
  test(key + ' keeps a failed save visible across queued edits and overlapping commits', async t => {
    const host = storage();
    const changes: boolean[] = [], writing: boolean[] = [];
    const threads = new Threads(host, () => grant, () => changes.push(threads.failedFor(key)));
    await threads.load(key);
    beforeCommit(t, tx => {
      writing.push(threads.failedFor(key));
      if (writing.length === 1) tx.abort();
      if (writing.length === 2) threads.draft(key, 'newest');
    });
    threads.draft(key, 'initial');
    assert.deepEqual([threads.failedFor(key), threads.failed], [false, false]);
    await threads.flush();
    assert.deepEqual(changes, [true]);
    threads.draft(key, 'edit');
    threads.draft(key, 'edited');
    const queued = [threads.failedFor(key), threads.failed, threads.failedFor('chat/other')];
    await threads.flush();
    await threads.flush();
    assert.deepEqual(queued, [true, true, false]);
    assert.deepEqual(writing, [false, true, true]);
    assert.deepEqual(changes, [true, false]);
    assert.equal(threads.failed, false);
    assert.equal((await new Threads(host, () => grant).load(key)).draft, 'newest');
  });

  test(key + ' shows the alert on send, progress, completion and reopening until the answer is saved', async t => {
    registerLabels();
    const host = storage();
    const bot = createBot(host)!;
    const q = bot.questions;
    const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null }, contains: () => false,
      querySelector: () => null, removeClass() {} });
    const ui: Partial<ViewHost> = {
      language: () => 'zh-CN', setIcon() {}, subscribe: () => () => {}, observeStatusBar: () => undefined,
      composition: () => ({ flush() {}, dispose() {} } as DraftComposition),
      chat: (_, actions) => ({
        mount: body => actions.lookup!(body, () => ({ id: 'A', title: 'A', draft: '', selected: [], sent() {} })),
        destroy() {}, refresh() {}, showConversations() {}, startConversation() {}
      })
    };
    const mount = () => {
      const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
        ui as ViewHost, bot, new EventTarget());
      panel.mount();
      return panel;
    };
    const click = (label: string) => root.querySelectorAll('button').find(b => (b.attributes['aria-label'] || b.text) === label)!.click();
    const open = async () => {
      const main = await q.load('main');
      if (key === 'main') return main;
      click('普通会话');
      click('让糖果查找');
      return q.load(key);
    };
    const alert = () => root.all().some(el => el.attributes.role === 'alert' && el.text === '本机保存失败，请暂时保留这个标签页。');
    let panel = mount();
    t.after(() => { panel.destroy(); bot.stop(); });
    const thread = await open();
    beforeCommit(t, tx => tx.abort());
    q.draft(key, '问题');
    await q.flush();
    assert.ok(alert());
    const redraws: boolean[] = [];
    const off = q.subscribe(() => redraws.push(alert()), key);
    await q.send(await q.prepare({ thread: key, goal: thread.draft, selected: [] }));
    await q.flush();
    const input = root.querySelectorAll('textarea')[0]!;
    input.value = '下一题';
    input.dispatchEvent(new Event('input'));
    await q.flush();
    off();
    assert.deepEqual(redraws, [true, true, true]);
    assert.ok(alert());
    click('任务');
    click('会话');
    await open();
    assert.ok(alert());
    panel.destroy();
    panel = mount();
    await open();
    assert.ok(alert());
    const composer = root.querySelectorAll('textarea')[0]!;
    assert.equal(composer.value, '下一题');
    assert.match(root.text, /已回答/);
    composer.dispatchEvent(new Event('compositionstart'));
    composer.value += 'ni';
    composer.dispatchEvent(Object.assign(new Event('input'), { isComposing: true }));
    t.mock.restoreAll();
    await q.flush();
    assert.equal(alert(), false);
    assert.equal(root.querySelectorAll('textarea')[0], composer);
    assert.equal(composer.value, '下一题ni');
    const saved = await new Threads(host, () => grant).load(key);
    assert.deepEqual([saved.draft, saved.turns[0]?.question, saved.turns[0]?.outcome?.blocks[0]?.text], ['下一题', '问题', '已回答']);
  });
}

test('renewed or deferred access does not turn the next queued save into a storage warning', async () => {
  for (const blocked of [null, undefined]) {
    let access: Authorization | null | undefined = grant;
    const threads = new Threads(storage(), () => access);
    await threads.load('main');
    threads.draft('main', 'before');
    access = blocked;
    await threads.flush();
    assert.equal(threads.failedFor('main'), true);
    access = grant;
    threads.draft('main', 'after');
    assert.deepEqual([threads.failedFor('main'), threads.failed], [false, false]);
    await threads.flush();
    assert.equal(threads.failedFor('main'), false);
  }
});

test('an unread record stops warning once read, even before its first write commits', async t => {
  const host = storage();
  const databases = host.databases;
  host.databases = () => undefined;
  const threads = new Threads(host, () => grant);
  await threads.load('main');
  threads.draft('main', 'local');
  await threads.flush();
  assert.equal(threads.failedFor('main'), true);
  host.databases = databases;
  const writing: boolean[] = [];
  beforeCommit(t, () => writing.push(threads.failedFor('main')));
  const retry = threads.flush();
  assert.equal(threads.failedFor('main'), true);
  await retry;
  assert.deepEqual(writing, [false]);
  assert.equal((await new Threads(host, () => grant).load('main')).draft, 'local');
});

test('approving access again treats the next save as new, and says so again if it fails too', async t => {
  let current = grant;
  const changes: boolean[] = [];
  const threads: Threads = new Threads(storage(), expected => expected && expected !== current ? null : current,
    () => changes.push(threads.failedFor('main')));
  await threads.load('main');
  beforeCommit(t, tx => tx.abort());
  threads.draft('main', 'before');
  await threads.flush();
  assert.deepEqual(changes, [true]);
  current = { ...grant };
  threads.draft('main', 'after');
  assert.equal(threads.failedFor('main'), false);
  await threads.flush();
  assert.equal(threads.failedFor('main'), true);
  assert.deepEqual(changes, [true, true]);
});
