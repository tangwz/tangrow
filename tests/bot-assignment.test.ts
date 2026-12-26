import { EngineRuntime } from "../src/engine/runtime";
import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { applyAssignment } from '../src/engine/assignment';
import type { EngineHost } from '../src/engine/types';

const task = 'Work/A.md';
const original = '- [ ] Prepare [[Topic]] 📅 2026-12-26  ';
const overview = 'Work/Tasks.md';
const grants = { connection: 'test', folders: [], memory: false, log: false };
async function fixture() {
  const files = new Map([['Work/Topic.md', 'Background'], [task, original], [overview, '# Tasks\r\nTail'], ['Extra/B.md', 'ExtraSecret']]);
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const state = { deny: false, stop: false, fail: false, calls: 0 };
  const engine: EngineHost = {
    processFrontMatter: async () => assert.fail(), trash: async (path, expected, valid) => files.get(path) === expected && !!valid?.() && files.delete(path), split: body => ({ body, fields: null }),
    saveRecord: async () => assert.fail(),
    read: async path => files.get(path) ?? null,
    allowTaskEdit: () => !state.deny,
    create: async (path, content, valid) => {
      assert.ok(valid?.() && !files.has(path));
      files.set(path, content);
    },
    replace: async (path, current, next, valid) => {
      if (state.fail || current !== files.get(path) || !valid?.()) return false;
      files.set(path, next);
      return true;
    },
    serialize: (fields, body) => JSON.stringify(fields) + body
  };
  const host: BotHost = {
    today: () => '2026-12-26', databases: () => db, vaultId: () => 'synthetic',
    loadLocal: k => structuredClone(local.get(k)), saveLocal: (k, v) => local.set(k, structuredClone(v)),
    connections: () => [{ id: 'test', recipient: 'mock', model: 'fake', label: 'test', isDefault: true }],
    assignment: {
      destination: tag => ({ overview, inbox: 'Inbox', tag }),
      overview: engine.read, apply: (act, dest, valid) => applyAssignment(engine, act, dest, valid)
    },
    index: () => ({ ready: true, projects: [], laterTag: 'later', notes: [...files.keys()].map(path => ({ path, modified: 0 })),
      tasks: [{ path: task, line: 0, done: false, text: 'Prepare' }], exclusions: state.deny ? { aiExcludedFolders: ['Work'] } : {},
      original: () => files.get(task) }),
    note: () => ({ exclusions: {}, revision: 'fixture' }), read: async path => ({ fields: null, body: files.get(path)! }),
    request: async (_, _req, dispatch) => {
      if (state.stop) files.set(task, 'changed');
      await dispatch();
      state.calls++;
      return { usage: { input: 1, output: 2 }, json: { action: 'finish', complete: true, blocks: [{ text: 'Draft', evidence: [] }], missing: '' } };
    }
  };
  const bot = createBot(host)!;
  assert.ok(await bot.confirm(await bot.review(), grants));
  const delegate = bot.delegate;
  const row = delegate.candidates('Prepare')[0]!;
  return { files, state, bot, host, delegate, row, engine };
}
test('choose and research do not write, persist a draft or extend access, even with another task selected', async () => {
  const { files, delegate, row, bot, state } = await fixture();
  for (const target of [row, undefined]) {
    const before = [...files];
    const card = await delegate.preview('outline', target);
    assert.deepEqual([...files], before);
    assert.equal((await card.decide('lookup', ['Extra'])).answer?.state, 'done');
    assert.deepEqual([...files], before);
    assert.deepEqual(bot.grants?.folders, []);
    assert.equal(delegate.list.length, 0);
    await assert.rejects(card.decide('always', ['Extra']));
  }
  assert.equal(state.calls, 2);
});
test('existing and appended assignments each require fresh grants and undo exactly across reload', async () => {
  for (const append of [true, false]) {
    const { files, delegate, row, bot, host } = await fixture();
    const before = [...files];
    const card = await delegate.preview('outline', append ? undefined : row);
    const { draft } = await card.decide('once', ['Extra']);
    assert.equal(draft?.state, 'returned');
    assert.equal(delegate.count, 0);
    assert.equal(files.get(append ? overview : task), append ? '# Tasks\r\nTail\r\n- [ ] outline #bot\r\n' : original.replace(' 📅', ' #bot 📅'));
    const next = await delegate.preview('next');
    await assert.rejects(next.decide('once', []));
    assert.deepEqual(bot.grants?.folders, []);
    bot.stop();
    const restarted = createBot(host)!.delegate;
    await restarted.restore();
    await restarted.undo(restarted.list[0]!);
    assert.deepEqual([...files], before);
  }
});
test('a revised draft requires review, keeps the checkbox and links before fields, partial create is retryable', async () => {
  const { files, delegate, row, state, bot } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('always', ['Work']);
  assert.deepEqual(bot.grants?.folders, ['Work']);
  const { draft: next } = await (await delegate.preview('revise', undefined, draft)).decide('once', []);
  assert.equal(next!.id, draft!.id);
  const plan = delegate.collection(next!);
  assert.equal(plan.output.done, false);
  state.fail = true;
  await assert.rejects(plan.approve());
  assert.ok(files.has(plan.output.path));
  assert.ok(files.get(task)?.includes('#bot'));
  state.fail = false;
  await plan.approve();
  assert.equal(files.get(task), original.replace(' 📅', ' [[' + plan.output.path.slice(0, -3) + ']] 📅'));
  assert.equal(delegate.list[0]!.state, 'filed');
  await assert.rejects(plan.approve());
});
test('expired review, edited row, renamed tag, changed exclusion and revoked authorization block writes', async () => {
  for (const reason of ['expiry', 'edit', 'rename', 'deny', 'grants']) {
    const { files, delegate, row, bot, state } = await fixture();
    const card = await delegate.preview('outline', row);
    if (reason === 'expiry') test.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
    if (reason === 'edit') files.set(task, 'manual');
    if (reason === 'rename') delegate.rename('other');
    if (reason === 'deny') state.deny = true;
    if (reason === 'grants') await bot.confirm(await bot.review(), grants);
    const before = [...files];
    try { await assert.rejects(card.decide('always', ['Work'])); }
    finally { test.mock.restoreAll(); }
    assert.deepEqual([...files], before);
    assert.equal(state.calls, 0);
    assert.deepEqual(bot.grants?.folders, []);
  }
});
test('a task changed at dispatch does not send and never counts a brief as a decision', async () => {
  const { state, delegate, row } = await fixture();
  state.stop = true;
  const card = await delegate.preview('outline', row);
  await assert.rejects(card.decide('once', ['Work']));
  assert.equal(state.calls, 0);
  assert.equal(delegate.count, 1);
});

