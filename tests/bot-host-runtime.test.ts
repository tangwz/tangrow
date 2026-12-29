import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotHost } from '../src/bot/host';
import type { GenerateRequest } from '../src/engine/providers/types';
import { setup } from './bot-host-fixture';

function connection(host: BotHost) {
  const item = host.connections().find(entry => entry.id === 'anthropic');
  assert.ok(item);
  return item;
}

function question(signal = new AbortController().signal): GenerateRequest {
  return { system: 'test', messages: [{ role: 'user', content: 'question' }], schema: {}, maxTokens: 32, signal };
}

test('connections and requests check live access, AI settings and valid service IDs before dispatch', async t => {
  const { plugin, host, unload } = await setup(t);
  const current = connection(host);
  const factory = t.mock.method(plugin, 'providerFactory', () => assert.fail('unexpected provider'));
  const dispatch = t.mock.fn(async () => {});
  const denied = (id = current.id) =>
    assert.rejects(host.request!({ ...current, id }, question(), dispatch), /Connection unavailable/);

  const access = t.mock.method(plugin.access, 'canUse', () => false);
  assert.deepEqual(host.connections(), []);
  await denied();
  access.mock.restore();
  plugin.settings.aiEnabled = false;
  assert.deepEqual(host.connections(), []);
  await denied();
  plugin.settings.aiEnabled = true;
  assert.deepEqual(connection(host), current);
  await denied('doubao-cli');
  await denied('unknown');

  const entry = plugin.connectionList().find(c => c.id === current.id)!;
  t.mock.method(plugin, 'connectionList', () => [
    { ...entry, state: 'unknown' }, { ...entry, id: 'unknown' }, { ...entry, id: 'custom' }, entry
  ]);
  assert.deepEqual(host.connections(), [current]);
  unload();
  await denied();
  assert.equal(factory.mock.callCount(), 0);
  assert.equal(dispatch.mock.callCount(), 0);
});

test('the engine receives a separate message array, Bot usage context and both usage callbacks in order', async t => {
  const { plugin, host } = await setup(t);
  const current = connection(host);
  const usage = { input: 11, output: 3 };
  const calls: string[] = [];
  const request = question();
  request.onUsage = amount => { assert.equal(amount, usage); calls.push('request usage'); };
  plugin.providerFactory = config => {
    assert.equal(config.model, current.model);
    return { id: 'anthropic', generate: async input => {
      calls.push('generate');
      assert.equal(input.signal, request.signal);
      input.onUsage?.(usage);
      return { json: 'answer', usage };
    } };
  };
  const chat: typeof plugin.engine.chat = async (prompt, provider, signal, context, kind, background) => {
    assert.notEqual(prompt.messages, request.messages);
    assert.deepEqual(prompt.messages, request.messages);
    assert.deepEqual(context, { provider: current.id, tier: 'strong' });
    assert.equal(provider.id, 'anthropic');
    assert.equal(kind, 'bot');
    const result = await provider.generate({ ...prompt, signal, onUsage: amount => {
      assert.equal(amount, usage);
      calls.push('engine usage');
    } });
    return { json: result.json, usage: background ? null : result.usage };
  };
  const engine = t.mock.method(plugin.engine, 'chat', chat);
  const dispatch = async () => { calls.push('dispatch'); await Promise.resolve(); calls.push('charged'); };
  const expected = ['dispatch', 'charged', 'generate', 'engine usage', 'request usage'];
  assert.deepEqual(await host.request!(current, request, dispatch), { json: 'answer', usage });
  assert.deepEqual(calls, expected);
  calls.length = 0;
  assert.deepEqual(await host.request!(current, request, dispatch, true),
    { json: 'answer', usage: { input: 0, output: 0, inputReported: false, outputReported: false } });
  assert.deepEqual(calls, expected);
  assert.deepEqual(engine.mock.calls.map(call => call.arguments[5]), [false, true]);
});

test('quota rejection and cancellation before or during dispatch never enter the provider', async t => {
  const { plugin, host } = await setup(t);
  const current = connection(host);
  const generate = t.mock.fn(async () => assert.fail('unexpected generation'));
  plugin.providerFactory = () => ({ id: 'anthropic', generate });
  const dispatch = t.mock.fn(async () => { throw Error('quota'); });
  await assert.rejects(host.request!(current, question(), dispatch), /quota/);
  await assert.rejects(host.request!(current, question(AbortSignal.abort(Error('before'))), dispatch), /before/);
  assert.equal(dispatch.mock.callCount(), 1);
  const controller = new AbortController();
  await assert.rejects(host.request!(current, question(controller.signal), async () => {
    await Promise.resolve();
    controller.abort(Error('during'));
  }), /during/);
  assert.equal(generate.mock.callCount(), 0);
  assert.equal(plugin.engine.generating, false);
});

