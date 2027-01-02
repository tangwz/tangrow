import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import type { Draft } from '../src/bot/drafts';
import { createBot, type Bot } from '../src/bot/entry';
import type { BotHost, TaskCards, ViewHost } from '../src/bot/host';
import type { Relays } from '../src/bot/relay';
import { translator } from '../src/bot/view/labels';
import { assignments } from '../src/bot/view/assignments';
import { QuestionView } from '../src/bot/view/question';
import { relayCard } from '../src/bot/view/relay';
import { taskActions } from '../src/bot/view/tasks';
import { ViewElement } from './fixtures/bot-view';

const t = translator(() => 'en');
const element = (root: ViewElement) => root as unknown as HTMLElement;
const logPath = (day: string) => 'Support/Bot 日志/2026-12-' + day + '.md';

async function setup() {
  const db = new IDBFactory();
  const storage = new Map<string, unknown>();
  const files = new Map([['Notes/Test.md', 'beacon private-note']]);
  const exclusions = { supportFolder: 'Support' };
  const reads: string[] = [];
  const requests: { payload: string; last: string }[] = [];
  const host: BotHost = {
    vaultId: () => 'synthetic', databases: () => db, today: () => '2026-12-26',
    loadLocal: key => structuredClone(storage.get(key)), saveLocal: (key, value) => storage.set(key, structuredClone(value)),
    connections: () => [{ id: 'fixture', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true }],
    index: () => ({
      tasks: [], original: () => undefined, laterTag: '', ready: true, exclusions, projects: [],
      // Older logs were synced last, so file modification order is the reverse of log order.
      notes: [...files.keys()].map((path, i) => ({ path, modified: 100 - i }))
    }),
    note: file => files.has(file) ? { exclusions, revision: '1' } : null,
    read: async file => {
      reads.push(file);
      return files.has(file) ? { fields: null, body: files.get(file)! } : null;
    },
    request: async (_, request, dispatch) => {
      await dispatch();
      requests.push({ payload: JSON.stringify(request), last: request.messages.at(-1)!.content });
      const json = requests.length === 1 ? { action: 'look', calls: [{ tool: 'search', query: 'beacon' }] }
        : requests.length === 2 ? { action: 'look', calls: [{ tool: 'read', note: 'N1' }, { tool: 'read', note: 'N2' }] }
        : { action: 'finish', complete: true, blocks: [{ text: 'Two entries' }] };
      return { json, usage: { input: 1, output: 1 } };
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), { connection: 'fixture', folders: [], memory: false, log: true }));
  const q = bot.questions;
  const opened: string[] = [];
  const ui: Partial<ViewHost> = { language: () => 'en', setIcon() {}, async revealSource(file) { opened.push(file); } };
  async function mount() {
    const root = new ViewElement();
    const view = new QuestionView(element(root), ui as ViewHost, q, t, () => {}, () => {});
    const thread = await q.load('main');
    const input = root.all().find(el => el.tag === 'textarea')!;
    const send = root.all().find(el => el.attributes['aria-label'] === 'Send question')!;
    return { view, root, input, send, thread };
  }
  return { files, reads, requests, opened, host, q, mount };
}

function type(input: ViewElement, text: string) {
  input.value = text;
  input.dispatchEvent(new Event('input'));
}

test('#222 history-only search opens the two dated log hits, not a newer private match', async context => {
  const { files, requests, reads, opened, q, mount } = await setup();
  files.set('Support/Bot 记忆.md', '## 你定的\n- private-rule');
  // Span multiple search batches. The latest day has the term only in a restricted section.
  for (let d = 10; d <= 25; d++) {
    const fact = d === 12 || d === 24 ? 'beacon event-' + d : 'other';
    files.set(logPath(String(d)), '## 今天发生的事\n- ' + fact + '\n## 记下的\n- beacon private-' + d);
  }
  const { root, view, input, send, thread } = await mount();
  context.after(() => view.destroy());
  type(input, '最近哪两天有记录？');
  send.click();
  await setImmediate();
  assert.deepEqual([reads, requests], [[], []]);
  const choice = root.all().find(el => el.textContent === 'Only check authorized Bot logs');
  assert.ok(choice);
  const finished = Promise.withResolvers<void>();
  const close = q.subscribe(() => { if (thread.turns[0]?.outcome) finished.resolve(); }, 'main');
  context.after(close);
  choice.click();
  await finished.promise;
  await q.flush();
  assert.equal(thread.turns[0]!.outcome!.state, 'done');
  assert.equal(requests.length, 3);
  for (const { payload } of requests) assert.doesNotMatch(payload, /private-/);
  assert.equal(new Set(reads).size, 16);
  assert.ok(reads.every(file => file.startsWith('Support/Bot 日志/')));
  assert.match(requests[1]!.last, /N1 \| 2026-12-24[\s\S]*N2 \| 2026-12-12/);
  assert.doesNotMatch(requests[1]!.last, /N3|event-/);
  assert.match(requests[2]!.last, /event-24[\s\S]*event-12/);
  assert.match(root.text, /Notes read · 0 · Log days · 2 · Steps · 3/);
  const sources = root.all().filter(el => el.tag === 'button' && el.text.startsWith('Log for '));
  for (const source of sources) source.click();
  assert.deepEqual(opened, [logPath('24'), logPath('12')]);
});

function composingEnter(input: ViewElement) {
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', ...flags });
    input.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
  }
}

