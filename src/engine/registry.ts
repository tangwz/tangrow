// Task registry (docs/AI-ENGINE.md section 4). Each task declares the write kinds it may produce;
// `buildProposal` enforces that declaration through validation, whatever the model returned.

import type { EngineMessage, JsonSchema } from './providers/types';
import type { ChangeKind, ContextPlan, Proposal } from './types';
import { validateChanges, type ValidationHost } from './validate';

/** `dev-echo` is a read-only test task registered only in owner and development builds. */
export type TaskId = 'daily-review' | 'distill-cards' | 'para-file' | 'connect-card' | 'wiki-compile' | 'dev-echo';

export interface EnginePrompt {
  system: string;
  messages: EngineMessage[];
  schema: JsonSchema;
  maxTokens: number;
}

export interface TaskSpec<Output = unknown> {
  id: TaskId;
  /** Bumped whenever the prompt or schema changes; written into change set records. */
  version: number;
  allowedChanges: readonly ChangeKind[];
  buildPrompt(plan: ContextPlan, locale: 'zh-CN' | 'en'): EnginePrompt;
  /** Pure mapping from model output to candidate changes; never reads or writes files. */
  toChanges(output: Output, plan: ContextPlan): unknown[];
}

const tasks = new Map<TaskId, TaskSpec>();

export function registerTask(task: TaskSpec): void {
  if (tasks.has(task.id)) throw new Error(`Task ${task.id} is already registered.`);
  tasks.set(task.id, task);
}

export function getTask(id: TaskId): TaskSpec | undefined {
  return tasks.get(id);
}

/** Maps a model result into a proposal. The task's whitelist always wins over the context plan. */
export function buildProposal(
  task: TaskSpec, output: unknown, plan: ContextPlan, host: ValidationHost, options: { id: string; now: string }
): Proposal {
  const allowed = plan.allowedChanges.filter((kind) => task.allowedChanges.includes(kind));
  const scoped: ContextPlan = { ...plan, allowedChanges: allowed };
  let raw: unknown[];
  try { raw = task.toChanges(output, scoped); }
  catch { raw = []; }
  const { changes, dropped } = validateChanges(Array.isArray(raw) ? raw : [], scoped, host);
  const revisions: Record<string, string | null> = {};
  for (const entry of [...plan.sources, ...plan.targets]) revisions[entry.path] = entry.revision;
  return { id: options.id, taskId: task.id, taskVersion: task.version, createdAt: options.now, changes, revisions, dropped };
}
