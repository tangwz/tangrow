// Two user decisions precede model generation: what to send for classification, then which topic
// assignments and managed sections to compile. All generated page changes go to the standard engine review.
import { confirmContext } from './launch';
import { ContextError, selectContext, type ContextDeps, type ContextPreview, type ContextSelection, type NoteRequest } from './context';
import { readManagedBlock } from './managed-block';
import type { Provider, ProviderUsage } from './providers/types';
import { taskFactories, type TaskSpec } from './registry';
import type { EngineRuntime, RunInput } from './runtime';
import type { StoredProposal } from './runs';
import type { PreviewAnswer } from './send-preview';
import {
  buildWikiClassificationPrompt, classifyWikiTopics, MAX_WIKI_MATERIALS, MAX_WIKI_PAGES, WIKI_CHANGES,
  WIKI_COMPILE_VERSION, wikiClassificationBlocks, wikiCompileBlocks, type WikiAssignment, type WikiTopic
} from './tasks/wiki-compile';
import type { ContextPlan } from './types';
import { confirmedWikiAssignments, wikiPathKey, type WikiQueue } from './wiki-queue';
import { readWikiReceipt } from './wiki-receipt';

export interface WikiBatchInput {
  engine: EngineRuntime;
  context: ContextDeps;
  provider: Provider;
  usageContext?: RunInput['usageContext'];
  queue: WikiQueue;
  locale: 'en' | 'zh-CN';
  signal: AbortSignal;
  id(): string;
  now(): string;
  exists(path: string): boolean;
  preview(preview: ContextPreview): Promise<PreviewAnswer>;
  confirm(assignments: readonly WikiAssignment[]): Promise<readonly WikiAssignment[] | null>;
  /** Checks the live settings/current revisions before each send, including after either confirmation. */
  check(plan: ContextPlan): Promise<void>;
  /**
   * Materials the user chose (from a conversation answer, docs/AI-WORKSPACE.md 4.5): only these are classified and
   * compiled, through the same previews and confirmation. Nothing else waiting in the queue is sent, and the queue's
   * rotation is left as it was.
   */
  scope?: readonly string[];
  /** The answer, sent with each compile request as a hint of what to focus on; never as material. */
  focus?: string;
}

/**
 * The queue narrowed to the chosen materials: they go through classification again, nothing else is queued. A material
 * whose current version a topic page already records (its managed block's receipt, as for the queue) is done and
 * left out, so asking again goes on with the rest instead of the same first batch.
 */
export function scopeWikiQueue(queue: WikiQueue, scope: readonly string[]): WikiQueue {
  const compiled = (path: string, revision: string): boolean => [...queue.topics.values()].some((topic) => topic.revisions[path] === revision);
  const unclassified = [...new Set(scope)].flatMap((path) => {
    const revision = queue.materials.get(path);
    return revision && !compiled(path, revision) ? [{ path, revision }] : [];
  });
  return { ...queue, unclassified, ready: [], preferClassification: true, count: unclassified.length };
}

function materialNotes(paths: readonly string[], required = false): NoteRequest[] {
  return paths.map((path, order) => ({ path, role: 'wiki-material', send: 'full', priority: 100 - order, required }));
}

function mergePlans(selections: readonly ContextSelection[]): ContextPlan {
  const first = selections[0]!.plan;
  const targets = new Map<string, ContextPlan['targets'][number]>();
  for (const { plan } of selections) for (const target of plan.targets) {
    if (targets.get(target.path)?.role !== 'wiki') targets.set(target.path, target);
  }
  return {
    ...first,
    sources: [...new Map(selections.flatMap(({ plan }) => plan.sources.map((source) => [source.path, source] as const))).values()],
    targets: [...targets.values()]
  };
}

function mergePreviews(selections: readonly ContextSelection[], topics: readonly WikiTopic[]): ContextPreview {
  const notes = new Map<string, ContextPreview['notes'][number]>();
  for (const { preview } of selections) for (const note of preview.notes) {
    const prior = notes.get(note.path);
    notes.set(note.path, { ...note, tokens: note.tokens + (prior?.tokens ?? 0) });
  }
  return {
    notes: [...notes.values()],
    blocks: selections.flatMap(({ preview }) => preview.blocks),
    titleOnly: selections.flatMap(({ preview }) => preview.titleOnly),
    catalogueTitles: topics.filter(({ path }) => !notes.has(path)).map(({ title }) => title),
    trimmed: [], missing: [], omitted: [],
    targets: [...new Map(selections.flatMap(({ preview }) => preview.targets.filter(({ role }) => role === 'wiki-citation')
      .map((target) => [target.path, target] as const))).values()],
    available: selections.reduce((total, { preview }) => total + preview.available, 0),
    estimatedTokens: selections.reduce((total, { preview }) => total + preview.estimatedTokens, 0)
  };
}

