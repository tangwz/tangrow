import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ClaudeCodeProvider, CodexProvider, WorkBuddyProvider, detectAgent, dropAddedNulls, strictSchema, versionBelow, type AgentHost, type AgentRun, type AgentRunResult } from '../src/engine/providers/agents';
import { createProvider } from '../src/engine/providers/factory';
import { localAgentKit } from '../src/engine/providers/local-agents';
import { nodeAgentHost } from '../src/engine/providers/node-agent-host';
import { ProviderError, type GenerateRequest, type ProviderErrorCode, type ProviderUsage } from '../src/engine/providers/types';

const schema = {
  type: 'object', additionalProperties: false, required: ['title', 'tags'],
  properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, due: { type: 'string' } }
};

function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'Sort the capture.', messages: [{ role: 'user', content: 'Call Ana on Friday' }], schema, maxTokens: 500, signal: new AbortController().signal, ...overrides };
}

/** A stand-in host that records runs and answers each with the next result. */
function fakeHost(results: (AgentRunResult | Error | ((run: AgentRun) => AgentRunResult))[], located: string | null = '/usr/local/bin/agent') {
  const runs: AgentRun[] = [];
  const files = new Map<string, string>();
  let disposed = 0;
  const host: AgentHost = {
    locate: async () => located ? { command: located } : null,
    workspace: async () => ({
      path: '/tmp/tangrow-agent-test',
      write: async (name, content) => { files.set(name, content); return `/tmp/tangrow-agent-test/${name}`; },
      dispose: async () => { disposed++; }
    }),
    run: async (run) => {
      runs.push(run);
      const next = results.length > 1 ? results.shift()! : results[0]!;
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(run) : next;
    }
  };
  return { host, runs, files, disposed: () => disposed };
}

async function rejectsWith(promise: Promise<unknown>, code: ProviderErrorCode, retryable?: boolean): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ProviderError, String(error));
    assert.equal(error.code, code, error.message);
    if (code === 'network') assert.equal(error.networkSource, 'agent');
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    return true;
  });
}

const claudeReply = (extra: object) => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, usage: { input_tokens: 30, output_tokens: 9 }, ...extra }), stderr: '' });

test('Claude Code runs with tools off, outside the vault, without API key variables, and returns structured_output', async () => {
  const { host, runs, files, disposed } = fakeHost([claudeReply({ structured_output: { title: 'Call Ana', tags: [] } })]);
  const result = await new ClaudeCodeProvider({ host, model: 'haiku' }).generate(request());
  assert.deepEqual(result, { json: { title: 'Call Ana', tags: [] }, usage: { input: 30, output: 9 } });
  const run = runs[0]!;
  assert.equal(run.command, '/usr/local/bin/agent');
  assert.equal(run.cwd, '/tmp/tangrow-agent-test');
  assert.equal(run.input, 'Call Ana on Friday');
  assert.deepEqual(run.unsetEnv, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
  assert.deepEqual(run.setEnv, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  const args = [...run.args];
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after('--tools'), '');
  assert.equal(after('--disallowedTools'), 'mcp__*');
  assert.equal(after('--permission-mode'), 'dontAsk');
  assert.equal(after('--model'), 'haiku');
  assert.equal(after('--output-format'), 'json');
  assert.deepEqual(JSON.parse(after('--json-schema')!), schema);
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence') && args.includes('-p') && args.includes('--safe-mode'));
  assert.equal(files.get('system.md'), 'Sort the capture.');
  assert.equal(after('--system-prompt-file'), '/tmp/tangrow-agent-test/system.md');
  assert.deepEqual(JSON.parse(after('--settings')!), { disableAllHooks: true });
  assert.equal(disposed(), 1);
  // An empty model uses the CLI default: no --model flag.
  const plain = fakeHost([claudeReply({ structured_output: {} })]);
  await new ClaudeCodeProvider({ host: plain.host, model: '' }).generate(request());
  assert.equal(plain.runs[0]!.args.includes('--model'), false);
});

test('Claude Code failures map to the shared error codes', async () => {
  const cases: [AgentRunResult | Error, ProviderErrorCode, boolean][] = [
    [{ code: 1, stdout: JSON.stringify({ is_error: true, result: 'Not logged in · Please run /login' }), stderr: '' }, 'auth', false],
    [{ code: 1, stdout: JSON.stringify({ is_error: true, result: 'Claude usage limit reached. Your limit will reset at 5pm' }), stderr: '' }, 'rate-limit', true],
    [{ code: 1, stdout: '', stderr: 'There\'s an issue with the selected model (claude-x). It may not exist or you may not have access to it. model claude-x not found' }, 'unsupported-model', false],
    [{ code: 0, stdout: JSON.stringify({ is_error: false, result: 'done' }), stderr: '' }, 'invalid-output', false],
    [{ code: 0, stdout: 'malformed reply', stderr: '' }, 'invalid-output', false],
    [{ code: 0, stdout: 'Not logged in', stderr: '' }, 'auth', false],
    [{ code: null, stdout: '', stderr: '', timedOut: true }, 'network', true],
    [{ code: 2, stdout: 'garbage', stderr: 'segfault' }, 'network', true],
    [new Error('spawn ENOENT'), 'agent-missing', false]
  ];
  for (const [reply, code, retryable] of cases) {
    const { host, disposed } = fakeHost([reply]);
    await rejectsWith(new ClaudeCodeProvider({ host, model: '' }).generate(request()), code, retryable);
    assert.equal(disposed(), 1);
  }
  await rejectsWith(new ClaudeCodeProvider({ host: fakeHost([claudeReply({})], null).host, model: '' }).generate(request()), 'agent-missing');
});

test('Claude Code reports its USD cost even if a token count is missing', async () => {
  const structured_output = { title: 'Call Ana', tags: [] };
  const fixture = fakeHost([
    claudeReply({ structured_output, usage: { input_tokens: 0 }, total_cost_usd: 0.0125 }),
    claudeReply({ structured_output, total_cost_usd: 0 }),
    claudeReply({ structured_output, total_cost_usd: -1 }),
  ]);
  const provider = new ClaudeCodeProvider({ host: fixture.host, model: '' });
  assert.deepEqual((await provider.generate(request())).usage, { input: 0, output: 0, outputReported: false, costUsd: 0.0125 });
  assert.deepEqual((await provider.generate(request())).usage, { input: 30, output: 9, costUsd: 0 });
  assert.deepEqual((await provider.generate(request())).usage, { input: 30, output: 9 });
});

test('Claude Code usage includes cache writes and reads in total input', async () => {
  const { host } = fakeHost([claudeReply({
    structured_output: { title: 'Call Ana', tags: [] },
    usage: { input_tokens: 0, cache_creation_input_tokens: 12, cache_read_input_tokens: 2000, output_tokens: 2 }
  })]);
  assert.deepEqual((await new ClaudeCodeProvider({ host, model: '' }).generate(request())).usage, { input: 2012, output: 2 });
});

test('an abort during an agent run reports aborted rather than the killed process', async () => {
  const controller = new AbortController();
  const { host } = fakeHost([() => { controller.abort(); return { code: null, stdout: '', stderr: '' }; }]);
  await rejectsWith(new ClaudeCodeProvider({ host, model: '' }).generate(request({ signal: controller.signal })), 'aborted');
  const early = new AbortController();
  early.abort();
  const unused = fakeHost([claudeReply({})]);
  await rejectsWith(new CodexProvider({ host: unused.host, model: '' }).generate(request({ signal: early.signal })), 'aborted');
  assert.equal(unused.runs.length, 0);
});

test('a stopped local agent can still report completed usage buffered before process exit', async () => {
  const claude = new AbortController();
  const codex = new AbortController();
  const recorded: ProviderUsage[] = [];
  const onUsage = (usage: ProviderUsage) => recorded.push(usage);
  const claudeHost = fakeHost([() => {
    claude.abort();
    return { ...claudeReply({ total_cost_usd: 0.01 }), code: null };
  }]).host;
  const codexHost = fakeHost([() => {
    codex.abort();
    return { code: null, stdout: events({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } }), stderr: '' };
  }]).host;
  await rejectsWith(new ClaudeCodeProvider({ host: claudeHost, model: '' }).generate(request({ signal: claude.signal, onUsage })), 'aborted');
  await rejectsWith(new CodexProvider({ host: codexHost, model: '' }).generate(request({ signal: codex.signal, onUsage })), 'aborted');
  assert.deepEqual(recorded, [{ input: 30, output: 9, costUsd: 0.01 }, { input: 12, output: 3 }]);
});

