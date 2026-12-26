import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { questions, syntheticVault } from './fixtures/bot-eval';
import { evaluate, options, runBatch, withEffort } from '../scripts/bot-eval';
import { CodexProvider, type AgentHost } from '../src/engine/providers/agents';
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

test('no Bot connection is approved yet, and an unsupported default stays unselected', () => {
  assert.equal(passed.length, 0);
  const items = connections({ connections: () => ['doubao-cli', 'codex', 'custom'].map(id => ({
    id, label: id, isDefault: id === 'doubao-cli', recipient: id, model: ''
  })) });
  assert.deepEqual(items.map(c => c.id), ['codex', 'custom']);
  assert.ok(items.every(item => !item.isDefault && untested(item)));
});