test('proactive preparation is opt-in with no tag, relay requires the current tag, and both need access', async () => {
  const { delegate, files, row, state } = await fixture();
  await assert.rejects(delegate.preview('Relay', row, undefined, 'relay'));
  const plan = await delegate.preview('Prepare', row, undefined, 'proactive');
  assert.equal(plan.patch.after, original);
  assert.equal(state.calls, 0);
  await assert.rejects(plan.decide('once', []));
  const { draft } = await plan.decide('once', ['Extra']);
  assert.equal(files.get(task), original);
  assert.equal(delegate.collection(draft!).output.remove, false);
});

test('unresolved or newly excluded links cannot leave the assignment card', async () => {
  const { files, delegate, state, row } = await fixture();
  const plan = await delegate.preview('Summarize', row);
  files.delete('Work/Topic.md');
  await assert.rejects(plan.decide('once', ['Extra']));
  assert.equal(state.calls, 0);
  assert.equal(files.get(task), original);
  assert.equal(delegate.candidates('').length, 0);
});

test('a failed write of the replacement draft leaves the previous result readable', async () => {
  const { delegate, row, host } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Extra']);
  const plan = await delegate.preview('Revise', undefined, draft);
  host.request = async () => { throw new Error('offline'); };
  const { draft: interrupted } = await plan.decide('once', ['Work']);
  assert.equal(interrupted?.state, 'decision');
  assert.equal(interrupted?.outcome?.blocks[0]?.text, 'Draft');
});

test('two stale controllers cannot overwrite each other’s draft list or start a second task silently', async () => {
  const { delegate, row, host, files } = await fixture();
  const other = createBot(host)!.delegate;
  const stale = await other.preview('new');
  await (await delegate.preview('outline', row)).decide('once', ['Extra']);
  await assert.rejects(stale.decide('once', ['Work']));
  assert.equal(files.get(overview), '# Tasks\r\nTail');
  const fresh = createBot(host)!.delegate;
  await fresh.restore();
  assert.equal(fresh.list[0]?.goal, 'outline');
});