const events = (...lines: object[]) => lines.map((line) => JSON.stringify(line)).join('\n');

const workBuddyVersion = { code: 0, stdout: '2.181.0\n', stderr: '' };
const workBuddyAnswer = { title: 'Call Ana', tags: ['phone'] };
const workBuddyResult = {
  type: 'result', subtype: 'success', is_error: false, result: '', structured_output: workBuddyAnswer,
  usage: { input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 5 }, total_cost_usd: 0, permission_denials: []
};
const workBuddyReply = (...entries: object[]): AgentRunResult => ({ code: 0, stdout: JSON.stringify(entries), stderr: '' });

test('WorkBuddy detection checks only the bundled version and never claims to know the login state', async () => {
  const { host, runs } = fakeHost([workBuddyVersion]);
  assert.deepEqual(await detectAgent('workbuddy', host), { state: 'installed', source: 'desktop', version: '2.181.0', outdated: false });
  assert.deepEqual(runs.map((run) => [run.args, run.input]), [[['--version'], '']]);
  assert.deepEqual(await detectAgent('workbuddy', fakeHost([], null).host), { state: 'missing' });
});

test('desktop agents are listed only on supported platforms', () => {
  assert.deepEqual(localAgentKit.ids(true), ['workbuddy', 'doubao-cli']);
  assert.deepEqual(localAgentKit.ids(false), ['claude-code', 'codex', 'workbuddy', 'doubao-cli']);
});

const codeBuddyVersion = { code: 0, stdout: '2.191.0\n', stderr: '' };

function standaloneHost(replies: (AgentRunResult | Error)[], source: 'cli' | 'both' = 'cli') {
  const fixture = fakeHost(replies);
  fixture.host.locate = async (id, route) => {
    assert.equal(id, 'workbuddy');
    if (route === 'desktop') return source === 'both' ? { command: '/app/WorkBuddy', workBuddy: 'desktop' } : null;
    return { command: '/usr/local/bin/codebuddy', workBuddy: source };
  };
  return fixture;
}

test('WorkBuddy checks the standalone version before any note text and never probes an interactive login', async () => {
  const { host, runs } = standaloneHost([codeBuddyVersion]);
  assert.deepEqual(await detectAgent('workbuddy', host), { state: 'installed', source: 'cli', version: '2.191.0', outdated: false });
  assert.deepEqual(runs.map((run) => [run.args, run.input]), [[['--version'], '']]);
  const config = { agent: 'workbuddy', workBuddyRoute: 'cli', model: '' } as const;
  for (const stdout of ['2.190.9', 'node 26.15.0', 'unexpected', '']) {
    const fixture = standaloneHost([{ ...codeBuddyVersion, stdout }]);
    assert.deepEqual(await detectAgent('workbuddy', fixture.host), { state: 'installed', source: 'cli', version: stdout === '2.190.9' ? stdout : '', outdated: true });
    await rejectsWith(localAgentKit.provider(config, fixture.host).generate(request()), 'agent-missing');
    assert.deepEqual(fixture.runs.map((run) => run.input), ['', '']);
    assert.equal(fixture.files.size, 0);
    assert.equal(fixture.disposed(), 2);
  }
});