async function selectPage(assignment: WikiAssignment, input: WikiBatchInput, topics: readonly WikiTopic[], changeId: string) {
  const { context, queue, locale } = input;
  const current = queue.topics.get(assignment.path);
  if (current && !current.intact) throw new ContextError('section-missing', { path: current.path });
  const oldPaths = Object.keys(current?.revisions ?? {});
  const historical = oldPaths.filter((path) => !assignment.sources.includes(path));
  const priorSources = historical.filter((path) => queue.materials.has(path))
    .map((path) => ({ path, title: context.index.titleOf(path) }));
  const notes = materialNotes(assignment.sources, true);
  if (current) {
    notes.push({ path: current.path, role: 'wiki-block', send: 'section', priority: 100, required: true,
      extractSection: (loaded) => {
        const block = readManagedBlock(loaded.body);
        return loaded.revision === current.revision && block?.intact ? readWikiReceipt(block.content).content : null;
      } });
  }
  const selection = await selectContext({
    taskId: 'wiki-compile', taskVersion: WIKI_COMPILE_VERSION, createFolders: [queue.folder], allowedChanges: WIKI_CHANGES,
    notes, targets: [...topics.filter(({ path }) => path !== assignment.path).map(({ path }) => ({ path, role: 'wiki-related' })),
      ...historical.map((path) => ({ path, role: queue.materials.has(path) ? 'wiki-citation' : 'wiki-safety' }))],
    blocks: wikiCompileBlocks(assignment, topics, locale, priorSources, input.focus)
  }, context);
  // A previous synthesis can disclose information from a source the user has since excluded.
  // Keep historical paths in the plan for live rechecks, even when their titles and paths are not sent.
  const registered = new Set(selection.plan.targets.map(({ path }) => path));
  if (historical.some((path) => !registered.has(path))) throw new ContextError('source-excluded', { path: assignment.path });
  const changedSource = selection.plan.sources.find(({ path, revision }) => path !== current?.path && queue.materials.get(path) !== revision);
  if (changedSource) throw new ContextError('source-missing', { path: changedSource.path });
  if (current) {
    // The managed text is a source for the model; the same current file is also an explicit Wiki write target.
    selection.plan.targets = [...selection.plan.targets, { path: current.path, role: 'wiki', revision: selection.plan.sources.find((source) => source.path === current.path)!.revision }];
  }
  const task = taskFactories['wiki-compile']({ selection, assignment, topics, priorSources, locale, changeId,
    priorRevisions: current?.revisions, now: input.now(), id: input.id, ...(input.focus?.trim() ? { focus: input.focus } : {}) });
  return { path: assignment.path, selection, task };
}

export interface WikiBatchResult {
  proposal?: StoredProposal;
  status: 'ready' | 'empty' | 'cancelled' | 'no-changes';
  skipped: string[];
  /** Chosen materials beyond this batch: asking again compiles them (docs/AI-WORKSPACE.md 6.1, the rest wait). */
  deferred?: number;
}

