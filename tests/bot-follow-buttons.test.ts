import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import type { Briefs } from '../src/bot/briefs';
import { budget } from '../src/bot/budget';
import { FollowUps } from '../src/bot/follow-up';
import type { BotHost, TaskCards } from '../src/bot/host';
import type { Splits } from '../src/bot/split';
import { SCHEDULE_KEY } from '../src/bot/store';
import { manualTaskRows } from '../src/bot/task-approval';
import { followCard } from '../src/bot/view/follow-up';
import { translator } from '../src/bot/view/labels';
import { taskActions } from '../src/bot/view/tasks';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import { revisionOfParts } from '../src/engine/revision';
import { taskSubmissions } from '../src/engine/task-dialog';
import { taskReview } from '../src/engine/task-review';
import { dayKey } from '../src/model';
import { parseTaskDisplay } from '../src/task-display';
import { tomorrowLine } from '../src/task-tomorrow';
import { ViewElement } from './fixtures/bot-view';
import { app } from './fixtures/bot-app';

const t = translator(() => 'en');
const path = 'Work/Plan.md';
const today = '2026-12-25', tomorrow = '2026-12-26';
const plan = { kind: 'date', marker: '⏳', date: tomorrow, precise: true };
const element = (root: ViewElement) => root as unknown as HTMLElement;
const next = () => new Promise<void>(resolve => setImmediate(resolve));
function click(root: ViewElement, label: string) {
  const button = root.all().find(el => el.tag === 'button' && el.text === label);
  assert.ok(button, label);
  button.click();
}

async function fixture(label = 'Read ⏳ 2026-12-01 📅 2026-12-30') {
  const db = new IDBFactory();
  const schedule = { epoch: 'one', active: true, brief: false, time: '08:30', weekends: true, limit: 40 };
  const tasks = [label, 'Prepare ⏳ 2027-01-08', 'Call 📅 2026-12-20'].map((text, i) =>
    ({ path, line: i + 1, text, done: false }));
  const original = '# Notes\r\n' + tasks.map(task => '- [ ] ' + task.text).join('\r\n');
  const state = { now: new Date(2026, 11, 1, 12), file: original, opens: 0, writes: 0, previews: 0,
    fileObject: {}, revision: revisionOfParts(null, original, original), noteVersion: 'v1', direct: 0, requests: 0, captures: 0 };
  const engineHost: EngineRuntimeDeps['host'] = {
    read: async file => file === path ? state.file : null, allowTaskEdit: () => true,
    split: body => ({ body, fields: null }), serialize: (_, body) => body,
    replace: async (_, before, after) => {
      if (before !== state.file) return false;
      state.writes++;
      state.file = after;
      return true;
    },
    saveRecord: async record => runtime.saveRecord(record), resolveLink: link => link, exists: () => true,
    create: async () => assert.fail(), processFrontMatter: async () => assert.fail(), trash: async () => assert.fail()
  };
  const runtime = new EngineRuntime({ host: engineHost, persist: async () => {}, canUse: () => true,
    device: () => 'test', now: () => state.now.getTime(), locale: () => 'en', id: () => 'c' + crypto.randomUUID(), notify() {} });
  const cards = {
    ...taskReview(runtime, engineHost, () => true),
    ...taskSubmissions(runtime, undefined as never, async () => { state.opens++; }, key => key, () => undefined),
    manualRows: () => manualTaskRows(host.index())
  } as unknown as TaskCards;
  const auth = { version: 1, connection: 'test', recipient: 'local', model: 'fake', folders: ['Work'],
    memory: false, log: false, briefConsent: 'grant', followUps: true };
  const host: BotHost = {
    databases: () => db, vaultId: () => 'test', today: () => dayKey(state.now.getTime()),
    loadLocal: key => key === 'tangrow-bot-v1' ? structuredClone(auth) : key === SCHEDULE_KEY ? { ...schedule } : undefined,
    saveLocal: () => assert.fail(),
    index: () => ({ ready: true, exclusions: {}, laterTag: 'later', projects: [], tasks, notes: [{ path, modified: 1 }],
      original: task => '- [ ] ' + task.text }),
    taskItems: () => tasks.map(task => ({ ...task, label: task.text, key: String(task.line), status: ' ', pending: false,
      modified: 1, noteName: 'Plan', projects: [], areas: [], inSortScope: false, display: parseTaskDisplay(task.text) })),
    automatic: { now: () => state.now, desktop: () => true, quiet: () => false, watch: () => () => {} },
    connections: () => [], read: async () => assert.fail(), note: () => ({ revision: state.noteVersion, exclusions: {} }),
    request: async () => { state.requests++; return assert.fail('must stay local'); }, ...app({ tasks: cards } as BotHost['ui'])
  };
  const briefs = Object.assign(new EventTarget(), { started: true, active: true, approved: true, settings: {} });
  const splits = { group() {}, pendingFor() {}, request() { state.previews++; return new Promise(() => {}); } };
  const follow = new FollowUps(host, briefs as unknown as Briefs, splits as unknown as Splits,
    () => { state.captures++; return undefined; });
  briefs.dispatchEvent(new Event('change'));
  await once(follow, 'change');
  await next();
  state.now = new Date(2026, 11, 25, 12);
  await follow.poll();
  const row = (i = 0) => follow.find(host.taskItems!()[i]!)!;
  function render(i = 0) {
    const root = new ViewElement();
    followCard(element(root), follow, row(i), t, false, () => { state.previews++; });
    return root;
  }
  function connect(run: (request: { path: string; line: number; original: string; day: string; revision: string },
    valid: () => boolean) => 'applied' | 'unverified' | 'unchanged' = () => 'applied') {
    Object.assign(host, { followFile: (name: string) => name === path ? { file: state.fileObject, revision: state.revision } : undefined });
    Object.assign(cards, { async planTomorrow(...args: Parameters<typeof run>) { state.direct++; return run(...args); } });
  }
  function unchanged(pending: number) {
    assert.equal(state.direct, 0);
    assert.equal(state.opens, pending);
    assert.equal(state.writes, 0);
    assert.equal(state.file, original);
    assert.deepEqual(cards.list().map(card => card.state), Array(pending).fill('pending'));
  }
  return { host, cards, state, row, follow, render, unchanged, connect, auth, schedule, tasks };
}

