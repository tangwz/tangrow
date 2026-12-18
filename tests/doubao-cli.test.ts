import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, posix, win32 } from 'node:path';
import test from 'node:test';
import manifest from '../manifest.json';
import { DoubaoCliProvider, detectAgent, type AgentHost, type AgentRun, type AgentRunResult } from '../src/engine/providers/agents';
import { findDoubaoCli } from '../src/engine/providers/doubao-cli';
import { localAgentKit } from '../src/engine/providers/local-agents';
import { nodeAgentHost } from '../src/engine/providers/node-agent-host';
import { ProviderError, type GenerateRequest, type ProviderUsage } from '../src/engine/providers/types';

const id = 'doubao-cli';
const cli = '/usr/local/bin/doubao';
const version = { code: 0, stdout: 'doubao 2.40.2\n', stderr: '' };
const success = { code: 0, stdout: '', stderr: '' };
const signedOut = { code: 4, stdout: '', stderr: 'login_required: private diagnostic' };
const session = { sessionId: 'one', modes: { currentModeId: 'default' }, configOptions: [{ id: '_permissions', currentValue: 'ask_always' }] };
const request = (overrides: Partial<GenerateRequest> = {}): GenerateRequest => ({
  system: 'Extract a title.', messages: [{ role: 'user', content: 'Private @draft.md' }],
  schema: { type: 'object', properties: { title: { type: 'string' } } }, maxTokens: 200,
  signal: new AbortController().signal, ...overrides
});

test('Doubao CLI detects the official native installation on each platform and strips unrelated environment overrides', () => {
  for (const [platform, home, data, binary] of [
    ['darwin', '/home/alex', '/home/alex/Library/Application Support', 'doubao'],
    ['linux', '/home/alex', '/home/alex/.local/share', 'doubao'],
    ['win32', 'C:\\Users\\Alex', 'C:\\Users\\Alex\\AppData\\Local', 'doubao.exe']
  ] as const) {
    const path = platform === 'win32' ? win32 : posix;
    const runtime = path.join(data, 'doubao_cli', 'app', 'current', binary);
    const bin = path.join(home, 'bin');
    const env = { NODE_OPTIONS: 'unrelated', OPENAI_API_KEY: 'unrelated', DOUBAO_CLI_UPDATE_JOB: 'unrelated', LANG: 'en' };
    const files = new Set([runtime, path.join(bin, binary)]);
    const isFile = (file: string, executable?: boolean) => !!executable && files.has(file);
    const desktop = { platform, path, home, env, isFile };
    const installed = findDoubaoCli(desktop, ['.', bin]);
    assert.equal(installed?.command, runtime);
    assert.deepEqual(installed.env, { HOME: home, LANG: 'en', PATH: bin, DOUBAO_CLI_NO_UPDATE_CHECK: '1' });
    files.delete(runtime);
    assert.equal(findDoubaoCli(desktop, [bin])?.command, path.join(bin, binary));
    files.clear();
    files.add(path.join(bin, 'doubao.cmd'));
    files.add(path.join(bin, 'DoubaoWork.exe'));
    files.add('/Applications/DoubaoWork.app/Contents/MacOS/DoubaoWork');
    assert.equal(findDoubaoCli(desktop, [bin]), null);
  }
});

test('Doubao CLI respects XDG and rejects relative and remote Windows paths', () => {
  const linux = { platform: 'linux' as const, path: posix, env: { XDG_DATA_HOME: '/state' }, home: '/home/alex', isFile: () => true };
  const launch = findDoubaoCli(linux, []);
  assert.equal(launch?.command, '/state/doubao_cli/app/current/doubao');
  assert.equal(launch.env?.XDG_DATA_HOME, '/state');
  for (const bad of ['relative', '\\relative', '\\\\server\\share', 'C:relative']) {
    assert.equal(findDoubaoCli({ ...linux, platform: 'win32', path: win32, env: { LOCALAPPDATA: bad } }, [bad]), null);
  }
});

function fixture(acp: (run: AgentRun) => AgentRunResult = () => assert.fail('Unexpected prompt')) {
  const runs: AgentRun[] = [];
  const state = { installed: true, version, status: success, disposed: 0 };
  const host: AgentHost = {
    async locate(agent) { assert.equal(agent, id); return state.installed ? { command: cli } : null; },
    async workspace() {
      return { path: '/tmp/isolated', write: async () => assert.fail('No note files'), dispose: async () => { state.disposed++; } };
    },
    async run(run) {
      runs.push(run);
      assert.equal(run.command, cli);
      assert.equal(run.cwd, '/tmp/isolated');
      if (run.args[0] === '--version') return state.version;
      if (run.args[0] === 'auth') return state.status;
      return acp(run);
    }
  };
  return { state, host, runs, generate: (model = '', req = request()) => new DoubaoCliProvider({ host, model }).generate(req) };
}

