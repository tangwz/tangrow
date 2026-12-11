// Live smoke test of every organizing task against real hosted models (docs/AI-ENGINE.md section 10).
//
// Each task runs the way the plugin runs it: the context rule selects from built-in sample notes, the task builds its
// prompt, the provider is called with the task schema and the preset's structured-output mode, and the reply goes
// through `toChanges`, registry validation and the companion-change pruning against an in-memory vault. The wiki task
// goes through the real batch runner (classification, then compile). Nothing is written to any vault.
//
//   TANGROW_SMOKE_DEEPSEEK_KEY=... npx tsx scripts/engine-smoke.ts --service deepseek
//
// Keys come only from TANGROW_SMOKE_<SERVICE>_KEY. TANGROW_SMOKE_<SERVICE>_MODEL takes one model or a comma-separated
// list; the custom service also needs TANGROW_SMOKE_CUSTOM_URL. Keys are never printed and are redacted from errors.
// Every request may incur API charges.
//
// Options: --service a,b   --task para-file,wiki-compile   --locale zh-CN|en   --record <dir> (saves raw replies)
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ContextLoader, type ContextDeps, type ContextSelection, type TokenBudget } from '../src/engine/context';
import {
  dailyReviewContext, distillCardsContext, paraFileContext, periodicReviewContext, projectContext, taskReviewContext, type ParaDestination
} from '../src/engine/context-rules';
import { KnowledgeIndex } from '../src/engine/knowledge-query';
import { formatManagedBlock } from '../src/engine/managed-block';
import { createProvider } from '../src/engine/providers/factory';
import type { HttpTransport } from '../src/engine/providers/openai-compatible';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS, type ProviderPresetId } from '../src/engine/providers/presets';
import { ProviderError, type GenerateRequest, type Provider, type ProviderUsage } from '../src/engine/providers/types';
import { buildProposal, pruneNeeds, scopeNotes, type TaskSpec } from '../src/engine/registry';
import { EngineRuntime } from '../src/engine/runtime';
import { connectCardContext, createConnectCardTask, CONNECT_CARD_BUDGET } from '../src/engine/tasks/connect-card';
import { createDailyReviewTask, DAILY_REVIEW_BUDGET, DAILY_REVIEW_VERSION } from '../src/engine/tasks/daily-review';
import { createDistillCardsTask, DISTILL_CARDS_BUDGET, DISTILL_CARDS_VERSION } from '../src/engine/tasks/distill-cards';
import { createParaFileTask, PARA_FILE_BUDGET, PARA_FILE_VERSION } from '../src/engine/tasks/para-file';
import { createPeriodicReviewTask, PERIODIC_REVIEW_BUDGETS, PERIODIC_REVIEW_VERSION } from '../src/engine/tasks/periodic-review';
import { createProjectBriefTask, PROJECT_BRIEF_VERSION, PROJECT_TASK_BUDGET } from '../src/engine/tasks/project-brief';
import { createProjectPlanTask, PROJECT_PLAN_VERSION } from '../src/engine/tasks/project-plan';
import { createTaskReviewTask, TASK_REVIEW_BUDGET, TASK_REVIEW_VERSION } from '../src/engine/tasks/task-review';
import { reportItemCount, scopeReport } from '../src/engine/run-report';
import { WIKI_COMPILE_BUDGET } from '../src/engine/tasks/wiki-compile';
import type { ChangeSetRecord, EngineHost, Proposal } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { scanWikiQueue } from '../src/engine/wiki-queue';
import { withWikiReceipt } from '../src/engine/wiki-receipt';
import { runWikiBatch } from '../src/engine/wiki-run';
import { DEFAULT_SETTINGS } from '../src/types';

// ---------------------------------------------------------------------------
// Sample vault

export const SMOKE_NOW = '2026-12-10T09:00:00.000Z';
export const SMOKE_PATHS = {
  capture: '00-Inbox/重试要带操作 ID.md',
  errand: '00-Inbox/回邮件.md',
  plain: '00-Inbox/周会记录.md',
  tasks: '10-Life/Tasks.md',
  project: '20-Project/发布/发布.md',
  projectPage: '20-Project/发布/发布页文案.md',
  errands: '10-Life/杂事.md',
  area: '30-Area/健康/健康.md',
  card: '50-Zettel/稳定操作 ID.md',
  idempotent: '50-Zettel/幂等写入.md',
  receipt: '50-Zettel/写入回执.md',
  hub: '60-Hub/可恢复的工作流.md',
  today: 'Journal/2026-12-10.md',
  yesterday: 'Journal/2026-12-09.md',
  monday: 'Journal/2026-12-07.md',
  week: 'Journal/2026-W50.md',
  lastWeek: 'Journal/2026-W49.md',
  month: 'Journal/2026-12.md',
  paper: '40-Resource/文献/分布式重试论文.md',
  talk: '40-Resource/文献/幂等性演讲笔记.md',
  topic: '40-Resource/Topics/可靠写入.md'
} as const;
const P = SMOKE_PATHS;