test('previous draft is sent only on explicit selection and its receiver must still match', async () => {
  const { delegate, row, host } = await fixture();
  const sent: string[] = [];
  const request = host.request!;
  host.request = async (c, req, d) => { sent.push(req.messages[0]!.content); return request(c, req, d); };
  const first = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const second = await (await delegate.preview('revise', undefined, first.draft)).decide('once', ['Work']);
  assert.doesNotMatch(sent[1]!, /Previous draft/);
  const third = await (await delegate.preview('expand', undefined, second.draft)).decide('once', ['Work'], true);
  assert.match(sent[2]!, /Previous draft for revision/);
  third.draft!.recipient = ['previous provider'];
  await assert.rejects((await delegate.preview('expand', undefined, third.draft)).decide('once', ['Work'], true));
  assert.equal(sent.length, 3);
});

test('never append a new task into an unclosed fence or comment', async () => {
  for (const tail of ['~~~', '<!--', '%%']) {
    const { delegate, files, state } = await fixture();
    files.set(overview, tail);
    const card = await delegate.preview('outline');
    await assert.rejects(card.decide('once', ['Work']));
    assert.equal(files.get(overview), tail);
    assert.equal(state.calls, 0);
  }
});

test('research and assignment never disclose task links beyond this round, including aliases', async () => {
  for (const mode of ['lookup', 'once'] as const) {
    const { delegate, files, host } = await fixture();
    const text = '- [ ] Prepare [[Work/Topic|confidential buyout]]';
    files.set(task, text);
    let sent = '';
    const request = host.request!;
    host.request = async (c, req, d) => { sent = req.messages[0]!.content; return request(c, req, d); };
    const card = await delegate.preview(text, delegate.candidates('')[0]);
    await card.decide(mode, ['Extra']);
    assert.doesNotMatch(sent, /Topic|confidential/u);
    assert.match(sent, /Prepare/u);
    assert.ok(files.get(task)!.includes('confidential buyout'));
  }
});

test('renaming only affects future assignments and keeps old results and undo usable', async () => {
  const { delegate, files, row, host } = await fixture();
  await (await delegate.preview('outline', row)).decide('once', ['Work']);
  delegate.rename('next');
  const service = createBot(host)!.delegate;
  await service.restore();
  assert.equal(service.list.length, 1);
  const previous = service.list[0]!;
  assert.equal(previous.patch.tag, 'bot');
  const follow = await service.preview('Revise', undefined, previous);
  const { draft } = await follow.decide('once', ['Work']);
  assert.equal(draft?.state, 'returned');
  await service.undo(draft!);
  assert.equal(files.get(task), original);
});

test('interruption before the write never blocks starting the same assignment again', async () => {
  const { delegate, files, row, host } = await fixture();
  const apply = host.assignment!.apply;
  host.assignment!.apply = async (a, d, check) => {
    if (a.kind === 'start') delegate.cancel();
    await apply(a, d, check);
  };
  await assert.rejects((await delegate.preview('outline', row)).decide('once', ['Work']));
  host.assignment!.apply = apply;
  const service = createBot(host)!.delegate;
  await service.restore();
  const result = await (await service.preview('outline', row)).decide('once', ['Work']);
  assert.equal(result.draft?.state, 'returned');
  assert.ok(files.get(task)?.includes('#bot'));
  assert.equal(service.list.length, 1);
});

test('unsaved editor changes during an assignment invalidate delivery without a question running', async () => {
  const { bot, delegate, host, files, row } = await fixture();
  files.set('Helper/Bot memory.md', '## Your rules\n- Plan');
  const index = host.index;
  host.index = () => ({ ...index(), exclusions: { supportFolder: 'Helper' } });
  host.note = path => ({ revision: String(bot.questions.revision(path)), exclusions: { supportFolder: 'Helper' } });
  await bot.confirm(await bot.review(), { ...grants, memory: true });
  const request = host.request!;
  host.request = async (c, req, d) => {
    const result = await request(c, req, d);
    bot.questions.invalidate('Helper/Bot memory.md');
    return result;
  };
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  assert.equal(draft?.state, 'decision');
  assert.equal(draft?.outcome?.blocks.length, 0);
});