for (const [label, index, edit] of [
  ['Do it tomorrow', 0, plan],
  ['Plan for ' + tomorrow, 0, plan],
  ['Change deadline to ' + tomorrow, 0, { ...plan, marker: '📅' }],
  ['Move to Later', 0, { kind: 'tag', tag: 'later', present: true, precise: true }],
  ['Plan for today', 1, { ...plan, date: today }],
  ['Mark complete', 2, { kind: 'status', done: true }]
] as const) test(label + ' opens exactly one approval without writing' + (label === 'Do it tomorrow' ? ' on a review-only host' : ''), async () => {
  const { cards, row, render, unchanged, connect } = await fixture();
  if (label !== 'Do it tomorrow') connect();
  click(render(index), label);
  await next();
  unchanged(1);
  const edits = cards.list()[0]!.edits;
  assert.equal(edits.length, 1);
  assert.equal(edits[0]!.change.original, row(index).raw);
  assert.equal(edits[0]!.change.line, index + 1);
  assert.deepEqual(edits[0]!.change.edit, edit);
});

test('choosing tomorrow for a batch still opens one approval for both rows', async () => {
  const { cards, unchanged, connect } = await fixture();
  connect();
  const root = new ViewElement();
  taskActions(element(root), t, cards, cards.manualRows()[0]!, 'later');
  for (const i of [0, 1]) {
    const menu = root.querySelectorAll('details')[i]!;
    Object.assign(menu, { open: true }).dispatchEvent(new Event('toggle'));
  }
  const box = root.all().find(el => el.attributes.type === 'checkbox')!;
  Object.assign(box, { checked: true }).dispatchEvent(new Event('change'));
  const date = root.all().find(el => el.attributes.type === 'date')!;
  date.value = tomorrow;
  date.dispatchEvent(new Event('input'));
  click(root, 'Review task changes · 2');
  await next();
  unchanged(1);
  assert.deepEqual(cards.list()[0]!.edits.map(item => item.change.edit), [plan, plan]);
});

test('first step and split only request previews, reminders and stop following only update the ledger', async () => {
  const { state, row, follow, render, unchanged, connect } = await fixture();
  connect();
  click(render(), 'Help me take the first step');
  assert.equal(state.previews, 1);
  row(1).moves = 3;
  click(render(1), 'Break it down');
  assert.equal(state.previews, 2);
  for (const label of ['Remind me on ' + tomorrow, 'Undo reminder', 'Stop following this task']) {
    click(render(), label);
    await once(follow, 'change');
    assert.equal(row().reminder, label.startsWith('Remind') ? tomorrow : undefined);
    assert.equal(!!row().ignored, label.startsWith('Stop'));
  }
  unchanged(0);
  assert.equal(state.captures, 1);
});

for (const label of ['Read 🔁 every week ⏳ 2026-12-01', 'Read ⏳ 2026-12-01 📅 2026-12-31 📅 2027-01-02',
  'Read ⏳ 2026-12-01 ⏳ Friday']) test('ambiguous or recurring row still requires approval · ' + label, async () => {
  const { connect, render, unchanged } = await fixture(label);
  connect();
  click(render(), 'Do it tomorrow');
  await next();
  unchanged(1);
});

