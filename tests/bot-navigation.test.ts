import assert from 'node:assert/strict';
import test from 'node:test';
import type { ItemView } from 'obsidian';
import type { Bot } from '../src/bot/entry';
import type { ViewHost } from '../src/bot/host';
import { BotPanel } from '../src/bot/view/panel';
import { registerLabels } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

test('the middle Bot button and heading name Tasks in both languages and describe only work for Bot', () => {
  registerLabels();
  const root = Object.assign(new ViewElement(), {
    ownerDocument: { activeElement: null }, contains: () => false, removeClass() {}
  });
  let locale = 'zh-CN';
  let update = () => {};
  const host = {
    language: () => locale, setIcon() {}, observeStatusBar() {},
    chat: () => ({ destroy() {} }),
    subscribe(fn: () => void) { update = fn; return () => {}; }
  } as unknown as ViewHost;
  const bot = {
    established: true, authorized: () => true, cancel() {}, waitingForDecision: 0,
    questions: { subscribe: () => () => {}, load: () => new Promise(() => {}) }, briefs: {}
  } as unknown as Bot;
  const view = new BotPanel({ contentEl: root } as unknown as ItemView, host, bot, new EventTarget());
  view.mount();
  const tabs = () => root.all().find(el => el.tag === 'nav' && el.attributes['aria-label'] === 'Bot')!.children;
  const verify = (names: string[], empty: string) => {
    assert.deepEqual(tabs().map(item => item.text), names);
    assert.deepEqual(tabs().map(item => (item as unknown as HTMLElement).title), names);
    assert.equal(tabs()[1]!.attributes['aria-pressed'], 'true');
    assert.equal(root.all().find(el => el.tag === 'h3')?.text, names[1]);
    assert.ok(root.text.includes(empty));
  };
  tabs()[1]!.click();
  verify(['会话', '任务', '成果'], '还没有交给 Bot 的任务。');
  locale = 'en';
  update();
  verify(['Chats', 'Tasks', 'Results'], 'No tasks for Bot yet.');
  view.destroy();
});
