import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBObjectStore } from 'fake-indexeddb';
import type { ChatSession } from '../src/chat-sessions';
import type { GenerateRequest } from '../src/engine/providers/types';
import { flomoFingerprint } from '../src/flomo';
import { launch, setup } from './bot-host-fixture';

function question(signal = new AbortController().signal): GenerateRequest {
  return { system: 'lookup', messages: [{ role: 'user', content: 'text' }], schema: { type: 'object' }, maxTokens: 27, signal };
}

test('chat dispatch names only new parents and reads persistence after touch and change', async t => {
  const { plugin, host } = await setup(t, (plugin, host) => {
    assert.equal(plugin.chatSessions.searchQuestions(), undefined);
    assert.equal(host.chats!.dispatched('absent', 'question'), undefined);
  });
  const { chats } = host;
  const sessions = plugin.chatSessions;
  await sessions.load();
  const parent = sessions.create();
  const calls: unknown[] = [];
  const get = t.mock.method(sessions, 'get');
  t.mock.method(sessions, 'nameFirstQuestion', (session: ChatSession, title: string) => {
    calls.push(['name', session, title, session.pendingParent, session.stored]);
  });
  t.mock.method(sessions, 'touch', (session: ChatSession) => { calls.push(['touch', session, session.stored]); });
  t.mock.method(sessions, 'changed', (session: ChatSession) => { calls.push(['changed', session]); });
  assert.equal(chats!.has('lost'), false);
  assert.equal(chats!.has(parent.id), true);
  assert.equal(chats!.dispatched('lost', 'lost'), undefined);
  assert.equal(chats!.answered('lost'), undefined);
  assert.equal(chats!.answered(parent.id), undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(chats!.dispatched(parent.id, 'question'), { needsRetry: true });
  const update = [['touch', parent, true], ['changed', parent]];
  assert.deepEqual(calls.splice(0), [['name', parent, 'question', true, false], ...update]);
  parent.persisted = true;
  parent.pendingParent = false;
  assert.deepEqual(chats!.dispatched(parent.id, 'again'), { needsRetry: false });
  assert.equal(parent.pendingParent, false);
  chats!.answered(parent.id);
  assert.deepEqual(calls.splice(0), [...update, ...update]);
  assert.deepEqual(get.mock.calls.map(c => c.arguments[0]), ['lost', parent.id, 'lost', 'lost', ...Array(4).fill(parent.id)]);
  parent.persisted = false;
  t.mock.method(sessions, 'changed', () => { parent.persisted = true; });
  assert.deepEqual(chats!.dispatched(parent.id, 'retry'), { needsRetry: false });
  assert.equal(parent.pendingParent, true);
});

test('without a controller the chat bridge returns synchronously and deletes only the ordinary parent', async t => {
  t.mock.method(console, 'error', () => {});
  const { plugin, calls } = await launch(t, undefined, true);
  assert.deepEqual(calls.bots, [null]);
  const sessions = plugin.chatSessions;
  await sessions.load();
  assert.equal(sessions.searchQuestions(), undefined);
  const parent = sessions.create();
  parent.stored = parent.pendingParent = true;
  sessions.changed(parent);
  await sessions.flush();
  assert.ok(parent.persisted && parent.pendingParent);
  const remove = t.mock.method(IDBObjectStore.prototype, 'delete');
  await sessions.remove(parent);
  assert.deepEqual(remove.mock.calls.map(c => c.arguments), [[parent.id]]);
});

test('the live controller coordinates a saved parent deletion and stops receiving searches on unload', async t => {
  const { plugin, bot, host, unload } = await setup(t);
  const sessions = plugin.chatSessions;
  await sessions.load();
  const saved = t.mock.method(bot.questions, 'parentSaved', async () => {});
  const prepared = t.mock.method(bot.questions, 'prepareDelete', async (_id: string, protect: () => Promise<void>) => protect());
  const forget = t.mock.method(bot.questions, 'forget', async () => {});
  const search = t.mock.method(bot.questions, 'searchQuestions', async () => new Map());
  const parent = sessions.create();
  host.chats!.dispatched(parent.id, 'first');
  await sessions.flush();
  assert.ok(parent.persisted);
  assert.equal(parent.pendingParent, false);
  assert.deepEqual(saved.mock.calls.map(c => c.arguments), [[parent.id]]);
  assert.equal(sessions.searchQuestions(), search.mock.calls[0]?.result);
  assert.deepEqual(search.mock.calls[0]?.arguments, [[parent.id]]);
  await sessions.remove(parent);
  assert.deepEqual(prepared.mock.calls.map(c => c.arguments[0]), [parent.id]);
  assert.deepEqual(forget.mock.calls.map(c => c.arguments), [[parent.id, true]]);
  unload();
  assert.equal(sessions.searchQuestions(), undefined);
});

test('brief counts filter only pending captures and unconnected cards and use the current journal and local day', async t => {
  const { plugin, host, app } = await setup(t);
  const journal = { journalFolder: 'Daily', journalFormat: 'YYYY/MM-DD' };
  plugin.settings = { ...plugin.settings, ...journal };
  assert.equal(host.yesterdayJournal!('2024-03-01'), 'Daily/2024/02-29.md');
  assert.equal(host.yesterdayJournal!('2026-01-01'), 'Daily/2025/12-31.md');
  app.vault.seedFile(plugin.settings.resourcesFolder + '/Source.md', 'Source material');
  const allowed = new Map([['new', 0], ['busy', 1], ['done', 2], ['card', 3]]);
  assert.equal(host.briefCounts!(allowed).materials, undefined);
  assert.equal(await plugin.wikiPendingCount(), 1);
  const events: string[] = [];
  const snapshot = plugin.snapshot();
  const captures = ['new', 'busy', 'done', 'hidden'].map(path => ({
    path, name: path, created: 1, modified: 2, folder: '', processing: path === 'busy', processed: path === 'done'
  }));
  t.mock.method(plugin, 'snapshot', () => { events.push('captures'); return { ...snapshot, captures }; });
  t.mock.method(plugin.engine, 'pendingCount', () => { events.push('proposals'); return 7; });
  const cards = t.mock.method(plugin.knowledge.ready(), 'unconnected', () => { events.push('cards'); return ['card', 'other']; });
  const ready = t.mock.method(plugin.knowledge, 'ready');
  assert.deepEqual(host.briefCounts!(allowed), { captures: 1, proposals: 7, cards: 1, materials: 1 });
  assert.deepEqual(events, ['captures', 'proposals', 'cards']);
  assert.equal(ready.mock.callCount(), 1);
  assert.deepEqual(cards.mock.calls[0]?.arguments, [{ kind: 'card' }]);
  allowed.clear();
  assert.deepEqual(host.briefCounts!(allowed), { captures: 0, proposals: 7, cards: 0, materials: 1 });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 23, 59, 59) });
  assert.equal(host.today(), '2026-12-31');
  t.mock.timers.tick(1000);
  assert.equal(host.today(), '2027-01-01');
});

