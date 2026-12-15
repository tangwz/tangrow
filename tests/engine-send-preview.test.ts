import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { SendPreviewModal as ModalClass } from '../src/engine/send-preview';
import type { ContextPreview } from '../src/engine/context';

// A minimal Obsidian stub: elements keep their text, modals open and close synchronously, settings keep buttons.
const OBSIDIAN_STUB = `
class El {
  constructor(tag, text = '') { this.tag = tag; this.textContent = text; this.children = []; this.classes = new Set(); }
  createEl(tag, options = {}) { const child = new El(tag, options.text ?? ''); (options.cls ?? '').split(' ').filter(Boolean).forEach((c) => child.classes.add(c)); this.children.push(child); return child; }
  createSpan(options = {}) { return this.createEl('span', options); }
  createDiv(options = {}) { return this.createEl('div', options); }
  addClass(...names) { names.forEach((n) => this.classes.add(n)); }
  empty() { this.children = []; }
  get text() { return [this.textContent, ...this.children.map((c) => c.text)].join(' ').replace(/\\s+/g, ' ').trim(); }
}
export class Modal {
  constructor(app) { this.app = app; this.contentEl = new El('div'); this.title = ''; this.isOpen = false; }
  setTitle(title) { this.title = title; return this; }
  open() { this.isOpen = true; globalThis.lastModal = this; this.onOpen(); }
  close() { if (!this.isOpen) return; this.isOpen = false; this.onClose(); }
}
export class Setting {
  constructor(container) { this.container = container; container.buttons = container.buttons ?? []; }
  addButton(configure) {
    const button = { label: '', cta: false, handler: null,
      setButtonText(text) { this.label = text; return this; }, setCta() { this.cta = true; return this; }, onClick(handler) { this.handler = handler; return this; } };
    configure(button);
    this.container.buttons.push(button);
    return this;
  }
}
`;

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  absWorkingDir: repository,
  stdin: { contents: "export { SendPreviewModal } from './src/engine/send-preview';", resolveDir: repository, loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22',
  plugins: [{ name: 'stub-obsidian', setup(builder) {
    builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'stub' }));
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: OBSIDIAN_STUB, loader: 'js' }));
  } }]
});
const moduleObject: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(moduleObject, moduleObject.exports, createRequire(import.meta.url));
const { SendPreviewModal } = moduleObject.exports as { SendPreviewModal: typeof ModalClass };

interface StubModal { title: string; isOpen: boolean; contentEl: { text: string; buttons: Array<{ label: string; cta: boolean; handler: () => void }> }; close(): void }
const lastModal = (): StubModal => (globalThis as unknown as { lastModal: StubModal }).lastModal;

const PREVIEW: ContextPreview = {
  notes: [{ path: 'Notes/Idea.md', title: 'Idea', role: 'source', sent: 'full', tokens: 120, suspicious: true }],
  blocks: [],
  titleOnly: [{ path: '90-Archive/Old.md', title: 'Old', reason: 'archive-folder' }],
  trimmed: [{ path: 'Notes/Long.md', title: 'Long', role: 'similar-card', tokens: 9000 }],
  missing: [],
  omitted: [],
  targets: [{ path: 'Journal/2026-12-09.md', role: 'journal' }],
  estimatedTokens: 180,
  available: 14500
};

test('the send preview lists what goes where and sends only on confirm', async () => {
  const answer = new SendPreviewModal({} as never, PREVIEW, 'OpenAI · gpt-5.5', 'zh-CN').ask();
  const modal = lastModal();
  assert.equal(modal.title, '发送给模型？');
  const text = modal.contentEl.text;
  for (const expected of ['服务：OpenAI · gpt-5.5', '笔记数据约 180 个输入 token（上限 14500）', 'Idea', '全文', '含疑似指令', 'Old', 'Long', 'Journal/2026-12-09.md']) {
    assert.ok(text.includes(expected), `preview shows ${expected}`);
  }
  const send = modal.contentEl.buttons.find((button) => button.cta)!;
  assert.equal(send.label, '发送');
  send.handler();
  assert.deepEqual(await answer, { send: true, omit: new Set() });
  assert.equal(modal.isOpen, false);
});

