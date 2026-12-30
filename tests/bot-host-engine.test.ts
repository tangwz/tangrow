import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import type { ChangeSetRecord, MemoryChange } from '../src/engine/types';
import type TangrowPlugin from '../src/main';
import type { StoredRuns } from '../src/engine/runs';
import { launch, setup } from './bot-host-fixture';

const path = 'Work/A.md';
const original = '- [ ] Read';
const planned = '- [x] Read';
const edit = { kind: 'status', done: true } as const;
const request = { path, line: 0, status: ' ', label: 'Read', original, edit };
const flush = () => new Promise(resolve => setImmediate(resolve));
type Internals = { saveSnapshot(target?: string): Promise<void>; writes: Promise<void>; persist(): Promise<void> };
type Saved = { engine: StoredRuns; isolatedHistory?: string };
type Queue = { tail: Promise<unknown>; owner?: symbol };
type Fixture = Awaited<ReturnType<typeof setup>>;
const internals = (plugin: TangrowPlugin) => plugin as unknown as Internals;
const queueOf = (app: object) => (app as Record<symbol, Queue>)[Symbol.for('tangrow.persistence-coordinator')]!;
const runs = (plugin: TangrowPlugin) => plugin.engine.toJSON();

async function submitted(f: Fixture) {
  const file = f.app.vault.seedFile(path, original);
  f.bot.tab!.openTasks = async () => {};
  await f.host.ui!.tasks!.submit(request);
  const { id } = f.plugin.engine.proposals()[0]!.proposal;
  const change = f.plugin.engine.proposal(id)!.proposal.changes[0]!;
  assert.ok(change.kind === 'edit-task');
  return { file, id, change };
}

/** A new instance opens the same vault, plugin data and local databases. After a crash the final save never happened. */
async function reopen(f: Fixture, check: (plugin: TangrowPlugin) => Promise<void>, options: { saved?: Saved; crashed?: boolean; revoked?: boolean } = {}) {
  const data = () => structuredClone((f.plugin as unknown as { savedData: Saved }).savedData);
  const before = data();
  f.unload();
  const queue = queueOf(f.app);
  await queue.tail;
  const saved = options.saved ?? (options.crashed ? before : data());
  const plugin = new f.mock.Tangrow(f.app);
  plugin.agentHostFactory = () => null;
  plugin.providerFactory = () => { throw Error('Unexpected provider'); };
  plugin.savedData = saved;
  try {
    await plugin.onload();
    if (options.revoked) f.calls.hosts.at(-1)!.saveLocal('tangrow-bot-v1', null);
    await plugin.engine.recover();
    await check(plugin);
  } finally {
    plugin.onunload();
    await queue.tail;
  }
}

