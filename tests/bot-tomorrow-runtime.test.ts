import assert from 'node:assert/strict';
import test from 'node:test';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import { revisionOfParts } from '../src/engine/revision';
import { emptyRuns } from '../src/engine/runs';
import { taskReview } from '../src/engine/task-review';
import type { Follow, FollowUps } from '../src/bot/follow-up';
import type { BotHost, TaskCards } from '../src/bot/host';
import { tomorrowReceipt } from '../src/bot/view/tomorrow';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';

const path = 'Work/Tasks.md';
const line = '- [ ] Send report #plan  ';
const tomorrow = '2027-01-01';
const planned = '- [ ] Send report #plan ⏳ ' + tomorrow + '  ';
const raw = '---\r\na: 1\r\n---\r\n' + line;
const request = { path, line: 3, original: line, day: tomorrow, revision: revisionOfParts(null, raw, raw) };

function setup() {
  const state = {
    now: new Date(2026, 11, 31, 20).getTime(), text: raw, file: { stat: { ctime: 100 } }, path,
    exists: true, readable: true, granted: true, active: true, visible: true, dirty: false, busy: false,
    failRead: false, lost: false, interrupt: () => {}, saving: () => {}, writes: 0, saves: 0, disk: emptyRuns()
  };
  let sequence = 0;
  const host: EngineRuntimeDeps['host'] = {
    taskFile: p => p === state.path && state.exists ? state.file : null,
    allowTaskEdit: p => p === state.path && state.granted,
    taskReady: () => state.busy ? 'busy' : 'ready',
    readForWrite: async () => {
      if (state.failRead) throw Error('Unavailable');
      return { content: state.text, fromEditor: state.dirty };
    },
    read: async () => state.text,
    split: text => ({ fields: { a: 1 }, body: text.split('---\r\n').at(-1)! }),
    serialize: (_, text) => text, resolveLink: link => link, exists: () => true,
    replace: async (p, expected, next, check) => {
      state.interrupt();
      if (!check?.() || expected !== state.text || state.dirty || p !== state.path) return false;
      state.writes++;
      state.text = next;
      if (state.lost) throw Error('Disconnected');
      return true;
    },
    saveTask: async (_, expected, check, options) => !!options?.verifyOnly && check() && expected === state.text && !state.dirty,
    saveRecord: async record => engine.saveRecord(record),
    journal: () => assert.fail('no log'), create: async () => assert.fail(), trash: async () => assert.fail(),
    processFrontMatter: async () => assert.fail()
  };
  const engine = new EngineRuntime({ host, device: () => 'here', id: () => 't' + ++sequence, locale: () => 'en',
    now: () => state.now, canUse: () => state.active, notify() {},
    persist: async () => { state.saving(); state.saves++; state.disk = engine.activeRuns(); } });
  engine.history = { get readable() { return state.readable; }, requireReadable() { if (!state.readable) throw Error('Unreadable'); } };
  const review = taskReview(engine, host, () => state.visible);
  engine.taskScope = review;
  const click = () => engine.planTomorrow({ ...request }, () => true);
  const card = () => review.list()[0]!;
  const undo = () => engine.undo(state.disk.changeSets[0]!.record.id);
  return { state, host, engine, click, card, undo, reload: () => engine.load(structuredClone(state.disk)) };
}

test('a confirmed refusal allows a manual retry and undo after unlocking', async () => {
  const { state, click, undo, card } = setup();
  state.failRead = true;
  assert.equal(await click(), 'unchanged');
  assert.equal(await click(), 'unchanged');
  assert.equal(state.disk.changeSets.length, 0);
  state.failRead = false;
  assert.equal(await click(), 'applied');
  assert.equal(card().undoable, true);
  await undo();
  assert.equal(state.text, raw);
});

