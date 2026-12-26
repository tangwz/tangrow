import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['src/bot/view/pile-input.ts'], bundle: true, write: false, format: 'cjs', platform: 'node',
  alias: { obsidian: './tests/obsidian-mock.ts' }
});
const owner = { exports: {} as typeof import('../src/bot/view/pile-input') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

function field() {
  const queue: (() => void)[] = [];
  const input = Object.assign(new EventTarget(), {
    isConnected: true, ownerDocument: { defaultView: { setTimeout(fn: () => void) { queue.push(fn); } } },
    value: 'base', selectionStart: 4, selectionEnd: 4, setSelectionRange() {}
  });
  let draft = input.value;
  const tracker = owner.exports.trackPileInput(input as unknown as HTMLTextAreaElement, text => { draft = text; });
  const fire = (name: string, extra = {}) => input.dispatchEvent(Object.assign(new Event(name), extra));
  return { input, tracker, fire, draft: () => draft, settle: () => queue.splice(0).forEach(fn => fn()) };
}

test('starting a second composition flushes the confirmed first candidate before Escape', () => {
  const { input, tracker, fire, draft, settle } = field();
  fire('compositionstart');
  input.value = 'base你';
  fire('compositionend');
  fire('compositionstart');
  input.value += 'hao';
  fire('keydown', { key: 'Escape', isComposing: true });
  fire('compositionend');
  settle();
  assert.equal(draft(), 'base你');
  assert.equal(input.value, draft());
  assert.equal(tracker.composing, false);
});

test('a late compositionend and input cannot reinsert preedit text after losing focus', () => {
  const { input, fire, draft, settle } = field();
  fire('compositionstart');
  input.value = 'baseni';
  fire('compositionend');
  fire('blur');
  settle();
  assert.equal(input.value, 'base');
  input.value = 'baseni';
  fire('compositionend');
  fire('input');
  assert.equal(draft(), 'base');
  assert.equal(input.value, draft());
});