test('post-write interruption reconciles both starts with no repeat write and the original undo receipt', async () => {
  for (const append of [true, false]) {
    const { files, delegate, row, host, state } = await fixture();
    const initial = [...files];
    const apply = host.assignment!.apply;
    const db = host.databases;
    host.assignment!.apply = async (a, d, check) => {
      await apply(a, d, check);
      if (a.kind === 'start') host.databases = () => undefined;
    };
    const card = await delegate.preview('outline', append ? undefined : row);
    await assert.rejects(card.decide('once', ['Work']));
    host.databases = db;
    host.assignment!.apply = apply;
    const fresh = createBot(host)!.delegate;
    await fresh.restore();
    assert.equal(state.calls, 0);
    assert.equal(fresh.list.length, 1);
    assert.ok(!fresh.list[0]!.starting);
    assert.equal(fresh.list[0]!.state, 'decision');
    const after = [...files];
    const retry = await fresh.preview('outline', append ? undefined : fresh.candidates('')[0]);
    await retry.decide('once', ['Work']);
    assert.deepEqual([...files], after);
    await fresh.undo(fresh.list[0]!);
    assert.deepEqual([...files], initial);
  }
});

test('restore recognizes the exact approved collection including optional completion without any further write', async () => {
  for (const done of [true, false]) {
    const { files, delegate, row, host } = await fixture();
    const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
    const card = delegate.collection(draft!);
    card.output.done = done;
    const apply = host.assignment!.apply;
    const db = host.databases;
    host.assignment!.apply = async (a, d, check) => {
      await apply(a, d, check);
      if (a.kind === 'collect') host.databases = () => undefined;
    };
    await assert.rejects(card.approve());
    const after = [...files];
    if (done) host.assignment!.destination = tag => ({ overview, inbox: "New", tag });
    host.databases = db;
    host.assignment!.apply = apply;
    const fresh = createBot(host)!.delegate;
    await fresh.restore();
    assert.equal(fresh.list[0]!.state, 'filed');
    assert.equal(fresh.list[0]!.filed, card.output.path);
    assert.deepEqual([...files], after);
  }
});

test('abandoning a command preview leaves the original request in the main composer', async () => {
  const { bot } = await fixture();
  const { ViewElement } = await import('./fixtures/bot-view');
  const { QuestionView } = await import('../src/bot/view/question');
  const root = new ViewElement();
  const host = { setIcon() {}, language: () => 'en' } as unknown as NonNullable<BotHost['ui']>;
  let preview = '';
  const view = new QuestionView(root as unknown as HTMLElement, host, bot.questions, key => key, () => {}, () => {},
    undefined, undefined, undefined, goal => { preview = goal; });
  await bot.questions.load('main');
  const input = root.all().find(el => el.tag === 'textarea')!;
  input.value = '/delegate Prepare a detailed outline\nUse December notes';
  input.dispatchEvent(new Event('input'));
  root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
  assert.equal(preview, 'Prepare a detailed outline\nUse December notes');
  assert.equal((await bot.questions.load('main')).draft, '/delegate Prepare a detailed outline\nUse December notes');
  view.destroy();
});

test('a returned draft and its authorized journal receipt commit together', async () => {
  const { host, delegate, bot, row } = await fixture();
  const { IDBKeyRange, IDBObjectStore } = await import('fake-indexeddb');
  Object.assign(globalThis, { IDBKeyRange });
  host.memory = { path: date => 'Support/Bot log/' + date + '.md', log: async () => {},
    read: async () => null, submit: async () => assert.fail(), receipts: () => [], undo: async () => false, folder: async () => {} };
  assert.ok(await bot.confirm(await bot.review(), { ...grants, journal: true }));
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, key) {
    if (String(key).startsWith('journal/')) throw Error('disk');
    return put.call(this, value, key);
  };
  try {
    const card = await delegate.preview('outline', row);
    await assert.rejects(card.decide('once', ['Work']));
  } finally { IDBObjectStore.prototype.put = put; }
  const reload = createBot(host)!.delegate;
  await reload.restore();
  assert.equal(reload.list[0]?.state, 'decision');
});

