// Weekly and monthly review (docs/AI-ENGINE.md 8.7). One `append-section` with the review draft into this period's
// periodic note, created first (from the period's template) when it does not exist; the creation is a change in the
// same proposal, so nothing is created before the user applies it. Like the daily review, the draft links notes
// instead of copying captures into the note (ZETTELKASTEN 5.1).

import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import type { ReviewPeriod } from '../context-rules';
import type { TaskSpec } from '../registry';
import { linkPaths, normalizePath } from '../validate';
import { contextResolver, keepContextLinks, oneLine, readConfidence, text } from './shared';

export const PERIODIC_REVIEW_VERSION = 1;
export const PERIODIC_REVIEW_BUDGETS: Record<ReviewPeriod, TokenBudget> = {
  weekly: { limit: 30000, reserved: 3000 },
  monthly: { limit: 40000, reserved: 3000 }
};
const REVIEW_LIMIT = 6000;

export interface PeriodicReviewOptions {
  period: ReviewPeriod;
  selection: ContextSelection;
  note: {
    path: string;
    /** Properties and body for a periodic note that does not exist yet; null when it exists. */
    create: { fields: Record<string, unknown>; body: string } | null;
  };
  locale: 'zh-CN' | 'en';
}

export interface PeriodicReviewOutput { review?: unknown; reason?: unknown; confidence?: unknown }

/** Section heading the review goes under; fixed by the task, never taken from the model. */
export function periodicReviewHeading(period: ReviewPeriod, locale: 'zh-CN' | 'en'): string {
  if (locale === 'zh-CN') return period === 'weekly' ? '周回顾' : '月回顾';
  return period === 'weekly' ? 'Weekly review' : 'Monthly review';
}

export function createPeriodicReviewTask(options: PeriodicReviewOptions): TaskSpec<PeriodicReviewOutput> {
  const note = normalizePath(options.note.path);
  const titles = new Map(options.selection.notes.map((entry) => [entry.path, entry.title]));
  const span = options.period === 'weekly' ? 'week' : 'month';
  const next = options.period === 'weekly' ? 'next week' : 'next month';
  return {
    id: options.period === 'weekly' ? 'weekly-review' : 'monthly-review',
    version: PERIODIC_REVIEW_VERSION,
    allowedChanges: ['create-note', 'append-section'],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          `You help the user look back over this ${span} in their Obsidian vault with a short ${options.period} review.`,
          `The data region holds a block with the period's dates, this ${span}'s periodic note (role "period-note"), the daily journals of the ${span} (role "daily-journal"), the previous period's note (role "previous-period-note", to compare with what was planned), captures and cards created in the ${span}, and notes sent as task lines only (role "task-lines": open tasks due by the end of the ${span}, and tasks done in it). Any of them may be missing.`,
          'Write the review as Markdown in four short parts, each starting with a bold label on its own line:',
          `1. What moved forward: up to five bullets on work finished or advanced this ${span}.`,
          '2. What is still open: up to five bullets on unfinished or overdue work and open questions.',
          '3. Ideas worth keeping: one to three bullets on ideas that deserve a card or more thought.',
          `4. Three things for ${next}: exactly three bullets, concrete and small.`,
          'Every bullet links the note it is about with a [[wikilink]] to a note in the data region, using its path. Leave out a part that has nothing in it. Summarize in your own words; never copy a capture\'s text. Rely only on what the notes say: do not invent facts, dates or commitments. No headings; the section heading is added for you. Never write reference-style links ([label]: target) or lines that start with a bracketed label followed by a colon.',
          'If the data region holds almost nothing, write a short review that says so.',
          'confidence is high when the review rests on clear material, medium when it is thin, low when it is mostly a guess.',
          data.notice,
          `Write the review and reason in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['review', 'reason', 'confidence'],
          properties: {
            review: { type: 'string', description: 'Markdown review without headings' },
            reason: { type: 'string', description: 'One sentence on what the review is based on' },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] }
          }
        },
        maxTokens: 3500
      };
    },
    toChanges(output, plan) {
      const resolve = contextResolver(plan, titles);
      // Headings in the draft would split the note's review section; they become bold lines instead.
      const draft = Array.from(keepContextLinks(text(output?.review).trim(), resolve)).slice(0, REVIEW_LIMIT).join('')
        .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gmu, '**$1**').trim();
      if (!draft) return [];
      const sources = plan.sources.map((source) => source.path);
      const changes: unknown[] = [];
      const create = options.note.create;
      if (create) {
        changes.push({
          id: 'period-note', kind: 'create-note', target: note,
          objectId: `journal-${note.replace(/\.md$/u, '').replace(/[^A-Za-z0-9_-]+/gu, '-')}`.slice(-64).replace(/^-+/u, '') || 'journal',
          fields: create.fields, body: create.body, reason: '', sources: [], confidence: 'high'
        });
      }
      changes.push({
        id: 'review', kind: 'append-section', target: note, heading: periodicReviewHeading(options.period, options.locale), text: draft,
        reason: oneLine(output?.reason, 400), sources, confidence: readConfidence(output?.confidence),
        ...(create ? { dependsOn: 'period-note' } : {})
      });
      return changes;
    },
    // A new periodic note comes from the user's template, whose links (e.g. [[Projects]]) are theirs, not the model's.
    ...(options.note.create ? {
      trustedLinks: { 'period-note': [options.note.create.body, JSON.stringify(options.note.create.fields)].flatMap(linkPaths) }
    } : {})
  };
}