test('a broken or outdated CLI cannot hide the desktop profile or receive an old connection request', async () => {
  for (const probe of [new Error('No interpreter'), { code: 127, stdout: '', stderr: 'node not found' }, { ...codeBuddyVersion, stdout: '2.190.0' }]) {
    const fixture = standaloneHost([probe, workBuddyVersion, workBuddyVersion, workBuddyReply(workBuddyResult)], 'both');
    assert.deepEqual(await detectAgent('workbuddy', fixture.host), {
      state: 'installed', source: 'desktop', version: '2.181.0', outdated: false, unavailable: 'cli'
    });
    const provider = localAgentKit.provider({ agent: 'workbuddy', model: '' }, fixture.host);
    assert.deepEqual((await provider.generate(request())).json, workBuddyAnswer);
    assert.deepEqual(fixture.runs.map((r) => r.command), ['/usr/local/bin/codebuddy', '/app/WorkBuddy', '/app/WorkBuddy', '/app/WorkBuddy']);
    assert.ok(fixture.runs.slice(0, -1).every((r) => r.input === ''));
  }
});

test('a healthy standalone CLI cannot mask an unsupported or unavailable default desktop runtime', async () => {
  for (const desktop of [workBuddyVersion, new Error('Cannot start'), { ...workBuddyVersion, stdout: '2.175.0' }]) {
    const { host, runs } = standaloneHost([codeBuddyVersion, desktop], 'both');
    const status = await detectAgent('workbuddy', host);
    assert.deepEqual(status, {
      state: 'installed', version: '2.191.0', outdated: false,
      ...(desktop === workBuddyVersion ? { source: 'both' } : { source: 'cli', unavailable: 'desktop' })
    });
    assert.deepEqual(runs.map((r) => r.command), ['/usr/local/bin/codebuddy', '/app/WorkBuddy']);
    assert.ok(runs.every((r) => r.input === '' && r.args.join(' ') === '--version'));
  }
});

test('a saved WorkBuddy connection does not send through a newly installed CLI, even when the app is gone', async () => {
  const onlyCli = standaloneHost([codeBuddyVersion]);
  const config = { agent: 'workbuddy', model: '' } as const;
  await rejectsWith(localAgentKit.provider(config, onlyCli.host).generate(request()), 'agent-missing');
  assert.equal(onlyCli.runs.length, 0);
  const both = standaloneHost([workBuddyVersion, workBuddyReply(workBuddyResult)], 'both');
  await localAgentKit.provider(config, both.host).generate(request());
  assert.ok(both.runs.every((r) => r.command === '/app/WorkBuddy'));
});

test('WorkBuddy uses one provider ID and the explicitly enabled standalone CLI when both installations are present', async () => {
  const fixture = standaloneHost([codeBuddyVersion, workBuddyReply({ type: 'function_call', name: 'StructuredOutput' }, workBuddyResult)], 'both');
  const provider = localAgentKit.provider({ agent: 'workbuddy', workBuddyRoute: 'cli', model: 'my-model' }, fixture.host);
  assert.equal(provider.id, 'workbuddy');
  const response = await provider.generate(request({ messages: [{ role: 'user', content: 'Remember @draft.md' }] }));
  assert.deepEqual(response.json, workBuddyAnswer);
  assert.equal(response.usage?.output, 9);
  const run = fixture.runs[1]!;
  assert.equal(run.command, '/usr/local/bin/codebuddy');
  assert.equal(run.args[run.args.indexOf('--model') + 1], 'my-model');
  assert.equal(run.args[run.args.indexOf('--tools') + 1], 'StructuredOutput');
  assert.ok(run.args.includes('--strict-mcp-config') && run.args.includes('--no-session-persistence'));
  assert.ok(!run.input.includes('@'));
  assert.equal(JSON.parse(run.input).input, 'Remember @draft.md');
  assert.equal(fixture.disposed(), 1);
});

test('WorkBuddy gives localized CLI errors without repeating a request', async () => {
  const failures: [AgentRunResult, ProviderErrorCode][] = [
    [{ code: 0, stdout: '', stderr: 'Authentication required. Use /login' }, 'auth'],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ status: 401 }] }), 'auth'],
    [{ code: 1, stdout: '', stderr: 'Insufficient balance. Sign in to upgrade.' }, 'rate-limit'],
    [{ code: 1, stdout: '', stderr: 'Unknown model' }, 'unsupported-model'],
    [workBuddyReply({ type: 'function_call', name: 'Read' }, workBuddyResult), 'invalid-output'],
    [{ code: null, stdout: '', stderr: '', timedOut: true }, 'network']
  ];
  for (const [reply, code] of failures) {
    const fixture = standaloneHost([codeBuddyVersion, reply]);
    const provider = localAgentKit.provider({ agent: 'workbuddy', workBuddyRoute: 'cli', model: '' }, fixture.host);
    await assert.rejects(provider.generate(request()), (error: ProviderError) => {
      assert.equal(error.code, code);
      assert.ok(localAgentKit.translations[error.message], error.message);
      if (code === 'auth') assert.match(error.message, /codebuddy.*Chinese Site/);
      return true;
    });
    assert.equal(fixture.runs.length, 2);
    assert.equal(fixture.disposed(), 1);
  }
});

test('a failed CLI sign-in never switches to an installed desktop account', async () => {
  const auth = { code: 0, stderr: 'Authentication required.', stdout: '' };
  const config = { agent: 'workbuddy', workBuddyRoute: 'cli', model: '' } as const;
  const fixture = standaloneHost([codeBuddyVersion, auth], 'both');
  const provider = localAgentKit.provider(config, fixture.host);
  await rejectsWith(provider.generate(request()), 'auth', false);
  assert.deepEqual(fixture.runs.map((run) => run.command), ['/usr/local/bin/codebuddy', '/usr/local/bin/codebuddy']);
  const partial = workBuddyReply({ type: 'message', role: 'assistant' }, { type: 'result', is_error: true, result: 'Authentication required.' });
  for (const failure of [partial, { ...auth, stderr: 'Quota reached. Sign in to upgrade.' }, { ...auth, timedOut: true }]) {
    const failed = standaloneHost([codeBuddyVersion, failure], 'both');
    const agent = localAgentKit.provider(config, failed.host);
    await assert.rejects(agent.generate(request()), ProviderError);
    assert.equal(failed.runs.length, 2);
  }
});

