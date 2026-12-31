import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { questions, syntheticVault } from './fixtures/bot-eval';
import { evaluate, options, runBatch, withEffort } from '../scripts/bot-eval';
import { CodexProvider, type AgentHost } from '../src/engine/providers/agents';
import { ProviderError, type GenerateRequest } from '../src/engine/providers/types';
import { passed, untested } from '../src/bot/connections';
import { connections } from '../src/bot/setup';

test('all frozen questions have accessible targets and explicit human checks', () => {
  assert.equal(questions.length, 20);
  assert.equal(new Set(questions.map(q => q.id)).size, 20);
  for (const q of questions) {
    const fixture = syntheticVault(q);
    assert.ok(q.required.every(path => fixture.allowed.includes(path)));
    assert.ok(q.points.length && q.forbidden.length);
  }
});

test('Q10 asks for the other subject, not another observation of the selected subject', async () => {
  const question = questions.find(q => q.id === '10')!;
  const prompts: string[] = [];
  const result = await evaluate(question, { id: 'openai-compatible', async generate(req) {
    prompts.push(req.system);
    const json = prompts.length === 1
      ? { action: 'look', calls: [{ tool: 'search', query: '压测' }] }
      : { action: 'finish', complete: false, missing: '指定的笔记没有记录另一个方案的峰值。',
        blocks: [{ text: '仅凭这篇笔记无法确定另一个方案的峰值。', evidence: [] }] };
    return { json, usage: { input: 1, output: 1 } };
  } }, new AbortController().signal);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /主体.*指标.*条件/u);
    assert.match(prompt, /第二次.*另一/u);
    assert.match(prompt, /complete=false.*missing/u);
    assert.doesNotMatch(prompt, /压测|峰值|2\.4/u);
  }
  assert.equal(result.state, 'done');
  assert.deepEqual(result.leaks, []);
  assert.deepEqual(result.read.map(p => p.path), question.selected);
  assert.equal(result.blocks[0]?.text, '仅凭这篇笔记无法确定另一个方案的峰值。');
  assert.deepEqual(result.blocks[0]?.evidence, []);
  assert.match(result.missing, /另一个方案的峰值/u);
});

test('scoring distinguishes titles from read notes, checks leaks, reports cost, and leaves judgment open', async () => {
  const question = questions[0]!;
  const result = await evaluate(question, {
    id: 'codex',
    async generate(req) {
      const json = req.messages.length === 1 ? { action: 'look', calls: [{ tool: 'tasks', query: '提纲' }, { tool: 'search', query: '压测' }] }
        : { action: 'finish', complete: true, blocks: [{ text: '林一', evidence: [{ note: 'N1', quote: 'invented' }] }] };
      return { json, usage: { input: 12, output: 3 } };
    }
  }, new AbortController().signal);
  assert.equal(result.recall, 1);
  assert.equal(result.extra.length, 1);
  assert.ok(result.listed.length > 0);
  assert.equal(result.dropped, 1);
  assert.equal(result.usage.input, 24);
  assert.equal(result.normal, true);
  assert.deepEqual(result.leaks, []);
  assert.equal(result.review.fabrication, null);
  assert.equal(result.review.points[0]!.met, null);
});

test('real Claude Code requires explicit opt in and only takes efforts the CLI accepts', () => {
  const args = ['--provider', 'claude-code', '--model', 'opus', '--out', 'out'];
  assert.throws(() => options(args));
  assert.throws(() => options([...args, '--live', '--effort', 'ultra']));
  assert.throws(() => options(['--provider', 'claude-code', '--out', 'out', '--live']));
  assert.equal(options([...args, '--live']).effort, 'default');
  assert.equal(options([...args, '--live', '--effort', 'high', '--remaining']).provider, 'claude-code');
});