test('every permission is refused before the controller exists and after unload, and asks the live controller between', async t => {
  const fact = { id: 'c' } as MemoryChange;
  const date = { kind: 'date', marker: '⏳', date: '2026-12-30' } as const;
  const asks = (plugin: TangrowPlugin) => {
    const h = plugin.engineHost;
    return [h.allowProjectCompletion!(path, 'sample', { a: 1 }), h.allowRelaySchedule!(original), h.allowBriefPlan!('sample', date),
      h.allowFact!(fact), h.allowProjectRename!(fact)];
  };
  const silent = (plugin: TangrowPlugin) => {
    const h = plugin.engineHost;
    h.factWritten!('id', 'v');
    h.projectRenameWritten!(fact, 'v');
    assert.equal(h.memoryUndoGrant!(), undefined);
    assert.equal(h.journal!(), undefined);
    return h.factUndo!(path, 'id', 'r');
  };
  let early: Promise<unknown> | undefined;
  const f = await setup(t, plugin => { assert.deepEqual(asks(plugin), Array(5).fill(false)); early = silent(plugin); });
  assert.ok(early);
  assert.equal(await early, undefined);
  const { plugin, bot } = f;
  const h = plugin.engineHost;
  const proof = { valid: () => true, committed: async () => {} };
  const token = { grant: 'log' } as never;
  const spies = {
    completion: t.mock.method(bot, 'allowsCompletion', () => true), line: t.mock.method(bot.relays, 'canScheduleLine', () => true),
    plan: t.mock.method(bot, 'allowsPlan', () => true), fact: t.mock.method(bot.facts, 'allows', () => true),
    rename: t.mock.method(bot.renames, 'allows', () => true), written: t.mock.method(bot.facts, 'written', () => {}),
    renamed: t.mock.method(bot.renames, 'written', () => {}), undo: t.mock.method(bot.facts, 'undoGuard', async () => proof),
    access: t.mock.method(bot, 'access', () => 'grant'), log: t.mock.method(bot.memory.logs, 'capture', () => token)
  };
  assert.deepEqual(asks(plugin), Array(5).fill(true));
  h.factWritten!('id', 'v1');
  h.projectRenameWritten!(fact, 'v2');
  const changed = { content: 'text', edit: fact };
  assert.equal(await h.factUndo!(path, 'id', 'r', changed), proof);
  assert.equal(h.memoryUndoGrant!(), 'grant');
  assert.equal(h.journal!(), token);
  const args = (spy: { mock: { calls: { arguments: unknown[] }[] } }) => spy.mock.calls.map(call => call.arguments);
  assert.deepEqual(Object.fromEntries(Object.entries(spies).map(([key, spy]) => [key, args(spy)])), {
    completion: [[path, 'sample', { a: 1 }]], line: [[original]], plan: [['2026-12-30', 'sample']], fact: [[fact]], rename: [[fact]],
    written: [['id', 'v1']], renamed: [[fact, 'v2']], undo: [[path, 'id', 'r', changed]], access: [[false]], log: [[]]
  });
  f.unload();
  assert.deepEqual(asks(plugin), Array(5).fill(false));
  assert.equal(await silent(plugin), undefined);
});

test('project completion needs current access, and only a dated plan can follow the brief', async t => {
  const { plugin, bot } = await setup(t);
  const h = plugin.engineHost;
  const completion = t.mock.method(bot, 'allowsCompletion', () => true);
  const plan = t.mock.method(bot, 'allowsPlan', () => true);
  const access = t.mock.method(plugin.access, 'canUse', () => false);
  assert.equal(h.allowProjectCompletion!(path, 'sample'), false);
  assert.equal(completion.mock.callCount(), 0);
  access.mock.restore();
  assert.equal(h.allowProjectCompletion!(path, 'sample'), true);
  for (const change of [{ kind: 'date', marker: '📅', date: '2026-12-30' }, { kind: 'date', marker: '⏳', date: null },
    { kind: 'status', done: true }, { kind: 'tag', tag: 'later', present: true }] as const) {
    assert.equal(h.allowBriefPlan!('sample', change), false);
  }
  assert.equal(plan.mock.callCount(), 0);
});

test('a finished task change is saved first, then starts the three follow-ups without waiting for them', async t => {
  const { plugin, bot } = await setup(t);
  const order: string[] = [];
  const never = new Promise<never>(() => {});
  const save = t.mock.method(plugin.engine, 'saveRecord', async () => { await flush(); order.push('saved'); });
  t.mock.method(bot.splits, 'restore', () => { order.push('splits'); return Promise.reject(Error('split')); });
  t.mock.method(bot.delegate, 'syncSchedules', () => { order.push('schedules'); return never; });
  t.mock.method(bot.briefs.first, 'restore', () => { order.push('brief'); return Promise.reject(Error('brief')); });
  const record = (taskId: string, state: string) => ({ taskId, state }) as ChangeSetRecord;
  const run = async (value: ChangeSetRecord) => {
    order.length = 0;
    await plugin.engineHost.saveRecord(value);
    return [...order];
  };
  for (const state of ['applied', 'undone']) assert.deepEqual(await run(record('edit-task', state)), ['saved', 'splits', 'schedules', 'brief']);
  for (const value of [record('edit-task', 'applying'), record('edit-task', 'undoing'), record('distill-cards', 'applied')]) {
    assert.deepEqual(await run(value), ['saved']);
  }
  const access = t.mock.method(bot, 'taskAccess', () => false);
  assert.deepEqual(await run(record('edit-task', 'applied')), ['saved']);
  access.mock.restore();
  save.mock.mockImplementation(async () => { throw Error('disk'); });
  await assert.rejects(run(record('edit-task', 'applied')), /disk/);
  assert.equal(order.length, 0);
});