test('only Do it tomorrow discloses and dispatches the exact row once, with an undo receipt', async () => {
  const { host, state, row, cards, render, connect } = await fixture();
  const seen: unknown[] = [];
  connect((request, valid) => { seen.push([request, valid()]); return 'applied'; });
  const root = render();
  const button = root.querySelectorAll('button').find(el => el.text === 'Do it tomorrow')!;
  const notice = button.parent!.text;
  button.click();
  button.click();
  await next();
  button.click();
  await next();
  assert.deepEqual(seen, [[{ path, line: 1, original: row().raw, day: tomorrow, revision: state.revision }, true]]);
  assert.equal(state.opens, 0);
  assert.deepEqual(cards.list(), []);
  assert.equal(state.requests, 0);
  assert.equal(state.captures, 0);
  assert.equal((await budget(host, today)).used, 0);
  assert.ok(notice.includes(path) && notice.includes(tomorrow));
  assert.match(notice, /\b2\b/u);
  assert.match(notice, /deadline.*2026-12-30/iu);
  assert.match(root.text, /2026-12-26.*undo.*7/iu);
});

test('a card from yesterday refreshes the choices and cannot submit the old day', async () => {
  const { state, connect, render, unchanged } = await fixture();
  connect();
  const root = render();
  state.now = new Date(2026, 11, 26, 0, 1);
  click(root, 'Do it tomorrow');
  await next();
  unchanged(0);
  assert.match(root.text, /Plan for 2026-12-27/u);
});

for (const change of ['authorization', 'file']) test('a stale card cannot borrow a new ' + change + ' at click time', async () => {
  const { auth, state, connect, render, unchanged } = await fixture();
  connect();
  const root = render();
  if (change === 'authorization') auth.briefConsent = 'new-grant';
  else state.fileObject = {};
  click(root, 'Do it tomorrow');
  await next();
  unchanged(0);
  assert.ok(root.all().some(node => node.attributes.role === 'alert' && node.text));
});

for (const change of ['withdraw', 'regrant', 'pause', 'resume', 'replace', 'digest', 'version', 'row', 'midnight']) {
  test('the direct guard rechecks ' + change + ' at write time', async () => {
    const { state, auth, schedule, tasks, connect, render } = await fixture();
    const checks: boolean[] = [];
    connect((_, valid) => {
      checks.push(valid());
      if (change === 'withdraw') auth.followUps = false;
      if (change === 'regrant') auth.briefConsent = 'new-grant';
      if (change === 'pause') schedule.active = false;
      if (change === 'resume') schedule.epoch = 'resumed';
      if (change === 'replace') state.fileObject = {};
      if (change === 'digest') state.revision = 'r:' + 'a'.repeat(64);
      if (change === 'version') state.noteVersion = 'v2';
      if (change === 'row') tasks[0]!.text += ' ';
      if (change === 'midnight') state.now = new Date(2026, 11, 26, 0, 1);
      checks.push(valid());
      return 'unchanged';
    });
    const root = render();
    click(root, 'Do it tomorrow');
    await next();
    assert.deepEqual(checks, [true, false]);
    assert.equal(state.opens, 0);
    assert.ok(root.all().some(node => node.attributes.role === 'alert' && node.text));
  });
}

test('an unverified write is never reported as applied and cannot be retried from the same card', async () => {
  const { state, connect, render } = await fixture();
  connect(() => 'unverified');
  const root = render();
  const button = root.querySelectorAll('button').find(el => el.text === 'Do it tomorrow')!;
  button.click();
  await next();
  button.click();
  await next();
  assert.equal(state.direct, 1);
  assert.equal(state.opens, 0);
  assert.match(root.text, /could not confirm|cannot confirm|unable to confirm/iu);
  assert.doesNotMatch(root.text, /undo.*7/iu);
});

test('dates inside reference-style links cannot qualify for direct writing', () => {
  assert.equal(tomorrowLine('- [ ] Read [ ⏳ 2026-12-01 ][ref] 📅 2026-12-30', tomorrow), undefined);
});

test('two panes share one in-flight click and show the newest confirmed receipt after an earlier conflict', async () => {
  const { render, row, cards, connect, state } = await fixture();
  const change = { path, target: path, line: 1, original: row().raw, replacement: row().raw.replace('2026-12-01', tomorrow), edit: plan };
  const receipts = ['unchanged', 'confirmed'].map((tomorrow, i) => ({
    id: String(i), state: 'applied', edits: [{ change, paused: !i }], tomorrow, undoable: !!i
  }));
  let undo = '';
  Object.assign(cards, { list: () => receipts, undo: async (id: string) => { undo = id; } });
  connect();
  const left = render(), right = render();
  click(left, 'Do it tomorrow');
  click(right, 'Do it tomorrow');
  await next();
  assert.equal(state.direct, 1);
  click(left, 'Undo');
  assert.equal(undo, '1');
});
