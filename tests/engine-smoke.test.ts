// Offline coverage of the live engine smoke harness (scripts/engine-smoke.ts): every task runs end to end through a
// stub transport with model-shaped replies, including the deviations real JSON-mode replies show.

import assert from 'node:assert/strict';
import test from 'node:test';
import { main, redact, SMOKE_PATHS as P, type CliDeps } from '../scripts/engine-smoke';
import type { HttpRequest } from '../src/engine/providers/openai-compatible';

const KEY = 'sk-smoketest0123456789abcdef';

type Reply = (system: string, data: string) => unknown;

/** Replies the way DeepSeek-style JSON mode often does: fenced, with extra fields and missing optional ones. */
const GOOD: Record<string, Reply> = {
  para: () => '```json\n' + JSON.stringify({
    items: [
      { path: P.capture, action: 'distill', reason: '这是一个值得写成卡片的想法。', confidence: 'high', extra: '模型多给的字段' },
      { path: P.errand, action: 'task', title: '给设计组回邮件：确认发布页截图终稿', project: P.project, reason: '这是一件要做的事。', confidence: 'high' },
      { path: P.plain, action: 'project', project: P.project, reason: '周会记录属于发布项目。', confidence: 'medium' }
    ]
  }) + '\n```',
  distill: () => ({
    cards: [{
      title: '重试为什么需要稳定的操作 ID？', body: '网络超时后重试可能重复写入；用稳定的操作 ID 和回执表，重复请求返回第一次的结果。',
      reason: '速记里的核心论点。', confidence: 'high', duplicateOf: '',
      connections: [{ path: P.idempotent, relation: 'supports', note: '操作 ID 是实现幂等写入的手段。' }]
    }]
  }),
  review: () => `好的，以下是回顾：\n${JSON.stringify({
    review: '**今天记了什么**\n- [[00-Inbox/重试要带操作 ID]] 记下了重试去重的想法。\n\n**值得展开的想法**\n- 回执表和 [[50-Zettel/写入回执]] 可以合并成一张卡片。\n\n**明天的三件事**\n- 给设计组回邮件。\n- 补写回滚方案。\n- 把重试想法写成卡片。',
    reason: '基于今天的日记和两条速记。', confidence: 'high',
    nextSteps: [{ task: 'distill', path: P.capture, reason: '想法已经成形。' }, { task: 'file', path: P.errand, reason: '这是待办。' }]
  })}`,
  connect: () => ({
    connections: [
      { path: P.idempotent, relation: 'supports', reason: '稳定 ID 是幂等写入的前提。', confidence: 'high' },
      { path: P.receipt, relation: 'extends', reason: '回执表记录同一 ID 的结果。', confidence: 'medium', note: '多余字段' }
    ],
    hub: { path: P.hub, section: '机制', reason: '这张卡片讲的是可恢复工作流的机制。', confidence: 'high' }
  }),
  classify: () => ({
    topics: [
      { topicId: 'topic-1', newTitle: '', sources: [P.paper], reason: '论文讨论重试去重。', confidence: 'high' },
      { topicId: '', newTitle: '幂等键：由谁生成？', sources: [P.talk], reason: '演讲讨论幂等键的生成方。', confidence: 'medium' }
    ]
  }),
  periodic: (system) => ({
    review: system.includes('weekly review')
      ? '**本周推进了什么**\n- [[Journal/2026-12-10]] 整理了发布清单。\n\n**还没完成的**\n- [[10-Life/Tasks]] 里的回滚方案还没写。\n\n**下周的三件事**\n- 写回滚方案。\n- 定发布页截图。\n- 把重试想法写成卡片。'
      : '**本月推进了什么**\n- [[Journal/2026-12-07]] 定下了本周目标。\n\n**下个月的三件事**\n- 上线。\n- 复盘。\n- 休息。',
    reason: '基于本周期的日记和任务。', confidence: 'high', extra: '多余字段'
  }),
  tasks: (_system, data) => {
    const ids = [...data.matchAll(/\[(t\d+-\d+)\]/gu)].map((match) => match[1]!);
    return {
      today: [{ tasks: [ids[0]], reason: '明天到期。' }],
      decide: [{ tasks: [ids[0], ids[2]], reason: '两条任务看起来重复。' }, { tasks: [ids.at(-2)], reason: '已经过期很久。' }],
      drop: [{ tasks: [ids.at(-1)], reason: '很久没动过。' }]
    };
  },
  brief: () => ({
    goal: [{ text: '下周五上线新版本，发布页、回滚方案和公告都定稿。', notes: [P.project] }],
    status: [{ text: '发布日期已定，发布页文案写完。', notes: [P.project, P.projectPage] }],
    stuck: [{ text: '截图还在等设计组。', notes: [P.projectPage] }],
    next: [{ text: '补写回滚方案。', notes: [P.tasks] }]
  }),
  plan: () => ({
    tasks: [
      { text: '准备发布清单', reason: '已经有了。', confidence: 'high' },
      { text: '起草发布公告', reason: '公告还没开始。', confidence: 'high' },
      { text: '向设计组要截图终稿的时间', reason: '截图卡住了。', confidence: 'medium' }
    ]
  }),
  compile: (_system, data) => {
    const sources = [P.paper, P.talk].filter((path) => data.includes(`path="${path}"`));
    return {
      summary: { text: '重试需要服务端去重，回执表是常见做法。', sources },
      points: sources.map((path) => ({ text: '回执需要持久化并设置过期时间。', sources: [path] })),
      disagreements: [], relatedTopics: data.includes('"topic-1"') && !data.includes(`path="${P.topic}"`) ? ['topic-1'] : [],
      reason: '综合了本批素材。', confidence: 'high'
    };
  }
};