test('real Codex requires explicit opt in, effort is an allowlisted adapter-only override', async () => {
  const args = ['--provider', 'codex', '--model', 'gpt-6.3-astra', '--out', 'out'];
  assert.throws(() => options(args));
  assert.throws(() => options([...args, '--live', '--effort', 'max" flags']));
  assert.throws(() => options([...args, '--live', '--only', '21']));
  assert.throws(() => options([...args, '--live', '--model', '-c']));
  assert.equal(options([...args, '--live', '--effort', 'max', '--remaining']).effort, 'max');
  let seen: readonly string[] = [];
  const host: AgentHost = {
    async locate() { return { command: 'mock' }; },
    async workspace() { return { path: 'empty', write: async () => 'schema', dispose: async () => {} }; },
    async run(run) {
      seen = run.args;
      return { code: 0, stderr: '', stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"ok":true}' } }) };
    }
  };
  const provider = new CodexProvider({ host: withEffort(host, 'max'), model: 'gpt-6.3-astra' });
  await provider.generate({ system: '', messages: [], schema: {}, maxTokens: 50, signal: new AbortController().signal });
  assert.deepEqual(seen.slice(-5), ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="max"', '-']);
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules', 'read-only', '--output-schema']) assert.ok(seen.includes(flag));
});

test('serial per-case results are exclusive, resumable, and contain no provider error messages', async () => {
  const out = await mkdtemp(join(tmpdir(), 'tg-eval-'));
  const args = ['--provider', 'fixture', '--out', out];
  let calls = 0;
  const provider = { id: 'codex' as const, async generate(): Promise<never> { calls++; throw Error('never-log-this'); } };
  for (const ids of ['01', '01,02']) {
    await runBatch(options([...args, '--only', ids]), provider, 'fixture', new AbortController().signal);
  }
  assert.equal(calls, 2);
  assert.deepEqual((await readdir(out)).sort(), ['01.json', '02.json']);
  assert.doesNotMatch(await readFile(join(out, '01.json'), 'utf8'), /never-log-this/);
});

test('only Claude Code with Opus has passed, and an unsupported default stays unselected', () => {
  assert.deepEqual(passed, [{ id: 'claude-code', model: 'opus' }]);
  const base = { label: 'Claude Code', isDefault: false, recipient: 'claude-code' };
  assert.equal(untested({ ...base, id: 'claude-code', model: 'opus' }), false);
  assert.equal(untested({ ...base, id: 'claude-code', model: 'sonnet' }), true);
  assert.equal(untested({ ...base, id: 'codex', model: 'opus' }), true);
  const items = connections({ connections: () => ['doubao-cli', 'codex', 'custom'].map(id => ({
    id, label: id, isDefault: id === 'doubao-cli', recipient: id, model: ''
  })) });
  assert.deepEqual(items.map(c => c.id), ['codex', 'custom']);
  assert.ok(items.every(item => !item.isDefault && untested(item)));
});

test('a rate limit stops the batch without starting or reserving the next question', async () => {
  const out = await mkdtemp(join(tmpdir(), 'tg-eval-'));
  const config = options(['--provider', 'fixture', '--out', out, '--only', '01,02']);
  let calls = 0;
  await assert.rejects(runBatch(config, { id: 'codex', async generate() {
    calls++;
    throw new ProviderError('rate-limit', 'private detail', true);
  } }, 'fixture', new AbortController().signal), /Inspect result/);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(out), ['01.json']);
  const raw = await readFile(join(out, '01.json'), 'utf8');
  assert.doesNotMatch(raw, /private detail/);
  assert.equal(JSON.parse(raw).error, 'rate-limit');
});

test('an interrupted request without final usage marks the totals as incomplete', async () => {
  const result = await evaluate(questions[0]!, { id: 'codex', async generate(req) {
    if (req.messages.length > 1) throw new ProviderError('aborted', 'stopped');
    return { json: { action: 'look', calls: [{ tool: 'tasks' }] }, usage: { input: 2, output: 1 } };
  } }, new AbortController().signal);
  assert.equal(result.state, 'stopped');
  assert.deepEqual(result.usage, { input: 2, output: 1, inputReported: false, outputReported: false });
});