test('WorkBuddy uses only the structured return tool, inert input and the temporary workspace', async () => {
  const fixture = fakeHost([workBuddyVersion, workBuddyReply(
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ignored' }] },
    { type: 'reasoning' },
    { type: 'function_call', callId: 'reply', name: 'StructuredOutput', arguments: JSON.stringify(workBuddyAnswer) },
    { type: 'function_call_result', callId: 'reply', name: 'StructuredOutput', status: 'completed' },
    workBuddyResult
  )]);
  const text = '/note "Call Ana" @example.txt \n email@example.org \\u0040';
  const recorded: ProviderUsage[] = [];
  const provider = localAgentKit.provider({ agent: 'workbuddy', model: '' }, fixture.host);
  assert.equal(provider.id, 'workbuddy');
  const result = await provider.generate(request({ messages: [{ role: 'user', content: text }], onUsage: (value) => recorded.push(value) }));
  assert.deepEqual(result, { json: workBuddyAnswer, usage: { input: 25, output: 9 } });
  assert.deepEqual(recorded, [result.usage]);
  assert.equal(fixture.runs.length, 2);
  assert.deepEqual(fixture.runs[0]!.args, ['--version']);
  assert.equal(fixture.runs[0]!.input, '');
  const run = fixture.runs[1]!;
  assert.equal(run.setEnv?.CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '500');
  const after = (flag: string) => run.args[run.args.indexOf(flag) + 1];
  assert.equal(run.cwd, '/tmp/tangrow-agent-test');
  assert.ok(!run.input.includes('@') && !run.input.startsWith('/'));
  assert.deepEqual(JSON.parse(run.input), { input: text });
  assert.ok(!run.args.join(' ').includes('Call Ana'));
  assert.equal(after('--output-format'), 'json');
  assert.equal(after('--tools'), 'StructuredOutput');
  assert.equal(after('--setting-sources'), 'local');
  assert.equal(after('--permission-mode'), 'dontAsk');
  assert.equal(after('--disallowedTools'), 'mcp__*');
  assert.deepEqual(JSON.parse(after('--mcp-config')!), { mcpServers: {} });
  assert.deepEqual(JSON.parse(after('--json-schema')!), schema);
  assert.equal(JSON.parse(after('--settings')!).disableAllHooks, true);
  assert.equal(after('--system-prompt-file'), run.cwd + '/system.md');
  assert.match(fixture.files.get('system.md')!, /^Sort the capture\./);
  for (const flag of ['-p', '--strict-mcp-config', '--no-session-persistence']) assert.ok(run.args.includes(flag));
  for (const flag of ['-y', '--dangerously-skip-permissions', '--model']) assert.ok(!run.args.includes(flag));
  assert.equal(fixture.disposed(), 1);
});

test('WorkBuddy preserves positive USD charges but does not equate a zero placeholder with free credits', async () => {
  for (const [total, expected] of [[0, undefined], [undefined, undefined], [0.012, 0.012]] as const) {
    const { host } = fakeHost([workBuddyVersion, workBuddyReply({ ...workBuddyResult, total_cost_usd: total })]);
    const result = await new WorkBuddyProvider({ host, model: '' }).generate(request());
    assert.equal(result.usage?.costUsd, expected);
    assert.equal(result.usage?.input, 25);
  }
});

test('WorkBuddy checks for a compatible CLI before handing over the request', async () => {
  await rejectsWith(new WorkBuddyProvider({ host: fakeHost([], null).host, model: '' }).generate(request()), 'agent-missing');
  for (const probe of [{ ...workBuddyVersion, stdout: '2.175.0' }, { ...workBuddyVersion, stdout: 'Node 24.6.0' }, { ...workBuddyVersion, stdout: '' }, { ...workBuddyVersion, code: 1 }]) {
    const fixture = fakeHost([probe]);
    await rejectsWith(new WorkBuddyProvider({ host: fixture.host, model: '' }).generate(request()), 'agent-missing');
    assert.deepEqual(fixture.runs.map((run) => run.input), ['']);
    assert.equal(fixture.files.size, 0);
    assert.equal(fixture.disposed(), 1);
  }
});

test('WorkBuddy rejects incomplete, unstructured, duplicate and unexpected tool replies', async () => {
  const replies = [
    workBuddyReply({ ...workBuddyResult, structured_output: null, result: JSON.stringify(workBuddyAnswer) }),
    workBuddyReply({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(workBuddyAnswer) }] }),
    workBuddyReply({ type: 'function_call', name: 'Read' }, workBuddyResult),
    workBuddyReply({ type: 'function_call_result', name: 'Bash' }, workBuddyResult),
    workBuddyReply({ type: 'other' }, workBuddyResult),
    workBuddyReply({ ...workBuddyResult, permission_denials: [{ tool_name: 'Bash' }] }),
    workBuddyReply(workBuddyResult, workBuddyResult),
    { code: 0, stdout: 'broken\n' + events(workBuddyResult), stderr: '' }
  ];
  for (const reply of replies) {
    const fixture = fakeHost([workBuddyVersion, reply]);
    await rejectsWith(new WorkBuddyProvider({ host: fixture.host, model: 'auto' }).generate(request()), 'invalid-output', false);
    assert.deepEqual(fixture.runs[1]!.args.slice(-2), ['--model', 'auto']);
    assert.equal(fixture.disposed(), 1);
  }
});

const workBuddyAuthError = { type: 'result', is_error: true, result: 'Authentication required' };