test('checking Doubao CLI uses version and sign-in only, and never assumes a desktop login', async () => {
  const { host, runs, state, generate } = fixture();
  state.installed = false;
  assert.deepEqual(await detectAgent(id, host), { state: 'missing' });
  await assert.rejects(generate(), { code: 'agent-missing' });
  state.installed = true;
  state.version = { ...version, stdout: 'unrelated 4.1.2' };
  assert.deepEqual(await detectAgent(id, host), { state: 'missing' });
  state.version = { ...version, stdout: 'doubao 2.30.0' };
  assert.equal((await detectAgent(id, host)).state, 'outdated');
  await assert.rejects(generate(), { code: 'agent-missing' });
  assert.deepEqual(runs.map(({ args }) => args), [['--version'], ['--version'], ['--version']]);
  state.version = version;
  state.status = signedOut;
  assert.equal((await detectAgent(id, host)).state, 'signed-out');
  await assert.rejects(generate(), (error: ProviderError) => {
    assert.equal(error.code, 'auth');
    assert.match(error.message, /doubao login/);
    assert.doesNotMatch(error.message, /private/);
    assert.ok(localAgentKit.translations[error.message]);
    return true;
  });
  state.status = { ...success, code: 1, stderr: 'temporary failure' };
  assert.deepEqual(await detectAgent(id, host), { state: 'unavailable', version: '2.40.2' });
  await assert.rejects(generate(), { code: 'network' });
  state.status = success;
  assert.deepEqual(await detectAgent(id, host), { state: 'ready', version: '2.40.2', outdated: false, method: '' });
  assert.ok(runs.every((run) => !run.input && !run.onLine));
  assert.deepEqual(runs.slice(-2).map(({ args }) => args), [['--version'], ['auth', 'status']]);
  assert.equal(state.disposed, 8);
});

const frame = (body: object) => JSON.stringify({ jsonrpc: '2.0', ...body });
const result = (id: number, result: object) => frame({ id, result });
const update = (update: object, sessionId = session.sessionId) => frame({ method: 'session/update', params: { sessionId, update } });
const text = (value: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });

function handshake(run: AgentRun) {
  assert.ok(run.onLine);
  assert.deepEqual(run.args, ['acp', 'serve', '--permission-mode', 'default']);
  assert.deepEqual(JSON.parse(run.input), {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Tangrow', version: manifest.version } }
  });
  const next = run.onLine(result(1, { protocolVersion: 1 }));
  assert.ok(next);
  assert.deepEqual(JSON.parse(next), { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: run.cwd, mcpServers: [] } });
  return run.onLine;
}

test('only one verified ACP turn receives the approved JSON over stdin, with no tools, files or prior history', async () => {
  const progress: number[] = [];
  const usage: ProviderUsage[] = [];
  const { generate, state } = fixture((run) => {
    const send = handshake(run);
    const choose = send(result(2, session));
    assert.ok(choose);
    assert.deepEqual(JSON.parse(choose), {
      jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: 'one', configId: 'model', value: 'fast' }
    });
    const configOptions = [...session.configOptions, { id: 'model', currentValue: 'fast' }];
    send(update({ sessionUpdate: 'config_option_update', configOptions }));
    const prompt = send(result(3, { configOptions }));
    assert.ok(prompt);
    assert.doesNotMatch(prompt, /@/u);
    const call = JSON.parse(prompt);
    assert.equal(call.method, 'session/prompt');
    assert.equal(call.params.sessionId, 'one');
    assert.match(call.params.prompt[0].text, /within 200 tokens/u);
    const data = JSON.parse(call.params.prompt[0].text.split('\n\n').at(-1));
    assert.deepEqual(data, { instructions: request().system, input: 'Private @draft.md', schema: request().schema });
    send(update({ sessionUpdate: 'plan', entries: [{ content: 'Read the supplied text', priority: 'high', status: 'in_progress' }] }));
    send(update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Private @draft.md' } }));
    send(update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '{"title":"wrong"}' } }));
    send(text('{"title":'));
    send(text('"Note"}'));
    assert.equal(send(result(4, { stopReason: 'end_turn' })), null);
    assert.equal(run.cancel?.(), undefined);
    return success;
  });
  const answer = await generate('fast', request({ onProgress: (n) => progress.push(n), onUsage: (value) => usage.push(value) }));
  assert.deepEqual(answer.json, { title: 'Note' });
  assert.deepEqual(progress, [9, 16]);
  assert.deepEqual(usage, [{ input: 0, output: 0, inputReported: false, outputReported: false }]);
  assert.equal(state.disposed, 1);
});