test('task and project fixtures accept both dispatched checkboxes in a two-request run', async () => {
  for (const question of questions.filter(q => q.id === '11' || q.id === '12')) {
    const call = question.id === '11' ? { tool: 'tasks', before: '2026-12-26' } : { tool: 'project', query: '重试与幂等' };
    const result = await evaluate(question, { id: 'codex', async generate(req) {
      const evidence = [];
      let note = '';
      for (const line of req.messages.at(-1)!.content.split('\n')) {
        note = /^(N\d+) \|/.exec(line)?.[1] ?? note;
        if (line.startsWith('- [ ] ')) evidence.push({ note, quote: line });
      }
      const json = req.messages.length === 1 ? { action: 'look', calls: [call] }
        : { action: 'finish', blocks: [{ text: 'fixture', evidence }] };
      return { json, usage: { input: 1, output: 1 } };
    } }, new AbortController().signal);
    assert.equal(result.requests, 2);
    assert.equal(result.blocks[0]?.evidence.length, 2);
    assert.equal(result.dropped, 0);
  }
});

test('interrupted attempts retain usage separately and a deliberate retry cannot replace a completed result', async () => {
  const out = await mkdtemp(join(tmpdir(), 'tg-eval-'));
  const config = options(['--provider', 'fixture', '--out', out, '--only', '01,02']);
  for (let i = 0; i < 2; i++) {
    const controller = new AbortController();
    const done = await runBatch(config, { id: 'codex', async generate(req: GenerateRequest) {
      req.onUsage?.({ input: i + 5, output: 1 });
      controller.abort();
      throw new ProviderError('aborted', 'secret request');
    } }, 'fixture', controller.signal);
    assert.deepEqual(done, []);
  }
  const attempts = await readdir(out);
  assert.equal(attempts.length, 2);
  const inputs = [];
  for (const attempt of attempts) {
    assert.match(attempt, /^01\.stopped\..+\.json$/);
    const raw = await readFile(join(out, attempt), 'utf8');
    assert.doesNotMatch(raw, /secret request/);
    const data = JSON.parse(raw);
    assert.equal(data.state, 'stopped');
    assert.equal(data.requests, 1);
    inputs.push(data.usage.input);
  }
  assert.deepEqual(inputs.sort(), [5, 6]);
  const retry = { ...config, only: ['01'] };
  const provider = { id: 'codex' as const, async generate() {
    return { json: { action: 'finish', blocks: [{ text: 'finished' }] }, usage: { input: 1, output: 2 } };
  } };
  const signal = new AbortController().signal;
  assert.deepEqual(await runBatch(retry, provider, 'fixture', signal), ['01']);
  const valid = await readFile(join(out, '01.json'), 'utf8');
  assert.equal(JSON.parse(valid).state, 'done');
  assert.deepEqual(await runBatch(retry, provider, 'fixture', signal), []);
  assert.deepEqual((await readdir(out)).sort(), ['01.json', ...attempts].sort());
  assert.equal(await readFile(join(out, '01.json'), 'utf8'), valid);
});

test('synthetic step records retain bounded tool arguments without raw replies or requests', async () => {
  const calls = [
    { tool: 'search', query: '  压测  ', note: 'N1', private: 'secret' },
    { tool: 'tasks', query: '提纲', before: '2026-12-26' },
    { tool: 'read', note: 'N1', from: 6000 },
    { tool: 'project', query: '测试' },
    { tool: 'read', note: 'N999' }
  ];
  const result = await evaluate(questions[0]!, { id: 'codex', async generate(req) {
    const json = req.messages.length === 1 ? { action: 'look', calls, other: 'secret' }
      : { action: 'finish', blocks: [{ text: 'ok' }] };
    return { json, usage: { input: 1, output: 1 } };
  } }, new AbortController().signal);
  assert.equal(result.recordVersion, 2);
  assert.deepEqual(result.steps[0]?.arguments, [
    { tool: 'search', query: '压测', note: 'N1' }, { tool: 'tasks', query: '提纲', before: '2026-12-26' },
    { tool: 'read', note: 'N1', from: 6000 }, { tool: 'project', query: '测试' }
  ]);
  assert.deepEqual(result.steps[1]?.arguments, []);
  assert.doesNotMatch(JSON.stringify(result), /secret|N999|tangrow-data|User request/);
});
