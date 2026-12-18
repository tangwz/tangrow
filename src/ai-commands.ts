// The AI panel's `/` menu and the suggestions of an empty conversation (docs/AI-WORKSPACE.md 3.3, 3.5). Every
// organizing task has a command in both languages; the menu filters them by command or task name, Linear-style.
// An empty conversation offers at most three actions that fit what is open. Obsidian-free.

import { ORGANIZE_ACTIONS, type OrganizeAction } from './engine/actions';
import { translate } from './i18n';

export interface PanelCommand {
  task: string;
  en: string;
  zh: string;
}

/** Commands in menu order. `/file`, `/distill` and `/review` (归位, 提炼, 回顾) are the ones the panel had before. */
export const PANEL_COMMANDS: readonly PanelCommand[] = [
  { task: 'para-file', en: 'file', zh: '归位' },
  { task: 'distill-cards', en: 'distill', zh: '提炼' },
  { task: 'daily-review', en: 'review', zh: '回顾' },
  { task: 'connect-card', en: 'connect', zh: '连接' },
  { task: 'wiki-compile', en: 'wiki', zh: '百科' },
  { task: 'weekly-review', en: 'weekly', zh: '周回顾' },
  { task: 'monthly-review', en: 'monthly', zh: '月回顾' },
  { task: 'task-review', en: 'tasks', zh: '任务' },
  { task: 'project-brief', en: 'brief', zh: '简报' },
  { task: 'project-plan', en: 'plan', zh: '拆解' }
];

/** Tasks whose command takes text: it is saved as one capture first, then the task runs on it (or, for the review, with it). */
export const TEXT_TASKS: ReadonlySet<string> = new Set(['para-file', 'distill-cards', 'daily-review']);

export function commandAction(task: string): OrganizeAction | undefined {
  return ORGANIZE_ACTIONS.find((action) => action.task === task);
}

/** The command typed exactly (either language, any case). */
export function findCommand(name: string, runnable: ReadonlySet<string>): PanelCommand | undefined {
  const needle = name.toLowerCase();
  return PANEL_COMMANDS.find((command) => runnable.has(command.task) && (command.en === needle || command.zh === needle));
}

function names(command: PanelCommand): string[] {
  const label = commandAction(command.task)?.label ?? command.task;
  return [command.en, command.zh, label.toLowerCase(), translate('zh-CN', label)];
}

/**
 * Runnable commands matching what follows `/`: by command or task name in either language. Commands that start with
 * the text come first; an empty query lists them all.
 */
export function filterCommands(query: string, runnable: ReadonlySet<string>): PanelCommand[] {
  const needle = query.trim().toLowerCase();
  const live = PANEL_COMMANDS.filter((command) => runnable.has(command.task));
  if (!needle) return live;
  const starts = live.filter((command) => names(command).some((name) => name.startsWith(needle)));
  const contains = live.filter((command) => !starts.includes(command) && names(command).some((name) => name.includes(needle)));
  return [...starts, ...contains];
}

function commonPrefix(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  let index = 0;
  while (index < left.length && index < right.length && left[index] === right[index]) index++;
  return index;
}

/** The command an unknown one was probably meant to be: the closest by shared start, else one whose name contains it. */
export function suggestCommand(name: string, runnable: ReadonlySet<string>): PanelCommand | undefined {
  const needle = name.toLowerCase();
  if (!needle) return undefined;
  let best: { command: PanelCommand; score: number } | undefined;
  for (const command of PANEL_COMMANDS.filter((entry) => runnable.has(entry.task))) {
    const score = Math.max(...names(command).map((candidate) => commonPrefix(needle, candidate)));
    if (score > 0 && (!best || score > best.score)) best = { command, score };
  }
  return best?.command ?? filterCommands(needle, runnable)[0];
}

/** What is open when the conversation is empty: a note (maybe with a passage selected), or nothing. */
export interface SuggestionFocus {
  kind: string;
  focus?: string;
  project?: { path: string; name: string };
}

export type PanelSuggestion =
  | { kind: 'ask'; label: 'Ask about this passage' | 'Ask about this note' | 'Ask about this topic' | 'Ask about this capture' | 'Ask about this card' }
  | { kind: 'task'; task: string }
  | { kind: 'continue' };

/**
 * At most three actions for what is open (docs/AI-WORKSPACE.md 3.3): a passage or note can be asked about or
 * distilled; a topic page asked about or compiled; a capture distilled, filed or asked about; a card connected or
 * asked about. With nothing open: continue the latest conversation, sort the inbox, or review today.
 */
export function suggestedActions(focus: SuggestionFocus | null, options: { runnable: ReadonlySet<string>; recent: boolean }): PanelSuggestion[] {
  const task = (id: string): PanelSuggestion[] => options.runnable.has(id) ? [{ kind: 'task', task: id }] : [];
  let list: PanelSuggestion[];
  if (!focus) list = [...(options.recent ? [{ kind: 'continue' } as const] : []), ...task('para-file'), ...task('daily-review')];
  else if (focus.focus !== undefined) list = [{ kind: 'ask', label: 'Ask about this passage' }, ...task('distill-cards')];
  else if (focus.kind === 'wiki') list = [{ kind: 'ask', label: 'Ask about this topic' }, ...task('wiki-compile')];
  else if (focus.kind === 'capture') list = [...task('distill-cards'), ...task('para-file'), { kind: 'ask', label: 'Ask about this capture' }];
  else if (focus.kind === 'card') list = [...task('connect-card'), { kind: 'ask', label: 'Ask about this card' }];
  else list = [{ kind: 'ask', label: 'Ask about this note' }, ...task('distill-cards'), ...(focus.project ? task('project-brief') : [])];
  return list.slice(0, 3);
}