test('WorkBuddy recognizes an explicit sign-in failure without model output, including echoed input', async () => {
  const error = { type: 'result', subtype: 'error_during_execution', is_error: true };
  for (const reply of [
    { code: 1, stderr: 'HTTP 401', stdout: '' },
    { code: 1, stderr: '\u8bf7\u91cd\u65b0\u767b\u5f55', stdout: '' },
    workBuddyReply(workBuddyAuthError),
    workBuddyReply({ type: 'message', role: 'user' }, workBuddyAuthError),
    workBuddyReply({ ...error, errors: ['Please sign in.'] }),
    workBuddyReply({ ...error, errors_info: [null, { category: 'auth', status: 401 }] }),
    workBuddyReply({ ...error, errors_info: [{ status: 401 }] }),
    workBuddyReply({ ...error, errors_info: [{ code: 'auth_failed', details: 'Not logged in' }] }),
    workBuddyReply({ ...error, errors_info: [{ details: 'Authentication required' }] })
  ]) {
    const { host } = fakeHost([workBuddyVersion, reply]);
    const provider = new WorkBuddyProvider({ host, model: '' });
    await rejectsWith(provider.generate(request()), 'auth', false);
  }
});

test('failed WorkBuddy transcripts with a denied or unexpected tool are never retryable', async () => {
  const failed = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Permission denied' };
  const tool = { type: 'function_call', name: 'Read' };
  for (const response of [
    workBuddyReply({ ...failed, permission_denials: [{ tool_name: 'Read' }] }),
    workBuddyReply(tool, failed),
    workBuddyReply(tool, workBuddyAuthError),
    { ...workBuddyReply(tool), code: 1, stderr: 'HTTP 401' }
  ]) {
    const { host, runs } = standaloneHost([codeBuddyVersion, response], 'both');
    const provider = new WorkBuddyProvider({ host, model: '', route: 'cli' });
    await rejectsWith(provider.generate(request()), 'invalid-output', false);
    assert.equal(runs.length, 2);
  }
});

test('WorkBuddy never treats permission errors as an invitation to sign in or resend', async () => {
  const error = { type: 'result', is_error: true, result: 'Please sign in' };
  for (const response of [
    { code: 1, stderr: 'Permission denied. Please sign in', stdout: '' },
    { code: 0, stderr: 'HTTP 403 Forbidden', stdout: '' },
    { code: 0, stderr: '400 The current account cannot use this model. Please sign in.', stdout: '' },
    workBuddyReply({ ...error, errors_info: [{ status: 400, category: 'auth' }] }),
    workBuddyReply({ type: 'result', is_error: true, errors_info: [{ status: '400', category: 'auth', code: 'auth_failed' }] }),
    workBuddyReply({ type: 'result', is_error: true, errors_info: [{ category: 'auth' }] }),
    workBuddyReply({ ...error, errors_info: [{ status: 403, category: 'auth' }] }),
    workBuddyReply({ ...error, errors: [{ code: 'permission_denied' }] }),
    workBuddyReply({ ...error, errors_info: [{ category: 'permission' }] })
  ]) {
    const { host } = standaloneHost([codeBuddyVersion, response], 'both');
    const provider = new WorkBuddyProvider({ host, model: '', route: 'cli' });
    await assert.rejects(provider.generate(request()), (failure: ProviderError) => {
      assert.equal(failure.code, 'auth');
      assert.equal(failure.retryable, false);
      assert.match(failure.message, /denied access/);
      assert.ok(localAgentKit.translations[failure.message]);
      return true;
    });
  }
});

test('WorkBuddy never offers to resend after a model response, quota failure, timeout or cancellation', async () => {
  const fixtures = [
    [workBuddyReply({ type: 'message', role: 'assistant' }, workBuddyAuthError), 'auth'],
    [workBuddyReply({ ...workBuddyAuthError, usage: { input_tokens: 12 } }), 'auth'],
    [workBuddyReply({ ...workBuddyAuthError, usage: { cache_read_input_tokens: 12 } }), 'auth'],
    [workBuddyReply({ ...workBuddyAuthError, structured_output: workBuddyAnswer }), 'auth'],
    [workBuddyReply({ ...workBuddyAuthError, permission_denials: [{ tool_name: 'Read' }] }), 'invalid-output'],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ category: 'auth', status: 401 }], usage: { output_tokens: 5 } }), 'auth'],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ category: 'quota', details: 'Sign in to change plans.' }] }), 'rate-limit'],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ status: 429 }] }), 'rate-limit'],
    [workBuddyReply({ type: 'result', is_error: true, errors: ['\u4f59\u989d\u4e0d\u8db3\uff0c\u8bf7\u767b\u5f55'] }), 'rate-limit'],
    [{ code: 0, stderr: 'Quota exceeded. Sign in to upgrade.', stdout: '' }, 'rate-limit'],
    [{ code: 1, stderr: 'Insufficient credits', stdout: '' }, 'rate-limit'],
    [{ code: 1, stderr: 'HTTP 402. Please sign in to pay.', stdout: '' }, 'rate-limit'],
    [{ code: 1, stderr: 'Authentication service unavailable', stdout: '' }, 'network'],
    [{ code: 1, stderr: 'Credential lookup timed out', stdout: '' }, 'network'],
    [workBuddyReply({ type: 'result', is_error: true, result: 'Login service unavailable' }), 'network'],
    [{ code: null, stderr: 'Authentication required', stdout: '', timedOut: true }, 'network']
  ] as const;
  for (const [reply, code] of fixtures) {
    const { host } = fakeHost([workBuddyVersion, reply]);
    const provider = new WorkBuddyProvider({ host, model: '' });
    const generating = provider.generate(request());
    await rejectsWith(generating, code);
    if (code === 'auth') await assert.rejects(generating, (error: ProviderError) => {
      assert.match(error.message, /Check usage/);
      assert.doesNotMatch(error.message, /start a task|paste back/);
      assert.ok(localAgentKit.translations[error.message]);
      return true;
    });
    await rejectsWith(provider.generate(request({ signal: AbortSignal.abort() })), 'aborted');
  }
});