test('a crash after undo retires the draft without repeating a task write', async () => {
  for (const append of [true, false]) {
    const { delegate, row, files, host } = await fixture();
    const initial = [...files];
    const { draft } = await (await delegate.preview('outline', append ? undefined : row)).decide('once', ['Work']);
    const db = host.databases;
    const apply = host.assignment!.apply;
    let attempts = 0;
    host.assignment!.apply = async (a, d, check) => {
      await apply(a, d, check);
      if (a.kind === 'undo') { attempts++; host.databases = () => undefined; }
    };
    await assert.rejects(delegate.undo(draft!));
    host.databases = db;
    const next = createBot(host)!.delegate;
    await next.restore();
    assert.equal(next.list.length, 0);
    assert.equal(attempts, 1);
    assert.deepEqual([...files], initial);
  }
});

test('continuation after partial collection preserves the prior artifact at its own path', async () => {
  const { delegate, row, files, state } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const plan = delegate.collection(draft!);
  state.fail = true;
  await assert.rejects(plan.approve());
  const first = files.get(plan.output.path);
  state.fail = false;
  const { draft: next } = await (await delegate.preview('more', undefined, draft)).decide('once', ['Work']);
  next!.outcome!.blocks[0]!.text = 'Revised draft';
  const revised = delegate.collection(next!);
  assert.notEqual(revised.output.path, plan.output.path);
  await revised.approve();
  assert.equal(files.get(plan.output.path), first);
  assert.match(files.get(revised.output.path)!, /Revised draft/);
});

test('explicit draft reuse checks stable content, not session counters', async () => {
  const { delegate, row, files, host, state } = await fixture();
  host.note = () => ({ revision: 'modified-3', exclusions: {} });
  await (await delegate.preview('outline', row)).decide('once', ['Work']);
  host.note = () => ({ revision: 'modified-0', exclusions: {} });
  const fresh = createBot(host)!.delegate;
  await fresh.restore();
  await (await fresh.preview('more', undefined, fresh.list[0])).decide('once', ['Work'], true);
  files.set('Work/Topic.md', 'Changed');
  await assert.rejects((await fresh.preview('more', undefined, fresh.list[0])).decide('once', ['Work'], true));
  assert.equal(state.calls, 2);
});

test('changing overview keeps previously appended tasks collectable and undoable', async () => {
  for (const undo of [true, false]) {
    const { delegate, files, host } = await fixture();
    const { draft } = await (await delegate.preview('outline')).decide('once', ['Work']);
    host.assignment!.destination = tag => ({ overview: 'Work/New.md', inbox: 'Inbox', tag });
    if (undo) await delegate.undo(draft!);
    else await delegate.collection(draft!).approve();
    assert.equal(files.has('Work/New.md'), false);
    assert.equal(files.get(overview)?.includes('outline'), !undo);
  }
});

test('Stop while queued prevents collection and undo writes', async () => {
  for (const undo of [true, false]) {
    const { host, files, delegate, row } = await fixture();
    const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
    const before = [...files];
    const apply = host.assignment!.apply;
    host.assignment!.apply = async (...args) => {
      delegate.cancel();
      await apply(...args);
    };
    await assert.rejects(undo ? delegate.undo(draft!) : delegate.collection(draft!).approve());
    assert.deepEqual([...files], before);
    assert.equal(delegate.list[0]?.state, 'returned');
  }
});

test('unchanged redacted sources allow explicit reuse but a changed authorized view blocks it', async () => {
  const { delegate, row, files, state } = await fixture();
  files.set('Work/Topic.md', 'Background [[Extra/B]]');
  const first = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const next = await (await delegate.preview('more', undefined, first.draft)).decide('once', ['Work'], true);
  await assert.rejects((await delegate.preview('more', undefined, next.draft)).decide('once', ['Work', 'Extra'], true));
  assert.equal(state.calls, 2);
});

test('collection is one reversible group and never trashes an edited result', async () => {
  for (const edited of [false, true]) {
    const { delegate, row, files } = await fixture();
    const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
    const tagged = files.get(task);
    const plan = delegate.collection(draft!);
    plan.output.done = true;
    await plan.approve();
    const linked = files.get(task);
    if (edited) {
      files.set(plan.output.path, 'Personal edit');
      await assert.rejects(delegate.unfile(delegate.list[0]!));
      assert.equal(files.get(plan.output.path), 'Personal edit');
      assert.equal(files.get(task), linked);
    } else {
      await delegate.unfile(delegate.list[0]!);
      assert.equal(files.has(plan.output.path), false);
      assert.equal(files.get(task), tagged);
      assert.equal(delegate.list[0]?.state, 'returned');
      await delegate.undo(delegate.list[0]!);
      assert.equal(files.get(task), original);
    }
  }
});

