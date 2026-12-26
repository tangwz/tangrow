import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { readUsageLedger, summarizeUsage } from '../src/engine/usage';

const path = 'Projects/Atlas.md';
const prompt = { thread: 'main', goal: 'query', selected: [] };

async function setup() {
  const db = new IDBFactory();
  let local: unknown;
  const recipient = { id: 'codex', label: 'Fixture', model: 'fixture', recipient: 'local', isDefault: true };
  const files = new Map([[path, 'facts'], ['Work/Other.md', 'elsewhere'], ['Support/Bot memory.md', '## Your rules\nshort'],
    ['Support/Bot log/2026-12-12.md', '## What happened today\n- facts']]);
  const sent: string[] = [];
  const exclusions = { supportFolder: 'Support' };
  const host: BotHost = {
    vaultId: () => 'test', databases: () => db, loadLocal: () => structuredClone(local),
    saveLocal: (_, value) => { local = structuredClone(value); },
    connections: () => [recipient], today: () => '2026-12-26',
    index: () => ({
      tasks: [], original: () => undefined, laterTag: '', ready: true, exclusions,
      notes: [...files.keys()].map(path => ({ path, modified: 1 })),
      projects: [{ path: 'Projects/Atlas', notePath: path, name: 'Atlas', status: 'open', tasks: [], notes: [{ path }] }]
    }),
    note: path => files.has(path) ? { exclusions, revision: files.get(path) } : null,
    read: async path => files.has(path) ? { fields: null, body: files.get(path)! } : null,
    request: async (_, req, dispatch) => {
      await dispatch();
      sent.push(req.messages.at(-1)!.content);
      const json = req.messages.length === 1 ? { action: 'look', calls: [{ tool: 'search', query: 'facts' }] }
        : { action: 'finish', complete: true, blocks: [{ text: 'answer' }] };
      return { json, usage: { input: 7, output: 3 } };
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), { connection: 'codex', folders: [], memory: true, log: true }));
  return { bot, host, recipient, files, sent };
}

test('a one-off folder is never stored, permanent consent is undoable until a later access edit', async () => {
  const { bot, sent } = await setup();
  const q = bot.questions;
  const first = await q.prepare(prompt);
  assert.equal(first.kind, 'folders');
  assert.equal(sent.length, 0);
  await assert.rejects(q.send(first, { folders: [], remember: false }));
  assert.equal(sent.length, 0);
  const result = await q.send(await q.prepare(prompt), { folders: ['Projects'], remember: false });
  assert.equal(result.outcome?.state, 'done');
  assert.deepEqual(bot.grants?.folders, []);
  assert.match(sent.join(''), /Atlas/);
  const saved = await q.send(await q.prepare(prompt), { folders: ['Work'], remember: true });
  assert.deepEqual(bot.grants?.folders, ['Work']);
  assert.equal(q.undo(saved), true);
  assert.deepEqual(bot.grants?.folders, []);
  const again = await q.send(await q.prepare(prompt), { folders: ['Projects'], remember: true });
  assert.ok(await bot.confirm(await bot.review(), { ...bot.grants!, folders: ['Work'] }));
  assert.equal(q.undo(again), false);
  assert.deepEqual(bot.grants?.folders, ['Work']);
});

test('old preview-only access and a changed recipient cannot send', async () => {
  const { host, recipient, bot, sent } = await setup();
  const q = bot.questions;
  const plan = await q.prepare({ ...prompt, selected: [path] });
  recipient.model = 'changed';
  await assert.rejects(q.send(plan));
  assert.equal(sent.length, 0);
  recipient.model = 'fixture';
  host.saveLocal('', { ...bot.grants, model: 'fixture', recipient: 'local', version: 1 });
  assert.equal(createBot(host)!.questions.ready(), false);
});

test('selected content must match preview, and ordinary lookup is confined to its project without memory', async () => {
  const { bot, files, sent } = await setup();
  const q = bot.questions;
  const first = await q.prepare({ ...prompt, selected: [path] });
  assert.equal(first.kind, 'selected');
  files.set(path, 'new facts');
  await assert.rejects(q.send(first));
  assert.equal(sent.length, 0);
  const chat = await q.prepare({ ...prompt, thread: 'chat-1', anchor: path });
  assert.equal(chat.kind, 'direct');
  await q.send(chat);
  assert.match(sent.join(''), /Atlas/);
  assert.doesNotMatch(sent.join(''), /short|Support|Other/);
});

test('local questions, steps and drafts survive reload, and removal clears them', async () => {
  const { host, bot } = await setup();
  const q = bot.questions;
  await q.load('main');
  await q.send(await q.prepare({ ...prompt, selected: [path] }));
  q.draft('main', 'unsubmitted');
  await q.flush();
  bot.stop();
  const next = createBot(host)!;
  const thread = await next.questions.load('main');
  assert.equal(thread.draft, 'unsubmitted');
  assert.equal(thread.turns[0]!.outcome!.read[0]!.path, path);
  await next.remove();
  assert.ok(await next.confirm(await next.review(), { connection: 'codex', folders: [], memory: false, log: false }));
  assert.deepEqual((await next.questions.load('main')).turns, []);
});

test('Bot usage is separate from ordinary chat and manual organizing', () => {
  const now = Date.now();
  const ledger = readUsageLedger(['bot', 'chat'].map(taskId => ({ at: now, provider: 'codex', taskId, input: 3, output: 1 })));
  const summary = summarizeUsage(ledger, null);
  assert.deepEqual(summary.byKind.map(group => group.key).sort(), ['bot', 'chat']);
  assert.deepEqual(summary.byTask, []);
});
test('changing a selected source after rechecking the card cannot substitute a different body', async () => {
  const { bot, host, sent } = await setup();
  const q = bot.questions;
  const plan = await q.prepare({ ...prompt, selected: [path] });
  const original = host.read;
  let count = 0;
  host.read = async file => ++count === 1 ? original(file) : { body: 'unreviewed body', fields: null };
  const result = await q.send(plan);
  assert.equal(result.outcome?.state, 'excluded');
  assert.equal(sent.length, 0);
});

test('stop propagates to an in-flight request, retains draft and never resends earlier replies', async () => {
  const { bot, host } = await setup();
  const q = bot.questions;
  const plan = await q.prepare({ ...prompt, selected: [path] });
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  host.request = async (_, req, dispatch) => {
    await dispatch();
    release();
    await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }));
    throw Error();
  };
  const result = q.send(plan);
  await running;
  q.stop();
  assert.equal((await result).outcome?.state, 'stopped');
  const saved = await q.load('main');
  assert.deepEqual(saved.selected, [path]);
  assert.equal(saved.draft, 'query');
  assert.equal(q.busy, undefined);
});