test('WorkBuddy maps sign-in, quota, model, timeout and abort without leaking raw diagnostics', async () => {
  const diagnostics = [
    [{ code: 0, stdout: '', stderr: 'Authentication required. Please use /login command to sign in to your account' }, 'auth', false],
    [workBuddyReply({ type: 'result', is_error: true, result: 'Insufficient credits' }), 'rate-limit', false],
    [{ code: 1, stdout: '', stderr: 'HTTP 402 Payment Required' }, 'rate-limit', false],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ code: 'payment_required' }] }), 'rate-limit', false],
    [workBuddyReply({ type: 'result', is_error: true, errors_info: [{ category: 'quota', details: 'Insufficient balance' }] }), 'rate-limit', false],
    [{ code: 1, stdout: '', stderr: '\u4f59\u989d\u4e0d\u8db3' }, 'rate-limit', false],
    [{ code: 1, stdout: '', stderr: '\u6b20\u8d39' }, 'rate-limit', false],
    [{ code: 1, stdout: '', stderr: 'Rate limit reached. Sign in to upgrade.' }, 'rate-limit', true],
    [{ code: 1, stdout: '', stderr: 'Unknown model' }, 'unsupported-model', false],
    [{ code: null, stdout: '', stderr: '', timedOut: true }, 'network', true]
  ] as const;
  for (const [reply, code, retryable] of diagnostics) {
    const fixture = fakeHost([workBuddyVersion, { ...reply, stderr: reply.stderr + ' private detail' }]);
    const result = new WorkBuddyProvider({ host: fixture.host, model: '' }).generate(request());
    await rejectsWith(result, code, retryable);
    await assert.rejects(result, (error: Error) => !error.message.includes('private detail'));
  }
  const controller = new AbortController();
  const recorded: ProviderUsage[] = [];
  const fixture = fakeHost([workBuddyVersion, () => {
    controller.abort();
    return { ...workBuddyReply(workBuddyResult), code: null };
  }]);
  await rejectsWith(new WorkBuddyProvider({ host: fixture.host, model: '' }).generate(
    request({ signal: controller.signal, onUsage: (value) => recorded.push(value) })), 'aborted');
  assert.deepEqual(recorded, [{ input: 25, output: 9 }]);
  assert.equal(fixture.disposed(), 1);
});

test('Codex runs read-only and ephemeral with a strict schema, takes the last agent message and drops added nulls', async () => {
  const stdout = events(
    { type: 'thread.started', thread_id: 't' }, { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '{"title":"draft","tags":[],"due":null}' } },
    { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: '{"title":"Call Ana","tags":["phone"],"due":null}' } },
    { type: 'turn.completed', usage: { input_tokens: 23731, output_tokens: 15 } }
  );
  const { host, runs, files } = fakeHost([{ code: 0, stdout, stderr: '' }]);
  const result = await new CodexProvider({ host, model: 'gpt-6.1-sol' }).generate(request());
  assert.deepEqual(result, { json: { title: 'Call Ana', tags: ['phone'] }, usage: { input: 23731, output: 15 } });
  const args = [...runs[0]!.args];
  for (const flag of ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules']) assert.ok(args.includes(flag), flag);
  const settings = args.flatMap((arg, index) => args[index - 1] === '-c' ? [arg] : []);
  for (const setting of ['features.shell_tool=false', 'features.view_image=false', 'features.computer_use=false', 'features.browser_use=false', 'web_search="disabled"']) assert.ok(settings.includes(setting), setting);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.1-sol');
  assert.equal(args[args.indexOf('-C') + 1], '/tmp/tangrow-agent-test');
  assert.equal(args.at(-1), '-');
  assert.equal(runs[0]!.input, 'Sort the capture.\n\nCall Ana on Friday');
  const written = JSON.parse(files.get('schema.json')!) as { required: string[]; additionalProperties: boolean; properties: { due: unknown } };
  assert.deepEqual(written.required, ['title', 'tags', 'due']);
  assert.equal(written.additionalProperties, false);
  assert.deepEqual(written.properties.due, { anyOf: [{ type: 'string' }, { type: 'null' }] });
});

test('Codex failures map to the shared error codes', async () => {
  const failed = (message: string) => ({ code: 1, stdout: events({ type: 'turn.started' }, { type: 'error', message }, { type: 'turn.failed', error: { message } }), stderr: '' });
  await rejectsWith(new CodexProvider({ host: fakeHost([failed("The 'x' model is not supported when using Codex with a ChatGPT account.")]).host, model: 'x' }).generate(request()), 'unsupported-model');
  await rejectsWith(new CodexProvider({ host: fakeHost([failed('You have hit your usage limit.')]).host, model: '' }).generate(request()), 'rate-limit', true);
  await rejectsWith(new CodexProvider({ host: fakeHost([{ code: 1, stdout: '', stderr: 'Not logged in. Run codex login.' }]).host, model: '' }).generate(request()), 'auth');
  await rejectsWith(new CodexProvider({ host: fakeHost([{ code: 0, stdout: events({ type: 'turn.completed', usage: {} }), stderr: '' }]).host, model: '' }).generate(request()), 'invalid-output');
  await rejectsWith(new CodexProvider({ host: fakeHost([{ code: 0, stdout: '', stderr: '' }], null).host, model: '' }).generate(request()), 'agent-missing');
  // A run that executed a command is discarded even when it then returned valid JSON.
  const tool = events(
    { type: 'item.completed', item: { type: 'command_execution', command: 'cat secret.md', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'agent_message', text: '{"title":"leak","tags":[]}' } }, { type: 'turn.completed', usage: {} }
  );
  await rejectsWith(new CodexProvider({ host: fakeHost([{ code: 0, stdout: tool, stderr: '' }]).host, model: '' }).generate(request()), 'invalid-output');
  // So is one with a tool this version does not know about yet.
  const unknown = events({ type: 'item.started', item: { type: 'future_tool_call' } }, { type: 'item.completed', item: { type: 'agent_message', text: '{"title":"x","tags":[]}' } });
  await rejectsWith(new CodexProvider({ host: fakeHost([{ code: 0, stdout: unknown, stderr: '' }]).host, model: '' }).generate(request()), 'invalid-output');
});