test('only a unique unchanged row can relocate within the same note on a fresh preview', async () => {
  const { delegate, row, files, host } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const index = host.index;
  const text = files.get(task)!;
  files.set(task, 'Inserted\n' + text);
  host.index = () => ({ ...index(), tasks: [{ ...index().tasks[0]!, line: 1 }], original: () => text });
  const moved = await delegate.preview('continue', undefined, draft);
  assert.equal(moved.patch.line, 1);
  files.set(task, text + '\n' + text);
  await assert.rejects(moved.decide('once', ['Work']));
  files.set(task, 'Inserted\n' + text);
  const next = await (await delegate.preview('continue', undefined, draft)).decide('once', ['Work']);
  await delegate.undo(next.draft!);
  assert.equal(files.get(task), 'Inserted\n' + original);
});

test('scope suggestions prefer the task project, otherwise its links, without granting access', async () => {
  const { delegate, row, bot, host } = await fixture();
  assert.deepEqual((await delegate.preview('outline', row)).suggestions, ['Work']);
  const index = host.index;
  host.index = () => ({ ...index(), projects: [{ path: 'Extra', name: 'Example', notePath: 'Extra/B.md', tasks: [...index().tasks], notes: [{ path: 'Extra/B.md' }], status: 'open' }] });
  assert.deepEqual((await delegate.preview('outline', row)).suggestions, ['Extra']);
  assert.deepEqual(bot.grants?.folders, []);
});

test('real engine receipts bind exact output, survive reload, reject another device and expire', async () => {
  const { host, delegate, row, files, engine } = await fixture();
  let now = Date.now(), device = 'local';
  let data: unknown;
  const runtime = new EngineRuntime({
    host: { ...engine, resolveLink: () => null, exists: path => files.has(path) }, now: () => now,
    id: () => crypto.randomUUID(), device: () => device, locale: () => 'en',
    canUse: () => true, notify() {}, persist: async () => { data = JSON.parse(JSON.stringify(runtime.toJSON())); }
  });
  host.assignment!.retained = id => runtime.hasAssignment(id);
  host.assignment!.apply = (a, dest, valid) => runtime.assignment(a, dest, valid);
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const plan = delegate.collection(draft!);
  await plan.approve();
  runtime.load(data);
  assert.equal(runtime.toJSON().assignmentReceipts?.length, 2);
  assert.ok(!JSON.stringify(data).includes('Draft'));
  const restored = createBot(host)!.delegate;
  await restored.restore();
  const filed = restored.list[0]!;
  device = 'other';
  assert.equal(restored.canUndo(filed), false);
  await assert.rejects(restored.unfile(filed));
  device = 'local';
  const text = files.get(plan.output.path)!;
  filed.collected!.body += 'changed';
  files.set(plan.output.path, text.replace('Draft', 'Draftchanged'));
  await assert.rejects(restored.unfile(filed));
  filed.collected!.body = 'Draft';
  files.set(plan.output.path, text);
  await restored.unfile(filed);
  assert.equal(files.has(plan.output.path), false);
  now += 8 * 86400000;
  assert.equal(restored.canUndo(restored.list[0]!), false);
  await assert.rejects(restored.undo(restored.list[0]!));
});

test('recover a collected result and log its original receipt exactly once without reissuing consent', async () => {
  for (const revoke of [false, true]) {
    const { host, bot, delegate, row } = await fixture();
    Object.assign(globalThis, { IDBKeyRange: (await import('fake-indexeddb')).IDBKeyRange });
    const events: string[] = [];
    host.memory = { path: date => 'Support/Bot log/' + date + '.md', log: async row => { events.push(row.event); },
      read: async () => null, submit: async () => assert.fail(), receipts: () => [], undo: async () => false, folder: async () => {} };
    await bot.confirm(await bot.review(), { ...grants, journal: true });
    const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
    const apply = host.assignment!.apply;
    const db = host.databases;
    host.assignment!.apply = async (...args) => {
      await apply(...args);
      if (args[0].kind === 'collect') host.databases = () => undefined;
    };
    await assert.rejects(delegate.collection(draft!).approve());
    host.databases = db;
    if (revoke) {
      await bot.confirm(await bot.review(), grants);
      await bot.confirm(await bot.review(), { ...grants, journal: true });
    }
    for (let i = 0; i < 2; i++) {
      const restored = createBot(host)!;
      await restored.delegate.restore();
      assert.equal(restored.delegate.list[0]!.state, 'filed');
      await restored.memory.logs.flush();
    }
    assert.deepEqual(events, revoke ? ['returned'] : ['returned', 'collected']);
  }
});