test('an uncertain tomorrow write cannot be staged again, even after another task or recovery', async () => {
  const { state, host, engine, reload } = setup();
  const other = '- [ ] Another task';
  state.text += '\r\n' + other;
  const plan = (original = line, index = 3) => engine.planTomorrow({
    ...request, original, line: index, revision: revisionOfParts(null, state.text, state.text)
  }, () => true);
  const replace = host.replace;
  host.replace = async () => { throw Error('Disconnected'); };
  assert.equal(await plan(), 'unverified');
  host.replace = replace;
  assert.equal(await plan(), 'unverified');
  assert.equal(state.disk.changeSets.length, 1);
  assert.equal(state.writes, 0);
  assert.equal(engine.undoable(state.disk.changeSets[0]!), false);
  assert.equal(await plan(other, 4), 'applied');
  assert.equal(await plan(), 'unverified');
  state.text = state.text.replace(line, '\r\n' + line);
  reload();
  await engine.recover();
  assert.equal(await plan(line, 4), 'unverified');
  assert.equal(state.disk.changeSets.length, 2);
  assert.equal(state.writes, 1);
  assert.equal(engine.undoable(state.disk.changeSets[0]!), false);
  state.file = structuredClone(state.file);
  assert.equal(engine.undoable(state.disk.changeSets[0]!), false);
  assert.equal(await plan(line, 4), 'applied');
});

for (const recovered of [false, true]) {
  test('an unresolved tomorrow edit follows a rename · recovered: ' + recovered, async () => {
    const { engine, host, state, click, reload } = setup();
    const replace = host.replace;
    host.replace = async () => { throw Error('Disconnected'); };
    assert.equal(await click(), 'unverified');
    host.replace = replace;
    if (recovered) {
      reload();
      await engine.recover();
    }
    state.path = 'Work/New.md';
    await engine.renamed(path, state.path);
    assert.equal(await engine.planTomorrow({ ...request, path: state.path }, () => true), 'unverified');
    assert.equal(state.disk.changeSets.length, 1);
    assert.equal(state.writes, 0);
  });
}

test('deferred verification cannot transfer an unresolved edit to a replacement file', async () => {
  const { engine, host, state, click, reload } = setup();
  const replace = host.replace;
  host.replace = async () => { throw Error('Disconnected'); };
  assert.equal(await click(), 'unverified');
  host.replace = replace;
  reload();
  state.busy = true;
  await engine.recover();
  state.file = structuredClone(state.file);
  state.busy = false;
  engine.wakeTasks?.();
  await engine.whenIdle();
  const old = state.disk.changeSets[0]!.record.id;
  state.saving = () => { throw Error('Storage full'); };
  assert.equal(await click(), 'unchanged');
  assert.equal(engine.changeSet(old)?.record.state, 'applying');
  state.saving = () => {};
  assert.equal(await click(), 'applied');
  assert.equal(state.writes, 1);
  const fresh = state.disk.changeSets[1]!.record.id;
  reload();
  await engine.recover();
  assert.deepEqual(engine.changeSets().filter(entry => engine.undoable(entry)).map(entry => entry.record.id), [fresh]);
  await assert.rejects(engine.undo(old));
  assert.equal(state.text, raw.replace(line, planned));
  assert.equal((await engine.undo(fresh)).undone.length, 1);
  assert.equal(state.text, raw);
  reload();
  await engine.recover();
  assert.equal(await click(), 'applied');
});

test('an absent file at load cannot bypass an unresolved edit before recovery wakes', async () => {
  const { engine, host, state, click, reload, undo } = setup();
  const replace = host.replace;
  host.replace = async () => { throw Error('Disconnected'); };
  assert.equal(await click(), 'unverified');
  host.replace = replace;
  state.exists = false;
  reload();
  state.busy = true;
  await engine.recover();
  state.busy = false;
  state.exists = true;
  assert.equal(await click(), 'unverified');
  reload();
  await engine.recover();
  assert.equal(await click(), 'unverified');
  assert.equal(state.disk.changeSets.length, 1);
  await assert.rejects(undo());
  assert.equal(state.writes, 0);
  assert.equal(state.text, raw);
});

