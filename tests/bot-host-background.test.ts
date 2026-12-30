import assert from 'node:assert/strict';
import test from 'node:test';
import type { StoredProposal } from '../src/engine/runs';
import { setup } from './bot-host-fixture';

for (const mode of ['mobile', 'no navigator', 'no locks', 'desktop']) test('background capabilities at assembly: ' + mode, async t => {
  const reads: string[] = [];
  let observing = false;
  const { plugin, mock, app, calls, unload, win } = await setup(t, () => { observing = false; });
  unload();
  const next = new mock.Tangrow(app);
  next.savedData = plugin.savedData;
  next.agentHostFactory = () => null;
  t.mock.method(next, 'registerDomEvent', (_target: unknown, event: string) => {
    if (event !== 'online') return;
    observing = true;
    Object.defineProperty(mock.Platform, 'isDesktopApp', { get() {
      if (observing) reads.push('platform');
      return !observing || mode !== 'mobile';
    } });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, get() {
      if (!observing) return win.navigator;
      reads.push('navigator');
      return mode === 'no navigator' ? undefined : mode === 'no locks' ? {} : win.navigator;
    } });
  });
  try {
    await next.onload();
    assert.equal(calls.hosts.length, 2);
    const host = calls.hosts[1]!;
    assert.deepEqual(reads, ['platform', ...(mode === 'mobile' ? [] : ['navigator']), 'platform', 'platform']);
    if (mode === 'desktop') assert.ok(host.pile);
    else assert.equal(host.pile, undefined);
    if (mode === 'mobile') assert.equal(host.automatic, undefined);
    else assert.ok(host.automatic!.desktop());
  } finally { next.onunload(); }
});

test('automatic watches share the last input but each owns all five subscriptions in order', async t => {
  const { host, cache, win, doc, intervals } = await setup(t);
  const { watch, quiet, now } = host.automatic!;
  t.mock.timers.enable({ apis: ['Date'], now: 4999 });
  assert.equal(quiet(), true);
  const first = now();
  t.mock.timers.tick(1);
  assert.equal(quiet(), false);
  assert.equal(first.getTime(), 4999);
  assert.equal(now().getTime(), 5000);
  const order: string[] = [];
  function trace<Args extends unknown[], Result>(name: string, run: (...args: Args) => Result) {
    return (...args: Args) => { order.push(name); return run(...args); };
  }
  const start = t.mock.method(win, 'setInterval', trace('start', win.setInterval));
  const stop = t.mock.method(win, 'clearInterval', trace('stop', win.clearInterval));
  const on = t.mock.method(cache, 'on', trace('on', cache.on));
  const off = t.mock.method(cache, 'offref', trace('off', cache.offref));
  const listen = t.mock.method(win, 'addEventListener', trace('listen', win.addEventListener.bind(win)));
  const unlisten = t.mock.method(win, 'removeEventListener', trace('unlisten', win.removeEventListener.bind(win)));
  const add = t.mock.method(doc, 'addEventListener', trace('add', doc.addEventListener.bind(doc)));
  const remove = t.mock.method(doc, 'removeEventListener', trace('remove', doc.removeEventListener.bind(doc)));
  const ticks = [t.mock.fn(), t.mock.fn()];
  const stops = ticks.map(tick => watch(tick));
  assert.deepEqual(order.splice(0), Array(2).fill(['start', 'on', 'listen', 'add', 'add']).flat());
  assert.notEqual(add.mock.calls[1]!.arguments[1], add.mock.calls[3]!.arguments[1]);
  for (const i of [1, 0]) {
    const tick = ticks[i]!;
    const timer = start.mock.calls[i]!;
    assert.deepEqual(timer.arguments, [tick, 15000]);
    assert.deepEqual(on.mock.calls[i]!.arguments, ['resolved', tick]);
    assert.deepEqual(listen.mock.calls[i]!.arguments, ['focus', tick]);
    assert.deepEqual(add.mock.calls[2 * i]!.arguments, ['visibilitychange', tick]);
    const typing = add.mock.calls[2 * i + 1]!.arguments;
    assert.deepEqual(typing, ['input', typing[1], true]);
    doc.dispatchEvent(new Event('input'));
    assert.equal(tick.mock.callCount(), 0);
    stops[i]!();
    assert.deepEqual(order.splice(0), ['stop', 'off', 'unlisten', 'remove', 'remove']);
    assert.deepEqual(stop.mock.calls.at(-1)!.arguments, [timer.result]);
    assert.equal(intervals.has(timer.result!), false);
    assert.equal(off.mock.calls.at(-1)!.arguments[0], on.mock.calls[i]!.result);
    assert.deepEqual(unlisten.mock.calls.at(-1)!.arguments, ['focus', tick]);
    assert.deepEqual(remove.mock.calls.slice(-2).map(c => c.arguments), [['visibilitychange', tick], typing]);
    t.mock.timers.tick(4999);
    assert.ok(quiet());
    t.mock.timers.tick(1);
    assert.equal(quiet(), false);
  }
});

