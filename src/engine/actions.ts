// One-click organizing tasks (docs/AI-ENGINE.md 16.7): every AI capability gets a button that gathers its own
// context, so nobody has to write a prompt. The AI panel draws one button per entry; an entry whose task the host
// cannot run yet (a later stage) is shown as coming soon or left out. A new task joins the panel by adding an
// entry here and its id to the host's runnable tasks.

import type { WorkflowId } from '../claudian';

/**
 * What a button works on: the inbox, the open note (and its selected text), the open card, the project the open note
 * belongs to, or nothing in particular.
 */
export type ActionTarget = 'inbox' | 'note' | 'card' | 'project' | 'none';

export interface OrganizeAction {
  task: string;
  label: string;
  /** One line under the label: what the button reads and proposes. */
  hint: string;
  icon: string;
  target: ActionTarget;
  /** The Claudian workflow this task fully covers; once the task runs, the workflow's own button is left out. */
  replaces?: WorkflowId;
  /** The task answers with a read-only result instead of changes (docs/AI-ENGINE.md 8.6). */
  readOnly?: true;
}

export const ORGANIZE_ACTIONS: readonly OrganizeAction[] = [
  { task: 'para-file', label: 'Sort the inbox', hint: 'Suggests where each capture and inbox note belongs.', icon: 'inbox', target: 'inbox', replaces: 'inbox' },
  { task: 'distill-cards', label: 'Distill cards', hint: 'Drafts cards from the open note, or from the text selected in it.', icon: 'layers', target: 'note' },
  { task: 'daily-review', label: 'Today\'s review', hint: 'Drafts a review of today into your journal.', icon: 'calendar-check', target: 'none' },
  { task: 'connect-card', label: 'Connect this card', hint: 'Suggests links between the open card and related cards.', icon: 'waypoints', target: 'card' },
  { task: 'wiki-compile', label: 'Compile the topic wiki', hint: 'Brings new and changed material into the topic pages.', icon: 'book-open', target: 'none' },
  { task: 'weekly-review', label: 'This week\'s review', hint: 'Drafts a review of this week into your weekly note.', icon: 'calendar-range', target: 'none', replaces: 'weekly' },
  { task: 'monthly-review', label: 'This month\'s review', hint: 'Drafts a review of this month into your monthly note.', icon: 'calendar-days', target: 'none' },
  { task: 'task-review', label: 'Review open tasks', hint: 'Finds stale and duplicate tasks and suggests what to do today. Changes nothing.', icon: 'list-checks', target: 'none', replaces: 'tasks', readOnly: true },
  { task: 'project-brief', label: 'Brief me on this project', hint: 'Where the project of the open note stands, what is stuck, and the next steps. Changes nothing.', icon: 'folder-kanban', target: 'project', replaces: 'project-brief', readOnly: true },
  { task: 'project-plan', label: 'Break this project down', hint: 'Proposes concrete tasks for the project of the open note; adds the ones you accept.', icon: 'list-tree', target: 'project', replaces: 'project-plan' }
];

/** Tasks whose runs end in a read-only result. */
export const READ_ONLY_TASKS: ReadonlySet<string> = new Set(ORGANIZE_ACTIONS.filter((action) => action.readOnly).map((action) => action.task));

/** Claudian workflows still offered as buttons: those no runnable task covers. */
export function remainingWorkflows<T extends { id: WorkflowId }>(workflows: readonly T[], runnable: ReadonlySet<string>): T[] {
  const covered = new Set(ORGANIZE_ACTIONS.filter((action) => action.replaces && runnable.has(action.task)).map((action) => action.replaces));
  return workflows.filter((item) => !covered.has(item.id));
}