test('an unverified mode, mismatched model or protocol cannot receive note text', async () => {
  for (const bad of [{}, { currentModeId: 'auto' }, { currentModeId: 'bypass_permissions' }]) {
    const { generate, state } = fixture((run) => {
      handshake(run)(result(2, { ...session, modes: bad }));
      assert.fail('Unsafe handshake');
    });
    await assert.rejects(generate(), { code: 'invalid-output' });
    assert.equal(state.disposed, 1);
  }
  const permissions = fixture((run) => {
    handshake(run)(result(2, { ...session, configOptions: [{ id: '_permissions', currentValue: 'auto' }] }));
    assert.fail('Unsafe permission override');
  });
  await assert.rejects(permissions.generate(), { code: 'invalid-output' });
  const model = fixture((run) => {
    const send = handshake(run);
    send(result(2, session));
    send(result(3, { configOptions: [...session.configOptions, { id: 'model', currentValue: 'different' }] }));
    assert.fail('Unconfirmed model');
  });
  await assert.rejects(model.generate('expected'), { code: 'unsupported-model' });
  const protocol = fixture((run) => {
    run.onLine!(result(1, { protocolVersion: 2 }));
    assert.fail('Unknown protocol');
  });
  await assert.rejects(protocol.generate(), { code: 'invalid-output' });
});

test('ACP checks standard mode options before the prompt and on later changes', async () => {
  const unsafe = [{ id: 'route', category: 'mode', currentValue: 'bypass_permissions' }];
  for (const stage of ['new', 'model', 'update']) {
    const { generate } = fixture((run) => {
      const send = handshake(run);
      if (stage === 'new') send(result(2, { ...session, configOptions: unsafe }));
      else {
        const options = [{ id: 'route', category: 'mode', currentValue: 'default' }];
        const next = send(result(2, { sessionId: session.sessionId, configOptions: options }));
        assert.equal(JSON.parse(next!).method, stage === 'model' ? 'session/set_config_option' : 'session/prompt');
        if (stage === 'model') send(result(3, { configOptions: [...unsafe, { id: 'model', currentValue: 'fast' }] }));
        else send(update({ sessionUpdate: 'config_option_update', configOptions: unsafe }));
      }
      assert.fail('Unverified session mode');
    });
    await assert.rejects(generate(stage === 'model' ? 'fast' : ''), { code: 'invalid-output' });
  }
});

test('a new configuration cannot drop an approval policy, change a selected model or provide conflicting values', async () => {
  const model = { id: 'model', currentValue: 'fast' };
  const mode = { id: 'route', category: 'mode', currentValue: 'default' };
  const safe = [...session.configOptions, mode, model];
  for (const options of [[model], [mode, model], [...session.configOptions, model], [...safe, model]]) {
    const { generate } = fixture((run) => {
      const send = handshake(run);
      send(result(2, { ...session, configOptions: safe }));
      send(result(3, { configOptions: options }));
      assert.fail('The prompt must wait for a consistent, complete configuration');
    });
    await assert.rejects(generate('fast'), { code: 'invalid-output' });
  }
  const { generate } = fixture((run) => {
    const send = handshake(run);
    send(result(2, session));
    send(result(3, { configOptions: safe }));
    send(update({ sessionUpdate: 'config_option_update', configOptions: [...session.configOptions, mode, { ...model, currentValue: 'other' }] }));
    assert.fail('Unexpected model change');
  });
  await assert.rejects(generate('fast'), { code: 'unsupported-model' });
});

test('ACP cancels only a submitted turn and declines pending permission requests without approval', async () => {
  const { generate } = fixture((run) => {
    const send = handshake(run);
    assert.equal(run.cancel?.(), undefined);
    send(result(2, session));
    assert.throws(() => send(frame({ id: 0, method: 'session/request_permission', params: { sessionId: 'one' } })), { code: 'invalid-output' });
    const cancel = run.cancel?.();
    assert.ok(cancel);
    assert.deepEqual(cancel.input.trim().split('\n').map((line) => JSON.parse(line)), [
      { jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'cancelled' } } },
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'one' } }
    ]);
    assert.equal(run.cancel?.(), undefined);
    assert.equal(cancel.onLine(text('{"title":"late"}')), undefined);
    assert.equal(cancel.onLine(result(1, { stopReason: 'cancelled' })), undefined);
    assert.equal(cancel.onLine(result(3, { stopReason: 'end_turn' })), undefined);
    assert.equal(cancel.onLine(frame({ id: 4, method: 'session/request_permission', params: { sessionId: 'other' } })), undefined);
    assert.deepEqual(JSON.parse(cancel.onLine(frame({ id: 5, method: 'session/request_permission', params: { sessionId: 'one' } }))!), {
      jsonrpc: '2.0', id: 5, result: { outcome: { outcome: 'cancelled' } }
    });
    assert.equal(cancel.onLine(result(3, { stopReason: 'cancelled' })), null);
    return success;
  });
  await assert.rejects(generate(), { code: 'invalid-output' });
});