function route(system: string): keyof typeof GOOD {
  if (system.startsWith('You help the user file')) return 'para';
  if (system.startsWith('You help the user distill')) return 'distill';
  if (system.startsWith('You help the user close their day')) return 'review';
  if (system.startsWith('Suggest links')) return 'connect';
  if (system.startsWith('Classify')) return 'classify';
  if (system.startsWith('You help the user look back')) return 'periodic';
  if (system.startsWith('You help the user review the open tasks')) return 'tasks';
  if (system.startsWith('You brief')) return 'brief';
  if (system.startsWith('You break')) return 'plan';
  return 'compile';
}

function stub(replies: Partial<Record<keyof typeof GOOD, Reply>> = {}) {
  const requests: Array<HttpRequest & { parsed: { model: string; response_format: { type: string }; messages: Array<{ content: string }> } }> = [];
  const lines: string[] = [];
  const saved = new Map<string, string>();
  let tick = 0;
  const deps = (env: Record<string, string>): CliDeps => ({
    env, print: (line) => lines.push(line), clock: () => (tick += 5),
    save: async (dir, name, content) => { saved.set(`${dir}/${name}`, content); },
    transport: async (request) => {
      const parsed = JSON.parse(request.body);
      requests.push({ ...request, parsed });
      const system = parsed.messages[0].content as string;
      const kind = route(system);
      const reply = (replies[kind] ?? GOOD[kind])!;
      const value = reply(system, parsed.messages[1].content);
      const content = typeof value === 'string' ? value : JSON.stringify(value);
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 300 } }) };
    }
  });
  return { requests, lines, saved, deps };
}