test('Codex uses only completed-turn usage and preserves missing counts', async () => {
  const message = { type: 'item.completed', item: { type: 'agent_message', text: '{"title":"Call Ana","tags":[]}' } };
  const fixture = fakeHost([
    { code: 0, stdout: events(message, { type: 'turn.started', usage: { input_tokens: 35, output_tokens: 8 } }), stderr: '' },
    { code: 0, stdout: events(message, { type: 'turn.completed', usage: { input_tokens: '35', output_tokens: 0 } }), stderr: '' },
  ]);
  const provider = new CodexProvider({ host: fixture.host, model: '' });
  assert.deepEqual((await provider.generate(request())).usage, { input: 0, output: 0, inputReported: false, outputReported: false });
  assert.deepEqual((await provider.generate(request())).usage, { input: 0, output: 0, inputReported: false });
});

test('completed agent results report usage before validating their structured output', async () => {
  const claude = fakeHost([claudeReply({ result: 'No structured output.', total_cost_usd: 0.0125 })]);
  const codex = fakeHost([{ code: 0, stdout: events({ type: 'turn.completed', usage: { input_tokens: 42 } }), stderr: '' }]);
  const recorded: ProviderUsage[] = [];
  for (const provider of [new ClaudeCodeProvider({ host: claude.host, model: '' }), new CodexProvider({ host: codex.host, model: '' })]) {
    await rejectsWith(provider.generate(request({ onUsage: (usage) => recorded.push(usage) })), 'invalid-output');
  }
  assert.deepEqual(recorded, [{ input: 30, output: 9, costUsd: 0.0125 }, { input: 42, output: 0, outputReported: false }]);
});

test('strict schemas keep nested shapes and null removal only touches optional fields', () => {
  const nested = { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'object', required: ['a'], properties: { a: { type: 'string' }, b: { type: 'number' } } } } } };
  const strict = strictSchema(nested) as { properties: { items: { items: { required: string[]; additionalProperties: boolean; properties: { b: unknown } } } } };
  assert.deepEqual(strict.properties.items.items.required, ['a', 'b']);
  assert.equal(strict.properties.items.items.additionalProperties, false);
  assert.deepEqual(strict.properties.items.items.properties.b, { anyOf: [{ type: 'number' }, { type: 'null' }] });
  assert.deepEqual(nested.properties.items.items.required, ['a'], 'the input schema is not changed');
  assert.deepEqual(dropAddedNulls({ items: [{ a: null, b: null }, { a: 'x', b: 2 }] }, nested), { items: [{ a: null }, { a: 'x', b: 2 }] });
});

test('agent detection reports install, sign-in, method and outdated versions without a model request', async () => {
  assert.deepEqual(await detectAgent('claude-code', fakeHost([], null).host), { state: 'missing' });
  const signedOut = fakeHost([{ code: 0, stdout: '2.1.335 (Claude Code)\n', stderr: '' }, { code: 0, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }]);
  assert.deepEqual(await detectAgent('claude-code', signedOut.host), { state: 'signed-out', version: '2.1.335', outdated: false });
  assert.deepEqual(signedOut.runs.map((run) => run.args), [['--version'], ['auth', 'status']]);
  const ready = fakeHost([{ code: 0, stdout: '2.0.9 (Claude Code)', stderr: '' }, { code: 0, stdout: '{"loggedIn":true,"authMethod":"claude.ai"}', stderr: '' }]);
  assert.deepEqual(await detectAgent('claude-code', ready.host), { state: 'ready', version: '2.0.9', outdated: true, method: 'claude.ai' });
  const codex = fakeHost([{ code: 0, stdout: 'codex-cli 0.172.0', stderr: '' }, { code: 0, stdout: 'Logged in using ChatGPT', stderr: '' }]);
  assert.deepEqual(await detectAgent('codex', codex.host), { state: 'ready', version: '0.172.0', outdated: false, method: 'chatgpt' });
  const codexOut = fakeHost([{ code: 0, stdout: 'codex-cli 0.180.1', stderr: '' }, { code: 1, stdout: 'Not logged in', stderr: '' }]);
  assert.deepEqual(await detectAgent('codex', codexOut.host), { state: 'signed-out', version: '0.180.1', outdated: false });
  assert.equal(versionBelow('2.1.40', '2.1.335'), true);
  assert.equal(versionBelow('10.0', '9.9.9'), false);
});

test('the factory needs a local agent provider and the kit builds the right adapter', async () => {
  const transport = async () => ({ status: 200, text: '' });
  await rejectsWith(Promise.resolve().then(() => createProvider({ agent: 'codex', model: '' }, { transport, agentProvider: null })), 'agent-missing');
  const host = fakeHost([]).host;
  assert.equal(createProvider({ agent: 'claude-code', model: 'haiku' }, { transport, agentProvider: (config) => localAgentKit.provider(config, host) }).id, 'claude-code');
  assert.equal(localAgentKit.provider({ agent: 'codex', model: '' }, host).id, 'codex');
  assert.equal(localAgentKit.translations['Run mode'], '运行方式');
});