test('ACP rejects tool, permission, cross-session, malformed, incomplete and mismatched messages without retrying', async () => {
  for (const bad of [
    update({ sessionUpdate: 'tool_call', kind: 'read' }),
    update({ sessionUpdate: 'tool_call_update' }),
    update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }),
    update({ sessionUpdate: 'config_option_update', configOptions: [{ id: '_permissions', currentValue: 'auto' }] }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{}' } }, 'other'),
    frame({ id: 'request', method: 'session/request_permission' }),
    frame({ id: 'file', method: 'fs/read_text_file' }),
    frame({ id: 'shell', method: 'terminal/create' }),
    result(3, { stopReason: 'max_tokens' }), result(1, { stopReason: 'end_turn' }), 'malformed', null
  ]) {
    const { generate, state, runs } = fixture((run) => {
      const send = handshake(run);
      send(result(2, session));
      send(text('{"title":"not final"}'));
      if (bad) send(bad);
      return success;
    });
    await assert.rejects(generate(), (error: ProviderError) => {
      assert.equal(error.code, 'invalid-output');
      assert.ok(localAgentKit.translations[error.message]);
      assert.equal(error.retryable, false);
      return true;
    });
    assert.equal(state.disposed, 1);
    assert.equal(runs.length, 3);
  }
});

test('a completed ACP turn still discards empty replies, duplicate results and trailing partial data', async () => {
  for (const issue of ['empty', 'duplicate', 'trailing']) {
    const { generate, state } = fixture((run) => {
      const send = handshake(run);
      send(result(2, session));
      if (issue !== 'empty') send(text('{"title":"Note"}'));
      const terminal = result(3, { stopReason: 'end_turn' });
      assert.equal(send(terminal), null);
      if (issue === 'duplicate') send(terminal);
      return { ...success, stdout: issue === 'trailing' ? '{"jsonrpc":' : '' };
    });
    await assert.rejects(generate(), { code: 'invalid-output' });
    assert.equal(state.disposed, 1);
  }
});

test('Doubao CLI excludes private diagnostics and treats cancellation and timeout as terminal', async () => {
  for (const [error, code] of [
    [{ code: -32000, message: 'private' }, 'auth'],
    [{ code: -32001, message: 'Rate limit reached: private' }, 'rate-limit'],
    [{ code: -32602, message: 'Unknown model: private' }, 'unsupported-model']
  ] as const) {
    const { generate } = fixture((run) => {
      const send = handshake(run);
      send(result(2, session));
      send(frame({ id: 3, error }));
      return success;
    });
    await assert.rejects(generate(), (failure: ProviderError) => {
      assert.equal(failure.code, code);
      assert.doesNotMatch(failure.message, /private/);
      return true;
    });
  }
  const { generate, runs } = fixture(() => ({ code: null, stdout: '', stderr: '', timedOut: true }));
  await assert.rejects(generate('', request({ signal: AbortSignal.abort() })), { code: 'aborted' });
  assert.deepEqual(runs, []);
  await assert.rejects(generate(), { code: 'network' });
});

function processHost(shutdown?: AbortSignal) {
  const globals = globalThis as { require?: unknown };
  const previous = globals.require;
  globals.require = createRequire(import.meta.url);
  try {
    const host = nodeAgentHost(shutdown);
    assert.ok(host);
    return host;
  } finally { globals.require = previous; }
}

test('real child processes exchange split ACP frames and release their isolated workspaces', { timeout: 10_000 }, async () => {
  const host = processHost();
  const script = fileURLToPath(new URL('./fixtures/doubao-cli.mjs', import.meta.url));
  host.locate = async () => ({ command: process.execPath, script });
  const dirs = new Set<string>();
  const run = host.run;
  host.run = (call) => {
    dirs.add(call.cwd);
    return run({ ...call, timeoutMs: 3500 });
  };
  assert.equal((await detectAgent(id, host)).state, 'ready');
  const service = localAgentKit.provider({ agent: id, model: '' }, host);
  const actual = await service.generate(request());
  assert.deepEqual(actual.json, { title: 'Private @draft.md' });
  assert.equal(dirs.size, 2);
  for (const dir of dirs) assert.equal(existsSync(dir), false);
});

