import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { withStore } from '../src/bot/storage/database';
import { QuestionView } from '../src/bot/view/question';
import { ViewElement } from './fixtures/bot-view';

const turn = (question: string) => ({ question, selected: [], at: Date.now(), connection: 'Local', outcome: {
  state: 'done', requests: 1, blocks: [{ text: 'Reply ' + question, evidence: [] }], steps: [], read: [], listed: []
} });
const damaged = 'This question and answer cannot be displayed because the record is damaged. Other questions and answers are unaffected.';

async function fixture(turns: unknown[], key = 'main') {
  const db = new IDBFactory();
  const host: BotHost = {
    databases: () => db, vaultId: () => 'test', today: () => '2026-12-29', saveLocal() {},
    loadLocal: () => ({ version: 1, questions: true, connection: 'c', recipient: 'local', model: 'm', folders: ['Work'], memory: false, log: false }),
    connections: () => [{ id: 'c', recipient: 'local', model: 'm', label: 'Local', isDefault: true }],
    index: () => ({ ready: true, tasks: [], projects: [], notes: [], exclusions: {}, original: () => undefined, laterTag: '' }),
    note: () => null, read: async () => null,
    request: async (_, _req, dispatch) => {
      await dispatch();
      return { json: { action: 'finish', complete: true, blocks: [{ text: 'New reply' }] }, usage: { input: 1, output: 1 } };
    }
  };
  await withStore(host, 'readwrite', store => store.put({ turns, draft: '', selected: [] }, key));
  const open = async () => {
    const q = createBot(host)!.questions, root = new ViewElement();
    const chat = key === 'main' ? undefined : { id: 'A', title: 'A', selected: [], draft: '', sent() {} };
    const ui = { language: () => 'en', setIcon() {} } as unknown as ViewHost;
    const view = new QuestionView(root as unknown as HTMLElement, ui, q, k => k, () => {}, () => {}, chat);
    return { q, thread: await q.load(key), root, view, input: root.querySelectorAll('textarea')[0]! };
  };
  return { host, open };
}

for (const key of ['main', 'chat/A']) test(key + ' keeps damaged turns intact while saving new answers and drafts', async () => {
  const partial = turn('partial');
  const bad = [{}, { ...partial, outcome: { ...partial.outcome, listed: null } },
    { question: 'partial', selected: [], progress: { step: 1, sent: [] } }];
  const { host, open } = await fixture([turn('before'), ...bad, turn('after')], key);
  const { q, root, view, input } = await open();
  assert.match(root.text, /Reply before.*damaged.*Reply after/s);
  assert.equal(input.disabled, false);
  await q.send(await q.prepare({ thread: key, goal: 'new', selected: [] }));
  q.draft(key, 'unsent');
  await q.flush();
  view.destroy();
  let rows!: IDBRequest;
  await withStore(host, 'readonly', store => { rows = key === 'main' ? store.getAll() : store.get(key); });
  const saved = key === 'main' ? rows.result : rows.result.turns;
  assert.equal(JSON.stringify(saved.slice(1, 1 + bad.length)), JSON.stringify(bad));
  const again = await open();
  for (const body of [root, again.root]) {
    assert.equal(body.text.split(damaged).length - 1, bad.length);
    assert.match(body.text, /Reply before.*damaged.*Reply after.*New reply/s);
    assert.doesNotMatch(body.text, /partial|source or connection|cannot be saved/);
  }
  assert.equal(again.input.value, 'unsent');
  assert.deepEqual(again.thread.turns.slice(1, 1 + bad.length), bad);
  if (key === 'main') assert.ok(await again.q.reviewClear()(true));
  else assert.match((await again.q.searchQuestions(['A']))!.get('A')!, /after.*new/s);
});

test('incomplete progress stays in place when showing earlier messages', async () => {
  const bad = [{}, { sent: [null] }].map(progress => ({ ...turn('partial'), outcome: undefined, progress }));
  const { root, thread } = await (await fixture([...bad, ...Array.from({ length: 20 }, (_, i) => turn(String(i)))])).open();
  const more = root.all().find(el => el.text === 'Show earlier messages')!;
  more.click();
  for (let i = 0; i < 100 && more.disabled; i++) await setImmediate();
  assert.deepEqual(thread.turns.slice(0, 2), bad);
  assert.match(root.text, /damaged.*damaged.*Reply 0.*Reply 19/s);
  assert.doesNotMatch(root.text, /partial|Could not load/);
});

test('readable turns keep their replies or interrupted status even with incomplete fields', async () => {
  const fields = [{ at: 'unknown' }, { question: undefined }, { connection: null }, { outcome: null }, { selected: [null] }];
  const { root } = await (await fixture(fields.map((patch, i) => ({ ...turn(String(i)), ...patch })))).open();
  assert.match(root.text, /Reply 0.*Reply 1.*Reply 2.*Interrupted.*Reply 4/s);
  assert.doesNotMatch(root.text, /damaged|source or connection/);
});

