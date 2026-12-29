import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createBot } from '../../src/bot/entry';
import type { BotHost, ViewHost } from '../../src/bot/host';
import { BotPanel } from '../../src/bot/view/panel';
import { applyAssignment } from '../../src/engine/assignment';
import { memoryWrites } from '../../src/engine/memory-writes';
import { EngineRuntime } from '../../src/engine/runtime';
import type { EngineHost } from '../../src/engine/types';
import type { ValidationHost } from '../../src/engine/validate';
import { ViewElement } from './bot-view';

Object.assign(globalThis, { IDBKeyRange });

/** In-memory vault with Bot, assignment, journal and memory writes wired to their production implementations. */
export async function fixture() {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const clock = { day: '2026-12-26' };
  const now = () => Date.parse(clock.day);
  const task = 'Work/Outline.md';
  const memory = 'Support/Bot memory.md';
  const files = new Map([[task, '- [ ] Prepare outline'], [memory, '## Your rules\n- Prefer outlines\n## About you\n']]);
  const versions = new Map<string, number>();
  function write(path: string, next: string) {
    files.set(path, next);
    versions.set(path, (versions.get(path) ?? 0) + 1);
  }
  const version = (path: string) => files.has(path) ? String(versions.get(path) ?? 0) : undefined;
  let bot: NonNullable<ReturnType<typeof createBot>>;
  const engine: EngineHost & ValidationHost = {
    read: async path => files.get(path) ?? null,
    create: async (path, next, allowed) => {
      assert.ok(allowed?.() && !files.has(path));
      write(path, next);
    },
    replace: async (path, before, next, allowed) => {
      if (!allowed?.() || files.get(path) !== before) return false;
      write(path, next);
      return true;
    },
    split: raw => {
      const header = /^---\ntangrow_bot_log: (.+)\n---\n/u.exec(raw);
      return header ? { fields: { tangrow_bot_log: header[1] }, body: raw.slice(header[0].length) } : { fields: null, body: raw };
    },
    serialize: (_, body) => body,
    resolveLink: () => null, exists: path => files.has(path),
    processFrontMatter: async () => assert.fail(), trash: async () => assert.fail(),
    saveRecord: record => runtime.saveRecord(record),
    allowTaskEdit: path => path.startsWith('Work/'),
    allowMemory: (path, _, token, journal) => !!token && token === bot.access(journal)
      && (journal ? path.startsWith('Support/Bot log/') : path === memory),
    memoryUndoGrant: () => bot.access(false),
    journal: () => bot.memory.logs.capture(),
    allowFact: edit => bot.facts.allows(edit),
    factWritten: (id, stamp) => bot.facts.written(id, stamp),
    factUndo: (...args) => bot.facts.undoGuard(...args),
    writeFact: async (path, before, next, valid, permitted) => {
      if (before === null) await engine.create(path, next, valid);
      else if (!await engine.replace(path, before, next, valid)) return;
      return permitted() && files.get(path) === next ? version(path) : undefined;
    }
  };
  let serial = 0;
  const runtime = new EngineRuntime({ host: engine, canUse: () => true, device: () => 'fixture', now,
    id: () => 'test' + ++serial, locale: () => 'en', persist: async () => {}, notify() {} });
  const exclusions = { supportFolder: 'Support' };
  const host: BotHost = {
    ownerTrial: true, today: () => clock.day, vaultId: () => 'task10', databases: () => db,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ id: 'local', label: 'fixture', recipient: 'fixture', model: 'fixture', isDefault: true }],
    request: async () => assert.fail('Unexpected provider request'),
    index: () => {
      const tasks = [{ path: task, line: 0, done: false, text: files.get(task)!.slice(6) }];
      return { ready: true, exclusions, laterTag: 'later', tasks, original: row => files.get(row.path),
        notes: [...files.keys()].map(path => ({ path, modified: versions.get(path) ?? 0 })),
        projects: [{ name: 'Atlas', path: 'Work', notePath: null, tasks, status: 'open', notes: [] }] };
    },
    note: path => files.has(path) ? { exclusions, revision: version(path) } : null,
    read: async path => files.has(path) ? engine.split(files.get(path)!) : null,
    assignment: {
      destination: tag => ({ overview: 'Work/Tasks.md', inbox: 'Inbox', tag }),
      overview: engine.read, apply: (action, dest, valid) => applyAssignment(engine, action, dest, valid)
    },
    memory: {
      path: day => day ? 'Support/Bot log/' + day + '.md' : memory,
      ...memoryWrites(runtime, engine, () => bot.memory.scope(), now),
      read: engine.read, folder: async () => {}, device: () => 'fixture', fileVersion: version,
      sourceStamp: version, source: async row => (await host.read(row.path))?.body,
      persistSource: async (row, body, valid) => valid() && engine.split(files.get(row.path)!).body === body,
      log: event => runtime.appendJournal(event),
      undo: async id => !!(await runtime.undo(id)).undone.length,
      owned: () => runtime.changeSets().flatMap(({ record }) => {
        const c = record.changes[0];
        return record.state === 'applied' && c?.kind === 'update-bot-memory' && c.fact && c.replacement
          ? [{ id: c.fact.id, day: c.fact.day, raw: c.replacement, section: c.section, line: c.line }] : [];
      })
    }
  };
  bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), {
    connection: 'local', folders: ['Work'], memory: true, log: true, journal: true, autoMemory: true
  }));
  return { get bot() { return bot; }, host, clock, files, write, runtime, restart() {
    bot.stop();
    runtime.load(runtime.toJSON());
    return bot = createBot(host)!;
  } };
}