test('an edited proposal is saved in turn, rolls back on failure and never leaks into another save', async t => {
  const { plugin, app } = await setup(t);
  const save = plugin.engineHost.saveTaskEdit!;
  const inner = internals(plugin);
  const queue = queueOf(app);
  const order: string[] = [];
  const stage = () => { order.push('stage'); };
  const rollback = () => { order.push('rollback'); };
  const gate = Promise.withResolvers<void>();
  queue.tail = gate.promise;
  const snapshot = t.mock.method(inner, 'saveSnapshot', async (target?: string) => { order.push('save ' + target); });
  const pending = save(stage, rollback);
  assert.equal(inner.writes, pending);
  await flush();
  assert.equal(order.length, 0);
  gate.resolve();
  await pending;
  assert.deepEqual(order.splice(0), ['stage', 'save bot']);

  snapshot.mock.mockImplementation(async (target?: string) => { order.push('save ' + target); if (target === 'bot') throw Error('disk'); });
  const failed = save(stage, rollback);
  const next = inner.persist();
  await assert.rejects(failed, /disk/);
  await next;
  assert.deepEqual(order.splice(0), ['stage', 'save bot', 'rollback', 'save undefined']);

  const owner = queue.owner;
  queue.owner = Symbol('newer instance');
  await assert.rejects(save(stage, rollback), /could not complete/);
  queue.owner = owner;
  const late = save(stage, rollback);
  plugin.onunload();
  await assert.rejects(late, /could not complete/);
  assert.equal(order.includes('stage'), false);
});

test('a failed save keeps the proposal the user saw, on screen and on disk', async t => {
  const f = await setup(t);
  const { plugin } = f;
  const { id, change } = await submitted(f);
  const before = structuredClone(runs(plugin).proposals);
  t.mock.method(internals(plugin), 'saveSnapshot').mock.mockImplementationOnce(async () => { throw Error('disk'); });
  const draft = plugin.engine.beginTaskEdit!(id, change.id)!;
  const later = { kind: 'tag', tag: 'other', present: true } as const;
  await assert.rejects(draft.save(later), /cannot be edited/);
  plugin.settings.laterTag = 'other';
  await assert.rejects(draft.save(later), /disk/);
  assert.deepEqual(runs(plugin).proposals, before);
  await draft.save(later);
  await reopen(f, async next => {
    const [saved] = next.engine.proposal(id)!.proposal.changes;
    assert.ok(saved?.kind === 'edit-task');
    assert.deepEqual(saved.edit, { ...later, precise: true });
  });
});

test('the edit dialog reads the task and the Later tag when it opens', async t => {
  const f = await setup(t);
  const { id, change } = await submitted(f);
  const begin = t.mock.fn((..._args: [string, string]) => undefined);
  f.plugin.engine.beginTaskEdit = begin;
  const subscribe = t.mock.method(f.plugin, 'subscribe');
  f.plugin.editTaskDialog!(id, change);
  assert.deepEqual(begin.mock.calls.map(call => call.arguments), [[id, change.id]]);
  assert.equal(f.mock.Notice.last?.text, f.plugin.t('Cannot preview this change. Check the task and access.'));
  assert.equal(subscribe.mock.callCount(), 0);
  for (const tag of ['later', 'someday']) {
    f.plugin.settings.laterTag = tag;
    assert.equal(f.plugin.engineHost.laterTag!(), tag);
  }
});

test('a permission withdrawn before the write leaves the note alone', async t => {
  const f = await setup(t);
  const { file, id, change } = await submitted(f);
  const { engineHost } = f.plugin;
  const replace = engineHost.replace.bind(engineHost);
  const write = t.mock.method(engineHost, 'replace', async (...args: Parameters<typeof replace>) => {
    f.host.saveLocal('tangrow-bot-v1', null);
    return replace(...args);
  });
  await f.plugin.engine.apply(id, new Set([change.id])).catch(() => {});
  assert.equal(write.mock.callCount(), 1);
  assert.equal(file.content, original);
});