test('connections keep ready strong models, custom origin and route fingerprints, skipping individual failures', async t => {
  const { plugin, host } = await setup(t);
  const entry = plugin.connectionList().find(c => c.id === 'anthropic')!;
  assert.deepEqual(host.connections(), [{
    id: entry.id, label: 'Anthropic (Claude) · ' + plugin.settings.aiModel, model: plugin.settings.aiModel,
    recipient: flomoFingerprint('https://api.anthropic.com'), isDefault: true
  }]);
  const base = 'https://example.invalid:8443/v1';
  plugin.settings = { ...plugin.settings, aiCustomBaseUrl: base, aiProviderKeys: { custom: 'sample' },
    aiProviderModels: { custom: 'strong-model' }, aiFastModels: { custom: 'quick' },
    aiAgentModels: { workbuddy: { strong: 'work' }, codex: { strong: 'code' } } };
  const list = t.mock.method(plugin, 'connectionList', () => [
    { ...entry, state: undefined }, { ...entry, id: 'invalid' }, { ...entry, id: 'custom', isDefault: undefined },
    { ...entry, id: 'workbuddy' }, { ...entry, id: 'codex', isDefault: false }
  ]);
  const route = t.mock.method(plugin, 'workBuddyRoute', () => 'cli');
  const baseUrl = t.mock.method(plugin, 'aiProviderBaseUrl');
  const model = t.mock.method(plugin, 'aiProviderModel');
  const agent = t.mock.method(plugin, 'aiAgentModel');
  const access = t.mock.method(plugin.access, 'canUse', () => false);
  assert.deepEqual(host.connections(), []);
  access.mock.restore();
  plugin.settings.aiEnabled = false;
  assert.deepEqual(host.connections(), []);
  assert.equal(list.mock.callCount(), 0);
  plugin.settings.aiEnabled = true;
  const expected = [
    { id: 'custom', label: 'Custom (OpenAI compatible) · strong-model · https://example.invalid:8443',
      model: 'strong-model', recipient: flomoFingerprint(base), isDefault: false },
    { id: 'workbuddy', label: 'WorkBuddy CLI · work', model: 'work', recipient: flomoFingerprint('cli'), isDefault: true },
    { id: 'codex', label: 'Codex · code', model: 'code', recipient: flomoFingerprint('codex'), isDefault: false }
  ];
  assert.deepEqual(host.connections(), expected);
  assert.equal(list.mock.callCount(), 1);
  assert.equal(route.mock.callCount(), 1);
  assert.deepEqual(baseUrl.mock.calls.map(c => c.arguments), [['custom']]);
  assert.deepEqual(model.mock.calls.map(c => c.arguments), [['custom', 'strong']]);
  assert.deepEqual(agent.mock.calls.map(c => c.arguments), [['workbuddy', 'strong'], ['codex', 'strong']]);
  plugin.settings.aiCustomBaseUrl = 'invalid';
  assert.deepEqual(host.connections(), expected.slice(1));
  list.mock.mockImplementationOnce(() => { throw Error('list'); });
  assert.throws(() => host.connections(), /list/);
});

