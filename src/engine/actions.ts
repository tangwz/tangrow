// One-click organizing tasks (docs/AI-ENGINE.md 16.7): every AI capability gets a button that gathers its own
// context, so nobody has to write a prompt. The AI panel draws one button per entry; an entry whose task the host
// cannot run yet (a later stage) is shown as coming soon or left out. A new task joins the panel by adding an
// entry here and its id to the host's runnable tasks.

import type { WorkflowId } from '../claudian';

/** What a button works on: the inbox, the open note (and its selected text), the open card, or nothing in particular. */
export type ActionTarget = 'inbox' | 'note' | 'card' | 'none';

export interface OrganizeAction {
  task: string;
  label: string;
  /** One line under the label: what the button reads and proposes. */
  hint: string;
  icon: string;
  target: ActionTarget;
  /** The Claudian workflow this task fully covers; once the task runs, the workflow's own button is left out. */
  replaces?: WorkflowId;
}

export const ORGANIZE_ACTIONS: readonly OrganizeAction[] = [
  { task: 'para-file', label: 'Sort the inbox', hint: 'Suggests where each capture and inbox note belongs.', icon: 'inbox', target: 'inbox', replaces: 'inbox' },
  { task: 'distill-cards', label: 'Distill cards', hint: 'Drafts cards from the open note, or from the text selected in it.', icon: 'layers', target: 'note' },
  { task: 'daily-review', label: 'Today\'s review', hint: 'Drafts a review of today into your journal.', icon: 'calendar-check', target: 'none' },
  { task: 'connect-card', label: 'Connect this card', hint: 'Suggests links between the open card and related cards.', icon: 'waypoints', target: 'card' },
  { task: 'wiki-compile', label: 'Compile the topic wiki', hint: 'Brings new and changed material into the topic pages.', icon: 'book-open', target: 'none' }
];

/** Claudian workflows still offered as buttons: those no runnable task covers. */
export function remainingWorkflows<T extends { id: WorkflowId }>(workflows: readonly T[], runnable: ReadonlySet<string>): T[] {
  const covered = new Set(ORGANIZE_ACTIONS.filter((action) => action.replaces && runnable.has(action.task)).map((action) => action.replaces));
  return workflows.filter((item) => !covered.has(item.id));
}