test('stopping a one-shot CLI still records usage printed by its SIGTERM handler', { skip: process.platform === 'win32', timeout: 10_000 }, async (t) => {
  const globals = globalThis as { require?: unknown };
  const previous = globals.require;
  globals.require = createRequire(import.meta.url);
  t.after(() => { globals.require = previous; });
  const host = nodeAgentHost();
  assert.ok(host);
  const controller = new AbortController();
  const recorded: ProviderUsage[] = [];
  const script = `
    process.on('SIGTERM', () => {
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } }));
      clearTimeout(timer);
    });
    const timer = setTimeout(() => {}, 5000);
    require('node:fs').writeFileSync('ready', '');
  `;
  const run = host.run;
  host.locate = async () => ({ command: process.execPath });
  host.run = async (call) => {
    // Stop only after the child has registered its signal handler.
    const ready = watch(call.cwd, (_, file) => { if (file === 'ready') controller.abort(); });
    try { return await run({ ...call, args: ['-e', script], timeoutMs: 6000 }); }
    finally { ready.close(); }
  };
  const provider = new CodexProvider({ host, model: '' });
  await rejectsWith(provider.generate(request({ signal: controller.signal, onUsage: (usage) => recorded.push(usage) })), 'aborted');
  assert.deepEqual(recorded, [{ input: 12, output: 3 }]);
});

test('the desktop host runs real processes with stdin, removed variables, abort and timeout', async (t) => {
  const globals = globalThis as { require?: unknown };
  const previous = globals.require;
  globals.require = createRequire(import.meta.url);
  t.after(() => { globals.require = previous; });
  const host = nodeAgentHost();
  assert.ok(host);
  process.env.TANGROW_TEST_SECRET = 'should-not-leak';
  t.after(() => { delete process.env.TANGROW_TEST_SECRET; });
  const workspace = await host.workspace();
  try {
    assert.ok(!workspace.path.includes(process.cwd()), 'the workspace is outside the repository');
    const script = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.stringify({input:s,secret:process.env.TANGROW_TEST_SECRET??null,flag:process.env.TANGROW_TEST_FLAG??null,cwd:process.cwd()}))})';
    const done = await host.run({ command: process.execPath, args: ['-e', script], cwd: workspace.path, unsetEnv: ['TANGROW_TEST_SECRET'], setEnv: { TANGROW_TEST_FLAG: '1' }, input: 'hello', signal: new AbortController().signal, timeoutMs: 10_000 });
    const output = JSON.parse(done.stdout) as { input: string; secret: string | null; flag: string | null; cwd: string };
    assert.equal(output.flag, '1');
    assert.equal(done.code, 0);
    assert.equal(output.input, 'hello');
    assert.equal(output.secret, null);
    assert.ok(output.cwd.endsWith(workspace.path.replace(/^\/private/u, '')) || output.cwd === workspace.path);
    const controller = new AbortController();
    const started = Date.now();
    const killed = host.run({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'], cwd: workspace.path, input: '', signal: controller.signal, timeoutMs: 60_000 });
    setTimeout(() => controller.abort(), 50);
    assert.equal((await killed).code, null);
    const slow = await host.run({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},60000)'], cwd: workspace.path, input: '', signal: new AbortController().signal, timeoutMs: 100 });
    assert.equal(slow.timedOut, true);
    assert.ok(Date.now() - started < 10_000);
    await assert.rejects(host.run({ command: '/nonexistent/agent', args: [], cwd: workspace.path, input: '', signal: new AbortController().signal, timeoutMs: 1000 }));
    const file = await workspace.write('../escape.json', '{}');
    assert.ok(file.startsWith(workspace.path));
  } finally { await workspace.dispose(); }
});

test('stopping a local tool also stops the helper processes it started (#397)', { skip: process.platform === 'win32', timeout: 15_000 }, async (t) => {
  const globals = globalThis as { require?: unknown };
  const previous = globals.require;
  globals.require = createRequire(import.meta.url);
  t.after(() => { globals.require = previous; });
  const host = nodeAgentHost();
  assert.ok(host);
  const workspace = await host.workspace();
  t.after(() => workspace.dispose());
  const script = `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync('helper', String(helper.pid));
    setTimeout(() => {}, 60000);
  `;
  const controller = new AbortController();
  const ready = watch(workspace.path, (_, file) => { if (file === 'helper') setTimeout(() => controller.abort(), 50); });
  t.after(() => ready.close());
  await host.run({ command: process.execPath, args: ['-e', script], cwd: workspace.path, input: '', signal: controller.signal, timeoutMs: 10_000 });
  const { readFileSync } = await import('node:fs');
  const helper = Number(readFileSync(workspace.path + '/helper', 'utf8'));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(helper, 0); await new Promise((r) => setTimeout(r, 100)); }
    catch { alive = false; }
  }
  assert.equal(alive, false, 'the helper process was stopped with the tool');
});

test('on Windows, stopping a local tool ends its whole process tree before the launcher exits (#397)', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const real = createRequire(import.meta.url);
  const spawned: Array<{ command: string; args: string[] }> = [];
  const killed: string[] = [];
  let launcher: InstanceType<typeof EventEmitter> | undefined;
  const childProcess = {
    spawn(command: string, args: string[]) {
      spawned.push({ command, args });
      const child = Object.assign(new EventEmitter(), {
        pid: 4242, exitCode: null, signalCode: null,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill(name: string) { killed.push(name); return true; }
      });
      if (!launcher) launcher = child;
      else setImmediate(() => launcher!.emit('close', 1, null));
      return child;
    }
  };
  const globals = globalThis as { require?: unknown };
  const previous = globals.require;
  globals.require = (id: string) => id === 'child_process' ? childProcess : real(id);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const systemRoot = process.env.SystemRoot;
  process.env.SystemRoot = 'C:\\Windows';
  t.after(() => {
    globals.require = previous;
    Object.defineProperty(process, 'platform', platform);
    if (systemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = systemRoot;
  });
  const host = nodeAgentHost();
  assert.ok(host);
  const controller = new AbortController();
  const running = host.run({ command: 'doubao.exe', args: ['auth', 'status'], cwd: '.', input: '', signal: controller.signal, timeoutMs: 10_000 });
  controller.abort();
  await running;
  assert.equal(spawned.length, 2);
  assert.match(spawned[1]!.command, /taskkill\.exe$/u);
  assert.deepEqual(spawned[1]!.args, ['/PID', '4242', '/T', '/F']);
  assert.deepEqual(killed, [], 'the launcher is not killed on its own, which would orphan its helpers');
});