test('#222 Enter in a stale composer warns before sending and keeps the other pane’s draft after reload', async context => {
  const { q, mount, host, requests } = await setup();
  const a = await mount(), b = await mount();
  context.after(() => { a.view.destroy(); b.view.destroy(); });
  type(a.input, '第一稿');
  type(b.input, '第二稿');
  composingEnter(a.input);
  assert.equal(a.input.value, '第一稿');
  a.input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  const alert = a.root.all().find(el => el.attributes.role === 'alert');
  assert.match(alert?.text ?? '', /Draft changed in another pane/);
  assert.equal(a.input.value, '第二稿');
  await q.flush();
  const saved = await createBot(host)!.questions.load('main');
  assert.deepEqual([saved.draft, saved.turns, requests], ['第二稿', [], []]);
});

test('#222 assignment clarification keeps the selected word across focus changes until explicit preview', async context => {
  const root = Object.assign(new ViewElement(), { isConnected: true });
  const draft: Draft = { id: 'pending', at: 0, goal: '校样', state: 'decision', changes: [],
    patch: { path: 'Notes/Test.md', line: 0, tag: 'bot', original: '- [ ] 校样', after: '- [ ] 校样 #bot' } };
  const previews: unknown[] = [];
  let starts = 0;
  const delegate = Object.assign(new EventTarget(), {
    list: [draft], needsReview: () => false, canUndo: () => false, question: () => undefined,
    async preview(_goal: string, _row: unknown, prior: Draft, _kind: unknown, reply: unknown) {
      previews.push({ id: prior.id, reply });
      const folders = [{ path: 'Notes', count: 1 }];
      return { patch: prior.patch, connection: { label: 'Fixture' }, folders, allowed: folders, suggestions: [],
        requiredPaths: [], priorText: '上一版', priorPaths: [], decide() { starts++; } };
    }
  });
  const bot = { delegate, relays: { completed: () => false }, briefs: { page: () => undefined } } as unknown as Bot;
  context.after(assignments(element(root), bot, {} as ViewHost, t, '', undefined, false, undefined, draft.id));
  const field = root.all().find(el => el.attributes['aria-label'] === 'What to change')!;
  assert.ok(root.all().some(el => el.tag !== 'textarea' && el.text === 'What to change'), 'the revision field has a visible title (#436)');
  type(field, 'yema');
  composingEnter(field);
  type(field, '页码');
  field.dispatchEvent(new Event('blur'));
  delegate.dispatchEvent(new Event('change'));
  field.dispatchEvent(new Event('focus'));
  assert.ok(root.all().includes(field));
  assert.equal(field.value, '页码');
  assert.deepEqual(previews, []);
  root.all().find(el => el.textContent === 'Continue with fresh access')!.click();
  await Promise.resolve();
  assert.deepEqual(previews, [{ id: draft.id, reply: { source: 'typed', text: '页码' } }]);
  assert.match(root.text, /Your answer · 页码/);
  assert.ok(root.all().some(el => el.textContent === 'Start' && !el.disabled));
  assert.ok(root.all().some(el => el.text === 'Unchecked, Bot cannot see the previous draft and writes a new one.'), 'says what leaving it unchecked means (#435)');
  assert.equal(starts, 0);
});

test('#222 the next-step reply replaces the step only on a separate Enter after selection', () => {
  const root = new ViewElement();
  const row = { path: 'Notes/Test.md', line: 0, original: '- [ ] 照片' };
  const draft: Draft = { id: 'filed', at: 0, goal: '照片', state: 'filed', changes: [],
    patch: { ...row, tag: 'bot', after: row.original }, relay: { row, version: '1', next: { owner: 'done', text: '' } } };
  const edits: string[][] = [];
  const service = {
    row: () => row, displayStep: () => draft.relay!.next, splits: { group: () => undefined },
    async change(_item: Draft, action: string, text: string) { edits.push([action, text]); }
  } as unknown as Relays;
  relayCard(element(root), service, draft, t);
  const reply = root.all().find(el => el.attributes['aria-label'] === 'Replace next step')!;
  type(reply, 'zhaopian');
  composingEnter(reply);
  type(reply, '照片');
  reply.dispatchEvent(new Event('blur'));
  reply.dispatchEvent(new Event('focus'));
  assert.deepEqual(edits, []);
  reply.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
  assert.deepEqual(edits, [['replace', '照片']]);
});

test('#222 IME search in task changes preserves the selection and waits for explicit review', () => {
  const rows = ['整理', '照片', '外出'].map((label, line) => ({
    path: 'Notes/Test.md', line, status: ' ', label, original: '- [ ] ' + label
  }));
  const batches: number[][] = [];
  const tasks: Partial<TaskCards> = {
    manualRows: () => rows,
    manualBatch: async edits => { batches.push(edits.map(item => item.line)); }
  };
  const root = new ViewElement();
  taskActions(element(root), t, tasks as TaskCards, rows[0]!, 'later');
  for (const index of [0, 1]) {
    const details = root.all().filter(el => el.tag === 'details')[index]!;
    Object.assign(details, { open: true });
    details.dispatchEvent(new Event('toggle'));
  }
  const search = root.all().find(el => el.attributes.type === 'search')!;
  const box = root.all().find(el => el.attributes.type === 'checkbox')!;
  Object.assign(box, { checked: true });
  box.dispatchEvent(new Event('change'));
  type(search, 'zhaopian');
  composingEnter(search);
  type(search, '照片');
  const matches = root.all().filter(el => el.attributes.type === 'checkbox');
  assert.equal(matches.length, 1);
  assert.ok('checked' in matches[0]! && matches[0].checked);
  assert.deepEqual(batches, []);
  root.all().find(el => el.textContent === 'Review task changes · 2')!.click();
  assert.deepEqual(batches, [[0, 1]]);
});