const fm = (fields: Record<string, unknown>): string => `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n`;
const existingTopic = `${fm({ tangrow_kind: 'wiki' })}# 可靠写入\n\n${formatManagedBlock(withWikiReceipt('## 摘要\n\n- 可靠写入依赖可重复执行的操作。', {}))}\n\n## 我的笔记\n`;

export const SMOKE_NOTES: Readonly<Record<string, string>> = {
  [P.capture]: `${fm({ tangrow_kind: 'capture', created: '2026-12-10T08:10:00Z' })}重试必须带稳定的操作 ID，否则网络超时后的重试会把同一笔写入做两遍。服务端按操作 ID 记一张回执表，重复请求直接返回第一次的结果。这个想法可以和幂等写入那张卡片连起来。\n`,
  [P.errand]: `${fm({ tangrow_kind: 'capture', created: '2026-12-09T17:40:00Z' })}明天下午三点前给设计组回邮件，确认发布页的截图终稿。\n`,
  [P.plain]: '# 周会记录\n\n- 发布日期改到下周五。\n- 发布页截图由设计组出终稿。\n- 回滚方案需要再写一版。\n',
  [P.tasks]: [
    '# Tasks', '',
    '- [ ] 准备发布清单 [[发布]] 📅 2026-12-11',
    '- [ ] 补写回滚方案 [[20-Project/发布/发布|发布]]',
    '- [ ] 整理发布清单 📅 2026-12-05',
    '- [x] 确认发布日期 [[发布]] ✅ 2026-12-08',
    '- [ ] 学吉他',
    ''
  ].join('\n'),
  [P.errands]: '# 杂事\n\n- [ ] 续办护照 📅 2026-11-20\n- [ ] 修自行车\n',
  [P.project]: `${fm({ tangrow_kind: 'project' })}# 发布\n\n下周五上线新版本。目标：发布页、回滚方案和公告都在上线前定稿。\n\n- [x] 定下发布日期\n- [ ] 发布页截图终稿\n`,
  [P.projectPage]: '# 发布页文案\n\n标题和三段介绍已写完，截图还在等设计组；公告草稿还没开始。\n',
  [P.area]: `${fm({ tangrow_kind: 'area' })}# 健康\n`,
  [P.card]: `${fm({ tangrow_kind: 'card' })}# 稳定操作 ID\n\n每次写入操作带一个稳定 ID，重试时复用同一个 ID，服务端据此识别重复写入。\n`,
  [P.idempotent]: `${fm({ tangrow_kind: 'card' })}# 幂等写入\n\n可以重复执行的写入必须是幂等的：执行一次和执行多次结果相同。重试和操作 ID 是实现幂等的常见手段。\n`,
  [P.receipt]: `${fm({ tangrow_kind: 'card' })}# 写入回执\n\n回执记录原始写入是否完成，重试前先查回执，避免重复写入。\n`,
  [P.hub]: `${fm({ tangrow_kind: 'hub' })}# 可恢复的工作流\n\n## 机制\n\n- [[50-Zettel/写入回执]]\n\n## 问题\n\n这段索引正文不会发送给模型。\n`,
  [P.today]: `${fm({ journal: 'Daily' })}# 2026-12-10\n\n上午整理了发布清单，下午读了一篇关于分布式重试的论文。\n`,
  [P.yesterday]: '# 2026-12-09\n\n和设计组开会，发布页截图还差终稿。\n',
  [P.monday]: '# 2026-12-07\n\n定了本周目标：发布页定稿、回滚方案初稿。\n',
  [P.lastWeek]: '# 2026-W49\n\n下周计划：确认发布日期，写完发布页。\n',
  [P.month]: `${fm({ journal: 'Monthly' })}# 2026-12\n\n本月目标：发布新版本。\n`,
  [P.paper]: `${fm({ tangrow_kind: 'literature' })}# 分布式重试论文\n\n论文指出：客户端重试必须配合服务端去重，否则至少一次投递会变成重复写入。作者建议用请求 ID 加回执表实现去重，并给回执设置过期时间。\n`,
  [P.talk]: `${fm({ tangrow_kind: 'literature' })}# 幂等性演讲笔记\n\n演讲者认为幂等键应由客户端生成；但也有人反对，认为服务端生成更安全。两种做法都需要持久化回执。\n`,
  [P.topic]: existingTopic
};

