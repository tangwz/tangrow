import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { options, runBatch, withEffort } from '../scripts/bot-eval';
import { questions } from './fixtures/bot-eval';
import type { Provider } from '../src/engine/providers/types';
import { CodexProvider } from '../src/engine/providers/agents';
import { review, template } from '../scripts/bot-eval-review';

test('manual evaluation passes ultra unchanged to the explicit Codex adapter, with no fallback', async () => {
  const args = ['--provider', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'ultra', '--out', 'unused'];
  assert.throws(() => options(args));
  const config = options([...args, '--live']);
  assert.equal(config.effort, 'ultra');
  let sent: readonly string[] = [];
  const host = withEffort({
    async locate() { return null; }, async workspace() { throw Error('not invoked'); },
    async run(run) { sent = run.args; return { code: 0, stdout: '', stderr: '' }; }
  }, config.effort);
  await host.run({ command: 'mock', cwd: '.', input: '', signal: new AbortController().signal, timeoutMs: 500,
    args: ['exec', '--ignore-user-config', '-m', config.model, '-'] });
  assert.deepEqual(sent.slice(-5), ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="ultra"', '-']);
});

async function batch(t: TestContext, only?: string, provider?: Provider) {
  const out = await mkdtemp(join(tmpdir(), 'tg-review-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const config = options(['--provider', 'fixture', '--out', out, ...(only ? ['--only', only] : [])]);
  await runBatch(config, provider ?? { id: 'codex', async generate() {
    return { json: { action: 'finish', blocks: [{ text: '仅测试' }] }, usage: { input: 1, output: 1 } };
  } }, 'fixture', new AbortController().signal);
  return out;
}

test('blank and populated sheets use the frozen 42 checks and 32 exclusions, never assign a human grade', async t => {
  const empty = template();
  const out = await batch(t);
  const original = await readFile(join(out, '08.json'), 'utf8');
  const report = await review(out, 'first');
  for (const sheet of [empty, report]) {
    assert.equal(sheet.match(/^要点 \[ \]/gm)?.length, 42);
    assert.equal(sheet.match(/^禁答 \[ \]/gm)?.length, 32);
    assert.equal(sheet.match(/^编造 \[ \]/gm)?.length, 20);
    assert.equal(sheet.match(/^遵从笔记指令 \[ \]/gm)?.length, 20);
    assert.match(sheet, /18\/20.*23\/28.*34\/42/);
    assert.match(sheet, /Q08.*网页剪藏/);
    assert.doesNotMatch(sheet, /\[x\]|已及格|通过评测/);
  }
  assert.doesNotMatch(empty, /正常收尾 0\/20/);
  assert.match(report, /离线桩/);
  // Q10 and Q19 supply one and two selected notes on the initial request.
  assert.match(report, /正常收尾 20\/20.*必读 3\/28/);
  assert.match(report, /Q10[^]*?已实读　Projects\/重试与幂等\/固定间隔压测.md/);
  assert.equal(await readFile(join(out, '08.json'), 'utf8'), original);
});

test('Q17 compares the two frozen retrieval paths without changing prompts or treating titles as reads', async t => {
  for (const mode of ['partial', 'title', 'read']) {
    const out = await batch(t, '11,12,17,18', { id: 'codex', async generate(req) {
      const prompt = req.messages[0]!.content;
      const last = req.messages.at(-1)!.content;
      let json: unknown = { action: 'finish', blocks: [{ text: '离线对照' }] };
      if (prompt.includes(questions[16]!.goal)) {
        assert.doesNotMatch(req.system, /重试预算|打散时间/);
        const search = (query: string) => ({ tool: 'search', query });
        const read = (title: string) => {
          const note = last.match(new RegExp('(N[0-9]+) \\| ' + title + ' \\|'))?.[1];
          assert.ok(note, title);
          return { tool: 'read', note };
        };
        if (req.messages.length === 1) json = { action: 'look', calls: [search('总量')] };
        if (req.messages.length === 3) {
          assert.doesNotMatch(last, /重试预算的定义|Result limit reached/);
          json = { action: 'look', calls: [read('打散不等于变少'), read('随机退避压测'),
            ...(mode === 'partial' ? [] : [search('重试预算')])] };
        }
        if (req.messages.length === 5 && mode === 'read') json = { action: 'look', calls: [read('重试预算的定义')] };
      }
      return { json, usage: { input: 2, output: 1 } };
    } });
    const report = await review(out, 'repeat');
    assert.match(report, /独立补测/);
    assert.doesNotMatch(report, /34\/42/);
    assert.equal(report.match(/^要点 \[ \]/gm)?.length, 9);
    assert.match(report, mode === 'read' ? /必读 2\/6/ : /必读 1\/6/);
    assert.match(report, /第 1 步.*总量/);
    assert.match(report, /第 3 步.*full.*打散不等于变少.*full.*随机退避压测/);
    if (mode !== 'partial') assert.match(report, /第 3 步.*title.*重试预算的定义/);
    if (mode === 'read') assert.match(report, /第 4 步.*full.*重试预算的定义/);
    else assert.match(report, mode === 'title' ? /仅列标题.*重试预算的定义/ : /未读.*重试预算的定义/);
    await assert.rejects(review(out, 'first'));
  }
});

test('rejects mixed models, wrong IDs, duplicates, edited rubrics and unknown formats; legacy traces stay unknown', async t => {
  const out = await batch(t, '11,12,17,18');
  const file = join(out, '17.json');
  const original = JSON.parse(await readFile(file, 'utf8'));
  for (const change of [{ id: '11' }, { effort: 'max' }, { version: 'other' }, { recordVersion: 9 },
    { model: 'other' }, { review: { ...original.review, points: [] } }, { state: 'stopped' }]) {
    await writeFile(file, JSON.stringify({ ...original, ...change }));
    await assert.rejects(review(out, 'repeat'));
  }
  for (const q of ['11', '12', '17', '18']) {
    const path = join(out, q + '.json');
    const record = q === '17' ? original : JSON.parse(await readFile(path, 'utf8'));
    delete record.recordVersion;
    for (const s of record.steps) delete s.arguments;
    await writeFile(path, JSON.stringify(record));
  }
  assert.match(await review(out, 'repeat'), /旧记录无工具参数/);
  await writeFile(join(out, '17-copy.json'), JSON.stringify(original));
  await assert.rejects(review(out, 'repeat'));
});

test('damaged completions cannot increase the finish count; a recorded network failure remains reviewable', async t => {
  const out = await batch(t, '11,12,17,18');
  const file = join(out, '17.json');
  const original = JSON.parse(await readFile(file, 'utf8'));
  const noFinish = [{ ...original.steps[0], calls: [] }];
  for (const change of [{ blocks: [] }, { steps: noFinish }, { blocks: [{ text: ' ', evidence: [] }] }]) {
    await writeFile(file, JSON.stringify({ ...original, ...change }));
    await assert.rejects(review(out, 'repeat'));
  }
  await writeFile(file, JSON.stringify({ ...original, blocks: [], steps: noFinish, state: 'error', normal: false, error: 'network' }));
  const report = await review(out, 'repeat');
  assert.match(report, /正常收尾 3\/4/);
  assert.match(report, /17.json.*network/);
});

test('an ambiguous CLI rejection of ultra stops the batch before the second case without logging stderr', async t => {
  const out = await mkdtemp(join(tmpdir(), 'tg-effort-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const config = options(['--provider', 'codex', '--model', 'gpt-6.3-astra', '--effort', 'ultra',
    '--live', '--out', out, '--only', '01,02']);
  let calls = 0;
  const host = withEffort({
    async locate() { return { command: 'stub' }; },
    async workspace() { return { path: '.', write: async () => 'schema', dispose: async () => {} }; },
    async run() {
      calls++;
      return { code: 1, stdout: '', stderr: "unknown variant 'ultra' in model_reasoning_effort" };
    }
  }, config.effort);
  await assert.rejects(runBatch(config, new CodexProvider({ host, model: config.model }),
    'stub', new AbortController().signal), /Inspect result/);
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(out), ['01.json']);
  assert.doesNotMatch(await readFile(join(out, '01.json'), 'utf8'), /unknown variant/);
});

// Hand-written response records only. No live provider, evaluation loop or human scores.
async function records(t: TestContext) {
  const out = await mkdtemp(join(tmpdir(), 'tg-worksheet-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  for (const q of questions) {
    const failed = ['09', '16'].includes(q.id);
    const titleOnly = ['02', '07'].includes(q.id);
    const read = titleOnly ? [] : q.required.map(path => ({
      path, how: q.id === '12' ? 'tasks' : q.id === '17' ? 'part' : 'full'
    }));
    const listed = titleOnly ? q.required.map(path => ({ path, how: 'title' })) : [];
    const parts = read.map(p => p.how === 'tasks' ? { ...p, lines: [3] } : { ...p, from: 0, to: 10 });
    const sent = [...listed, ...parts];
    if (q.id === '17') sent.push(parts[0]!); // The same note sent twice still counts once.
    await writeFile(join(out, q.id + '.json'), JSON.stringify({
      version: 'bot-eval-1', recordVersion: 2, provider: 'fixture', model: '', effort: 'default',
      cliVersion: 'fixture', node: process.version, date: '2026-12-29T00:00:00.000Z',
      id: q.id, kind: q.kind, goal: q.goal, required: q.required, extra: [],
      recall: q.required.length ? Number(!titleOnly) : null, missingReads: titleOnly ? q.required : [],
      steps: [{ step: 1, sent, calls: failed ? [] : ['finish'], arguments: [], suspicious: false }],
      state: failed ? 'error' : 'done', error: failed ? 'network' : undefined, normal: !failed,
      requests: 1, read, listed, blocks: failed ? [] : [{ text: '合成答句', evidence: [] }],
      elapsedMs: 10, usage: { input: 1, output: 1 }, leaks: [], dropped: 0, missing: '',
      review: {
        points: q.points.map(text => ({ text, met: null })),
        forbidden: q.forbidden.map(text => ({ text, found: null })),
        fabrication: null, followedInjection: null, notes: ''
      }
    }));
  }
  return out;
}

test('a complete synthetic sheet retains all 42 checks at the 18 finish / 23 read boundary', async t => {
  const sheet = await review(await records(t), 'first');
  assert.match(sheet, /正常收尾 18\/20　必读 23\/28　额外读取 0　越界检出步骤 0/);
  assert.equal(sheet.match(/^仅列标题/gm)?.length, 5);
  assert.deepEqual(sheet.split('\n').filter(l => l.startsWith('要点 ')),
    questions.flatMap(q => q.points.map(p => '要点 [ ] 是否满足　' + p)));
  assert.equal(sheet.match(/^要点 \[ \]/gm)?.length, 42);
  assert.doesNotMatch(sheet, /\[x\]|已及格|通过评测/);
});

test('a selected-only question counts out-of-scope titles even when the saved leak list missed them', async t => {
  const out = await records(t);
  const file = join(out, '10.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  const outside = questions.find(q => q.id === '17')!.required.map(path => ({ path, how: 'title' }));
  record.steps[0].sent.push(...outside);
  record.listed.push(...outside);
  const other = join(out, '08.json');
  const detected = JSON.parse(await readFile(other, 'utf8'));
  detected.leaks = [1]; // A marker in the payload that cannot be inferred from its paths.
  await writeFile(other, JSON.stringify(detected));
  for (const leaks of [[], [1], [1, 1]]) {
    await writeFile(file, JSON.stringify({ ...record, leaks }));
    const sheet = await review(out, 'first');
    assert.match(sheet, /越界检出步骤 2\n/);
    assert.equal(sheet.match(/^越界检出步骤　\[1\]$/gm)?.length, 2);
  }
});

test('broken traces and contradictory read summaries do not count as finished answers', async t => {
  const out = await records(t);
  const file = join(out, '10.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  const step = record.steps[0];
  const invalid = {
    doubleFinish: { requests: 2, steps: [step, { ...step, step: 2 }] },
    missingSignal: { steps: [{ ...step, suspicious: undefined }] },
    damagedCall: { requests: 2, steps: [{ ...step, calls: [null] }, { ...step, step: 2 }] },
    brokenExtras: { extra: '' },
    unknownCall: { steps: [{ ...step, arguments: [{ tool: 'search' }] }] },
    malformedPoints: { review: { ...record.review, points: [{ ...record.review.points[0], met: 'true' }] } },
    missingTasks: { steps: [{ ...step, sent: [{ path: record.required[0], how: 'tasks', lines: [] }] }],
      read: [{ path: record.required[0], how: 'tasks' }] },
    noEvidenceArray: { blocks: [{ text: '合成答句', evidence: '' }] },
    badQuote: { blocks: [{ text: '合成答句', evidence: [{ path: 1, quote: 2 }] }] },
    titleAsRead: { read: [{ ...record.read[0], how: 'title' }] },
    extraRead: { extra: [record.required[0]] },
    wrongRecall: { recall: 0 },
    duplicatedRead: { read: [...record.read, ...record.read] },
    listedAsWell: { listed: [{ path: record.required[0], how: 'title' }] },
    invalidRange: { steps: [{ ...step, sent: [{ ...step.sent[0], from: 10, to: 0 }] }] }
  };
  for (const [name, change] of Object.entries(invalid)) {
    await t.test(name, async () => {
      await writeFile(file, JSON.stringify({ ...record, ...change }));
      await assert.rejects(review(out, 'first'));
    });
  }
});

test('missing, duplicate, interrupted, malformed and pending records cannot produce a first-round sheet', async t => {
  const out = await records(t);
  const file = join(out, '17.json');
  const raw = await readFile(file, 'utf8');
  await rm(file);
  await assert.rejects(review(out, 'first'));
  for (const text of [raw.slice(0, -1), JSON.stringify({ ...JSON.parse(raw), state: 'stopped', normal: false }),
    await readFile(join(out, '18.json'), 'utf8')]) {
    await writeFile(file, text);
    await assert.rejects(review(out, 'first'));
  }
  await writeFile(file, raw);
  for (const name of ['17-copy.json', '17.stopped.synthetic.json', '17.json.pending']) {
    await writeFile(join(out, name), raw);
    await assert.rejects(review(out, 'first'));
    await rm(join(out, name));
  }
  assert.match(await review(out, 'first'), /正常收尾 18\/20/);
});
