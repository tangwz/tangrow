// Brief me on this project (docs/AI-ENGINE.md 8.9). Read-only: the goal, where things stand, what is stuck and the
// next steps, each resting on notes of the project that were sent. Nothing is written.

import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import type { TaskSpec } from '../registry';
import type { ReportSectionId, RunReport, RunReportItem } from '../run-report';
import { contextResolver, oneLine } from './shared';

export const PROJECT_BRIEF_VERSION = 1;
export const PROJECT_TASK_BUDGET: TokenBudget = { limit: 30000, reserved: 3000 };
const LIMITS: Record<'goal' | 'status' | 'stuck' | 'next', number> = { goal: 1, status: 5, stuck: 5, next: 3 };

interface BriefPoint { text?: unknown; notes?: unknown }
export interface ProjectBriefOutput { goal?: BriefPoint[]; status?: BriefPoint[]; stuck?: BriefPoint[]; next?: BriefPoint[] }

/** The data region as the project tasks describe it to the model. */
export function projectDataDescription(): string {
  return 'The data region holds the project note (role "project-note"), other notes in the project\'s folder or linked to it (role "project-member", sent as excerpts), and the task overview\'s lines that link the project (role "task-lines", task lines only). Notes other than the project note may be missing.';
}

export function createProjectBriefTask(options: { selection: ContextSelection }): TaskSpec<ProjectBriefOutput> {
  const titles = new Map(options.selection.notes.map((note) => [note.path, note.title]));
  const point = { type: 'object', additionalProperties: false, required: ['text', 'notes'], properties: {
    text: { type: 'string', description: 'One sentence, plain text' },
    notes: { type: 'array', maxItems: 4, items: { type: 'string', description: 'Path of a note in the data region this rests on' } }
  } };
  return {
    id: 'project-brief',
    version: PROJECT_BRIEF_VERSION,
    allowedChanges: [],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You brief the user on one project in their Obsidian vault. You only report; you never change a note.',
          projectDataDescription(),
          'Reply with four groups of short points, each one plain sentence without Markdown or links:',
          `- goal: exactly ${LIMITS.goal} point, the project's goal in one sentence.`,
          `- status: up to ${LIMITS.status} points on where things stand: what is done, what is in progress, open tasks.`,
          `- stuck: up to ${LIMITS.stuck} points on what is blocked, undecided or has gone quiet.`,
          `- next: up to ${LIMITS.next} concrete next steps, in the order you would take them.`,
          'For each point, list in notes the paths of the notes in the data region it rests on. Rely only on what the notes say: do not invent facts, dates or commitments. When the notes say too little for a group, leave it empty.',
          data.notice,
          `Write in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['goal', 'status', 'stuck', 'next'],
          properties: {
            goal: { type: 'array', maxItems: LIMITS.goal, items: point },
            status: { type: 'array', maxItems: LIMITS.status, items: point },
            stuck: { type: 'array', maxItems: LIMITS.stuck, items: point },
            next: { type: 'array', maxItems: LIMITS.next, items: point }
          }
        },
        maxTokens: 2500
      };
    },
    toChanges() { return []; },
    report(output, plan) {
      const resolve = contextResolver(plan, titles);
      const sections: RunReport['sections'] = [];
      for (const id of ['goal', 'status', 'stuck', 'next'] as const) {
        const items: RunReportItem[] = [];
        for (const entry of Array.isArray(output?.[id]) ? output[id]! : []) {
          if (items.length >= LIMITS[id] || !entry || typeof entry !== 'object') continue;
          const text = oneLine(entry.text, 400);
          if (!text) continue;
          const notes = (Array.isArray(entry.notes) ? entry.notes : []).filter((note): note is string => typeof note === 'string')
            .map((note) => resolve(note)).filter((path): path is string => path !== null);
          items.push({ text, notes: [...new Set(notes)] });
        }
        if (items.length) sections.push({ id: id as ReportSectionId, items });
      }
      return sections.length ? { sections } : null;
    }
  };
}
