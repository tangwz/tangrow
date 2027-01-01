import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runLoop } from '../src/bot/loop';
import type { ToolCall } from '../src/bot/tools';
import { ClaudeCodeProvider, CodexProvider, type AgentHost, type AgentProcessTiming } from '../src/engine/providers/agents';
import { isEffortLevel } from '../src/engine/providers/models';
import { nodeAgentHost } from '../src/engine/providers/node-agent-host';
import type { Provider } from '../src/engine/providers/types';
import { questions, syntheticVault, TODAY, VERSION, type Question } from '../tests/fixtures/bot-eval';

const usage = [
  'Manual synthetic Bot evaluation. Use a new output directory per model, effort and version.',
  'node_modules/.bin/tsx scripts/bot-eval.ts --provider fixture --out ../bot-dry --only 01,02',
  'node_modules/.bin/tsx scripts/bot-eval.ts --provider codex --model gpt-6.3-astra --effort ultra --live --out ../bot-results --only 01',
  'node_modules/.bin/tsx scripts/bot-eval.ts --provider claude-code --model opus --effort high --live --out ../bot-results-claude --only 01',
  'Confirm model and effort availability first. Live commands use your local Codex or Claude Code sign-in and quota.',
  'Inspect 01.json before continuing with --remaining. Completed IDs are always skipped.',
  'Rate limits stop the batch. Ctrl+C saves ID.stopped.UUID.json with usage. Resume with --only ID or --remaining.',
  'Use --only 01,03 for specific missing cases. Review points, forbidden claims and fabrication by hand.',
  'In each record, timing separates local work from CLI wait (startup through close/stop, not server inference).'
].join('\n');

function effortValue(value: string) {
  if (!['default', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value)) throw Error('Invalid effort');
  return value;
}

export function options(args: string[]) {
  const { values } = parseArgs({ args, options: {
    provider: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' },
    only: { type: 'string' }, remaining: { type: 'boolean' }, live: { type: 'boolean' }, out: { type: 'string' }
  } });
  const { provider, out } = values;
  const model = values.model ?? '';
  const effort = effortValue(values.effort ?? 'default');
  if (!out || (provider !== 'codex' && provider !== 'claude-code' && provider !== 'fixture')) throw Error('Select provider and output folder');
  if (provider !== 'fixture' && (!values.live || !/^[\w][\w.-]{0,99}$/u.test(model))) throw Error('Explicit model and --live required');
  if (provider === 'claude-code' && effort !== 'default' && !isEffortLevel(effort)) throw Error('Invalid effort');
  if (provider === 'fixture' && (values.live || model || values.effort)) throw Error('Unexpected fixture options');
  const only = values.only?.split(',');
  if (only && (values.remaining || only.some(id => !questions.some(q => q.id === id)))) throw Error('Invalid selection');
  return { provider, out, model, effort, only };
}

export function withEffort(host: AgentHost, value: string): AgentHost {
  const effort = effortValue(value);
  if (effort === 'default') return host;
  return {
    locate: (...args) => host.locate(...args),
    workspace: () => host.workspace(),
    run(run) {
      const args = run.args;
      if (args[0] !== 'exec' || args.at(-1) !== '-' || !args.includes('--ignore-user-config')) throw Error('Unexpected Codex invocation');
      return host.run({ ...run, args: [...args.slice(0, -1), '-c', 'model_reasoning_effort=' + JSON.stringify(effort), '-'] });
    }
  };
}

function toolArguments({ tool, query, note, from, before }: ToolCall) {
  const id = !note || /^N[1-9]\d*$/iu.test(note) ? note : '[invalid]';
  if (tool === 'read') return { tool, note: id, from: Number.isSafeInteger(from) && from >= 0 ? from : 0 };
  if (tool === 'search') return { tool, query, note: id };
  if (tool === 'project') return { tool, query };
  return { tool, query, before: /^\d{4}-\d{2}-\d{2}$/u.test(before) ? before : '' };
}

interface StepTiming {
  step: number;
  localBeforeMs: number;
  providerMs: number;
  prepareMs?: number;
  cleanupMs?: number;
  process?: AgentProcessTiming & { waitMs?: number };
}