for (const key of ['main', 'chat/A']) for (const progress of [{ step: 1 }, { sent: [null] }, { step: 1, sent: [] }]) {
  test(key + ' recovers an interrupted question from its history whatever its progress holds: ' + JSON.stringify(progress), async () => {
    const history = { read: [], listed: [], steps: [] };
    const { open } = await fixture([turn('before'), { ...turn('asked'), outcome: undefined, history, progress }], key);
    const { root, thread, input } = await open();
    assert.equal(thread.turns[1]!.outcome?.state, 'stopped');
    assert.equal(thread.turns[1]!.outcome?.requests, progress.step ?? 0);
    assert.equal(input.value, 'asked');
    assert.equal(root.text.includes(damaged), false);
  });
}

test('an ordinary conversation survives a null turn', async () => {
  const { open } = await fixture([turn('before'), null, turn('after')], 'chat/A');
  const { root, thread } = await open();
  assert.match(root.text, /Reply before.*damaged.*Reply after/s);
  assert.equal(thread.turns[1], null);
});

test('an interrupted turn without a question restores an empty draft', async () => {
  const { input, thread } = await (await fixture([{ selected: [], progress: { step: 1, sent: [], calls: [] } }], 'chat/A')).open();
  assert.deepEqual([thread.draft, input.value], ['', '']);
});

test('text typed while the record is unavailable is saved without rewriting a damaged turn', async () => {
  const bad = { ...turn('partial'), outcome: undefined, history: { steps: [], read: [] } };
  const { host } = await fixture([turn('before'), bad, turn('after')], 'chat/A');
  const { databases } = host;
  host.databases = () => undefined;
  const q = createBot(host)!.questions;
  await q.load('chat/A');
  q.draft('chat/A', 'typed meanwhile');
  await q.flush();
  host.databases = databases;
  await q.flush();
  let row!: IDBRequest;
  await withStore(host, 'readonly', store => { row = store.get('chat/A'); });
  assert.equal(row.result.draft, 'typed meanwhile');
  assert.equal(JSON.stringify(row.result.turns[1]), JSON.stringify(bad));
});

const goal = '简报不要列已完成的任务。';
const earlier = turn(goal), secret = turn('I have surgery tomorrow');
for (const [name, turns, text, remembered, offered] of [
  ['an empty turn', [{}], 'remember', [''], false],
  ['an incomplete answer', [{ ...secret, outcome: { state: 'done' } }], 'remember', [''], false],
  ['a question about selected notes', [{ ...secret, selected: ['Work/A.md'] }], 'remember', [''], false],
  ['a readable question', [secret], 'remember', ['I have surgery tomorrow'], false],
  ['a repeated preference next to a damaged turn', [{}, earlier], goal, [], true],
  ['a preference in a damaged turn', [{ ...earlier, outcome: { state: 'done' } }], goal, [], false],
  ['a preference that was never sent', [{ ...earlier, outcome: { ...earlier.outcome, requests: 0 } }], goal, [], false],
  ['a preference from eight days ago', [{ ...earlier, at: Date.now() - 8 * 86400000 }], goal, [], false]
] as const) test('remembering considers ' + name, async () => {
  const { host } = await fixture([...turns]);
  const seeds: string[] = [], root = new ViewElement(), ui = { language: () => 'en', setIcon() {} } as unknown as ViewHost;
  const view = new QuestionView(root as unknown as HTMLElement, ui, createBot(host)!.questions, k => k, () => {}, () => {},
    undefined, undefined, seed => seeds.push(seed));
  const input = root.querySelectorAll('textarea')[0]!;
  for (let i = 0; i < 100 && !root.text.includes('Notes read') && !root.text.includes(damaged); i++) await setImmediate();
  input.value = text;
  input.dispatchEvent(new Event('input'));
  root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.deepEqual(seeds, remembered);
  assert.equal(root.text.includes('You mentioned this twice'), offered);
  view.destroy();
});

for (const change of ['source', 'connection']) test('a changed ' + change + ' still asks the user to check access', async () => {
  const { host, open } = await fixture([turn('before'), {}]);
  const { index } = host;
  const exclusions = { supportFolder: 'Support' };
  host.note = path => path === 'Work/A.md' ? { exclusions, revision: 'one' } : null;
  host.index = () => ({ ...index(), exclusions, notes: [{ path: 'Work/A.md', modified: 1 }] });
  host.read = async () => ({ fields: null, body: 'original' });
  const { q, root, view } = await open();
  q.draft('main', 'Check', ['Work/A.md']);
  q.reset('reload');
  await setImmediate();
  const button = (label: string) => root.all().find(el => el.text === label || el.attributes['aria-label'] === label);
  button('Send question')!.click();
  for (let i = 0; i < 100 && !button('Confirm and send'); i++) await setImmediate();
  if (change === 'source') host.read = async () => ({ fields: null, body: 'changed' });
  else host.connections = () => [];
  assert.ok(button('Confirm and send'), root.text);
  button('Confirm and send')!.click();
  for (let i = 0; i < 20; i++) await setImmediate();
  assert.match(root.text, /A source or connection changed\. Check access and try again\./);
  assert.doesNotMatch(root.text, /New reply/);
  view.destroy();
});
