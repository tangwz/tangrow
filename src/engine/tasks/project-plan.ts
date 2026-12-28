// Break this project down (docs/AI-ENGINE.md 8.10). Proposes concrete tasks for the project, each one an existing
// `add-task` change the user checks on its own. Tasks go where the project workbench's own "add task" puts them: to
// the task overview with a link to the project note, or to the end of the project note when there is no overview.

import { withoutComments } from '../../markdown-blocks';
import { renderContextData, type ContextSelection } from '../context';
import { linksTo, taskLines } from '../context-rules';
import type { TaskSpec } from '../registry';
import { normalizePath } from '../validate';
import { projectDataDescription } from './project-brief';
import { noteLink, oneLine, readConfidence } from './shared';

export const PROJECT_PLAN_VERSION = 1;
export const MAX_PLAN_TASKS = 8;
const TASK_TEXT_LIMIT = 200;

interface PlanTask { text?: unknown; reason?: unknown; confidence?: unknown }
export interface ProjectPlanOutput { tasks?: PlanTask[] }

export interface ProjectPlanOptions {
  selection: ContextSelection;
  /** The project note; always sent. */
  project: { path: string; name: string };
  /** The task overview path from settings, when it exists. */
  overview: string | null;
}

/** Tasks plugin date markers (due, scheduled, start, created, done, cancelled) with their dates. */
const DATE_MARKERS = /[📅⏳🛫➕✅❌]\uFE0F?\s*\d{4}-\d{2}-\d{2}/gu;

/**
 * One line of plain task text: no checkbox, links, comments, dates or markers that would change what the line is.
 * Comments go with their content, links keep their visible text.
 */
export function planTaskText(value: unknown): string {
  const text = withoutComments(typeof value === 'string' ? value : '');
  const line = oneLine(text, TASK_TEXT_LIMIT * 2)
    .replace(/^(?:[-*+]\s+)?\[.\]\s+/u, '')
    .replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/gu, (_match, target: string, alias?: string) => (alias ?? target).trim())
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(DATE_MARKERS, ' ')
    .replace(/\[\[|\]\]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  return withoutComments(Array.from(line).slice(0, TASK_TEXT_LIMIT).join('')).trim();
}

/**
 * How two tasks are compared: plain text without dates, case or links to the project itself, so an overview line
 * `Book the venue [[Launch]]` and a proposed `Book the venue` are the same task.
 */
function comparable(text: string, project: string, from = ''): string {
  const own = text
    .replace(/!?\[\[[^\]]*\]\]/gu, (link) => linksTo(link, project, from) ? ' ' : link)
    .replace(/!?\[[^\]]*\]\((?:<[^>]*>|[^)]*)\)/gu, (link) => linksTo(link, project, from) ? ' ' : link);
  return planTaskText(own).toLowerCase();
}

export function createProjectPlanTask(options: ProjectPlanOptions): TaskSpec<ProjectPlanOutput> {
  const project = normalizePath(options.project.path);
  const overview = options.overview ? normalizePath(options.overview) : null;
  // Tasks the project already has, in any note that was sent: a proposal never repeats one of them.
  const existing = new Set(options.selection.notes.flatMap((note) => taskLines(note.text).map((line) => comparable(line.text, project, note.path))).filter(Boolean));
  return {
    id: 'project-plan',
    version: PROJECT_PLAN_VERSION,
    allowedChanges: ['add-task'],
    buildPrompt(_plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You break one project in the user\'s Obsidian vault down into concrete tasks.',
          projectDataDescription(),
          `Propose up to ${MAX_PLAN_TASKS} tasks for the work the project still needs, in the order you would do them, the first one first.`,
          'Each task starts with a verb, makes sense on its own, can be finished in one sitting, and is one line of plain text without Markdown, links, checkboxes or dates. Do not repeat a task the notes already have, open or done. Do not invent deadlines or commitments the notes do not state.',
          'Give each task a one-sentence reason. confidence is high when the notes clearly call for the task, medium when it is a reasonable step, low when it is a guess.',
          'When the notes say too little to plan anything, return an empty list.',
          data.notice,
          `Write the tasks and reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['tasks'],
          properties: {
            tasks: {
              type: 'array', maxItems: MAX_PLAN_TASKS,
              items: {
                type: 'object', additionalProperties: false, required: ['text', 'reason', 'confidence'],
                properties: {
                  text: { type: 'string', description: 'One line of task text' },
                  reason: { type: 'string', description: 'One sentence on why' },
                  confidence: { type: 'string', enum: ['high', 'medium', 'low'] }
                }
              }
            }
          }
        },
        maxTokens: 2000
      };
    },
    toChanges(output, plan) {
      // The overview takes tasks only while it is a registered (not excluded) context note; otherwise the project note does.
      const paths = new Set([...plan.sources, ...plan.targets].map((entry) => entry.path));
      const target = overview && paths.has(overview) ? overview : project;
      const link = target === overview ? ` ${noteLink(project, options.project.name)}` : '';
      // Every sent note may have shaped the plan, so a change to any of them pauses its tasks.
      const sources = [project, ...plan.sources.map((source) => source.path).filter((path) => path !== project)];
      const seen = new Set(existing);
      const changes: unknown[] = [];
      for (const task of Array.isArray(output?.tasks) ? output.tasks : []) {
        if (changes.length >= MAX_PLAN_TASKS || !task || typeof task !== 'object') continue;
        const text = planTaskText(task.text);
        const key = comparable(text, project);
        if (!text || !key || seen.has(key)) continue;
        seen.add(key);
        changes.push({
          id: `task-${changes.length + 1}`, kind: 'add-task', target, text: `${text}${link}`,
          reason: oneLine(task.reason, 400), sources, confidence: readConfidence(task.confidence)
        });
      }
      return changes;
    }
  };
}