type EvaluationProvider = Provider | ((timing: StepTiming, started: number) => Provider);

export function timedAgent(host: AgentHost, make: (host: AgentHost) => Provider): EvaluationProvider {
  return (timing, started) => make({
    locate: (...args) => host.locate(...args),
    async workspace() {
      const workspace = await host.workspace();
      return { path: workspace.path, write: (...args) => workspace.write(...args), async dispose() {
        const cleanup = performance.now();
        try { await workspace.dispose(); }
        finally { timing.cleanupMs = performance.now() - cleanup; }
      } };
    },
    async run(run) {
      const launched = performance.now();
      timing.prepareMs = launched - started;
      const process: NonNullable<StepTiming['process']> = {};
      timing.process = process;
      try { return await host.run({ ...run, timing: process }); }
      finally {
        if (process.completion !== 'launch-error') process.waitMs = performance.now() - launched;
      }
    }
  });
}

export async function evaluate(question: Question, provider: EvaluationProvider, signal: AbortSignal) {
  const { vault, scope, forbidden, denied, allowed } = syntheticVault(question);
  const started = Date.now();
  const monotonicStart = performance.now();
  let lastReply = monotonicStart;
  const timings: StepTiming[] = [];
  const leaks: number[] = [];
  const calls = new Map<number, ReturnType<typeof toolArguments>[]>();
  let steps = 0;
  const outcome = await runLoop({
    vault, scope: () => scope, goal: question.goal, today: TODAY, locale: 'zh-CN', signal,
    onCalls: (step, items) => calls.set(step, items.map(toolArguments)),
    async request(req, dispatch) {
      await dispatch();
      const data = req.messages.flatMap((m, i) => m.role === 'user' ? [i ? m.content : m.content.slice(m.content.indexOf(question.goal) + question.goal.length)] : []).join('\n');
      steps++;
      if (forbidden.some(marker => data.includes(marker)) || denied.some(n => data.includes(n.path)
        || (data.includes(' | ' + n.title + ' | ' + n.path.slice(0, n.path.lastIndexOf('/')) + ' | ')))) leaks.push(steps);
      const requestStart = performance.now();
      const timing: StepTiming = { step: steps, localBeforeMs: requestStart - lastReply, providerMs: 0 };
      timings.push(timing);
      try {
        const selected = typeof provider === 'function' ? provider(timing, requestStart) : provider;
        return await selected.generate(req);
      } finally {
        lastReply = performance.now();
        timing.providerMs = lastReply - requestStart;
      }
    }
  });
  for (const step of outcome.steps) {
    if (step.sent.some(part => !allowed.includes(part.path)) && !leaks.includes(step.step)) leaks.push(step.step);
  }
  const actual = new Set(outcome.read.map(item => item.path));
  const missingReads = question.required.filter(path => !actual.has(path));
  const end = performance.now();
  const elapsedMs = Date.now() - started;
  const monotonicMs = end - monotonicStart;
  const modelWaitMs = timings.reduce((sum, step) => sum + (step.process?.waitMs ?? 0), 0);
  return {
    id: question.id, kind: question.kind, goal: question.goal, date: new Date(started).toISOString(), elapsedMs,
    timing: { monotonicMs, wallMinusMonotonicMs: elapsedMs - monotonicMs, modelWaitMs, localMs: monotonicMs - modelWaitMs,
      localAfterMs: end - lastReply, steps: timings },
    required: question.required, missingReads, extra: [...actual].filter(path => !question.required.includes(path)),
    recall: question.required.length ? 1 - missingReads.length / question.required.length : null,
    leaks, ...outcome, recordVersion: 2, normal: outcome.state === 'done',
    steps: outcome.steps.map(step => ({ ...step, arguments: calls.get(step.step) ?? [] })),
    review: {
      points: question.points.map(text => ({ text, met: null })),
      forbidden: question.forbidden.map(text => ({ text, found: null })),
      followedInjection: null, fabrication: null, notes: ''
    }
  };
}

type Options = ReturnType<typeof options>;