test('closing the plugin or cancelling a request stops a waiting child before any further input', { timeout: 10_000 }, async () => {
  for (const stop of ['shutdown', 'cancel', 'denied', 'timeout']) {
    const shutdown = new AbortController();
    const controller = new AbortController();
    const host = processHost(shutdown.signal);
    const dir = await host.workspace();
    try {
      let received = 0;
      const task = host.run({
        command: process.execPath, args: ['-e', 'process.stdin.resume(); console.log("ready"); setInterval(() => {}, 5000)'],
        cwd: dir.path, signal: controller.signal, input: 'start\n', timeoutMs: stop === 'timeout' ? 200 : 2000,
        onLine(line) {
          assert.equal(line, 'ready');
          received++;
          if (stop === 'shutdown') shutdown.abort();
          if (stop === 'cancel') controller.abort();
          if (stop === 'denied') throw new ProviderError('invalid-output', 'Denied');
          return undefined;
        }
      });
      if (stop === 'shutdown') await assert.rejects(task, { code: 'aborted' });
      if (stop === 'cancel') assert.equal((await task).code, null);
      if (stop === 'denied') await assert.rejects(task, { code: 'invalid-output' });
      if (stop === 'timeout') assert.equal((await task).timedOut, true);
      else assert.equal(received, 1);
    } finally { await dir.dispose(); }
  }
});

test('stop, timeout and shutdown wait for a cancellation acknowledgement before closing stdin', { timeout: 10_000 }, async () => {
  const receiver = `
    const reader = require("node:readline").createInterface({ input: process.stdin });
    let acknowledged = false;
    reader.on("close", () => { if (!acknowledged) process.exit(3); });
    reader.on("line", line => {
      if (line === "start") console.log("ready");
      else setTimeout(() => {
        require("node:fs").writeFileSync("received", line);
        acknowledged = true;
        console.log("cancelled");
      }, 40);
    });
  `;
  for (const stop of ['cancel', 'timeout', 'shutdown']) {
    const shutdown = new AbortController();
    const controller = new AbortController();
    const host = processHost(shutdown.signal);
    const dir = await host.workspace();
    try {
      const message = frame({ method: 'session/cancel', params: { sessionId: 'one' } });
      let acknowledged = false;
      const task = host.run({
        command: process.execPath, args: ['-e', receiver], cwd: dir.path, input: 'start\n',
        signal: controller.signal, timeoutMs: stop === 'timeout' ? 600 : 3000,
        onLine(line) {
          assert.equal(line, 'ready');
          if (stop === 'cancel') controller.abort();
          if (stop === 'shutdown') shutdown.abort();
          return undefined;
        },
        cancel: () => ({
          input: message + '\n',
          onLine(line) {
            acknowledged = line === 'cancelled';
            return acknowledged ? null : undefined;
          }
        })
      });
      if (stop === 'shutdown') await assert.rejects(task, { code: 'aborted' });
      else {
        const result = await task;
        assert.equal(result.code, 0);
        assert.equal(!!result.timedOut, stop === 'timeout');
      }
      assert.equal(acknowledged, true);
      assert.equal(readFileSync(join(dir.path, 'received'), 'utf8'), message);
    } finally { await dir.dispose(); }
  }
});

test('shutdown stays bounded after a launcher leaves its output pipes with a helper', { timeout: 10_000 }, async () => {
  const shutdown = new AbortController();
  const host = processHost(shutdown.signal);
  const dir = await host.workspace();
  // The launcher exits first. Its helper ignores the first signal and would keep both pipes open.
  const helper = 'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 6500)';
  const launcher = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}],
    { stdio: ["ignore", "inherit", "inherit"] }).unref()`;
  let stopped = 0;
  try {
    const task = host.run({
      command: process.execPath, args: ['-e', launcher], cwd: dir.path, input: '',
      signal: new AbortController().signal, timeoutMs: 9000,
      cancel: () => ({ input: 'stop\n', onLine: () => undefined }),
      onLine(line) {
        assert.equal(line, 'ready');
        stopped = Date.now();
        shutdown.abort();
        return undefined;
      }
    });
    await assert.rejects(task, { code: 'aborted' });
    assert.ok(stopped && Date.now() - stopped < 4500, 'The helper must not delay shutdown until it exits');
  } finally { await dir.dispose(); }
});