test('every task passes end to end with fenced, padded and Chinese-punctuated JSON-mode replies', async () => {
  const run = stub();
  const code = await main(['--service', 'deepseek', '--record', 'out'],
    run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY, TANGROW_SMOKE_DEEPSEEK_MODEL: 'deepseek-v4-pro, deepseek-flash' }));
  assert.equal(code, 0, run.lines.join('\n'));
  assert.equal(run.lines.length, 22);
  for (const line of run.lines) assert.match(line, /^ok {3}deepseek/u, line);
  const tasks = run.lines.slice(0, 11).map((line) => line.split(/\s+/u)[3]);
  assert.deepEqual(tasks, ['para-file', 'distill-cards', 'daily-review', 'connect-card', 'wiki-compile:classify', 'wiki-compile:compile',
    'weekly-review', 'monthly-review', 'task-review', 'project-brief', 'project-plan']);
  assert.match(run.lines[3]!, /entries=3 proposed=3 kept=3/u);
  assert.match(run.lines[5]!, /entries=2 proposed=2 kept=2/u);
  // The weekly note is missing, so the review creates it; the monthly one exists.
  assert.match(run.lines[6]!, /entries=1 proposed=2 kept=2/u);
  assert.match(run.lines[7]!, /entries=1 proposed=1 kept=1/u);
  // Read-only results: every entry the model gave is kept as a result item; a task already in the notes is not proposed again.
  assert.match(run.lines[8]!, /entries=4 proposed=4 kept=4/u);
  assert.match(run.lines[9]!, /entries=4 proposed=4 kept=4/u);
  assert.match(run.lines[10]!, /entries=3 proposed=2 kept=2/u);
  assert.match(run.lines[0]!, /in=1200 out=300/u);
  // Both models ran, every request used DeepSeek's JSON mode and went to the hosted address.
  assert.deepEqual([...new Set(run.requests.map((request) => request.parsed.model))], ['deepseek-v4-pro', 'deepseek-flash']);
  assert.ok(run.requests.every((request) => request.parsed.response_format.type === 'json_object' && request.url === 'https://api.deepseek.com/chat/completions'));
  // Records hold the raw reply and parsed JSON, never the key.
  assert.equal(run.saved.size, 22);
  const para = JSON.parse(run.saved.get('out/deepseek__deepseek-v4-pro__para-file.json')!);
  assert.equal(para.status, 'ok');
  assert.match(para.replies[0].raw[0], /```json/u);
  assert.equal(para.replies[0].json.items.length, 3);
  for (const content of run.saved.values()) assert.ok(!content.includes(KEY));
});

test('rejected changes are reported as BAD with their reasons', async () => {
  const run = stub({
    connect: () => ({
      connections: [{ path: '50-Zettel/不存在.md', relation: 'supports', reason: '编造的路径。', confidence: 'high' },
        { path: P.idempotent, relation: 'supports', reason: '[[链接]] 不允许出现在理由里', confidence: 'high' }],
      hub: null
    }),
    para: () => ({ items: [{ path: P.errand, action: 'note', title: '回邮件', body: '内容', destination: '99-Elsewhere', reason: '放到别处。', confidence: 'low' }] })
  });
  const code = await main(['--task', 'connect-card,para-file'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY }));
  assert.equal(code, 1);
  assert.equal(run.lines.length, 2);
  assert.match(run.lines[0]!, /^BAD .*para-file .*entries=1 proposed=0 kept=0 .*reply-mapped-to-no-changes/u);
  assert.match(run.lines[1]!, /^BAD .*connect-card .*entries=2 proposed=0 kept=0 .*reply-mapped-to-no-changes/u);
});

test('service errors are FAIL rows with the key redacted', async () => {
  const run = stub();
  const deps = run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY });
  deps.transport = async () => ({ status: 500, text: JSON.stringify({ error: { message: `upstream rejected key ${KEY} (Bearer ${KEY})` } }) });
  const code = await main(['--task', 'distill-cards,wiki-compile'], deps);
  assert.equal(code, 1);
  assert.equal(run.lines.length, 2);
  assert.match(run.lines[0]!, /^FAIL .*distill-cards .*network: Model service error 500/u);
  assert.match(run.lines[1]!, /^FAIL .*wiki-compile:classify/u);
  for (const line of run.lines) assert.ok(!line.includes(KEY) && !line.includes('0123456789'), line);
});

test('a recorded failure with a bearer token is still valid JSON, with the token redacted', async () => {
  const run = stub();
  const deps = run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY });
  deps.transport = async () => ({ status: 401, text: JSON.stringify({ error: { message: 'Bad header: Bearer abc.def' } }) });
  assert.equal(await main(['--task', 'distill-cards', '--record', 'out'], deps), 1);
  assert.ok(run.saved.size > 0);
  for (const content of run.saved.values()) {
    const record = JSON.parse(content) as Record<string, unknown>;
    assert.ok(!content.includes('abc.def') && !content.includes(KEY), content);
    assert.equal(typeof record.status, 'string');
  }
});

test('without a key it prints usage and exits 2; unknown options also exit 2', async () => {
  const run = stub();
  assert.equal(await main([], run.deps({})), 2);
  assert.match(run.lines[0]!, /No keys set/u);
  assert.equal(await main(['--service', 'deepseek'], run.deps({ TANGROW_SMOKE_KIMI_KEY: KEY })), 2);
  assert.equal(await main(['--task', 'nope'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY })), 2);
  assert.equal(await main(['--locale', 'fr'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY })), 2);
  assert.equal(run.requests.length, 0);
});

test('service and task filters limit the requests', async () => {
  const run = stub();
  const code = await main(['--service', 'kimi', '--task', 'daily-review', '--locale', 'en'],
    run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY, TANGROW_SMOKE_KIMI_KEY: 'sk-other-key-000000000' }));
  assert.equal(code, 0, run.lines.join('\n'));
  assert.equal(run.requests.length, 1);
  assert.match(run.requests[0]!.url, /moonshot/u);
  assert.match(run.requests[0]!.parsed.messages[0]!.content, /Write the review and reasons in English/u);
});

test('redact removes the key and key-shaped tokens', () => {
  assert.equal(redact(`a ${KEY} b`, [KEY]), 'a [key] b');
  assert.equal(redact('Authorization: Bearer abc.def', []), 'Authorization: Bearer [key]');
  assert.equal(redact('Incorrect API key provided: sk-abcdefghijklmn', []), 'Incorrect API key provided: sk-abc…[key]');
});

test('read-only tasks report invented task ids and empty results as BAD', async () => {
  const run = stub({
    tasks: () => ({ today: [{ tasks: ['t9-99'], reason: '编造的编号。' }], decide: [], drop: [] }),
    brief: () => ({ goal: [{ text: '上线。', notes: [P.project] }], status: [{ text: '   ', notes: [] }], stuck: [], next: [] }),
    periodic: () => ({ review: '', reason: '', confidence: 'low' })
  });
  const code = await main(['--task', 'task-review,project-brief,weekly-review'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY }));
  assert.equal(code, 1);
  assert.equal(run.lines.length, 3);
  assert.match(run.lines[0]!, /^BAD .*weekly-review .*entries=0 proposed=0 kept=0 .*reply-mapped-to-no-changes/u);
  assert.match(run.lines[1]!, /^BAD .*task-review .*entries=1 proposed=1 kept=0 .*reply-mapped-to-no-result/u);
  assert.match(run.lines[2]!, /^BAD .*project-brief .*entries=2 proposed=2 kept=1 .*result-entry-dropped/u);
  // Unknown task names are still refused.
  assert.equal(await main(['--task', 'weekly'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY })), 2);
});

test('a reply cut off while reasoning is a FAIL that names the reasoning and still counts the billed tokens', async () => {
  const run = stub();
  const deps = run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY, TANGROW_SMOKE_DEEPSEEK_MODEL: 'deepseek-v4-pro' });
  const good = deps.transport;
  // Shape of the recorded deepseek-v4-pro distill-cards reply: empty content, reasoning up to the limit.
  deps.transport = async (request) => {
    const parsed = JSON.parse(request.body);
    if (!String(parsed.messages[0].content).startsWith('You help the user distill')) return good(request);
    run.requests.push({ ...request, parsed });
    return { status: 200, text: JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'We need to output JSON with cards…' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 1200, completion_tokens: 3000, completion_tokens_details: { reasoning_tokens: 3000 } }
    }) };
  };
  const code = await main(['--task', 'distill-cards,para-file'], deps);
  assert.equal(code, 1);
  assert.match(run.lines[0]!, /^ok .*para-file/u);
  assert.match(run.lines[1]!, /^FAIL .*distill-cards .*in=1200 out=3000 .*used up its output limit while reasoning/u);
  assert.doesNotMatch(run.lines[1]!, /partly unreported|shorter passage/u);
  // Each request leaves room for reasoning on top of the task budget and asks for low effort.
  for (const request of run.requests) {
    const body = request.parsed as unknown as { max_tokens: number; reasoning_effort?: string };
    assert.ok(body.max_tokens > 16000, String(body.max_tokens));
    assert.equal(body.reasoning_effort, 'low');
  }
});

test('a compile reply citing the topic page itself still produces the page update', async () => {
  // Shape of the recorded deepseek-flash compile reply that mapped to no changes before.
  const run = stub({
    compile: (_system, data) => {
      const sources = [P.paper, P.talk].filter((path) => data.includes(`path="${path}"`));
      // The existing topic page is in the data as its current block; the model cites it like a source.
      const self = data.includes(`path="${P.topic}"`) ? [P.topic] : [];
      return {
        summary: { text: '可靠写入的核心是让写操作可重复执行，并配合服务端去重。', sources: [...self, ...sources] },
        points: [...self.map((path) => ({ text: '可靠写入依赖可重复执行的操作。', sources: [path] })), ...sources.map((path) => ({ text: '回执需要持久化并设置过期时间。', sources: [path] }))],
        disagreements: [{ text: '幂等键由谁生成存在分歧。', sources: sources.slice(-1) }], relatedTopics: ['topic-1'],
        reason: '以现有主题块中仍然成立的结论为主干。', confidence: 'medium'
      };
    }
  });
  const code = await main(['--task', 'wiki-compile'], run.deps({ TANGROW_SMOKE_DEEPSEEK_KEY: KEY, TANGROW_SMOKE_DEEPSEEK_MODEL: 'deepseek-flash' }));
  assert.equal(code, 0, run.lines.join('\n'));
  assert.match(run.lines[1]!, /^ok .*wiki-compile:compile .*entries=2 proposed=2 kept=2/u);
  assert.ok(run.requests.some((request) => request.parsed.messages[1]!.content.includes(`path="${P.topic}"`)), 'the existing page was compiled');
});