test('raw snapshot includes YAML, and the queued click owns a copy of its request', async () => {
  const { engine, state, click } = setup();
  state.text = raw.replace('a: 1', 'a:  1');
  assert.equal(await click(), 'unchanged');
  assert.equal(state.saves, 0);
  state.text = raw;
  const input = { ...request };
  const pending = engine.planTomorrow(input, () => true);
  input.line++;
  assert.equal(await pending, 'applied');
  assert.equal(state.text, raw.replace(line, planned));
  assert.deepEqual(Object.keys(state.disk.changeSets[0]!.record.followUp!), ['expected']);
});

test('undo follows the renamed path across a full file replacement and restart, ignoring creation time', async () => {
  const { engine, state, click, undo, card, reload } = setup();
  await click();
  state.path = 'Work/Replaced.md';
  await engine.renamed(path, state.path);
  state.file = { stat: { ctime: 900 } };
  state.text = 'Other\r\nAdded\n' + planned + '\r\nTail';
  reload();
  state.file.stat.ctime++;
  assert.equal(card().undoable, true);
  assert.equal((await undo()).undone.length, 1);
  assert.equal(state.text, 'Other\r\nAdded\n' + line + '\r\nTail');
});

for (const reason of ['changed', 'duplicate']) test('undo can be tried again after ' + reason + ', old builds do not replay it', async () => {
  const { state, engine, card, click, undo, reload } = setup();
  await click();
  const current = state.text = reason === 'changed' ? planned + '!' : planned + '\n' + planned;
  assert.equal((await undo()).skipped.length, 1);
  assert.equal(state.text, current);
  reload();
  assert.equal(card().state, 'applied');
  assert.equal(card().tomorrow, reason);
  assert.equal(card().undoable, true);
  assert.equal(card().retryable, false);
  assert.equal(Object.values(state.disk.changeSets[0]!.record.items)[0]!.undo, undefined);
  const legacy = structuredClone(state.disk);
  delete legacy.changeSets[0]!.record.followUp;
  engine.load(legacy);
  await engine.recover();
  assert.equal(state.writes, 1);
  reload();
  state.text = 'Other\n' + planned;
  await undo();
  assert.equal(state.text, 'Other\n' + line);
  assert.equal(card().state, 'undone');
  assert.equal(card().tomorrow, 'confirmed');
});

test('unreadable organizing history refuses before staging; becoming unreadable at replacement also blocks', async () => {
  const { state, click } = setup();
  state.readable = false;
  assert.equal(await click(), 'history');
  const stale = click();
  state.readable = true;
  assert.equal(await stale, 'history');
  assert.equal(state.saves, 0);
  state.interrupt = () => { state.readable = false; };
  assert.equal(await click(), 'history');
  assert.equal(state.writes, 0);
});

for (const reason of ['expired', 'revoked', 'replaced', 'busy', 'inactive', 'history']) {
  test('last check inside undo replacement · ' + reason, async () => {
    const { state, click, undo } = setup();
    await click();
    state.interrupt = () => {
      if (reason === 'expired') state.now += UNDO_WINDOW_MS + 1;
      if (reason === 'revoked') state.granted = false;
      if (reason === 'replaced') state.file = structuredClone(state.file);
      if (reason === 'busy') state.busy = true;
      if (reason === 'inactive') state.visible = false;
      if (reason === 'history') state.readable = false;
    };
    await assert.rejects(undo());
    assert.equal(state.text, raw.replace(line, planned));
    assert.equal(state.writes, 1);
  });
}

