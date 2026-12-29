import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost, ViewHost } from '../src/bot/host';
import { BotPanel } from '../src/bot/view/panel';
import { ViewElement } from './fixtures/bot-view';

const today = '2026-12-28';
const task = { path: 'Work/Plan.md', line: 0, text: 'Review  sketches 📅 ' + today, done: false };
const raw = '- [ ] ' + task.text;

function fixture(t: TestContext, workers = false) {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const files = new Map([
    [task.path, raw + '\nPrivate note body'],
    ['Helper/Bot memory.md', '## Your rules\n- Prefer short replies\n## Private\n- Hidden preference'],
    ['Helper/Bot log/2026-12-27.md', '## What happened today\n- Printed sketches\n## Private\n- Hidden log']
  ]);
  const exclusions = { supportFolder: 'Helper' };
  const sent: { connection: string; messages: string[]; system: string }[] = [];
  const host: BotHost = {
    ownerTrial: true, vaultId: () => 'device-consent', databases: () => db, today: () => today,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    automatic: { now: () => new Date(2026, 11, 28, 7), desktop: () => true, quiet: () => false, watch: () => () => {} },
    connections: () => ['default', 'alternate'].map(id => ({ id, label: id, model: 'stub', recipient: id, isDefault: id === 'default' })),
    index: () => ({
      ready: true, exclusions, laterTag: 'later', tasks: [task], original: () => raw,
      notes: [...files.keys()].map(path => ({ path, modified: new Date(2026, 11, 27, 12).getTime() })),
      projects: [{ name: 'Atlas', path: 'Work', notePath: null, status: 'open', tasks: [task], notes: [{ path: task.path }] }]
    }),
    note: path => files.has(path) ? { exclusions } : null,
    read: async path => files.has(path) ? { fields: null, body: files.get(path)! } : null,
    request: async (connection, request, dispatch) => {
      sent.push({ connection: connection.id, messages: request.messages.map(m => m.content), system: request.system });
      await dispatch();
      return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [], firstTask: 0, firstStep: '' } };
    }
  };
  if (workers) {
    host.assignment = {} as NonNullable<BotHost['assignment']>;
    host.pile = {} as NonNullable<BotHost['pile']>;
    host.memory = {
      path: day => day ? 'Helper/Bot log/' + day + '.md' : 'Helper/Bot memory.md',
      read: async path => files.get(path) ?? null, receipts: () => [],
      submit: assert.fail, log: () => assert.fail(), undo: assert.fail, folder: assert.fail
    };
  }
  const defaultView = Object.assign(new EventTarget(), {
    setTimeout() {}, clearTimeout() {}, IntersectionObserver: class { observe() {} disconnect() {} }
  });
  const ownerDocument = Object.assign(new EventTarget(), { activeElement: null, defaultView });
  const create = ViewElement.prototype.createEl;
  t.mock.method(ViewElement.prototype, 'createEl', function(this: ViewElement, ...args: Parameters<typeof create>) {
    return Object.assign(create.apply(this, args), { ownerDocument, style: {} });
  });
  const view: Partial<ViewHost> = {
    language: () => 'en', observeStatusBar: () => undefined, setIcon() {}, subscribe: () => () => {},
    chat: () => ({ mount() {}, destroy() {}, refresh() {}, showConversations() {}, startConversation() {} })
  };
  const root = Object.assign(new ViewElement(), { ownerDocument, contains: () => false, removeClass() {},
    querySelector: (selector: string) => root.querySelectorAll(selector)[0] });
  function mount() {
    const bot = createBot(host)!;
    const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
      view as ViewHost, bot, new EventTarget());
    panel.mount();
    return () => { panel.destroy(); bot.stop(); };
  }
  let close = mount();
  t.after(() => close());
  const button = (name: string) => root.querySelectorAll('button').find(el => (el.attributes['aria-label'] || el.text) === name);
  const ready = async (name: string) => {
    for (let i = 0; i < 100 && !button(name); i++) await setImmediate();
    const control = button(name);
    assert.ok(control && !control.disabled, name);
    return control;
  };
  const click = async (name: string) => {
    (await ready(name)).click();
    await setImmediate();
  };
  const field = (name: string) => {
    const input = root.querySelectorAll('label').find(el => el.text.startsWith(name))?.querySelectorAll('input')[0];
    assert.ok(input && input.attributes.type === 'checkbox', name);
    return input as ViewElement & { checked: boolean; indeterminate: boolean };
  };
  const check = (name: string, checked: boolean) => {
    const control = field(name);
    assert.equal(control.disabled, false, name);
    control.checked = checked;
    control.dispatchEvent(new Event('change'));
  };
  const expand = (name: string) => {
    const group = root.querySelectorAll('summary').find(el => el.text === name)?.parent;
    assert.ok(group && group.tag === 'details', name);
    assert.ok(!('open' in group && group.open), name);
    Object.assign(group, { open: true });
    // ViewElement has no capture phase. Deliver the toggle to the panel's preview check.
    root.querySelector('.tangrow-bot-body')!.dispatchEvent(new Event('toggle'));
    assert.ok(root.all().includes(group), name);
    return group;
  };
  async function setup() {
    await click('Set up Bot');
    await click('Help me prepare for today');
    const select = root.querySelectorAll('select')[0]!;
    assert.equal(select.attributes['aria-label'], 'AI connection');
    assert.equal(select.value, 'default');
    select.value = 'alternate';
    select.dispatchEvent(new Event('change'));
  }
  return { root, local, sent, click, ready, field, check, expand, setup, restart() { close(); close = mount(); } };
}