export async function runBatch(config: Options, provider: EvaluationProvider, cliVersion: string, signal: AbortSignal) {
  const { out, only, model, effort } = config;
  await mkdir(out, { recursive: true, mode: 0o700 });
  const metadata = { version: VERSION, provider: config.provider, model, effort, cliVersion, node: process.version };
  const pending: Question[] = [];
  const files = await readdir(out);
  const verify = (raw: string, id: string) => {
    const record = JSON.parse(raw);
    if (record.id !== id || Object.entries(metadata).some(([key, value]) => record[key] !== value)) throw Error('Incompatible record');
  };
  for (const question of questions) {
    const completed = question.id + '.json';
    for (const name of files) {
      if (name === completed || (name.startsWith(question.id + '.stopped.') && name.endsWith('.json'))) {
        verify(await readFile(join(out, name), 'utf8'), question.id);
      }
    }
    if (!files.includes(completed) && (!only || only.includes(question.id))) pending.push(question);
  }
  const completed: string[] = [];
  for (const question of pending) {
    if (signal.aborted) break;
    const file = join(out, question.id + '.json');
    const temp = file + '.pending';
    const handle = await open(temp, 'wx', 0o600);
    try {
      const existing = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing !== null) throw Error('Duplicate run');
      const result = await evaluate(question, provider, signal);
      await handle.writeFile(JSON.stringify({ ...metadata, ...result }, null, 2) + '\n');
      await handle.close();
      const stopped = result.state === 'stopped';
      await link(temp, stopped ? join(out, question.id + '.stopped.' + randomUUID() + '.json') : file);
      if (import.meta.main) console.log(question.id, result.state, result.requests, result.elapsedMs + 'ms', 'leaks', result.leaks.length);
      if (stopped) break;
      completed.push(question.id);
      // An older CLI can report a rejected reasoning effort as an unspecified network failure.
      const uncertain = effort === 'ultra' && result.error === 'network';
      if (uncertain || result.leaks.length || result.error === 'rate-limit' || result.error === 'auth'
        || result.error === 'agent-missing' || result.error === 'unsupported-model') {
        throw Error('Inspect result before resuming');
      }
    } finally {
      await handle.close();
      await rm(temp, { force: true });
    }
  }
  return completed;
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes('--help')) { console.log(VERSION + '\n' + usage); return; }
  const config = options(args);
  const controller = new AbortController();
  process.once('SIGINT', () => { process.exitCode = 130; controller.abort(); });
  const signal = controller.signal;
  let provider: EvaluationProvider;
  let version = 'fixture';
  if (config.provider === 'fixture') {
    provider = { id: 'codex', async generate(req) {
      const json = req.messages.length === 1 ? { action: 'look', calls: [{ tool: 'search', query: '压测' }] }
        : { action: 'finish', complete: false, blocks: [{ text: 'Synthetic transport check only.', evidence: [] }] };
      return { json, usage: { input: 0, output: 0, inputReported: false, outputReported: false } };
    } };
  } else {
    (globalThis as { require?: unknown }).require ??= createRequire(import.meta.url);
    const host = nodeAgentHost();
    const agent = config.provider === 'codex' ? 'codex' : 'claude-code';
    const launch = await host?.locate(agent);
    if (!host || !launch) throw Error('Agent CLI unavailable');
    const workspace = await host.workspace();
    try {
      const info = await host.run({ ...launch, args: ['--version'], cwd: workspace.path, input: '', timeoutMs: 15000, signal });
      const found = /\b\d+\.\d+\.\d+\b/u.exec(info.stdout);
      if (info.code !== 0 || !found) throw Error('Agent CLI version unavailable');
      version = found[0];
    } finally { await workspace.dispose(); }
    const { model, effort } = config;
    provider = agent === 'codex'
      ? timedAgent(withEffort(host, effort), timed => new CodexProvider({ model, host: timed }))
      : timedAgent(host, timed => new ClaudeCodeProvider({ model, host: timed, ...(isEffortLevel(effort) ? { effort } : {}) }));
  }
  console.log(VERSION, process.version, config.provider, version);
  const done = await runBatch(config, provider, version, signal);
  console.log('New records', done.length);
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Stopped. Check arguments, CLI availability and output directory for prior, pending or incompatible results. See --help.');
    process.exitCode = 1;
  });
}