for (const inverse of [false, true]) test('held ' + (inverse ? 'undo' : 'click') + ' survives a replacement; waits then verifies once', async () => {
  const { engine, state, click, undo, reload, card } = setup();
  if (inverse) await click();
  state.lost = true;
  if (inverse) await assert.rejects(undo());
  else assert.equal(await click(), 'unverified');
  state.file = { stat: { ctime: 999 } };
  state.busy = true;
  engine.verifyOnly = () => true;
  reload();
  const id = state.disk.changeSets[0]!.record.id;
  const initial = inverse ? 'undoing' : 'applying';
  const waiting = async () => {
    engine.wakeTasks?.();
    await engine.whenIdle();
    assert.equal(engine.changeSet(id)?.record.state, initial);
  };
  await engine.recover();
  assert.equal(engine.undoable(engine.changeSet(id)!), false);
  await waiting();
  state.busy = false;
  state.granted = false;
  await waiting();
  state.granted = true;
  state.dirty = true;
  await waiting();
  state.dirty = false;
  engine.wakeTasks?.();
  await engine.whenIdle();
  assert.equal(card().state, inverse ? 'undone' : 'applied');
  assert.equal(card().undoable, !inverse);
  assert.equal(state.writes, inverse ? 2 : 1);
  assert.equal(state.text, inverse ? raw : raw.replace(line, planned));
});

test('a new undo click can pin the synced file without requiring a restart', async () => {
  const { state, click, undo } = setup();
  await click();
  state.file = { stat: { ctime: 400 } };
  state.text = 'Replacement\n' + planned;
  assert.equal((await undo()).undone.length, 1);
  assert.equal(state.text, 'Replacement\n' + line);
});

test('a confirmed receipt is invisible until the result checkpoint commits', async () => {
  const { engine, state, card } = setup();
  let id = '';
  const during: string[] = [];
  state.saving = () => { if (state.saves) during.push(card()?.tomorrow ?? 'hidden'); };
  assert.equal(await engine.planTomorrow(request, () => true, saved => {
    assert.equal(state.saves, 2);
    id = saved;
  }), 'applied');
  assert.deepEqual(during, ['hidden']);
  assert.equal(card().id, id);
});

test('recover defers a failed second disk read and never retries a change as an approved edit', async () => {
  const { state, host, engine, click, reload, card } = setup();
  state.lost = true;
  await click();
  reload();
  const saveTask = host.saveTask;
  host.saveTask = async () => { throw Error('Read failed'); };
  await engine.recover();
  assert.equal(engine.changeSets()[0]!.record.state, 'applying');
  host.saveTask = saveTask;
  engine.wakeTasks?.();
  await engine.whenIdle();
  assert.equal(card().tomorrow, 'confirmed');
  const entry = engine.changeSets()[0]!;
  entry.record.items[entry.record.changes[0]!.id] = { status: 'paused', pause: 'error' };
  assert.equal(engine.retryable(entry), false);
  assert.equal(state.writes, 1);
});

test('undo failure states stay visible after refresh without exposing a denied note', async () => {
  const { state, click, undo, card } = setup();
  await click();
  state.visible = false;
  assert.deepEqual(card().edits, []);
  assert.equal(card().tomorrow, 'unavailable');
  assert.equal(card().undoable, false);
  assert.ok(!JSON.stringify(card()).includes(path));
  await assert.rejects(undo());
  state.visible = true;
  state.readable = false;
  assert.equal(card().tomorrow, 'history');
  await assert.rejects(undo());
  state.readable = true;
  state.busy = true;
  await assert.rejects(undo());
  assert.equal(card().tomorrow, 'unavailable');
  state.busy = false;
  state.failRead = true;
  await assert.rejects(undo());
  assert.equal(card().tomorrow, 'unavailable');
  state.failRead = false;
  state.exists = false;
  assert.equal(card().undoable, false);
  assert.equal(card().tomorrow, 'unavailable');
  state.exists = true;
  state.now += UNDO_WINDOW_MS + 1;
  assert.equal(card().tomorrow, 'expired');
  assert.equal(card().undoable, false);
  assert.equal(state.writes, 1);
});