test('the first zero-folder consent previews exactly the sources sent to the chosen connection for a manual brief', async t => {
  const { root, local, sent, click, ready, field, expand, setup } = fixture(t);
  await setup();
  assert.equal(field('Help me every day').checked, false);
  expand('0 folders. Ordinary note text stays private.');
  assert.match(root.text, /40 background requests/);
  const lines = (name: string) => expand(name).querySelectorAll('li').map(item => item.text);
  const tasks = lines('Task lines (1)');
  const projects = lines('Active projects (1)');
  const memory = lines('Memory (2)');
  const [date, ...facts] = lines('Log facts (1)');
  assert.deepEqual(tasks, [raw]);
  assert.deepEqual(projects, ['Atlas · 1 open · 2026-12-27']);
  assert.deepEqual(memory, ['Your rules', '- Prefer short replies']);
  assert.equal(date, '2026-12-27');
  assert.deepEqual(facts, ['- Printed sketches']);
  assert.equal(local.size, 0);
  assert.equal(sent.length, 0);
  await click('Agree and set up');
  await click('Results');
  assert.equal(sent.length, 0);
  await click('Prepare today’s brief');
  await ready('Refresh brief');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.connection, 'alternate');
  assert.equal(sent[0]!.messages.length, 1);
  const data = JSON.parse(sent[0]!.messages[0]!);
  assert.deepEqual(data.tasks, [{ id: 1, raw: tasks[0] }]);
  assert.deepEqual(data.projects, [{ name: 'Atlas', open: 1, modified: '2026-12-27' }]);
  assert.deepEqual(data.memory, memory);
  assert.deepEqual(data.facts, facts);
  assert.doesNotMatch(JSON.stringify(sent), /Private note body|Hidden preference|Hidden log/);
});

test('individual choices survive a restart and dropping log access does not silently re-enable automatic memory', async t => {
  const { root, sent, click, ready, field, check, expand, setup, restart } = fixture(t, true);
  await setup();
  const choices = {
    'Allow one automatic': true, 'Check tasks locally': false, 'Let the brief select': true,
    'Prepare yesterday': false, 'Start tasks': true, 'Allow existing Bot memory': true,
    'Allow facts from Bot logs': true, 'Log confirmed changes': true, 'Automatically remember': true
  };
  expand('0 folders. Ordinary note text stays private.');
  const advanced = expand('Adjust individually');
  for (const label of Object.keys(choices)) assert.ok(advanced.all().includes(field(label)), label);
  check('Work ·', true);
  check('Help me every day', true);
  check('Check tasks locally', false);
  check('Prepare yesterday', false);
  check('Start tasks', true);
  check('Log confirmed changes', true);
  check('Automatically remember', true);
  await click('Agree and set up');
  async function reopen(expected: typeof choices) {
    await ready('Bot settings');
    restart();
    await click('Bot settings');
    await click('Manage read access');
    expand('Adjust individually');
    assert.equal(root.querySelectorAll('select')[0]!.value, 'alternate');
    assert.equal(field('Work ·').checked, true);
    assert.equal(field('Help me every day').indeterminate, true);
    for (const [label, value] of Object.entries(expected)) assert.equal(field(label).checked, value, label);
  }
  await reopen(choices);
  check('Allow facts from Bot logs', false);
  assert.equal(field('Automatically remember').disabled, true);
  assert.equal(field('Automatically remember').checked, false);
  await setImmediate();
  expand('Log facts · Off');
  assert.doesNotMatch(root.text, /Printed sketches/);
  await click('Save access');
  await reopen({ ...choices, 'Allow facts from Bot logs': false, 'Automatically remember': false });
  check('Allow facts from Bot logs', true);
  await setImmediate();
  assert.equal(field('Automatically remember').disabled, false);
  assert.equal(field('Automatically remember').checked, false);
  assert.equal(sent.length, 0);
});