test('only the brief watcher wakes on connectivity changes and removes both listeners', async t => {
  const { host, win } = await setup(t);
  const clock = host.automatic!;
  const brief = t.mock.fn(), other = t.mock.fn();
  const stop = clock.watch(brief, true), stopOther = clock.watch(other);
  Object.assign(win.navigator, { onLine: false });
  win.dispatchEvent(new Event('offline'));
  assert.equal(clock.online?.(), false);
  assert.equal(clock.reconnectedAt?.(), undefined);
  t.mock.method(Date, 'now', () => 1234);
  Object.assign(win.navigator, { onLine: true });
  win.dispatchEvent(new Event('online'));
  assert.equal(clock.online?.(), true);
  assert.equal(clock.reconnectedAt?.(), 1234);
  stop();
  win.dispatchEvent(new Event('offline'));
  win.dispatchEvent(new Event('online'));
  assert.deepEqual([brief.mock.callCount(), other.mock.callCount()], [2, 0]);
  stopOther();
});

test('preparation and approval use separate live vault locks, wait their turn and propagate errors', async t => {
  const { app, host, win, mock } = await setup(t);
  const { preparing, exclusive } = host.pile!;
  const first = host.vaultId();
  const locks = win.navigator.locks = mock.testWebLocks();
  const request = t.mock.method(locks, 'request');
  const release = Promise.withResolvers<string>();
  const hold = () => release.promise;
  const work = t.mock.fn(async () => 'next');
  const fail = async () => { throw Error('failed'); };
  const one = preparing(hold);
  const two = preparing(work);
  const failed = assert.rejects(exclusive(fail), /failed/);
  // Detect a shared lock before waiting on the blocked approval.
  assert.deepEqual(request.mock.calls.slice(0, 3).map(c => c.arguments), [
    ['tangrow:prepare:' + first, hold], ['tangrow:prepare:' + first, work], ['tangrow:pile:' + first, fail]
  ]);
  await failed;
  assert.equal(work.mock.callCount(), 0);
  release.resolve('first');
  assert.deepEqual(await Promise.all([one, two]), ['first', 'next']);
  app.appId = 'second';
  const second = host.vaultId();
  assert.notEqual(second, first);
  assert.equal(await exclusive(work), 'next');
  await assert.rejects(preparing(fail), /failed/);
  assert.deepEqual(request.mock.calls.slice(3).map(c => c.arguments), [
    ['tangrow:pile:' + second, work], ['tangrow:prepare:' + second, fail]
  ]);
});