test('a stale or unauthorized read never stages a credential', async () => {
  for (const mode of ['unsafe', 'missing verifier', 'replaced', 'version', 'authorization', 'grant', 'metadata', 'inverse', 'read error']) {
    const { host, engine, state } = setup();
    const input = { ...request };
    let valid = true, reads = 0;
    if (mode === 'unsafe') input.path = state.path = '../Outside.md';
    if (mode === 'missing verifier') host.saveTask = undefined;
    if (mode === 'metadata') state.busy = true;
    if (mode === 'authorization') state.granted = false;
    if (mode === 'read error') state.failRead = true;
    const read = host.readForWrite!;
    host.readForWrite = async p => {
      reads++;
      if (mode === 'replaced') state.file = structuredClone(state.file);
      if (mode === 'version') state.file.stat.ctime++;
      if (mode === 'grant') valid = false;
      return read(p);
    };
    const split = host.split;
    if (mode === 'inverse') host.split = text => text.includes(planned) ? { body: '', fields: null } : split(text);
    assert.equal(await engine.planTomorrow(input, () => valid), 'unchanged', mode);
    if (mode === 'unsafe') assert.equal(reads, 0);
    assert.equal(state.saves + state.writes, 0, mode);
  }
});

test('the atomic guard rechecks access and whether the line still parses as a task', async () => {
  for (const mode of ['access', 'task']) {
    const { host, state, click } = setup();
    state.interrupt = () => {
      if (mode === 'access') state.active = false;
      else host.split = () => ({ body: '', fields: null });
    };
    assert.equal(await click(), 'unchanged');
    assert.equal(state.writes, 0);
  }
});

test('a file or permission change at the end of readback cannot acknowledge the write', async () => {
  for (const mode of ['file', 'access']) {
    const { host, state, click, card } = setup();
    const save = host.saveTask!;
    host.saveTask = async (...args) => {
      const ok = await save(...args);
      if (mode === 'file') state.file = structuredClone(state.file);
      else state.granted = false;
      return ok;
    };
    assert.equal(await click(), 'unverified');
    assert.equal(card(), undefined);
    assert.equal(state.writes, 1);
  }
});

test('a rejected undo never stages an inverse and an uncertain one cannot be repeated', async () => {
  for (const mode of ['dirty', 'access', 'verification', 'credential']) {
    const { host, state, click, undo, card, engine } = setup();
    await click();
    const checkpoints: string[] = [];
    state.saving = () => {
      checkpoints.push(engine.activeRuns().changeSets[0]!.record.state);
      if (mode === 'credential') throw Error('Storage full');
    };
    if (mode === 'dirty') state.dirty = true;
    if (mode === 'access') state.granted = false;
    if (mode === 'verification') host.saveTask = async () => false;
    await assert.rejects(undo(), mode);
    if (mode === 'verification') {
      assert.equal(card().state, 'undoing');
      assert.equal(card().undoable, false);
      await assert.rejects(undo());
      assert.equal(state.writes, 2);
    } else {
      assert.equal(state.writes, 1);
      if (mode !== 'credential') assert.ok(!checkpoints.includes('undoing'), mode);
    }
  }
});

test('unverified undo after restart warns without task details or another write', async () => {
  const { host, state, click, undo, card, reload, engine } = setup();
  await click();
  host.saveTask = async () => false;
  await assert.rejects(undo());
  reload();
  await engine.recover();
  assert.equal(card().state, 'undoing');
  const tasks = { list: () => [card()], undo } as unknown as TaskCards;
  const status = new ViewElement();
  const render = () => {
    const root = new ViewElement();
    tomorrowReceipt(root as unknown as HTMLElement, translator(() => 'en'), tasks, card(), status as unknown as HTMLElement);
    return root;
  };
  const warning = render();
  assert.equal(warning.text, 'Could not confirm the change. Check the note before trying again.');
  assert.ok(warning.all().some(node => node.attributes.role === 'alert'));
  assert.deepEqual(warning.querySelectorAll('button'), []);
  const refreshed = render();
  assert.equal(refreshed.text, warning.text);
  assert.ok(!refreshed.all().some(node => node.attributes.role === 'alert'));
  assert.equal(status.text, '');
  assert.equal(state.writes, 2);
});