test('a thirty-day draft is offered once and never deleted without an explicit choice', async () => {
  const { host, row, delegate, files } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const before = [...files];
  assert.equal(delegate.needsReview(draft!), false);
  const now = Date.now() + 31 * 86400000;
  test.mock.method(Date, 'now', () => now);
  try {
    assert.ok(delegate.needsReview(draft!));
    await delegate.reviewDraft(draft!, 'keep');
    const fresh = createBot(host)!.delegate;
    await fresh.restore();
    assert.equal(fresh.needsReview(fresh.list[0]!), false);
    assert.equal(fresh.list.length, 1);
    assert.deepEqual([...files], before);
  } finally { test.mock.restoreAll(); }
});

test('only an authorized task project contributes its memory section, without adding linked folders', async () => {
  const { host, files, delegate, row, bot } = await fixture();
  const index = host.index;
  files.set('Helper/Bot memory.md', '## Project · Example\n- ProjectFact\n## Project · Private\n- OtherFact');
  host.index = () => ({ ...index(), exclusions: { supportFolder: 'Helper' }, projects: [{
    path: 'Work', name: 'Example', notePath: 'Work/Topic.md', tasks: [...index().tasks], notes: [{ path: 'Extra/B.md' }], status: 'open'
  }] });
  host.note = () => ({ revision: 'test', exclusions: { supportFolder: 'Helper' } });
  const request = host.request!;
  let prompt = '';
  host.request = async (c, r, d) => { prompt = r.messages[0]!.content; return request(c, r, d); };
  await bot.confirm(await bot.review(), { ...grants, memory: true });
  await (await delegate.preview('outline', row)).decide('lookup', ['Extra']);
  assert.doesNotMatch(prompt, /ProjectFact/);
  await (await delegate.preview('outline', row)).decide('lookup', ['Work']);
  assert.match(prompt, /ProjectFact/);
  assert.doesNotMatch(prompt, /OtherFact|ExtraSecret/);
});

test('a post-create crash leaves ownership for an exact retry and changed notes are not adopted', async () => {
  const { host, delegate, row, files, engine } = await fixture();
  let data: unknown;
  const runtime = new EngineRuntime({
    host: Object.assign(engine, { resolveLink: () => null, exists: (path: string) => files.has(path) }), now: Date.now,
    id: () => crypto.randomUUID(), device: () => 'local', locale: () => 'en',
    canUse: () => true, notify() {}, persist: async () => { data = JSON.parse(JSON.stringify(runtime.toJSON())); }
  });
  host.assignment!.apply = (a, dest, valid) => runtime.assignment(a, dest, valid);
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const plan = delegate.collection(draft!);
  const create = engine.create;
  engine.create = async (...args) => { await create(...args); throw Error('crash'); };
  await assert.rejects(plan.approve());
  engine.create = create;
  const original = files.get(plan.output.path)!;
  runtime.load(data);
  const fresh = createBot(host)!.delegate;
  await fresh.restore();
  files.set(plan.output.path, 'manual');
  await assert.rejects(fresh.collection(fresh.list[0]!).approve());
  files.set(plan.output.path, original);
  await fresh.collection(fresh.list[0]!).approve();
  assert.equal(fresh.list[0]?.state, 'filed');
});

test('collection undo relocates a unique linked row and verifies disk before trash', async () => {
  const { host, delegate, row, files, engine } = await fixture();
  const { draft } = await (await delegate.preview('outline', row)).decide('once', ['Work']);
  const plan = delegate.collection(draft!);
  await plan.approve();
  const index = host.index;
  files.set(task, 'Inserted\n' + files.get(task));
  host.index = () => ({ ...index(), tasks: [{ ...index().tasks[0]!, line: 1 }], original: () => files.get(task)!.split('\n')[1] });
  let saved = false;
  engine.saveTask = async () => { saved = true; return false; };
  await assert.rejects(delegate.unfile(delegate.list[0]!));
  assert.ok(saved);
  assert.equal(files.has(plan.output.path), true);
  assert.equal(files.get(task), 'Inserted\n' + draft!.patch.after);
});