test('the waiting timer removes its exact abort listener, cancels promptly and keeps the original connection ID', async t => {
  const { plugin, host } = await setup(t);
  const connection = host.connections().find(c => c.id === 'anthropic')!;
  const busy = t.mock.getter(plugin.engine, 'generating', () => true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const set = t.mock.method(globalThis, 'setTimeout');
  const clear = t.mock.method(globalThis, 'clearTimeout');
  const dispatch = t.mock.fn(async () => {});
  const send = (signal: AbortSignal) => host.request!(connection, question(signal), dispatch);
  const before = send(AbortSignal.abort(Error('early')));
  assert.equal(set.mock.callCount(), 0);
  await assert.rejects(before, /early/);
  const cancel = new AbortController();
  const cancelled = send(cancel.signal);
  cancel.abort(Error('stop'));
  await assert.rejects(cancelled, /stop/);
  assert.deepEqual(clear.mock.calls.map(c => c.arguments), [[set.mock.calls[0]?.result]]);
  const { signal } = new AbortController();
  const add = t.mock.method(signal, 'addEventListener');
  const remove = t.mock.method(signal, 'removeEventListener');
  const pending = send(signal);
  assert.equal(set.mock.calls[1]!.arguments[1], 200);
  assert.equal(dispatch.mock.callCount(), 0);
  const stop = add.mock.calls[0]!.arguments[1];
  assert.deepEqual(add.mock.calls[0]!.arguments, ['abort', stop, { once: true }]);
  busy.mock.mockImplementation(() => false);
  connection.id = 'unknown';
  plugin.settings = { ...plugin.settings, aiModel: 'changed' };
  plugin.providerFactory = config => {
    assert.equal(config.model, 'changed');
    return { id: 'anthropic', generate: async () => ({ json: 1, usage: { input: 2, output: 3 } }) };
  };
  t.mock.timers.tick(200);
  assert.deepEqual(remove.mock.calls.map(c => c.arguments), [['abort', stop]]);
  assert.equal((await pending).json, 1);
  assert.equal(dispatch.mock.callCount(), 1);
});

test('each generation dispatches first and preserves both prompts and optional usage callbacks', async t => {
  const { host, plugin } = await setup(t);
  const connection = { ...host.connections()[0]!, id: 'codex' };
  const request = question();
  const usage = { input: 10, output: 1 };
  const generate = t.mock.fn(async (input: GenerateRequest) => {
    assert.deepEqual({ ...input, onUsage: undefined }, { ...request, system: 'engine', onUsage: undefined });
    input.onUsage!(usage);
    return { json: 'ok', usage };
  });
  plugin.providerFactory = config => {
    assert.deepEqual(config, { agent: 'codex', model: 'live' });
    return { id: 'codex', generate };
  };
  plugin.settings.aiAgentModels.codex = { strong: 'live', fast: 'other' };
  const events: string[] = [];
  const chat: typeof plugin.engine.chat = async (prompt, provider, signal, context, kind, background) => {
    assert.deepEqual(prompt, request);
    assert.equal(signal, request.signal);
    assert.equal(provider.id, 'codex');
    assert.deepEqual(context, { provider: 'codex', tier: 'strong' });
    assert.equal(kind, 'bot');
    assert.equal(background, false);
    events.push('chat');
    await provider.generate({ ...prompt, system: 'engine', signal });
    return provider.generate({ ...prompt, system: 'engine', signal });
  };
  t.mock.method(plugin.engine, 'chat', chat);
  const result = await host.request!(connection, request, async () => {
    events.push('dispatch ' + generate.mock.callCount());
    await Promise.resolve();
    events.push('charged ' + generate.mock.callCount());
  });
  assert.deepEqual(result, { json: 'ok', usage });
  assert.deepEqual(events, ['chat', 'dispatch 0', 'charged 0', 'dispatch 1', 'charged 1']);
  assert.equal(generate.mock.callCount(), 2);
});

test('a separate signal still permits generation after AI is switched off during dispatch', async t => {
  const { host, plugin } = await setup(t);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const generate = t.mock.fn(async () => ({ json: true, usage: { input: 1, output: 1 } }));
  plugin.providerFactory = () => ({ id: 'anthropic', generate });
  const pending = host.request!(host.connections()[0]!, question(), async () => { ready.resolve(); await resume.promise; });
  await ready.promise;
  plugin.settings.aiEnabled = false;
  resume.resolve();
  assert.equal((await pending).json, true);
  assert.equal(generate.mock.callCount(), 1);
});

test('configuration, provider identity and generation are read at their original call sites', async t => {
  const { host, plugin } = await setup(t);
  const connection = host.connections().find(c => c.id === 'anthropic')!;
  const events: string[] = [];
  const request = { ...question(), get system() { events.push('prompt'); return 'question'; } };
  const model = plugin.aiProviderModel.bind(plugin);
  t.mock.method(plugin, 'aiProviderModel', (...args: Parameters<typeof model>) => {
    events.push('model');
    return model(...args);
  });
  const real = {
    get id() { events.push('id'); return 'anthropic' as const; },
    get generate() {
      events.push('generate');
      return async function (this: unknown, input: GenerateRequest) {
        assert.equal(this, real);
        assert.equal(input.system, 'engine');
        return { json: 'ok', usage: { input: 1, output: 1 } };
      };
    }
  };
  Object.defineProperty(plugin, 'providerFactory', { get() {
    events.push('factory');
    return (config: Parameters<typeof plugin.providerFactory>[0]) => {
      assert.equal('effort' in config, false);
      return real;
    };
  } });
  const chat: typeof plugin.engine.chat = async (prompt, provider, signal) => {
    events.push('chat');
    return provider.generate({ ...prompt, signal, get system() { events.push('input'); return 'engine'; } });
  };
  t.mock.method(plugin.engine, 'chat', chat);
  await host.request!(connection, request, async () => { events.push('dispatch'); });
  assert.deepEqual(events, ['model', 'factory', 'prompt', 'id', 'chat', 'dispatch', 'generate', 'input']);
});

test('background work yields immediately and a stopped foreground wait never reschedules after unload', async t => {
  const { host, plugin, unload } = await setup(t);
  const current = host.connections()[0]!;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = t.mock.method(globalThis, 'setTimeout');
  const generating = t.mock.getter(plugin.engine, 'generating', () => true);
  const send = (background: boolean) => host.request!(current, question(), async () => {}, background);
  const background = send(true);
  assert.equal(schedule.mock.callCount(), 0);
  await assert.rejects(background, /AI busy/);
  assert.equal(generating.mock.callCount(), 1);
  const pending = send(false);
  assert.equal(schedule.mock.callCount(), 1);
  unload();
  const access = t.mock.method(plugin.access, 'canUse', () => true);
  generating.mock.resetCalls();
  t.mock.timers.tick(200);
  await Promise.resolve();
  assert.equal(schedule.mock.callCount(), 1);
  assert.equal(generating.mock.callCount(), 0);
  assert.equal(access.mock.callCount(), 0);
  await assert.rejects(pending, /Connection unavailable/);
});