function split(content: string): { fields: Record<string, unknown> | null; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(content);
  if (!match) return { fields: null, body: content };
  const fields: Record<string, unknown> = {};
  for (const line of match[1]!.split('\n')) {
    const entry = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/u.exec(line);
    if (!entry) continue;
    try { fields[entry[1]!] = JSON.parse(entry[2]!); } catch { fields[entry[1]!] = entry[2]; }
  }
  return { fields, body: content.slice(match[0].length) };
}

const READ_ONLY = 'The engine smoke test never writes to a vault.';

/** In-memory, read-only sample vault: every write method throws. */
class SampleVault implements EngineHost, ValidationHost {
  readonly files: ReadonlyMap<string, string>;
  constructor(notes: Readonly<Record<string, string>>) { this.files = new Map(Object.entries(notes)); }
  async read(path: string): Promise<string | null> { return this.files.get(path) ?? null; }
  exists(path: string): boolean { return this.files.has(path); }
  resolveLink(linkpath: string, _from?: string): string | null {
    const wanted = linkpath.replace(/#.*$/u, '').replace(/\.md$/u, '');
    for (const path of this.files.keys()) {
      const bare = path.replace(/\.md$/u, '');
      if (bare === wanted || bare.endsWith(`/${wanted}`)) return path;
    }
    return null;
  }
  split = split;
  serialize(fields: Record<string, unknown>, body: string): string { return `${fm(fields)}${body}`; }
  async create(): Promise<void> { throw new Error(READ_ONLY); }
  async replace(): Promise<boolean> { throw new Error(READ_ONLY); }
  async processFrontMatter(): Promise<boolean> { throw new Error(READ_ONLY); }
  async trash(): Promise<boolean> { throw new Error(READ_ONLY); }
  async saveRecord(_record: ChangeSetRecord): Promise<void> { throw new Error(READ_ONLY); }
}

function buildIndex(vault: SampleVault): KnowledgeIndex {
  const index = new KnowledgeIndex();
  index.build([...vault.files].map(([path, content]) => {
    const { fields, body } = split(content);
    const links = [...body.matchAll(/\[\[([^\]|#]+)(?:[^\]]*)\]\]/gu)].flatMap((match) => {
      const target = vault.resolveLink(match[1]!);
      return target ? [target] : [];
    });
    const headings = [...body.matchAll(/^#{1,6} (.+)$/gmu)].map((match) => match[1]!);
    return { path, title: path.slice(path.lastIndexOf('/') + 1, -3), fields, links, headings, excerpt: body.replace(/^#.*\n/u, '').trim().slice(0, 300) };
  }));
  return index;
}

// ---------------------------------------------------------------------------
// Harness

export const SMOKE_TASKS = [
  'para-file', 'distill-cards', 'daily-review', 'connect-card', 'wiki-compile',
  'weekly-review', 'monthly-review', 'task-review', 'project-brief', 'project-plan'
] as const;
/** Tasks that answer with a read-only result (docs/AI-ENGINE.md 8.6) instead of changes. */
const READ_ONLY_SMOKE: ReadonlySet<string> = new Set(['task-review', 'project-brief']);
export type SmokeTask = (typeof SMOKE_TASKS)[number];
export type SmokeLocale = 'zh-CN' | 'en';

export interface SmokeTarget {
  service: ProviderPresetId;
  model: string;
  apiKey: string;
  /** Only used by the custom service. */
  baseUrl: string;
}

export interface SmokeReply {
  /** HTTP response bodies seen for this request (the json_schema fallback can add one); empty for Anthropic. */
  raw: string[];
  json?: unknown;
  error?: string;
  latencyMs: number;
  usage?: ProviderUsage;
}

export interface SmokeRow {
  service: ProviderPresetId;
  model: string;
  /** Task id; the wiki task reports `wiki-compile:classify` and `wiki-compile:compile`. */
  task: string;
  status: 'ok' | 'BAD' | 'FAIL';
  /** Entries in the model reply (items, cards, connections plus hub, review, topic groups, compiled pages). */
  entries: number;
  /** Candidate changes the task mapped from the reply (for classification: topic groups in the reply). */
  proposed: number;
  /** Changes left after validation and companion pruning (for classification: usable topic assignments; for read-only tasks: result items). */
  kept: number;
  /** Rejection reasons, one per rejected change, as `reason` or `kind:reason`. */
  rejected: string[];
  /** Follow-up suggestions and hints that survived scoping. */
  notes: number;
  latencyMs: number;
  usage: { input: number; output: number; reported: boolean };
  error?: string;
  replies: SmokeReply[];
}

export interface SmokeOptions {
  transport: HttpTransport;
  locale: SmokeLocale;
  tasks: readonly SmokeTask[];
  /** Clock for latency; injectable for tests. */
  clock?: () => number;
}

/** Removes the key and anything that looks like a bearer token or API key from text shown or saved. */
export function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) if (secret) result = result.replaceAll(secret, '[key]');
  return result.replace(/\b(Bearer\s+)\S+/giu, '$1[key]').replace(/\b(sk-[A-Za-z0-9_-]{3})[A-Za-z0-9_*.-]{6,}/gu, '$1…[key]');
}

interface Recorder {
  replies: SmokeReply[];
  pendingRaw: string[];
}

/** Wraps the transport and provider so every request's raw body, parsed reply, latency and usage are kept. */
function instrument(target: SmokeTarget, options: SmokeOptions): { provider: Provider; recorder: Recorder } {
  const recorder: Recorder = { replies: [], pendingRaw: [] };
  const clock = options.clock ?? Date.now;
  const transport: HttpTransport = async (request) => {
    const response = await options.transport(request);
    recorder.pendingRaw.push(redact(response.text, [target.apiKey]));
    return response;
  };
  const inner = createProvider({
    preset: target.service, baseUrl: target.baseUrl, model: target.model, apiKey: target.apiKey,
    ...(target.service === 'anthropic' ? { effort: 'low' as const } : {})
  }, { transport });
  const provider: Provider = {
    id: inner.id,
    async generate(request: GenerateRequest) {
      recorder.pendingRaw = [];
      const started = clock();
      // A reply that fails (cut off, unreadable) is still billed: keep the usage it reported, like the runtime does.
      let reported: ProviderUsage | undefined;
      const onUsage = (usage: ProviderUsage): void => { reported ??= usage; request.onUsage?.(usage); };
      try {
        const result = await inner.generate({ ...request, onUsage });
        recorder.replies.push({ raw: recorder.pendingRaw, json: result.json, latencyMs: clock() - started, usage: result.usage });
        return result;
      } catch (error) {
        recorder.replies.push({ raw: recorder.pendingRaw, error: describe(error, target.apiKey), latencyMs: clock() - started,
          usage: reported ?? { input: 0, output: 0, inputReported: false, outputReported: false } });
        throw error;
      }
    }
  };
  return { provider, recorder };
}

function describe(error: unknown, apiKey: string): string {
  const code = error instanceof ProviderError ? error.code : error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'unexpected';
  const message = error instanceof Error ? error.message : String(error);
  return redact(`${code}: ${message}`, [apiKey]).replace(/\s+/gu, ' ').slice(0, 300);
}

function totals(replies: readonly SmokeReply[]): Pick<SmokeRow, 'latencyMs' | 'usage'> {
  let input = 0;
  let output = 0;
  let reported = true;
  for (const reply of replies) {
    if (!reply.usage) { reported = false; continue; }
    input += reply.usage.input;
    output += reply.usage.output;
    if (reply.usage.inputReported === false || reply.usage.outputReported === false) reported = false;
  }
  return { latencyMs: replies.reduce((sum, reply) => sum + reply.latencyMs, 0), usage: { input, output, reported } };
}

function status(row: Pick<SmokeRow, 'kept' | 'rejected'>): SmokeRow['status'] {
  return row.kept > 0 && row.rejected.length === 0 ? 'ok' : 'BAD';
}

interface Common {
  vault: SampleVault;
  index: KnowledgeIndex;
  locale: SmokeLocale;
  id(): string;
}

function deps(common: Common, budget: TokenBudget): ContextDeps {
  return {
    loader: new ContextLoader(common.vault), index: common.index, budget,
    exclusions: { supportFolder: '99-Tangrow', archiveFolder: '90-Archive', aiExcludedFolders: [] }
  };
}

const DESTINATIONS: ParaDestination[] = [
  { kind: 'project', title: '发布', folder: '20-Project/发布', notePath: P.project },
  { kind: 'area', title: '健康', folder: '30-Area/健康', notePath: P.area },
  { kind: 'resource', title: '工程实践', folder: '40-Resource/工程实践', notePath: null }
];

/** Context and task for one organizing task, built the way `main.ts` prepares the run. */
async function prepare(task: Exclude<SmokeTask, 'wiki-compile'>, common: Common): Promise<{ selection: ContextSelection; spec: TaskSpec }> {
  const shared = { locale: common.locale, now: SMOKE_NOW, id: common.id, exists: (path: string) => common.vault.exists(path) };
  switch (task) {
    case 'para-file': {
      const items = [P.capture, P.errand, P.plain];
      const selection = await paraFileContext({ taskVersion: PARA_FILE_VERSION, items, plainNotes: [P.plain], destinations: DESTINATIONS, taskOverviewPath: P.tasks },
        deps(common, PARA_FILE_BUDGET));
      return { selection, spec: createParaFileTask({ ...shared, selection, items, destinations: DESTINATIONS, taskOverviewPath: P.tasks }) as TaskSpec };
    }
    case 'distill-cards': {
      const selection = await distillCardsContext({ taskVersion: DISTILL_CARDS_VERSION, path: P.capture, cardFolder: '50-Zettel' }, deps(common, DISTILL_CARDS_BUDGET));
      return { selection, spec: createDistillCardsTask({ ...shared, selection, source: P.capture, cardFolder: '50-Zettel' }) as TaskSpec };
    }
    case 'daily-review': {
      const selection = await dailyReviewContext({
        taskVersion: DAILY_REVIEW_VERSION, journal: { path: P.today, exists: true }, yesterday: P.yesterday,
        newCaptures: [P.capture], pendingCaptures: [P.errand],
        tasks: [{ text: '给设计组回邮件确认截图', due: '2026-12-10', overdue: false, path: P.tasks }],
        reviewCards: [P.receipt], recentCards: [P.card]
      }, deps(common, DAILY_REVIEW_BUDGET));
      return { selection, spec: createDailyReviewTask({ selection, journal: { path: P.today, create: null }, pending: [P.capture, P.errand], locale: common.locale }) as TaskSpec };
    }
    case 'connect-card': {
      const selection = await connectCardContext({ path: P.card, resolveLink: (link, from) => common.vault.resolveLink(link, from) }, deps(common, CONNECT_CARD_BUDGET));
      return { selection, spec: createConnectCardTask({ selection, source: P.card, locale: common.locale }) as TaskSpec };
    }
    case 'weekly-review': {
      // The weekly note does not exist yet: the proposal creates it and appends the review.
      const selection = await periodicReviewContext({
        taskVersion: PERIODIC_REVIEW_VERSION, period: 'weekly', start: '2026-12-07', end: '2026-12-13', today: '2026-12-10', title: '2026-W50',
        note: { path: P.week, exists: false }, previous: P.lastWeek, journals: [P.today, P.yesterday, P.monday],
        captures: [P.capture, P.errand], cards: [P.card], taskNotes: [P.tasks, P.errands]
      }, deps(common, PERIODIC_REVIEW_BUDGETS.weekly));
      return { selection, spec: createPeriodicReviewTask({ period: 'weekly', selection, note: { path: P.week, create: { fields: { journal: 'Weekly' }, body: '# 2026-W50\n' } }, locale: common.locale }) as TaskSpec };
    }
    case 'monthly-review': {
      const selection = await periodicReviewContext({
        taskVersion: PERIODIC_REVIEW_VERSION, period: 'monthly', start: '2026-12-01', end: '2026-12-31', today: '2026-12-10', title: '2026-12',
        note: { path: P.month, exists: true }, previous: null, journals: [P.today, P.yesterday, P.monday],
        captures: [P.capture, P.errand], cards: [P.card, P.receipt], taskNotes: [P.tasks, P.errands]
      }, deps(common, PERIODIC_REVIEW_BUDGETS.monthly));
      return { selection, spec: createPeriodicReviewTask({ period: 'monthly', selection, note: { path: P.month, create: null }, locale: common.locale }) as TaskSpec };
    }
    case 'task-review': {
      const selection = await taskReviewContext({
        taskVersion: TASK_REVIEW_VERSION, today: '2026-12-10',
        notes: [{ path: P.tasks, modified: '2026-12-08' }, { path: P.errands, modified: '2026-10-02' }]
      }, deps(common, TASK_REVIEW_BUDGET));
      return { selection, spec: createTaskReviewTask({ selection }) as TaskSpec };
    }
    case 'project-brief':
    case 'project-plan': {
      const selection = await projectContext({
        taskId: task, taskVersion: task === 'project-brief' ? PROJECT_BRIEF_VERSION : PROJECT_PLAN_VERSION,
        notePath: P.project, members: [P.projectPage, P.plain], overview: P.tasks
      }, deps(common, PROJECT_TASK_BUDGET));
      return {
        selection,
        spec: (task === 'project-brief' ? createProjectBriefTask({ selection })
          : createProjectPlanTask({ selection, project: { path: P.project, name: '发布' }, overview: P.tasks })) as TaskSpec
      };
    }
  }
}

/** Counts what the model returned, so entries the task mapping skipped show up next to the mapped changes. */
function replyEntries(task: Exclude<SmokeTask, 'wiki-compile'>, json: unknown): number {
  const value = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const count = (key: string): number => Array.isArray(value[key]) ? (value[key] as unknown[]).length : 0;
  switch (task) {
    case 'para-file': return count('items');
    case 'distill-cards': return count('cards');
    case 'daily-review': return typeof value.review === 'string' && value.review.trim() ? 1 : 0;
    case 'connect-card': return count('connections') + (value.hub && typeof value.hub === 'object' ? 1 : 0);
    case 'weekly-review':
    case 'monthly-review': return typeof value.review === 'string' && value.review.trim() ? 1 : 0;
    case 'task-review': return count('today') + count('decide') + count('drop');
    case 'project-brief': return count('goal') + count('status') + count('stuck') + count('next');
    case 'project-plan': return count('tasks');
  }
}

function rejectedReasons(proposal: Proposal, pruned: readonly string[]): string[] {
  return [...proposal.dropped.map((drop) => `${drop.kind}:${drop.reason}`), ...pruned.map((id) => `${id}:companion-rejected`)];
}

/** Same steps as `EngineRuntime.run` and `storeProposal`: prompt, request, mapping, validation, notes, pruning. */
async function runTask(task: Exclude<SmokeTask, 'wiki-compile'>, common: Common, target: SmokeTarget, options: SmokeOptions): Promise<SmokeRow> {
  const { provider, recorder } = instrument(target, options);
  const base = { service: target.service, model: target.model, task };
  try {
    const { selection, spec } = await prepare(task, common);
    const prompt = spec.buildPrompt(selection.plan, common.locale);
    const result = await provider.generate({
      system: prompt.system, messages: prompt.messages, schema: prompt.schema, maxTokens: prompt.maxTokens,
      signal: new AbortController().signal
    });
    let mapped: unknown[] = [];
    try { const value = spec.toChanges(result.json, selection.plan); mapped = Array.isArray(value) ? value : []; } catch { mapped = []; }
    const proposal = buildProposal(spec, result.json, selection.plan, common.vault, { id: common.id(), now: SMOKE_NOW });
    let notes = {} as ReturnType<typeof scopeNotes>;
    try { notes = scopeNotes(spec.annotate?.(result.json, selection.plan, proposal.changes) ?? {}, selection.plan, proposal.changes); } catch { notes = {}; }
    const kept = pruneNeeds(proposal.changes, notes.hints);
    const pruned = proposal.changes.filter((change) => !kept.includes(change)).map((change) => change.id);
    const rejected = rejectedReasons(proposal, pruned);
    const entries = replyEntries(task, result.json);
    // A read-only task maps no changes; its result items, after scoping to the run, count as kept.
    let report = 0;
    if (READ_ONLY_SMOKE.has(task)) {
      try { report = reportItemCount(scopeReport(spec.report?.(result.json, selection.plan), selection.plan)); } catch { report = 0; }
      if (!report) rejected.push('reply-mapped-to-no-result');
      else if (report < entries) rejected.push(...Array.from({ length: entries - report }, () => 'result-entry-dropped'));
    } else if (!mapped.length) rejected.push('reply-mapped-to-no-changes');
    const readOnly = READ_ONLY_SMOKE.has(task);
    const row = { ...base, entries, proposed: readOnly ? entries : mapped.length, kept: readOnly ? report : kept.length, rejected,
      notes: (notes.followUps?.length ?? 0) + Object.keys(notes.hints ?? {}).length,
      ...totals(recorder.replies), replies: recorder.replies };
    return { ...row, status: status(row) };
  } catch (error) {
    return { ...base, status: 'FAIL', entries: 0, proposed: 0, kept: 0, rejected: [], notes: 0, ...totals(recorder.replies), error: describe(error, target.apiKey), replies: recorder.replies };
  }
}

/** The wiki task through the real batch runner: a classification request, then one compile request per page. */
async function runWiki(common: Common, target: SmokeTarget, options: SmokeOptions): Promise<SmokeRow[]> {
  const { provider, recorder } = instrument(target, options);
  const phases: Array<'classify' | 'compile'> = [];
  const tracked: Provider = {
    id: provider.id,
    generate(request) {
      phases.push(request.schema.properties && 'topics' in (request.schema.properties as object) ? 'classify' : 'compile');
      return provider.generate(request);
    }
  };
  const settings = { ...DEFAULT_SETTINGS, resourcesFolder: '40-Resource', wikiFolder: 'Topics' };
  const engine = new EngineRuntime({
    host: common.vault, persist: async () => {}, canUse: () => true, device: () => 'smoke', now: () => Date.parse(SMOKE_NOW),
    id: common.id, locale: () => common.locale, notify: () => {}
  });
  let suggested: number | null = null;
  let classifyRaw = 0;
  let compiled: { proposal: Proposal; kept: number; mapped: number } | null = null;
  const propose = engine.proposeWiki.bind(engine);
  engine.proposeWiki = (task, plan, output, usage, signal) => {
    let mapped: unknown[] = [];
    try { const value = task.toChanges(output, plan); mapped = Array.isArray(value) ? value : []; } catch { mapped = []; }
    const proposal = buildProposal(task, output, plan, common.vault, { id: 'smoke-wiki', now: SMOKE_NOW });
    compiled = { proposal, kept: proposal.changes.length, mapped: mapped.length };
    return propose(task, plan, output, usage, signal);
  };
  let failure: string | undefined;
  try {
    const context = deps(common, WIKI_COMPILE_BUDGET);
    const queue = await scanWikiQueue([...common.vault.files.keys()], settings, context, engine.wikiState());
    await runWikiBatch({
      engine, context, provider: tracked, queue, locale: common.locale, signal: new AbortController().signal,
      id: common.id, now: () => SMOKE_NOW, exists: (path) => common.vault.exists(path),
      preview: async () => ({ send: true, omit: new Set() }),
      confirm: async (assignments) => { suggested = assignments.length; return assignments; },
      check: async () => {}
    });
  } catch (error) { failure = describe(error, target.apiKey); }
  const classifyReplies = recorder.replies.filter((_, index) => phases[index] === 'classify');
  const compileReplies = recorder.replies.filter((_, index) => phases[index] === 'compile');
  for (const reply of classifyReplies) {
    const topics = (reply.json as { topics?: unknown } | undefined)?.topics;
    classifyRaw += Array.isArray(topics) ? topics.length : 0;
  }
  const rows: SmokeRow[] = [];
  const base = { service: target.service, model: target.model };
  const classifyKept = suggested ?? 0;
  const classifyRejected = Array.from({ length: Math.max(0, classifyRaw - classifyKept) }, () => 'unusable-topic-group');
  if (!classifyRaw && classifyReplies.length && !classifyReplies.some((reply) => reply.error)) classifyRejected.push('reply-has-no-topics');
  const classifyFailed = classifyReplies.some((reply) => reply.error) || (failure !== undefined && !compileReplies.length);
  const classify = { ...base, task: 'wiki-compile:classify', entries: classifyRaw, proposed: classifyRaw, kept: classifyKept, rejected: classifyRejected, notes: 0,
    ...totals(classifyReplies), replies: classifyReplies };
  rows.push(classifyFailed ? { ...classify, status: 'FAIL', error: failure ?? classifyReplies.find((reply) => reply.error)?.error ?? 'classification did not run' }
    : { ...classify, status: status(classify) });
  if (classifyFailed) return rows;
  const result = compiled as { proposal: Proposal; kept: number; mapped: number } | null;
  const unmapped = Math.max(0, compileReplies.filter((reply) => !reply.error).length - (result?.mapped ?? 0));
  const compileRejected = [...(result ? rejectedReasons(result.proposal, []) : []), ...Array.from({ length: unmapped }, () => 'reply-mapped-to-no-changes')];
  const compile = { ...base, task: 'wiki-compile:compile', entries: compileReplies.filter((reply) => !reply.error).length, proposed: result?.mapped ?? 0, kept: result?.kept ?? 0, rejected: compileRejected, notes: 0,
    ...totals(compileReplies), replies: compileReplies };
  if (failure !== undefined) rows.push({ ...compile, status: 'FAIL', error: failure });
  else if (!compileReplies.length) rows.push({ ...compile, status: 'BAD', rejected: [...compileRejected, 'no-page-to-compile'] });
  else rows.push({ ...compile, status: status(compile) });
  return rows;
}

/** Runs the selected tasks against one service and model. */
export async function runSmokeTarget(target: SmokeTarget, options: SmokeOptions): Promise<SmokeRow[]> {
  const rows: SmokeRow[] = [];
  for (const task of options.tasks) {
    let ids = 0;
    const vault = new SampleVault(SMOKE_NOTES);
    const common: Common = { vault, index: buildIndex(vault), locale: options.locale, id: () => `smoke-${++ids}` };
    if (task === 'wiki-compile') rows.push(...await runWiki(common, target, options));
    else rows.push(await runTask(task, common, target, options));
  }
  return rows;
}

export function formatRow(row: SmokeRow): string {
  const usage = `in=${row.usage.input} out=${row.usage.output}${row.usage.reported ? '' : ' (partly unreported)'}`;
  const head = `${row.status.padEnd(4)} ${row.service.padEnd(11)} ${row.model.padEnd(22)} ${row.task.padEnd(22)}`;
  const counts = `entries=${row.entries} proposed=${row.proposed} kept=${row.kept}${row.notes ? ` notes=${row.notes}` : ''}`;
  const tail = row.error ? `  ${row.error}` : row.rejected.length ? `  rejected: ${summarize(row.rejected)}` : '';
  return `${head} ${counts.padEnd(36)} ${String(row.latencyMs).padStart(6)}ms  ${usage}${tail}`;
}

function summarize(reasons: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => count > 1 ? `${reason} ×${count}` : reason).join(', ');
}

// ---------------------------------------------------------------------------
// Command line

export interface CliDeps {
  env: Readonly<Record<string, string | undefined>>;
  transport: HttpTransport;
  print(line: string): void;
  clock?: () => number;
  /** Writes one recorded reply file; defaults to the file system. */
  save?(dir: string, name: string, content: string): Promise<void>;
}

export const USAGE = `Usage: TANGROW_SMOKE_<SERVICE>_KEY=... npx tsx scripts/engine-smoke.ts [options]

  --service a,b   services to run (default: every service with a key): ${PROVIDER_PRESET_IDS.join(', ')}
  --task a,b      tasks to run (default: all): ${SMOKE_TASKS.join(', ')}
  --locale l      zh-CN (default) or en
  --record dir    save each raw reply as JSON in dir (no keys are saved)

Environment: TANGROW_SMOKE_<SERVICE>_KEY (required), TANGROW_SMOKE_<SERVICE>_MODEL (one model or a comma-separated
list; default: the preset's model), TANGROW_SMOKE_CUSTOM_URL for the custom service. Requests may incur API charges.`;

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

async function saveFile(dir: string, name: string, content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), content);
}

/** Returns the exit code: 0 all ok, 1 any BAD or FAIL, 2 nothing to run or bad arguments. */
export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === '--help' || flag === '-h') { deps.print(USAGE); return 2; }
    if (!['--service', '--task', '--locale', '--record'].includes(flag) || argv[index + 1] === undefined) {
      deps.print(`Unknown or incomplete option: ${flag}\n\n${USAGE}`);
      return 2;
    }
    args.set(flag, argv[++index]!);
  }
  const services = list(args.get('--service'));
  const tasks = list(args.get('--task'));
  const locale = (args.get('--locale') ?? 'zh-CN') as SmokeLocale;
  const unknown = [...services.filter((id) => !(PROVIDER_PRESET_IDS as readonly string[]).includes(id)),
    ...tasks.filter((id) => !(SMOKE_TASKS as readonly string[]).includes(id))];
  if (unknown.length || (locale !== 'zh-CN' && locale !== 'en')) {
    deps.print(`Unknown service, task or locale: ${[...unknown, ...(locale !== 'zh-CN' && locale !== 'en' ? [locale] : [])].join(', ')}\n\n${USAGE}`);
    return 2;
  }
  const targets: SmokeTarget[] = [];
  for (const service of PROVIDER_PRESET_IDS) {
    if (services.length && !services.includes(service)) continue;
    const env = `TANGROW_SMOKE_${service.toUpperCase()}`;
    const apiKey = deps.env[`${env}_KEY`]?.trim();
    if (!apiKey) continue;
    const models = list(deps.env[`${env}_MODEL`]);
    const baseUrl = service === 'custom' ? deps.env[`${env}_URL`]?.trim() ?? '' : PROVIDER_PRESETS[service].baseUrl;
    for (const model of models.length ? models : [PROVIDER_PRESETS[service].defaultModel]) targets.push({ service, model, apiKey, baseUrl });
  }
  if (!targets.length) { deps.print(`No keys set for the selected services.\n\n${USAGE}`); return 2; }
  const record = args.get('--record');
  const save = deps.save ?? saveFile;
  const selected = (tasks.length ? SMOKE_TASKS.filter((task) => tasks.includes(task)) : [...SMOKE_TASKS]);
  let failed = 0;
  for (const target of targets) {
    const rows = await runSmokeTarget(target, { transport: deps.transport, locale, tasks: selected, ...(deps.clock ? { clock: deps.clock } : {}) });
    for (const row of rows) {
      if (row.status !== 'ok') failed++;
      deps.print(formatRow(row));
      if (!record) continue;
      const name = `${row.service}__${row.model.replace(/[^A-Za-z0-9._-]+/gu, '_')}__${row.task.replace(/:/gu, '-')}.json`;
      const { replies, ...summary } = row;
      // Each string is redacted before serializing: redacting the JSON text could eat a closing quote ("Bearer x").
      const body = JSON.stringify({ fixture: 'engine-smoke/1', locale, at: new Date().toISOString(), ...summary, replies },
        (_key, value: unknown) => typeof value === 'string' ? redact(value, [target.apiKey]) : value, 2);
      await save(record, name, `${body}\n`);
    }
  }
  return failed ? 1 : 0;
}

const fetchTransport: HttpTransport = async ({ url, method, headers, body }) => {
  const response = await fetch(url, { method, headers, body, redirect: 'manual' });
  return { status: response.status, text: await response.text(), url: response.url || url };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), { env: process.env, transport: fetchTransport, print: (line) => console.log(line) });
}