test('a stale undo credential refuses before even reading the file', async () => {
  const { undoTomorrow, bindTomorrowFile } = await import('../src/engine/follow-recovery');
  const { host, state, engine, click } = setup();
  await click();
  let reads = 0;
  host.readForWrite = async () => { reads++; return { content: state.text, fromEditor: false }; };
  for (const why of ['undoing', 'expired', 'stale binding']) {
    const entry = engine.changeSets()[0]!;
    bindTomorrowFile(entry, host);
    if (why === 'undoing') entry.record.state = 'undoing';
    if (why === 'stale binding') state.file = structuredClone(state.file);
    await assert.rejects(undoTomorrow(entry, host, () => state.now + (why === 'expired' ? UNDO_WINDOW_MS + 1 : 0)));
    assert.equal(reads, 0, why);
  }
});

test('recovery never verifies an editor buffer as disk even when it matches', async () => {
  const { host, state, engine, click, reload } = setup();
  state.lost = true;
  await click();
  reload();
  state.dirty = true;
  host.saveTask = async () => true;
  await engine.recover();
  assert.equal(engine.changeSets()[0]!.record.state, 'applying');
});

test('a tomorrow credential can describe only one precise schedule edit, never an approval', async () => {
  const { taskPatch } = await import('../src/engine/task-patch');
  const { state, click, engine } = setup();
  await click();
  const record = state.disk.changeSets[0]!.record;
  const change = record.changes[0]!;
  for (const fields of [
    { briefConsent: 'grant' }, { relaySchedule: true },
    taskPatch(3, line, { kind: 'date', marker: '⏳', date: tomorrow }),
    taskPatch(3, line, { kind: 'date', marker: '📅', date: tomorrow, precise: true }),
    taskPatch(3, line, { kind: 'status', done: true })
  ]) {
    assert.ok(fields);
    const snapshot = structuredClone(state.disk);
    Object.assign(snapshot.changeSets[0]!.record.changes[0]!, fields);
    engine.load(snapshot);
    assert.deepEqual(engine.changeSets(), []);
  }
  record.changes.push({ ...change, id: 'second' });
  record.items.second = { ...record.items[change.id]! };
  engine.load(state.disk);
  assert.deepEqual(engine.changeSets(), []);
});

test('owner task indexing binds untrimmed bytes and keeps duplicate line revisions from the same read', async () => {
  const { build } = await import('esbuild');
  const { createRequire } = await import('node:module');
  const obsidian = await import('./obsidian-mock');
  const app = obsidian.createMockApp();
  type Index = { taskLabels: Map<string, { revision: string; duplicates?: Map<number, string> }>;
    indexTaskLabels(file: typeof obsidian.TFile.prototype): void };
  const builds = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
  const { outputFiles } = await build({ ...builds.ownerBuildOptions, write: false });
  const module = { exports: {} as { default: new (app: ReturnType<typeof obsidian.createMockApp>) => Index } };
  const require = createRequire(import.meta.url);
  new Function('module', 'exports', 'require', outputFiles![0]!.text)(module, module.exports,
    (name: string) => name === 'obsidian' ? obsidian : require(name));
  const plugin = new module.exports.default(app);
  for (const text of [raw, raw + '\r\n' + line + '\r\n']) {
    const file = app.vault.seedFile(text === raw ? path : 'Work/Copies.md', text);
    plugin.indexTaskLabels(file);
    await new Promise(resolve => setImmediate(resolve));
    const cached = plugin.taskLabels.get(file.path)!;
    const digest = revisionOfParts(null, text, text);
    assert.equal(cached.revision, digest);
    if (text !== raw) assert.deepEqual([...cached.duplicates!], [[3, digest], [4, digest]]);
  }
});