test('pile reads current destinations, exclusions, reserved names and links', async t => {
  const { plugin, host, app, cache } = await setup(t);
  const pile = host.pile!;
  const settings = { cardFolder: 'New cards', inboxFolder: 'New inbox', taskOverviewPath: 'List.md' };
  plugin.settings = { ...plugin.settings, ...settings, projectFolder: 'Plans', language: 'zh-CN', aiExcludedFolders: ['Off'] };
  assert.deepEqual(pile.settings(), settings);
  assert.equal(pile.language(), 'zh-CN');
  assert.deepEqual(pile.exclusions().aiExcludedFolders, ['Off']);
  assert.deepEqual(pile.avoidNames('Plans/Alpha'), ['alpha', 'readme', 'index', 'overview']);
  assert.deepEqual(pile.avoidNames('Other/Alpha'), []);
  assert.equal(pile.exists('Plans/A.md'), false);
  assert.equal(pile.resolveLink('A', 'From.md'), null);
  const file = app.vault.seedFile('Plans/A.md', 'text');
  assert.equal(pile.exists(file.path), true);
  assert.deepEqual(pile.destinations(), [{ kind: 'project', title: 'A', folder: settings.inboxFolder, notePath: file.path }]);
  const resolve = t.mock.method(cache, 'getFirstLinkpathDest', () => file);
  assert.equal(pile.resolveLink('A', 'From.md'), file.path);
  assert.deepEqual(resolve.mock.calls[0]!.arguments, ['A', 'From.md']);
  const current = t.mock.fn(() => null);
  await assert.rejects(pile.prepare({ task: 'distill-cards', source: file.path, cardFolder: settings.cardFolder }, {
    current, locale: 'en', open: async () => null, verify: async () => {}, verifyNow() {}, request: async () => {},
    id: () => 'id', exists: pile.exists, resolveLink: pile.resolveLink
  }, new AbortController().signal), /No background organizing grant/);
  assert.equal(current.mock.callCount(), 1);
});

test('pile history keeps the original engine while busy, waiting and apply read the live engine', async t => {
  const { plugin, host } = await setup(t);
  const pile = host.pile!;
  const original = plugin.engine;
  const history = t.mock.method(original, 'changeSet');
  const proposal = { taskId: 'para-file', taskVersion: 1, createdAt: '2026-12-29T00:00:00Z', changes: [], revisions: {}, dropped: [] };
  const rows: StoredProposal[] = ['manual', 'expired', 'current'].map(id => ({
    proposal: { ...proposal, id, source: id === 'manual' ? undefined : 'bot' }, usage: null, sources: []
  }));
  const expired = t.mock.fn((entry: StoredProposal) => entry === rows[1]);
  const applyPile = t.mock.fn(async () => { throw Error('apply'); });
  const engine = { generating: false, backgroundBusy: true, proposals: () => rows, expired, applyPile };
  Object.assign(plugin, { engine });
  try {
    assert.equal(pile.checkpoint('a'), undefined);
    assert.equal(pile.canUndo('b'), false);
    assert.throws(() => pile.undo('c'), /No local credential/);
    assert.deepEqual(history.mock.calls.map(c => c.arguments), [['a'], ['b'], ['c']]);
    const proposals = t.mock.method(engine, 'proposals');
    assert.equal(pile.busy!(), true);
    engine.backgroundBusy = false;
    assert.equal(pile.busy!(), false);
    assert.deepEqual(pile.waiting!(), [{ id: 'current', count: 1, created: Date.UTC(2026, 11, 29) }]);
    assert.equal(proposals.mock.callCount(), 1);
    assert.deepEqual(expired.mock.calls.map(c => c.arguments), [[rows[1]], [rows[2]]]);
    const input = {
      prepared: { proposal: rows[2]!.proposal, readPaths: [], plan: { ...proposal, sources: [], targets: [], createFolders: [], allowedChanges: [] } },
      selected: [], edits: [], checkpoint: 'abc', valid: () => true
    };
    const result = pile.apply(input);
    assert.equal(result, applyPile.mock.calls[0]?.result);
    await assert.rejects(result, /apply/);
    assert.deepEqual(applyPile.mock.calls.map(c => c.arguments), [[input]]);
  } finally { Object.assign(plugin, { engine: original }); }
});