export async function until(ready: () => boolean, description: string) {
  for (let i = 0; i < 500 && !ready(); i++) await setImmediate();
  assert.ok(ready(), description);
}

export async function mount(t: TestContext, steps: unknown[] = []) {
  const { bot, files, write, host, runtime, clock } = await fixture();
  const sent: string[] = [];
  host.request = async (_, request, dispatch) => {
    await dispatch();
    sent.push(request.messages.at(-1)!.content);
    const json = steps.shift() ?? { action: 'finish', complete: true, blocks: [{ text: 'Reply ' + sent.length }] };
    return { json, usage: { input: 1, output: 1 } };
  };
  const root = Object.assign(new ViewElement(), {
    ownerDocument: { activeElement: null }, contains: () => false, querySelector: () => null, removeClass() {}
  });
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    const child = create(options);
    return Object.defineProperty(child, 'isConnected', { get: () => root.children.includes(child) });
  };
  const ui: Partial<ViewHost> = {
    language: () => 'en', observeStatusBar: () => undefined, setIcon() {}, subscribe: () => () => {},
    chat: (_, actions) => ({ mount: actions.sessions, destroy() {}, refresh() {}, showConversations() {}, startConversation() {} })
  };
  const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
    ui as ViewHost, bot, new EventTarget());
  panel.mount();
  t.after(() => { panel.destroy(); bot.stop(); });
  const button = (label: string) => root.querySelectorAll('button')
    .find(el => el.text === label || el.attributes['aria-label'] === label);
  const click = async (label: string) => {
    await until(() => button(label)?.disabled === false, label);
    button(label)!.click();
  };
  const composer = () => root.querySelectorAll('textarea')[0];
  const type = (message: string) => {
    const input = composer()!;
    input.value = message;
    input.dispatchEvent(new Event('input'));
  };
  const send = async (message: string) => {
    await until(() => composer()?.disabled === false, 'Ready to type');
    type(message);
    await click('Send question');
  };
  // A visible reply can precede the journal and memory writes. Only after those
  // finish can another draft be sent. Test that state without sending a request.
  const waitForIdle = async () => {
    await until(() => composer()?.disabled === false && !!button('Send question'), 'Reply finished');
    assert.equal(composer()!.value, '');
    type('draft');
    await until(() => button('Send question')?.disabled === false, 'Ready for the next question');
    type('');
  };
  const checkbox = (label: string) => root.querySelectorAll('label').find(el => el.text.startsWith(label))!
    .querySelectorAll('input')[0]! as ViewElement & { checked: boolean };
  return { root, bot, panel, host, clock, files, write, runtime, checkbox, button, click, send, waitForIdle, sent, memory: host.memory!.path(),
    log: host.memory!.path(host.today()), past: host.memory!.path('2026-12-12') };
}