test('invalid paths, unavailable files and failed row validation cannot leave a pending credential', async () => {
  for (const why of ['separator', 'missing', 'invalid timestamp', 'wrong line', 'no permission']) {
    const { state, host, engine } = setup();
    const input = { ...request };
    let reads = 0;
    const read = host.readForWrite!;
    host.readForWrite = async file => { reads++; return read(file); };
    if (why === 'separator') input.path = state.path = 'Work\\Other.md';
    if (why === 'missing') state.exists = false;
    if (why === 'invalid timestamp') state.file.stat.ctime = NaN;
    if (why === 'wrong line') input.line = -1;
    assert.equal(await engine.planTomorrow(input, () => why !== 'no permission'), 'unchanged');
    assert.equal(reads, why === 'wrong line' ? 1 : 0, why);
    assert.equal(state.writes + state.saves, 0);
  }
});

test('legacy timestamps are accepted only as input, and completed receipts cannot be verified again', async () => {
  const { verifyTomorrow } = await import('../src/engine/follow-recovery');
  const { engine, state, host, click, reload, undo } = setup();
  await click();
  state.disk.changeSets[0]!.record.followUp!.created = 10;
  reload();
  const entry = engine.changeSets()[0]!;
  assert.ok(!Object.hasOwn(entry.record.followUp!, 'created'));
  assert.equal(await verifyTomorrow(entry, host), false);
  assert.equal((await undo()).undone.length, 1);
});

test('the saved intent and recovered result have the same opaque receipt without announcing early success', async () => {
  const { engine, state, reload, card } = setup();
  let receipt = '';
  state.lost = true;
  assert.equal(await engine.planTomorrow(request, () => true, () => assert.fail('unverified write'), staged => {
    assert.equal(state.saves, 1);
    assert.equal(state.writes, 0);
    receipt = staged;
  }), 'unverified');
  assert.ok(receipt);
  reload();
  await engine.recover();
  assert.equal(card().id, receipt);
  assert.equal(card().state, 'applied');
  assert.equal(state.writes, 1);
});

for (const fault of ['read denied', 'lost reply', 'failed verification']) {
  test('tomorrow detail stays bound to the attempted file · ' + fault, async () => {
    const { FollowActions } = await import('../src/bot/follow-action');
    const { detailAnswer } = await import('../src/bot/view/tomorrow');
    const { engine, state, host, card } = setup();
    state.failRead = fault === 'read denied';
    state.lost = fault === 'lost reply';
    if (fault === 'failed verification') host.saveTask = async () => false;
    const actions = new FollowActions();
    const bot = {
      followFile: () => ({ file: state.file, revision: revisionOfParts(null, state.text, state.text) }),
      note: () => ({ revision: 'a' })
    } as unknown as BotHost;
    const tasks = {
      planTomorrow: engine.planTomorrow, list: () => [card()].filter(Boolean),
      taskLines: () => [{ path, line: 3, original: state.text.split('\n').at(-1)! }]
    } as unknown as TaskCards;
    const row = { path, line: 3, raw: line, id: 'r' } as Follow;
    const click = actions.capture(bot, tasks, row, tomorrow, () => true, () => {})!;
    const render = () => {
      const root = new ViewElement();
      const item = { path, line: 3, status: ' ', label: state.text.split('\n').at(-1)!.slice(6) };
      detailAnswer(root as unknown as HTMLElement, { actions, tasks } as FollowUps,
        translator(() => 'en'), item);
      return root.text;
    };
    assert.equal(await click(), state.failRead ? 'unchanged' : 'unverified');
    assert.equal(state.text, state.failRead ? raw : raw.replace(line, planned));
    const warning = state.failRead ? /The plan was not changed/u : /Could not confirm the change/u;
    assert.match(render(), warning);
    assert.match(render(), warning);
    assert.doesNotMatch(render(), /Undo|Task edit result/u);
    if (!state.failRead) {
      const repeat = actions.capture(bot, tasks, row, tomorrow, () => true, () => {})!;
      assert.equal(await repeat(), 'unverified');
      assert.equal(state.disk.changeSets.length, 1);
      assert.match(render(), warning);
      assert.doesNotMatch(render(), /not changed|Undo/u);
    }
    state.file = structuredClone(state.file);
    assert.equal(render(), '');
    assert.equal(state.writes, state.failRead ? 0 : 1);
  });
}