/** Adds one request to the batch total; a count any request left unreported stays unknown, and costs add up. */
export function addBatchUsage(total: ProviderUsage, usage: ProviderUsage): void {
  total.input += usage.input;
  total.output += usage.output;
  if (usage.inputReported === false) total.inputReported = false;
  if (usage.outputReported === false) total.outputReported = false;
  if (usage.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + usage.costUsd;
}

export async function runWikiBatch(input: WikiBatchInput): Promise<WikiBatchResult> {
  const result = await compileBatch(input);
  if (input.scope === undefined || result.status === 'cancelled') return result;
  const left = Math.max(0, scopeWikiQueue(input.queue, input.scope).unclassified.length - MAX_WIKI_MATERIALS);
  return left ? { ...result, deferred: left } : result;
}

async function compileBatch(input: WikiBatchInput): Promise<WikiBatchResult> {
  const scoped = input.scope !== undefined;
  const queue = scoped ? scopeWikiQueue(input.queue, input.scope!) : input.queue;
  if (scoped) input = { ...input, queue };
  const { signal, locale, engine } = input;
  // A chosen scope leaves the queue's rotation alone: the materials still waiting keep their turn.
  const saveQueue = (materials: Parameters<EngineRuntime['saveWikiQueue']>[0], cursor: Parameters<EngineRuntime['saveWikiQueue']>[1]): Promise<void> =>
    !scoped ? engine.saveWikiQueue(materials, cursor) : Object.keys(materials).length ? engine.saveWikiQueue(materials, {}) : Promise.resolve();
  const skipped: string[] = [];
  const topics = [...queue.topics.values()].map(({ path, title }) => ({ path, title }));
  const usage: ProviderUsage = { input: 0, output: 0 };
  const generate = async (prompt: ReturnType<TaskSpec['buildPrompt']>, plan: ContextPlan): Promise<unknown> => {
    await input.check(plan);
    signal.throwIfAborted();
    const result = await engine.generateWikiPrompt(prompt, input.provider, signal, input.usageContext);
    addBatchUsage(usage, result.usage);
    signal.throwIfAborted();
    return result.json;
  };
  const pages: Array<Awaited<ReturnType<typeof selectPage>>> = [];
  const collectPages = async (assignments: readonly WikiAssignment[]): Promise<void> => {
    const materials = new Set<string>();
    for (const assignment of assignments) {
      signal.throwIfAborted();
      if (pages.length === MAX_WIKI_PAGES) break;
      const sources = assignment.sources.filter((path) => materials.has(path));
      sources.push(...assignment.sources.filter((path) => !materials.has(path)).slice(0, MAX_WIKI_MATERIALS - materials.size));
      while (sources.length) {
        try {
          pages.push(await selectPage({ ...assignment, sources }, input, topics, `wiki-page-${pages.length + 1}`));
          for (const source of sources) materials.add(source);
          break;
        } catch (error) {
          if (!(error instanceof ContextError)) throw error;
          const index = error.detail.path === undefined ? -1 : sources.indexOf(error.detail.path);
          if (index === -1) { skipped.push(assignment.path); break; }
          skipped.push(...sources.splice(index, 1));
        }
      }
    }
  };
  if (!queue.preferClassification || !queue.unclassified.length) await collectPages(queue.ready);
  if (!pages.length) {
    const paths = queue.unclassified.slice(0, MAX_WIKI_MATERIALS).map(({ path }) => path);
    const cursor = paths.at(-1);
    if (!cursor) return { status: skipped.length ? 'no-changes' : 'empty', skipped };
    let selection: ContextSelection | null;
    try {
      selection = await confirmContext({
        select: (omit) => selectContext({ taskId: 'wiki-compile', taskVersion: WIKI_COMPILE_VERSION,
          createFolders: [], allowedChanges: [], notes: materialNotes(paths), blocks: wikiClassificationBlocks(topics, locale) }, { ...input.context, omit }),
        preview: (preview) => input.preview({ ...preview, catalogueTitles: topics.map(({ title }) => title) }),
        trusted: false, previewed: false, markPreviewed: async () => {}
      });
    } catch (error) {
      if (!(error instanceof ContextError) || error.code !== 'empty') throw error;
      const trimmed = error.detail.preview?.trimmed.map(({ path }) => path) ?? [];
      if (trimmed.length) await saveQueue({}, { classificationCursor: cursor, preferClassification: false });
      return { status: trimmed.length ? 'no-changes' : 'cancelled', skipped: [...skipped, ...trimmed] };
    }
    if (!selection) return { status: 'cancelled', skipped };
    const output = await generate(buildWikiClassificationPrompt(selection, topics, locale), selection.plan);
    const materials = selection.notes.map(({ path }) => path);
    const suggested = classifyWikiTopics(output, materials, topics, queue.folder,
      (path) => queue.occupied.has(wikiPathKey(path)) || input.exists(path));
    includePreviousTopics(suggested, materials, queue, locale);
    if (!suggested.length) {
      await saveQueue({}, { classificationCursor: cursor, preferClassification: false });
      return { status: 'no-changes', skipped };
    }
    const decision = await input.confirm(suggested);
    const confirmed = new Map(decision?.map((assignment) => [assignment.path, new Set(assignment.sources)]));
    const accepted = suggested.flatMap((assignment) => {
      const sources = assignment.sources.filter((path) => confirmed.get(assignment.path)?.has(path));
      return sources.length ? [{ ...assignment, sources }] : [];
    });
    if (signal.aborted) return { status: 'cancelled', skipped };
    if (!accepted.length) {
      await saveQueue({}, { classificationCursor: cursor, preferClassification: false });
      return { status: 'cancelled', skipped };
    }
    const revisions = new Map(selection.plan.sources.flatMap(({ path, revision }) => revision ? [[path, revision] as const] : []));
    await input.check(selection.plan);
    await saveQueue(confirmedWikiAssignments(accepted, revisions), { classificationCursor: cursor, preferClassification: false });
    // The answer may repeat what a chosen material says: once the user leaves one out (in the preview or the topic
    // confirmation), the answer no longer goes along as a hint.
    if (scoped && input.focus !== undefined) {
      const kept = new Set(accepted.flatMap((assignment) => assignment.sources));
      if (paths.some((path) => !kept.has(path))) {
        const { focus: _focus, ...rest } = input;
        input = rest;
      }
    }
    await collectPages(accepted);
  }
  if (!pages.length) return { status: 'no-changes', skipped };
  const selections = pages.map(({ selection }) => selection);
  if (signal.aborted || !(await input.preview(mergePreviews(selections, topics))).send) return { status: 'cancelled', skipped };
  const changes: unknown[] = [];
  for (const { path, task, selection } of pages) {
    const output = await generate(task.buildPrompt(selection.plan, locale), selection.plan);
    const proposed = task.toChanges(output, selection.plan);
    changes.push(...proposed);
    if (!proposed.length) skipped.push(path);
  }
  signal.throwIfAborted();
  const plan = mergePlans(selections);
  const batch: TaskSpec = { ...pages[0]!.task, toChanges: () => changes };
  const proposal = await engine.proposeWiki(batch, plan, null, usage, signal);
  await saveQueue({}, { compileCursor: pages.at(-1)!.path, preferClassification: !proposal });
  return proposal ? { proposal, status: 'ready', skipped } : { status: 'no-changes', skipped };
}

/** Changed material can affect a page even when the classifier suggests a different topic. */
function includePreviousTopics(
  assignments: WikiAssignment[], materials: readonly string[], queue: WikiQueue, locale: WikiBatchInput['locale']
): void {
  const byPath = new Map(assignments.map((assignment) => [assignment.path, assignment]));
  for (const topic of queue.topics.values()) {
    const sources = materials.filter((path) => Object.hasOwn(topic.revisions, path) && topic.revisions[path] !== queue.materials.get(path));
    if (!sources.length) continue;
    const existing = byPath.get(topic.path);
    if (existing) existing.sources = [...new Set([...existing.sources, ...sources])];
    else assignments.push({ path: topic.path, title: topic.title, existing: true, sources, confidence: 'medium',
      reason: locale === 'zh-CN' ? '这篇主题页引用了素材的旧版本。' : 'This topic cites an earlier version of the material.' });
  }
}

/** Progress of a compile as the AI panel shows it. `waiting` means a dialog is open and the user decides. */
export type WikiRunStep = { step: 'context'; notes: number; tokens: number } | { step: 'generating'; service: string } | { step: 'waiting' };

/**
 * Reports the batch's two dialogs as waiting for the user, so the time spent choosing topics or reading the second
 * send preview never counts as generating. The first preview comes before any request and keeps the context step.
 */
export function followWikiSteps(service: string, onStep?: (step: WikiRunStep) => void) {
  let sent = false;
  return {
    async preview<T extends { send: boolean }>(preview: { notes: readonly unknown[]; estimatedTokens: number }, ask: () => Promise<T>): Promise<T> {
      if (sent) onStep?.({ step: 'waiting' });
      const answer = await ask();
      if (answer.send) {
        sent = true;
        onStep?.({ step: 'context', notes: preview.notes.length, tokens: preview.estimatedTokens });
        onStep?.({ step: 'generating', service });
      }
      return answer;
    },
    confirm<T>(ask: () => Promise<T>): Promise<T> {
      onStep?.({ step: 'waiting' });
      return ask();
    }
  };
}
