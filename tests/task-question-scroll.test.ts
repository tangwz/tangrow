import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskOperations, ViewHost } from '../src/bot/host';
import type { Questions } from '../src/bot/questions';
import { QuestionView } from '../src/bot/view/question';
import { ViewElement } from './fixtures/bot-view';

class Feed extends ViewElement {
  scrollTop = 0;
  clientHeight = 300;
  get scrollHeight() {
    const tasks = this.children.some(el => el.attributes.class === 'tangrow-bot-task-cards');
    return (tasks ? 1200 : 0) + (this.text.includes('Offline answer') ? 550 : 400);
  }
  appendChild(el: ViewElement) { this.children.push(el); }
}

test('a long task approval stays mounted while the latest question, progress and answer stay in view', async () => {
  const root = new ViewElement();
  const feed = new Feed();
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    if (options?.cls !== 'tangrow-bot-feed') return create(options);
    root.children.push(feed);
    return feed;
  };
  const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  const thread = { turns: [] as unknown[], draft: 'Question', selected: [] };
  let notify = () => {};
  const pending = Promise.withResolvers<void>();
  const q = {
    label: () => 'Offline', ready: () => true, busy: '',
    failedFor(key: string) { assert.equal(key, 'main'); return false; },
    subscribe(fn: () => void) { notify = fn; return () => {}; },
    load: async () => thread, prepare: async () => ({ kind: 'direct' }),
    async send() {
      const turn = { question: thread.draft, selected: [], connection: 'Offline', at: 0 };
      thread.turns.push(turn);
      this.busy = 'main';
      notify();
      await pending.promise;
      this.busy = '';
      const outcome = { blocks: [{ text: 'Offline answer', evidence: [] }], steps: [], read: [], listed: [] };
      Object.assign(turn, { outcome });
      notify();
      return turn;
    }
  };
  const tasks = { revision: () => 1, today: () => '2026-12-27', receipts: () => [], pending: () => [] } as unknown as TaskOperations;
  const view = new QuestionView(root as unknown as HTMLElement, host, q as unknown as Questions, key => key, () => {}, () => {}, undefined, tasks);
  await new Promise(resolve => setImmediate(resolve));
  const card = feed.children.at(-1)!;
  assert.equal(card.attributes.class, 'tangrow-bot-task-cards');
  assert.equal(feed.scrollTop, feed.scrollHeight);
  root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(feed.children.at(-1), card);
  assert.match(feed.text, /Question.*Checking local sources/);
  assert.equal(feed.scrollTop, 100);
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(feed.text, /Offline answer/);
  assert.equal(feed.scrollTop, 250);
  assert.equal(feed.children.at(-1), card);
  view.destroy();
});