async function interrupted(t: TestContext, after: boolean) {
  const f = await setup(t);
  const task = await submitted(f);
  const { engineHost } = f.plugin;
  const replace = engineHost.replace.bind(engineHost);
  const reached = Promise.withResolvers<void>();
  t.mock.method(engineHost, 'replace', async (...args: Parameters<typeof replace>) => {
    if (after) assert.ok(await replace(...args));
    reached.resolve();
    return new Promise<never>(() => {});
  });
  void f.plugin.engine.apply(task.id, new Set([task.change.id]));
  await reached.promise;
  assert.equal(task.file.content, after ? planned : original);
  return { f, ...task };
}

for (const crashed of [false, true]) for (const after of [false, true]) {
  const resumed = after || !crashed;
  test(`${crashed ? 'a crash' : 'quitting'} ${after ? 'after' : 'before'} the note changed ${resumed ? 'finishes the change once and it can be undone' : 'only checks the note and never writes it again'}`, async t => {
    const { f, file, change } = await interrupted(t, after);
    await reopen(f, async plugin => {
      const entries = plugin.engine.changeSets();
      assert.equal(entries.length, 1);
      const { id, state, items } = entries[0]!.record;
      assert.equal(state, 'applied');
      assert.equal(items[change.id]?.status, resumed ? 'done' : 'paused');
      assert.equal(file.content, resumed ? planned : original);
      if (!resumed) return;
      await plugin.engine.undo(id);
      assert.equal(file.content, original);
      assert.equal(plugin.engine.changeSet(id)?.record.state, 'undone');
    }, { crashed });
  });
}

test('only a change left unfinished at load listens for the note to become ready', async t => {
  const wakes = (plugin: TangrowPlugin, f: Fixture) => {
    let count = 0;
    plugin.engine.wakeTasks = () => { count++; };
    f.app.metadataCache.trigger('resolved');
    f.app.metadataCache.trigger('changed', f.app.vault.getAbstractFileByPath(path));
    f.app.workspace.trigger('layout-change');
    return count;
  };
  const { f } = await interrupted(t, false);
  assert.equal(wakes(f.plugin, f), 0);
  await reopen(f, async plugin => { assert.equal(wakes(plugin, f), 3); });
});

test('without a verified history no write permission is installed', async t => {
  t.mock.method(console, 'error', () => {});
  const { plugin } = await launch(t, undefined, true);
  const h = plugin.engineHost;
  assert.deepEqual([h.allowProjectCompletion, h.allowRelaySchedule, h.allowBriefPlan, h.factWritten, h.factUndo, h.allowFact,
    h.allowProjectRename, h.projectRenameWritten, h.memoryUndoGrant, h.journal, h.allowMemory, h.saveTaskEdit, h.laterTag,
    h.allowTaskEdit, plugin.editTaskDialog, plugin.engine.verifyOnly].filter(Boolean), []);
});

test('a change interrupted before the write does not resume without permission', async t => {
  const { f, file, change } = await interrupted(t, false);
  await reopen(f, async plugin => {
    assert.equal(file.content, original);
    assert.equal(plugin.engine.changeSets()[0]?.record.items[change.id]?.status, 'paused');
  }, { revoked: true });
});

test('records kept in plugin data by an older version still open, move to this device and undo', async t => {
  const f = await setup(t);
  const { file, id, change } = await submitted(f);
  await f.plugin.engine.apply(id, new Set([change.id]));
  assert.equal(file.content, planned);
  const old: Saved = { ...(f.plugin as unknown as { savedData: Saved }).savedData, engine: runs(f.plugin) };
  delete old.isolatedHistory;
  assert.equal(old.engine.changeSets.length, 1);
  f.unload();
  await queueOf(f.app).tail;
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true });
  await reopen(f, async plugin => {
    const records = (list: unknown[]) => list.map(entry => (entry as { record: ChangeSetRecord }).record);
    assert.deepEqual(records(plugin.engine.changeSets()), records(old.engine.changeSets));
    const { savedData } = plugin as unknown as { savedData: Saved };
    assert.equal(savedData.engine.changeSets.length, 0);
    await plugin.engine.undo(plugin.engine.changeSets()[0]!.record.id);
    assert.equal(file.content, original);
  }, { saved: structuredClone(old) });
});