test('notes that only give due tasks are shown and can be unchecked', async () => {
  const preview: ContextPreview = { ...PREVIEW, blocks: [{ id: 'tasks', label: 'Open tasks', tokens: 40, sources: [{ path: '10-Life/Tasks.md', title: 'Tasks' }, { path: 'Notes/Idea.md', title: 'Idea' }] }] };
  const modal = new SendPreviewModal({} as never, preview, 'Kimi', 'en');
  const answer = modal.ask();
  assert.ok(lastModal().contentEl.text.includes('Tasks taken from (only the task lines are sent)'));
  const boxes = (modal as unknown as { boxes: Array<{ value: string; checked: boolean }> }).boxes;
  assert.deepEqual(boxes.map((box) => box.value), ['Notes/Idea.md', '10-Life/Tasks.md'], 'a note already listed is not repeated');
  boxes[1]!.checked = false;
  lastModal().contentEl.buttons.find((button) => button.cta)!.handler();
  assert.deepEqual(await answer, { send: true, omit: new Set(['10-Life/Tasks.md']) });
});

test('a note whose quoted task lines look like instructions is marked in the preview', async () => {
  const preview: ContextPreview = { ...PREVIEW, notes: [], blocks: [{ id: 'tasks', label: 'Open tasks', tokens: 40, sources: [{ path: '10-Life/Odd.md', title: 'Odd', suspicious: true }] }] };
  const modal = new SendPreviewModal({} as never, preview, 'Kimi', 'en');
  void modal.ask();
  assert.ok(lastModal().contentEl.text.includes('Odd · Contains text that looks like instructions'), lastModal().contentEl.text);
  lastModal().contentEl.buttons.find((button) => !button.cta)!.handler();
});

test('cancelling or closing the send preview never sends', async () => {
  const cancelled = new SendPreviewModal({} as never, PREVIEW, 'Kimi', 'en').ask();
  lastModal().contentEl.buttons.find((button) => button.label === 'Cancel')!.handler();
  assert.deepEqual(await cancelled, { send: false });

  const dismissed = new SendPreviewModal({} as never, PREVIEW, 'Kimi', 'en').ask();
  lastModal().close();
  assert.deepEqual(await dismissed, { send: false });
});

test('stopping the run closes an open send preview without sending', async () => {
  const controller = new AbortController();
  const stopped = new SendPreviewModal({} as never, PREVIEW, 'Kimi', 'en').ask(controller.signal);
  const modal = lastModal();
  assert.equal(modal.isOpen, true);
  controller.abort();
  assert.deepEqual(await stopped, { send: false });
  assert.equal(modal.isOpen, false, 'the stopped run leaves no dialog behind');

  const already = new AbortController();
  already.abort();
  const before = lastModal();
  assert.deepEqual(await new SendPreviewModal({} as never, PREVIEW, 'Kimi', 'en').ask(already.signal), { send: false });
  assert.equal(lastModal(), before, 'a run stopped before its preview opens shows none');
});

test('Wiki previews distinguish titles and link-only paths from write targets', async () => {
  const answer = new SendPreviewModal({} as never, {
    ...PREVIEW,
    catalogueTitles: ['Previous topic'],
    targets: [
      { path: 'Resources/Wiki to update.md', role: 'wiki' },
      { path: 'Resources/Cited note.md', role: 'wiki-citation' },
      { path: 'Resources/Neighbor topic.md', role: 'wiki-related' }
    ]
  }, 'Fixture service', 'en').ask();
  const modal = lastModal();
  assert.match(modal.contentEl.text, /Sent by title only Old Previous topic/u);
  assert.match(modal.contentEl.text, /Write targets \(path only\) Resources\/Wiki to update.md Link targets \(path only\) Resources\/Cited note.md Resources\/Neighbor topic.md/u);
  modal.close();
  assert.deepEqual(await answer, { send: false });
});
