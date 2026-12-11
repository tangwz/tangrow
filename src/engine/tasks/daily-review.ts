// Daily review (docs/AI-ENGINE.md 8.1). One `append-section` with the review draft into today's Journal (created
// first when it does not exist), and up to five next steps that each start their own task run: distilling a
// capture or note into cards, or filing a pending capture. The review itself never writes anything else, and it
// links to captures instead of copying them into the Journal (ZETTELKASTEN 5.1).

import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import type { FollowUp, TaskSpec } from '../registry';
import type { ContextPlan } from '../types';
import { linkPaths, normalizePath } from '../validate';
import { contextResolver, keepContextLinks, oneLine, readConfidence, text } from './shared';

export const DAILY_REVIEW_VERSION = 1;
export const DAILY_REVIEW_BUDGET: TokenBudget = { limit: 30000, reserved: 3000 };
export const MAX_NEXT_STEPS = 5;
/** Roles a "distill" next step may point at: material, not cards that already exist. */
const DISTILL_ROLES = new Set(['new-capture', 'pending-capture', 'today-journal', 'yesterday-journal']);
const REVIEW_LIMIT = 4000;

export interface DailyReviewOptions {
  selection: ContextSelection;
  journal: {
    path: string;
    /** Properties and body for a Journal that does not exist yet; null when it exists. */
    create: { fields: Record<string, unknown>; body: string } | null;
  };
  /** Pending captures that a "file" next step may point at. */
  pending: readonly string[];
  locale: 'zh-CN' | 'en';
}

interface StepOutput { task?: unknown; path?: unknown; reason?: unknown }
export interface ReviewOutput { review?: unknown; reason?: unknown; confidence?: unknown; nextSteps?: StepOutput[] }

/** Section heading the review goes under; fixed by the task, never taken from the model. */
export function reviewHeading(locale: 'zh-CN' | 'en'): string {
  return locale === 'zh-CN' ? '回顾' : 'Review';
}

export function createDailyReviewTask(options: DailyReviewOptions): TaskSpec<ReviewOutput> {
  const journal = normalizePath(options.journal.path);
  const titles = new Map(options.selection.notes.map((note) => [note.path, note.title]));
  const pending = new Set(options.pending.map(normalizePath));

  const steps = (output: ReviewOutput, plan: ContextPlan): FollowUp[] => {
    const roles = new Map(plan.sources.map((source) => [source.path, source.role ?? '']));
    const resolve = contextResolver(plan, titles);
    const seen = new Set<string>();
    const result: FollowUp[] = [];
    for (const step of Array.isArray(output?.nextSteps) ? output.nextSteps : []) {
      if (result.length >= MAX_NEXT_STEPS || !step || typeof step !== 'object' || typeof step.path !== 'string') continue;
      const path = resolve(step.path);
      if (!path || seen.has(path)) continue;
      const task = step.task === 'distill' ? 'distill-cards' : step.task === 'file' ? 'para-file' : null;
      if (task === 'distill-cards' && !DISTILL_ROLES.has(roles.get(path) ?? '')) continue;
      if (task === 'para-file' && !pending.has(path)) continue;
      if (!task) continue;
      seen.add(path);
      result.push({ task, path, reason: oneLine(step.reason, 400) });
    }
    return result;
  };

  return {
    id: 'daily-review',
    version: DAILY_REVIEW_VERSION,
    allowedChanges: ['create-note', 'append-section'],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You help the user close their day in their Obsidian vault with a short daily review.',
          'The data region holds today\'s journal (role "today-journal"), yesterday\'s journal, today\'s new captures, other pending captures, cards due for review, recent cards without connections, and a block of open tasks due today or overdue. Any of them may be missing.',
          'Write the review as Markdown in three short parts, each starting with a bold label on its own line:',
          '1. What was captured today: two to four bullets, each one sentence that links the note it is about.',
          '2. Ideas worth developing: one to three bullets on ideas from the material that deserve a card or more thought, each linking its note.',
          '3. Three things for tomorrow: exactly three bullets, concrete and small, drawn from due tasks, pending captures and the ideas above.',
          'Refer to notes only by [[wikilinks]] to notes in the data region, using their path. Summarize in your own words; never copy a capture\'s text into the review. No headings; the section heading is added for you. Never write reference-style links ([label]: target) or lines that start with a bracketed label followed by a colon.',
          `Then suggest up to ${MAX_NEXT_STEPS} next steps that the user can start one by one. Each is either "distill" (turn a capture or journal into cards; path of a note with role new-capture, pending-capture, today-journal or yesterday-journal) or "file" (decide where a pending capture belongs; path of a note with role new-capture or pending-capture). Suggest a step only when it clearly helps; an empty list is fine.`,
          'If the data region holds almost nothing, write a short review that says so and suggest no steps.',
          'confidence is high when the review rests on clear material, medium when it is thin, low when it is mostly a guess.',
          data.notice,
          `Write the review and reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['review', 'reason', 'confidence', 'nextSteps'],
          properties: {
            review: { type: 'string', description: 'Markdown review without headings' },
            reason: { type: 'string', description: 'One sentence on what the review is based on' },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            nextSteps: {
              type: 'array', maxItems: MAX_NEXT_STEPS,
              items: {
                type: 'object', additionalProperties: false, required: ['task', 'path', 'reason'],
                properties: {
                  task: { type: 'string', enum: ['distill', 'file'] },
                  path: { type: 'string', description: 'Path of the note in the data region' },
                  reason: { type: 'string', description: 'One sentence on why this step helps' }
                }
              }
            }
          }
        },
        maxTokens: 2500
      };
    },
    toChanges(output, plan) {
      const resolve = contextResolver(plan, titles);
      // Headings in the draft would split the Journal's review section; they become bold lines instead.
      const draft = Array.from(keepContextLinks(text(output?.review).trim(), resolve)).slice(0, REVIEW_LIMIT).join('')
        .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gmu, '**$1**').trim();
      if (!draft) return [];
      const sources = plan.sources.map((source) => source.path);
      const changes: unknown[] = [];
      const create = options.journal.create;
      if (create) {
        changes.push({
          id: 'journal', kind: 'create-note', target: journal,
          objectId: `journal-${journal.replace(/\.md$/u, '').replace(/[^A-Za-z0-9_-]+/gu, '-')}`.slice(-64).replace(/^-+/u, '') || 'journal',
          fields: create.fields, body: create.body, reason: '', sources: [], confidence: 'high'
        });
      }
      changes.push({
        id: 'review', kind: 'append-section', target: journal, heading: reviewHeading(options.locale), text: draft,
        reason: oneLine(output?.reason, 400), sources, confidence: readConfidence(output?.confidence),
        ...(create ? { dependsOn: 'journal' } : {})
      });
      return changes;
    },
    annotate(output, plan) {
      const followUps = steps(output, plan);
      return followUps.length ? { followUps } : {};
    },
    // A new Journal comes from the user's template, whose links (e.g. [[Projects]]) are theirs, not the model's.
    ...(options.journal.create ? {
      trustedLinks: { journal: [options.journal.create.body, JSON.stringify(options.journal.create.fields)].flatMap(linkPaths) }
    } : {})
  };
}
