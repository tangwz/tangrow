import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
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

test('Bot counts stay out of the tab layout beside the icon on narrow screens and allow the buttons to wrap', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const tabs = css.slice(css.indexOf('.tangrow-bot-view .tangrow-bot-tabs {'), css.indexOf('.tangrow-bot-view .tangrow-bot-thread {'));
  assert.match(tabs, /button\.tangrow-bot-action\s*\{[^}]*position:\s*relative/u);
  assert.match(tabs, /\.tangrow-bot-tabs \.tangrow-bot-badge\s*\{[^}]*position:\s*absolute[^}]*inset-inline-end:/u);
  const narrow = tabs.split('@container (max-width: 320px)')[1]!;
  assert.match(narrow, /flex-direction:\s*column/u);
  assert.match(narrow, /\.tangrow-bot-badge\s*\{[^}]*inset-block-start:[^}]*inset-inline:\s*calc\(50% \+/u);
  assert.match(narrow, /@container \(max-width: 220px\)\s*\{[^}]*flex-wrap:\s*wrap/u);
});

test('the interactive design and PRD call the Bot destination Tasks and keep delegation actions distinct', () => {
  const design = (name: string) => readFileSync(new URL('../docs/design/personal-agent-' + name + '-v1.html', import.meta.url), 'utf8');
  const ui = design('ui');
  const packed = /^const boards = (.*);$/mu.exec(ui)![1]!;
  const boards: Record<string, { html: string; is_interactive?: boolean }> = JSON.parse(packed);
  const board = (key: string) => gunzipSync(Buffer.from(boards[key]!.html, 'base64')).toString();
  for (const [key, from, to] of [['ProtoLean', 'x3', 't1'], ['Main', 's2a', 's4a']] as const) {
    const screens = JSON.parse(board(key)) as Record<string, string>;
    const tab = screens[from]!.split('data-action="go.' + to + '"')[1]?.split('</button>')[0];
    assert.match(tab ?? '', />任务<\/span>/u);
    assert.match(screens[to]!, />任务<\/h1>/u);
    assert.ok(screens[to]!.includes('交给 Bot'));
    assert.ok(ui.includes(to + ":'任务'"));
  }
  assert.match(board('English'), />Tasks<\/h1>/u);
  assert.ok(board('English').includes('Delegate to Bot'));
  for (const key of Object.keys(boards)) {
    const text = boards[key]!.is_interactive ? Object.values(JSON.parse(board(key))).join('') : board(key);
    assert.doesNotMatch(text, />(?:交办|Delegated)<\/(?:span|h1)>|返回交办|交办页签/u, key);
  }
  const prd = design('prd');
  assert.match(prd, /底部三个页签是「会话 \/ 任务 \/ 成果」/u);
  assert.ok(prd.includes('「任务」页签只看 Bot 接手的事'));
});
