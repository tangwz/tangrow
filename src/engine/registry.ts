// Task registry (docs/AI-ENGINE.md section 4). Each task declares the write kinds it may produce;
// `buildProposal` enforces that declaration through validation, whatever the model returned.

import type { EngineMessage, JsonSchema } from './providers/types';
import type { RunReport } from './run-report';
import type { Change, ChangeKind, ContextPlan, Proposal } from './types';
import { validateChanges, type ValidationHost } from './validate';
import { createWikiCompileTask } from './tasks/wiki-compile';

/** `dev-echo` is a read-only test task registered only in owner and development builds. */
export const TASK_IDS = [
  'daily-review', 'distill-cards', 'para-file', 'connect-card', 'wiki-compile',
  'weekly-review', 'monthly-review', 'task-review', 'project-brief', 'project-plan', 'dev-echo'
] as const;
export type TaskId = (typeof TASK_IDS)[number];

export interface EnginePrompt {
  system: string;
  messages: EngineMessage[];
  schema: JsonSchema;
  maxTokens: number;
}

/** Review hints for one change: shown next to it, never written. */
export interface ChangeHint {
  /** Existing notes (context sources) this new note may duplicate. */
  duplicateOf?: string[];
  /**
   * Other changes of the same proposal this one only makes sense with (e.g. a task receipt and its task).
   * Validation's `requires` only covers creations; this covers the rest: the change is dropped when one of them
   * did not survive validation, and the review selects and unselects them together.
   */
  needs?: string[];
}

/** A suggestion to start another task on a source, e.g. para-file handing a capture to distill-cards. */
/** Tasks a proposal may suggest as a next step; each runs on its own, with its own preview and review. */
export const FOLLOW_UP_TASKS = ['distill-cards', 'para-file'] as const;
export interface FollowUp {
  task: (typeof FOLLOW_UP_TASKS)[number];
  path: string;
  reason: string;
}

export interface ProposalNotes {
  hints?: Record<string, ChangeHint>;
  followUps?: FollowUp[];
}

export interface TaskSpec<Output = unknown> {
  id: TaskId;
  /** Bumped whenever the prompt or schema changes; written into change set records. */
  version: number;
  allowedChanges: readonly ChangeKind[];
  buildPrompt(plan: ContextPlan, locale: 'zh-CN' | 'en'): EnginePrompt;
  /** Pure mapping from model output to candidate changes; never reads or writes files. */
  toChanges(output: Output, plan: ContextPlan): unknown[];
  /**
   * Optional review notes for the changes that survived validation (duplicate hints, follow-up tasks).
   * Pure like `toChanges`; the runtime keeps only notes that refer to kept changes and context sources.
   */
  annotate?(output: Output, plan: ContextPlan, changes: readonly Change[]): ProposalNotes;
  /**
   * Read-only result of a task that answers instead of writing (docs/AI-ENGINE.md 8.6). Pure like `toChanges`; the
   * runtime keeps only known sections, plain text and notes that were sent (`scopeReport`).
   */
  report?(output: Output, plan: ContextPlan): RunReport | null;
  /**
   * Links the task itself put into a change from the user's own material (a Journal template), by change id. They
   * are kept as written even when they point outside the context; links from the model are still checked.
   */
  trustedLinks?: Readonly<Record<string, readonly string[]>>;
}

/** Keeps only notes that refer to kept changes and to notes that were sent to the model. */
export function scopeNotes(notes: ProposalNotes, plan: ContextPlan, changes: readonly Change[]): ProposalNotes {
  const ids = new Set(changes.map((change) => change.id));
  const sources = new Set(plan.sources.map((source) => source.path));
  const hints: Record<string, ChangeHint> = {};
  for (const [id, hint] of Object.entries(notes.hints ?? {})) {
    if (!ids.has(id)) continue;
    const duplicateOf = [...new Set((hint.duplicateOf ?? []).filter((path) => typeof path === 'string' && sources.has(path)))];
    const needs = [...new Set((hint.needs ?? []).filter((other) => typeof other === 'string' && other !== id))];
    if (duplicateOf.length || needs.length) hints[id] = { ...(duplicateOf.length ? { duplicateOf } : {}), ...(needs.length ? { needs } : {}) };
  }
  const seen = new Set<string>();
  const followUps = (notes.followUps ?? []).filter((entry) => (FOLLOW_UP_TASKS as readonly string[]).includes(entry.task) && sources.has(entry.path)
    && typeof entry.reason === 'string' && !seen.has(entry.path) && !!seen.add(entry.path))
    .map((entry) => ({ task: entry.task, path: entry.path, reason: entry.reason }));
  return { ...(Object.keys(hints).length ? { hints } : {}), ...(followUps.length ? { followUps } : {}) };
}

/** Each change with its validation prerequisites plus the changes its hint says it needs. */
export function withNeeds(changes: readonly Change[], hints: Record<string, ChangeHint> | undefined): Change[] {
  return changes.map((change) => {
    const needs = hints?.[change.id]?.needs ?? [];
    if (!needs.length) return change;
    return { ...change, requires: [...new Set([...(change.requires ?? []), ...needs])] };
  });
}

/** Drops changes whose needed companions did not survive validation, until nothing else goes. */
export function pruneNeeds(changes: readonly Change[], hints: Record<string, ChangeHint> | undefined): Change[] {
  let kept = [...changes];
  for (let changed = true; changed;) {
    const ids = new Set(kept.map((change) => change.id));
    const next = kept.filter((change) => (hints?.[change.id]?.needs ?? []).every((id) => ids.has(id)));
    changed = next.length !== kept.length;
    kept = next;
  }
  return kept;
}

const tasks = new Map<TaskId, TaskSpec>();

/** Factories for tasks whose prompts are bound to a selected context. */
export const taskFactories = { 'wiki-compile': createWikiCompileTask } as const satisfies Partial<Record<TaskId, unknown>>;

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
  const { changes, dropped } = validateChanges(Array.isArray(raw) ? raw : [], scoped, host, task.trustedLinks);
  const revisions: Record<string, string | null> = {};
  for (const entry of [...plan.sources, ...plan.targets]) revisions[entry.path] = entry.revision;
  return { id: options.id, taskId: task.id, taskVersion: task.version, createdAt: options.now, changes, revisions, dropped };
}
