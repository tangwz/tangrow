import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate as drain } from 'node:timers/promises';
import { evaluate, timedAgent, withEffort } from '../scripts/bot-eval';
import { CodexProvider } from '../src/engine/providers/agents';
import { nodeAgentHost } from '../src/engine/providers/node-agent-host';
import { questions } from './fixtures/bot-eval';

// #221: the published measurement is for an entire question. The first
// two replies and all delays here are synthetic, not a trace of that run.
const question = questions.find(q => q.id === '17')!;
const reportedMs = 3_317_771;

function processStub() {
  const signals: string[] = [];
  const stdout = new PassThrough();
  const child = new EventEmitter();
  return Object.assign(child, {
    stdout, signals, exitCode: null, signalCode: null,
    kill(signal: string) { signals.push(signal); },
    reply(json: unknown) {
      stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(json) } }));
      child.emit('close', 0, null);
    }
  });
}

// Keep the real desktop timeout, signal and close handlers. No executable,
// environment, file or network access is needed by the simulated launch.
function fixture(t: TestContext, dispose = async () => {}, prepareMs = 0) {
  const children: ReturnType<typeof processStub>[] = [];
  const modules: Record<string, unknown> = {
    fs: {}, os: { homedir: () => '' }, path: {},
    child_process: { spawn() { const child = processStub(); children.push(child); return child; } }
  };
  const globals = globalThis as { require?: unknown };
  const previous = Object.getOwnPropertyDescriptor(globals, 'require');
  const host = (() => {
    globals.require = (name: string) => modules[name];
    try { return nodeAgentHost(); }
    finally {
      if (previous) Object.defineProperty(globals, 'require', previous);
      else delete globals.require;
    }
  })();
  assert.ok(host);
  host.locate = async () => ({ command: 'simulated', env: {} });
  host.workspace = async () => ({ path: '.', write: async name => { advance(prepareMs); return name; }, dispose });
  const provider = timedAgent(withEffort(host, 'max'), timed => new CodexProvider({ model: 'simulated', host: timed }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wall = Date.UTC(2026, 11, 26);
  let monotonic = 0;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const controller = new AbortController();
  let settled = false;
  const result = evaluate(question, provider, controller.signal).then(value => { settled = true; return value; });

  function advance(ms: number, wallMs = ms, monotonicMs = ms) {
    wall += wallMs;
    monotonic += monotonicMs;
    t.mock.timers.tick(ms);
  }
  async function step(number: number) {
    await drain();
    assert.equal(settled, false);
    assert.equal(children.length, number);
    return children[number - 1]!;
  }
  async function third() {
    const first = await step(1);
    advance(10_000);
    first.reply({ action: 'look', calls: [{ tool: 'search', query: '总量' }] });
    const second = await step(2);
    advance(20_000);
    second.reply({ action: 'look', calls: [{ tool: 'read', note: 'N1' }] });
    return step(3);
  }
  return { result, children, advance, step, third, controller };
}

function checkFailure(result: Awaited<ReturnType<typeof evaluate>>, elapsedMs: number) {
  assert.equal(result.state, 'error');
  assert.equal(result.error, 'network');
  assert.equal(result.elapsedMs, elapsedMs);
  assert.equal(result.requests, 3);
  assert.deepEqual(result.steps.map(s => s.calls), [['search'], ['read'], []]);
  assert.ok(result.steps[2]!.sent.length);
  assert.deepEqual(result.leaks, []);
}

// Describe the current measurement, without prescribing an acceptable wait.
// An offset models elapsed wall time with no corresponding timer progress.
// This is not a claim about any particular OS's sleep or wake behaviour.
for (const offset of [0, reportedMs - 332_017]) {
  test('Q17: a silent third CLI is stopped after 300 + 2 seconds of timer progress, wall offset ' + offset, async t => {
    const f = fixture(t);
    const child = await f.third();
    f.advance(299_999, 299_999 + offset);
    await f.step(3);
    assert.deepEqual(child.signals, []);
    f.advance(1, 18, 18);
    assert.deepEqual(child.signals, ['SIGTERM']);
    f.advance(1_999);
    await f.step(3);
    assert.deepEqual(child.signals, ['SIGTERM']);
    f.advance(1);
    const result = await f.result;
    checkFailure(result, 332_017 + offset);
    const { timing } = result;
    assert.equal(timing.wallMinusMonotonicMs, offset);
    assert.equal(timing.monotonicMs, 332_017);
    assert.equal(timing.modelWaitMs, 332_017);
    assert.equal(timing.localMs, 0);
    assert.deepEqual(timing.steps[2]?.process, { waitMs: 302_017, timeoutLateMs: 17,
      completion: 'force-stop', exitCode: null, exitSignal: null });
    t.diagnostic(JSON.stringify({ elapsedMs: result.elapsedMs, timing }));
    assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(f.children.length, 3);
  });
}

test('Q17: a failed close before the timer can give the same wall time without a timeout', async t => {
  const f = fixture(t);
  const child = await f.third();
  f.advance(1_000, reportedMs - 30_000);
  child.emit('close', 1, null);
  const result = await f.result;
  checkFailure(result, reportedMs);
  assert.equal(result.timing.wallMinusMonotonicMs, reportedMs - 31_000);
  assert.deepEqual(result.timing.steps[2]?.process, { waitMs: 1_000, completion: 'close', exitCode: 1, exitSignal: null });
  t.diagnostic(JSON.stringify({ elapsedMs: result.elapsedMs, timing: result.timing }));
  assert.deepEqual(child.signals, []);
});

test('Q17: workspace cleanup after an error is outside the CLI timer', async t => {
  let release!: () => void;
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  let disposals = 0;
  const f = fixture(t, async () => { if (++disposals === 3) await cleanup; }, 10);
  const child = await f.third();
  child.emit('close', 1, null);
  await drain();
  assert.equal(disposals, 3);
  f.advance(reportedMs - 30_030);
  await f.step(3);
  assert.deepEqual(child.signals, []);
  release();
  const result = await f.result;
  checkFailure(result, reportedMs);
  assert.equal(result.timing.modelWaitMs, 30_000);
  assert.equal(result.timing.localMs, reportedMs - 30_000);
  assert.equal(result.timing.steps[2]?.prepareMs, 10);
  assert.equal(result.timing.steps[2]?.cleanupMs, reportedMs - 30_030);
  t.diagnostic(JSON.stringify({ elapsedMs: result.elapsedMs, timing: result.timing }));
});

test('Q17: stopping a silent CLI does not start a retry or count as network failure', async t => {
  const f = fixture(t);
  const child = await f.third();
  f.controller.abort();
  assert.deepEqual(child.signals, ['SIGTERM']);
  f.advance(2_000);
  const result = await f.result;
  assert.equal(result.state, 'stopped');
  assert.equal(result.error, undefined);
  assert.equal(result.requests, 3);
  assert.equal(f.children.length, 3);
  assert.equal(result.elapsedMs, 32_000);
  assert.deepEqual(result.timing.steps[2]?.process, { waitMs: 2_000, completion: 'force-stop', exitCode: null, exitSignal: null });
  t.diagnostic(JSON.stringify({ state: result.state, elapsedMs: result.elapsedMs, timing: result.timing }));
});

test('Q17: records a termination signal, not a timeout, on close', async t => {
  const f = fixture(t);
  const child = await f.step(1);
  f.advance(100);
  child.emit('close', null, 'SIGTERM');
  const result = await f.result;
  assert.equal(result.state, 'error');
  assert.deepEqual(result.timing.steps[0]?.process, { waitMs: 100, completion: 'close', exitCode: null, exitSignal: 'SIGTERM' });
});

test('Q17: a timer firing during manual stop is not the cause of shutdown', async t => {
  const f = fixture(t);
  const child = await f.step(1);
  f.advance(299_999);
  f.controller.abort();
  f.advance(1);
  child.emit('close', null, 'SIGTERM');
  const result = await f.result;
  assert.equal(result.state, 'stopped');
  assert.deepEqual(result.timing.steps[0]?.process, { waitMs: 300_000, completion: 'close', exitCode: null, exitSignal: 'SIGTERM' });
});

test('Q17: a launch error does not count as model wait or expose error text', async t => {
  const f = fixture(t);
  const child = await f.step(1);
  f.advance(100);
  child.emit('error', new Error('synthetic private text'));
  const result = await f.result;
  assert.equal(result.error, 'agent-missing');
  assert.equal(result.timing.modelWaitMs, 0);
  assert.equal(result.timing.localMs, 100);
  assert.deepEqual(result.timing.steps[0]?.process, { completion: 'launch-error' });
});

test('Q17: a failed stop signal after spawn retains the observed CLI wait', async t => {
  const f = fixture(t);
  const child = await f.step(1);
  child.emit('spawn');
  child.kill = () => { child.emit('error', new Error('synthetic stop failure')); };
  f.advance(300_000);
  const result = await f.result;
  assert.equal(result.error, 'agent-missing');
  assert.equal(result.timing.modelWaitMs, 300_000);
  assert.equal(result.timing.localMs, 0);
  assert.deepEqual(result.timing.steps[0]?.process, { waitMs: 300_000, completion: 'process-error', timeoutLateMs: 0 });
});

test('Q17 control: twelve sequential replies below the per-process timeout can exceed 55 minutes', async t => {
  const f = fixture(t);
  for (let i = 1; i <= 11; i++) {
    const child = await f.step(i);
    f.advance(275_000);
    child.reply({ action: 'look', calls: [{ tool: 'search', query: '总量' }] });
  }
  const last = await f.step(12);
  f.advance(292_771);
  last.reply({ action: 'finish', complete: true, blocks: [{ text: 'Synthetic result', evidence: [] }] });
  const result = await f.result;
  assert.equal(result.state, 'done');
  assert.equal(result.requests, 12);
  assert.equal(result.elapsedMs, reportedMs);
  assert.deepEqual(f.children.flatMap(child => child.signals), []);
});
