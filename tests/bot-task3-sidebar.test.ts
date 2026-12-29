import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Bot } from '../src/bot/entry';
import type { ViewHost } from '../src/bot/host';
import { assignments } from '../src/bot/view/assignments';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

test('activating Assign to Bot keeps keyboard focus in the chooser for the first Escape', async t => {
  const doc = { activeElement: null as ViewElement | null };
  const root = new ViewElement();
  Object.assign(root, { ownerDocument: doc, contains: (el: ViewElement) => root.all().includes(el) });
  t.mock.method(ViewElement.prototype, 'focus', function (this: ViewElement) { doc.activeElement = this; });
  const delegate = Object.assign(new EventTarget(), { list: [], candidates: () => [], restore: async () => {} });
  const close = assignments(root as unknown as HTMLElement, { delegate } as unknown as Bot, {} as ViewHost, translator(() => 'en'));
  t.after(() => close());
  await Promise.resolve();
  const assign = root.querySelectorAll('button').find(el => el.text === 'Assign to Bot…')!;
  assign.focus();
  assign.click();
  const field = root.querySelectorAll('textarea')[0]!;
  assert.equal(field.attributes['aria-label'], 'What should I prepare?');
  assert.equal(doc.activeElement, field);
});

test('Bot settings constrain the plain tag input to its card, even without an explicit type', () => {
  const rule = css.match(/\.tangrow-bot-view \.tangrow-bot-setting > input\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(rule, /max-width:\s*100%/u);
  assert.match(rule, /min-width:\s*0;/u);
  assert.match(rule, /box-sizing:\s*border-box/u);
});

test('the Bot connection field can grow vertically to display a long selected address', () => {
  const rule = css.match(/\.tangrow-bot-consent \.tangrow-bot-field select\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.doesNotMatch(rule, /appearance:/u, 'preserve the host picker and its keyboard controls');
  assert.match(rule, /height:\s*auto/u);
  assert.match(rule, /white-space:\s*normal/u);
  assert.match(rule, /overflow-wrap:\s*anywhere/u);
});
