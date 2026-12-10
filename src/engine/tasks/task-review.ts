// Review open tasks (docs/AI-ENGINE.md 8.8). Read-only: the model sorts the open task lines it was sent into "do
// today", "needs a decision" and "can be dropped", citing them by the ids Tangrow gave them. The result shows each
// task's own text from the note, never the model's wording, and nothing is ever written: no task is ticked, deleted
// or rewritten.

import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import { sentTaskLines } from '../context-rules';
import type { TaskSpec } from '../registry';
import type { ReportSectionId, RunReport, RunReportItem } from '../run-report';
import { oneLine } from './shared';

export const TASK_REVIEW_VERSION = 1;
export const TASK_REVIEW_BUDGET: TokenBudget = { limit: 24000, reserved: 2500 };
export const TASK_REVIEW_LIMITS: Record<'today' | 'decide' | 'drop', number> = { today: 3, decide: 10, drop: 10 };

interface GroupItem { tasks?: unknown; reason?: unknown }
export interface TaskReviewOutput { today?: GroupItem[]; decide?: GroupItem[]; drop?: GroupItem[] }

export function createTaskReviewTask(options: { selection: ContextSelection }): TaskSpec<TaskReviewOutput> {
  const lines = sentTaskLines(options.selection.notes);
  const group = { type: 'object', additionalProperties: false, required: ['tasks', 'reason'], properties: {
    tasks: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', description: 'Task id from the data region, e.g. t3-12' } },
    reason: { type: 'string', description: 'One sentence on why' }
  } };
  return {
    id: 'task-review',
    version: TASK_REVIEW_VERSION,
    allowedChanges: [],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You help the user review the open tasks in their Obsidian vault. You only advise; you never change a task.',
          'The data region holds today\'s date and notes sent as task lines only (role "task-lines"). Each line starts with a task id in brackets, such as [t3-12], followed by the task; a line may carry a due date after 📅. A note may start with the day it was last edited.',
          `Sort the tasks that need attention into three groups and cite them only by their ids:`,
          `- today: at most ${TASK_REVIEW_LIMITS.today} entries, the tasks most worth doing today, with today's date and due dates in mind.`,
          `- decide: at most ${TASK_REVIEW_LIMITS.decide} entries for tasks that need a decision: overdue, duplicates or near-duplicates (one entry listing all their ids), or tasks in notes nobody has edited for a long time.`,
          `- drop: at most ${TASK_REVIEW_LIMITS.drop} entries for tasks that look obsolete or no longer worth doing.`,
          'Each entry gives one sentence of reason. A task appears in at most one group. Leave out tasks that need no attention; empty groups are fine. Use only ids that appear in the data region.',
          data.notice,
          `Write the reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['today', 'decide', 'drop'],
          properties: {
            today: { type: 'array', maxItems: TASK_REVIEW_LIMITS.today, items: group },
            decide: { type: 'array', maxItems: TASK_REVIEW_LIMITS.decide, items: group },
            drop: { type: 'array', maxItems: TASK_REVIEW_LIMITS.drop, items: group }
          }
        },
        maxTokens: 2500
      };
    },
    toChanges() { return []; },
    report(output, plan) {
      const sent = new Set(plan.sources.map((source) => source.path));
      const used = new Set<string>();
      const sections: RunReport['sections'] = [];
      for (const id of ['today', 'decide', 'drop'] as const) {
        const items: RunReportItem[] = [];
        const entries = Array.isArray(output?.[id]) ? output[id]! : [];
        for (const entry of entries) {
          if (items.length >= TASK_REVIEW_LIMITS[id] || !entry || typeof entry !== 'object') continue;
          // Only ids of lines that were actually sent, each task once across all groups.
          const tasks = (Array.isArray(entry.tasks) ? entry.tasks : [])
            .filter((task): task is string => typeof task === 'string')
            .map((task) => task.trim().replace(/^\[|\]$/gu, ''))
            .filter((task) => { const line = lines.get(task); return !!line && sent.has(line.path) && !used.has(task) && !!used.add(task); });
          if (!tasks.length) continue;
          const found = tasks.map((task) => lines.get(task)!);
          const reason = oneLine(entry.reason, 400);
          items.push({ text: found.map((line) => line.text).join(' · '), ...(reason ? { reason } : {}), notes: [...new Set(found.map((line) => line.path))] });
        }
        if (items.length) sections.push({ id: id as ReportSectionId, items });
      }
      return sections.length ? { sections } : null;
    }
  };
}