for (const occupied of ['chat', 'engine']) test('foreground waits and background yields during ' + occupied, async t => {
  const { plugin, host } = await setup(t);
  const current = connection(host);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const response = { json: { blocks: [{ text: 'reply' }] }, usage: { input: 5, output: 2 } };
  plugin.providerFactory = () => ({ id: 'anthropic', generate: async () => response });
  const chat: typeof plugin.engine.chat = async (prompt, provider, signal, _context, kind) => {
    if (kind === 'bot') return provider.generate({ ...prompt, signal });
    entered.resolve();
    await release.promise;
    return response;
  };
  t.mock.method(plugin.engine, 'chat', chat);
  let generating = occupied === 'engine';
  t.mock.getter(plugin.engine, 'generating', () => generating);
  const answer = occupied === 'chat' && plugin.askChat({
    question: 'Hello', approval: null, earlierPaths: [], history: [], sources: [], firstTurn: true,
    signal: new AbortController().signal
  });
  if (answer) await Promise.race([entered.promise, answer]);
  assert.equal(host.pile!.busy!(), true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dispatch = t.mock.fn(async () => {});
  const send = (background = false, signal?: AbortSignal) => host.request!(current, question(signal), dispatch, background);
  await assert.rejects(send(true), /AI busy/);
  const controller = new AbortController();
  const stopped = send(false, controller.signal);
  controller.abort(Error('stopped'));
  await assert.rejects(stopped, /stopped/);
  const lookup = send();
  t.mock.timers.tick(200);
  await Promise.resolve();
  assert.equal(dispatch.mock.callCount(), 0);
  release.resolve();
  if (answer) assert.equal((await answer).state, 'answered');
  generating = false;
  assert.equal(host.pile!.busy!(), false);
  t.mock.timers.tick(199);
  await Promise.resolve();
  assert.equal(dispatch.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await lookup, response);
  assert.equal(dispatch.mock.callCount(), 1);
});

test('a waiting request rechecks access and ends on unload even with the engine still busy', async t => {
  const { plugin, host, unload } = await setup(t);
  const current = connection(host);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let generating = true;
  t.mock.getter(plugin.engine, 'generating', () => generating);
  const dispatch = t.mock.fn(async () => {});
  plugin.providerFactory = () => assert.fail('unexpected provider');
  const revoked = host.request!(current, question(), dispatch);
  generating = false;
  const access = t.mock.method(plugin.access, 'canUse', () => false);
  t.mock.timers.tick(200);
  await assert.rejects(revoked, /Connection unavailable/);
  access.mock.restore();
  generating = true;
  const waiting = host.request!(current, question(), dispatch);
  unload();
  t.mock.timers.tick(200);
  await assert.rejects(waiting, /Connection unavailable/);
  assert.equal(dispatch.mock.callCount(), 0);
});

test('running focus, immersive notes and immersive capture each silence automatic work', async t => {
  const { plugin, host, app, mock } = await setup(t);
  const { quiet } = host.automatic!;
  assert.equal(quiet(), false);
  await plugin.startFocus(25);
  assert.equal(quiet(), true);
  await plugin.pauseFocus();
  assert.equal(quiet(), false);
  app.workspace.setActiveView(new mock.MarkdownView());
  plugin.toggleNoteImmersion();
  assert.equal(quiet(), true);
  plugin.toggleNoteImmersion();
  assert.equal(quiet(), false);
  plugin.openImmersiveCapture();
  assert.equal(quiet(), true);
});

test('automatic work follows the latest input or editor event for exactly five seconds and releases every listener', async t => {
  const { host, app, doc, win, intervals } = await setup(t);
  const { quiet, watch } = host.automatic!;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const listen = t.mock.method(doc, 'addEventListener');
  const tick = t.mock.fn(() => {});
  const before = new Map(intervals);
  const stop = watch(tick);
  assert.ok(listen.mock.calls.some(call => call.arguments[0] === 'input' && call.arguments[2] === true));
  const added = [...intervals].filter(([id]) => !before.has(id));
  assert.deepEqual(added.map(([, timer]) => timer.ms), [15000]);
  added[0]![1].tick();
  assert.equal(tick.mock.callCount(), 1);
  const wake = (active: boolean) => {
    win.dispatchEvent(new Event('focus'));
    assert.equal(tick.mock.callCount(), active ? 2 : 4);
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(tick.mock.callCount(), active ? 3 : 4);
    app.metadataCache.trigger('resolved');
    assert.equal(tick.mock.callCount(), 4);
  };
  wake(true);
  assert.equal(quiet(), false);
  doc.dispatchEvent(new Event('input'));
  now += 4999;
  assert.equal(quiet(), true);
  app.workspace.trigger('editor-change', null, {});
  now += 4999;
  assert.equal(quiet(), true);
  now++;
  assert.equal(quiet(), false);
  doc.dispatchEvent(new Event('input'));
  assert.equal(quiet(), true);
  now += 5000;
  assert.equal(quiet(), false);
  stop();
  assert.deepEqual(intervals, before);
  wake(false);
  doc.dispatchEvent(new Event('input'));
  assert.equal(quiet(), false);
  assert.equal(tick.mock.callCount(), 4);
});

test('unloading the plugin stops a real proactive subscription and disables desktop checks', async t => {
  const { host, bot, app, workspace, mock, win, doc, intervals, unload } = await setup(t);
  const { desktop, quiet } = host.automatic!;
  assert.equal(desktop(), true);
  workspace.layoutReady = false;
  assert.equal(desktop(), false);
  workspace.layoutReady = true;
  mock.Platform.isDesktopApp = false;
  assert.equal(desktop(), false);
  mock.Platform.isDesktopApp = true;
  const tick = t.mock.method(bot.proactive, 'tick', async () => {});
  bot.proactive.start();
  const wake = () => {
    win.dispatchEvent(new Event('focus'));
    doc.dispatchEvent(new Event('visibilitychange'));
    app.metadataCache.trigger('resolved');
    for (const timer of intervals.values()) if (timer.ms === 15000) timer.tick();
  };
  wake();
  assert.equal(tick.mock.callCount(), 5);
  unload();
  assert.equal(desktop(), false);
  wake();
  doc.dispatchEvent(new Event('input'));
  assert.equal(quiet(), false);
  assert.equal(tick.mock.callCount(), 5);
  assert.ok([...intervals.values()].every(timer => timer.ms !== 15000));
});
