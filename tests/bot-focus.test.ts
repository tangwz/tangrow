import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { AccessChanged } from '../src/bot/access';
import { bindPriorities } from '../src/bot/focus';

const choice = { connection: 'local', folders: [], memory: true, log: false };
async function fixture() {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const sent: string[] = [];
  const exclusions = { supportFolder: 'Support' };
  const fields = new Map<string, Record<string, unknown>>();
  const rows = ['Verify AC-4729', 'Email support', 'Submit [[Schedule]]'].map((title, line) =>
    ({ path: 'Tasks/' + line + '.md', text: title + ' 📅 2026-12-26', line, done: false }));
  const path = 'Project/Overview.md';
  const connection = { id: 'local', model: 'fixture', recipient: 'fixture', label: 'fixture', isDefault: true };
  const saved: string[] = [];
  const host: BotHost = {
    vaultId: () => 'test', databases: () => db, loadLocal: k => local.get(k),
    saveLocal: (k, v) => { local.set(k, structuredClone(v)); },
    connections: () => [connection], today: () => '2026-12-26',
    index: () => ({ ready: true, tasks: rows, original: task => '- [ ] ' + task.text, laterTag: '',
      projects: [{ name: 'Project summary', path: 'Project', notePath: path, status: 'open', tasks: rows, notes: [] }],
      notes: [...rows.map(r => r.path), path, 'Schedule.md'].map(path => ({ path, modified: 1 })), exclusions }),
    note: () => ({ exclusions }),
    currentFields: async path => ({ fields: fields.get(path) ?? null }),
    read: async () => assert.fail('metadata only'),
    request: async (_, req, dispatch) => {
      await dispatch();
      sent.push(req.messages[0]!.content);
      return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [] } };
    },
    memory: {
      path: () => 'Support/Bot memory.md', read: async () => null, folder: async () => {},
      submit: async (_, __, edit) => { saved.push(edit.replacement!); return 'receipt'; },
      receipts: () => [], undo: async () => false, log: async () => assert.fail()
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), choice, false, false, { calibrate: true }));
  const initial = bot.focus.initial()!;
  assert.deepEqual(initial.tasks, ['Verify AC-4729', 'Email support', 'Submit']);
  return { bot, initial, fields, path, host, saved, sent };
}

test('calibration is optional and unconfirmed drafts never enter a brief or a note', async () => {
  const { bot, initial, saved, sent } = await fixture();
  initial.editFocus('Local draft');
  initial.draft.about = 'Unsaved';
  assert.equal(bot.focus.initial(), initial);
  await bot.briefs.refresh(true);
  assert.doesNotMatch(sent[0]!, /Local draft|Unsaved|focus/);
  assert.deepEqual(saved, []);
  await assert.rejects(bot.focus.finish(initial, 'Late', 'Late'));
});

test('approved first priorities survive restart, require their live sources and are consumed once', async () => {
  const { bot, initial, fields, path, host, saved, sent } = await fixture();
  const input = 'Verify AC-4729\nEmail support about AC4729\nEmail support\nSubmit\nBuy milk';
  await bot.focus.finish(initial, 'Approved', input);
  assert.deepEqual(saved, ['- Approved']);
  bot.stop();
  fields.set('Tasks/0.md', { tangrow_ai: false });
  fields.set(path, { tangrow_status: 'archived' });
  fields.set('Schedule.md', { tangrow_ai: false });
  const next = createBot(host)!;
  await next.briefs.refresh(true);
  assert.equal(JSON.parse(sent[0]!).focus, 'Email support\nBuy milk');
  assert.doesNotMatch(sent[0]!, /4729|Project summary|Schedule/);
  await next.briefs.refresh(true);
  assert.equal(JSON.parse(sent[1]!).focus, undefined);
});

test('a changed link before dispatch aborts preparation and a failed attempt does not consume priorities', async () => {
  const { bot, initial, fields, host, sent } = await fixture();
  await bot.focus.finish(initial, '', 'Verify AC-4729');
  const request = host.request!;
  host.request = async (...args) => {
    fields.set('Schedule.md', { tangrow_ai: false });
    return request(...args);
  };
  await assert.rejects(bot.briefs.refresh(true), AccessChanged);
  assert.equal(sent.length, 0);
  await bot.briefs.refresh(true);
  assert.equal(JSON.parse(sent[0]!).focus, 'Verify AC-4729');
  assert.doesNotMatch(sent[0]!, /Schedule/);
});

test('concurrent calibration, skip, and reauthorization cannot reuse an earlier approval', async () => {
  const { bot, initial, saved, sent } = await fixture();
  const confirmation = bot.focus.finish(initial, 'Approved', 'Verify AC-4729');
  await assert.rejects(bot.focus.finish(initial));
  await confirmation;
  assert.deepEqual(saved, ['- Approved']);
  assert.ok(await bot.confirm(await bot.review(), choice));
  await bot.briefs.refresh(true);
  assert.equal(JSON.parse(sent[0]!).focus, undefined);
  const skipped = await fixture();
  await skipped.bot.focus.finish(skipped.initial);
  await skipped.bot.briefs.refresh(true);
  assert.equal(JSON.parse(skipped.sent[0]!).focus, undefined);
  assert.deepEqual(skipped.saved, []);
});

test('priority binding distinguishes complete overlapping titles and retains residual identifiers', () => {
  const cases = [
    ['Call Ann', 'Call Anna', 'Call Anna and Call Ann\nCall Anna later', 'Call Anna later'],
    ['Verify AC-4729', 'Email support', 'Email support about AC4729', ''],
    ['Verify AC4729', 'Email support', 'Email support about AC-4729', ''],
    ['Verify north.star', 'Email support', 'Email support about NorthStar', ''],
    ['Ask HR to send W-2', 'Email team', 'Request W-2\nEmail team tomorrow', 'Email team tomorrow'],
    ['Verify BlueJay907 limits', 'Check public schedule', 'Check public schedule\nRewritten goal\nIndependent priority.', 'Check public schedule']
  ] as const;
  for (const [first, second, input, expected] of cases) {
    const lines = bindPriorities(input, [first, second].map((title, i) => ({ title, key: String(i) })));
    assert.equal(lines.filter(line => !line.sources.some(source => source.key === '0')).map(line => line.text).join('\n'), expected);
  }
});

test('calibration rechecks an archived project and preserves unsaved fields for a retry', async () => {
  const { bot, initial, saved, fields, path, host } = await fixture();
  fields.set(path, { tangrow_status: 'archived' });
  initial.draft.about = 'Project summary';
  initial.editFocus('Email support');
  await assert.rejects(bot.focus.finish(initial, initial.draft.about, initial.draft.focus));
  assert.deepEqual(saved, []);
  assert.equal(bot.focus.initial()?.draft.focus, 'Email support');
  fields.clear();
  const submit = host.memory!.submit;
  host.memory!.submit = async () => { throw Error('storage unavailable'); };
  await assert.rejects(bot.focus.finish(initial, initial.draft.about, initial.draft.focus));
  assert.equal(bot.focus.initial()?.draft.about, 'Project summary');
  assert.equal(bot.focus.saving, false);
  host.memory!.submit = submit;
  await bot.focus.finish(initial, initial.draft.about, initial.draft.focus);
  assert.deepEqual(saved, ['- Project summary']);
});
