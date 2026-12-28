import type { TaskEdit } from '../../task-edit';
import { splitCard } from './split';
import { DATE_INPUT_MAX, dateInputValue } from '../../task-lists';
import { after, signal, type Follow, type FollowUps } from '../follow-up';
import { button, note } from './controls';
import type { EmptyProject } from '../project-completion';
import type { Translate } from './labels';

function reason(t: Translate, kind: ReturnType<typeof signal>, moves: number) {
  switch (kind) {
    case 'overdue': return t('Overdue');
    case 'moved': return t('Rescheduled {count} times', { count: moves });
    case 'idle': return t('No activity for 14 days');
    case 'today': return t('On Today for 3 days');
    case 'reminder': return t('Reminder');
    default: return t('Follow-up');
  }
}

export function projectCard(parent: HTMLElement, service: FollowUps, project: EmptyProject, t: Translate) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  card.createEl('strong', { text: t('No open tasks in {name}', { name: project.name }) });
  if (!project.target) {
    note(card, t(project.blocked === 'access' ? 'Review folder access to prepare a project change.'
      : project.blocked === 'status' ? 'Check the project status fields in the note.' : 'No unique project note to update.'));
    return;
  }
  note(card, t('Review the status change before writing. Nothing will move.'));
  const action = button(card, t('This project is complete'), async () => {
    if (action.disabled) return;
    action.disabled = true;
    try { if (await service.completeProject(project)) return; }
    catch { /* Offer a new review after an index or permission change. */ }
    action.disabled = false;
    note(card, t('Project or access changed.')).setAttribute('role', 'alert');
  });
}

export type FirstAction = (row: import('../../engine/assignment').Row, goal: string) => void;

function recheck(parent: HTMLElement, service: FollowUps, t: Translate) {
  const status = service.needsPreview;
  if (!status) return;
  note(parent, t(status === 'unchanged' ? 'No task was changed. Check the editor, saved note and access.'
    : status === 'written' ? 'The task was saved. Reload to verify its undo record before doing anything else.'
    : 'Could not confirm this change. Check the current task and access.')).setAttribute('role', 'alert');
  if (status === 'written') return;
  const retry = button(parent, t('Review current version'), async () => {
    if (retry.disabled || retry.isConnected === false) return;
    retry.disabled = true;
    try { await service.preview(); }
    catch { retry.disabled = false; }
  });
}

export function followQuestions(parent: HTMLElement, service: FollowUps, t: Translate, first?: FirstAction) {
  if (service.needsPreview) recheck(parent, service, t);
  const row = service.needsPreview ? undefined : service.question;
  if (row) followCard(parent, service, row, t, false, first);
  const project = service.projectQuestion;
  if (project) projectCard(parent, service, project, t);
}

export function followCard(parent: HTMLElement, service: FollowUps, row: Follow, t: Translate, detail = false, first?: FirstAction) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  function render(item: Follow) {
    card.empty();
    const today = service.today;
    const due = item.due ?? t('No deadline');
    const overdue = item.due && item.due < today ? ' · ' + t('Still overdue') : '';
    const kind = signal(item, today);
    card.createEl('strong', { text: reason(t, kind, item.moves) });
    if (!detail) card.createEl('p', { text: item.title });
    note(card, t('Plan {plan} · Deadline {due}', { plan: item.plan ?? t('Unscheduled'), due }) + overdue);
    const error = note(card, '');
    error.setAttribute('role', 'alert');
    let busy = false;
    const run = async (action: () => Promise<boolean>) => {
      if (busy) return;
      busy = true;
      try {
        if (await action()) {
          const updated = service.lookup(item);
          if (updated) render(updated);
          return;
        }
      } catch { /* Avoid leaking file details into the error. */ }
      finally { busy = false; }
      error.textContent = t('Action failed. Check the task and try again.');
    };
    const warning = (day: string, deadline?: string) => deadline && day > deadline
      ? ' · ' + t('Later than the deadline. It will still be overdue.') : '';
    const reminder = (day: string) => t('Remind me on {day}. Deadline stays {due}. No notes change.', { day, due })
      + (overdue || (item.due && day > item.due ? ' · ' + t('Overdue by then') : ''));
    if (item.reminder && !item.ignored) {
      note(card, reminder(item.reminder));
      button(card, t('Undo reminder'), () => run(() => service.respond(item, 'undo')));
    }
    if (!item.ignored) {
      const action = service.action(item);
      const position = { path: item.path, line: item.line + 1 };
      const change = (parent: HTMLElement, label: string, edit: TaskEdit) => {
        const control = button(parent, label, async () => {
          if (busy || control.disabled || control.isConnected === false) return;
          busy = true;
          control.disabled = true;
          try {
            if (await action.run(edit) === 'check' && card.isConnected !== false) {
              card.empty();
              recheck(card, service, t);
            }
          } finally { busy = false; control.disabled = false; }
        });
        if (edit.kind === 'date' && edit.date === (edit.marker === '⏳' ? item.plan : item.due)) control.disabled = true;
      };
      const plan = (date: string) => ({ kind: 'date', marker: '⏳', date } as const);
      const done = { kind: 'status', done: true } as const;
      note(card, t(action.direct(done) ? 'One click changes only a date or the checkbox on line {line} of {path}. Text and other lines stay unchanged. Undo is available.'
        : 'Review changes to line {line} of {path} before writing.', position));
      const options = card.createEl('details');
      options.createEl('summary', { text: t('Schedule or remind me') });
      const input = options.createEl('input', { type: 'date', cls: 'tangrow-tasks-date', attr: { 'aria-label': t('Choose date') } });
      input.value = after(today, 1);
      input.max = DATE_INPUT_MAX;
      const choices = options.createDiv();
      const update = () => {
        choices.empty();
        const day = dateInputValue(input.value);
        if (!day) { note(choices, t('Choose a valid date.')); return; }
        note(choices, t(action.direct(plan(day)) ? 'Only the selected date changes. The checkbox stays as written.'
          : 'Only the selected date changes after approval.'));
        note(choices, t('Deadline stays {due}.', { due }) + overdue + warning(day, item.due));
        change(choices, t('Plan for {day}', { day }), plan(day));
        note(choices, t('Plan stays {plan}.', { plan: item.plan ?? t('Unscheduled') })
          + (day < today ? ' · ' + t('Still overdue') : '') + warning(item.plan ?? '', day));
        change(choices, t('Change deadline to {day}', { day }), { kind: 'date', marker: '📅', date: day });
        if (day > today) {
          note(choices, reminder(day));
          button(choices, t('Remind me on {day}', { day }), () => run(() => service.respond(item, 'snooze', day)));
        }
      };
      input.addEventListener('input', update);
      update();
      const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
      if (kind === 'today' || kind === 'idle') {
        const day = kind === 'today' ? after(today, 1) : today;
        note(actions, t('Deadline stays {due}.', { due }) + warning(day, item.due));
        change(actions, t(kind === 'today' ? 'Do it tomorrow' : 'Plan for today'), plan(day));
        if (kind === 'today' && first) {
          const label = t('Help me take the first step');
          button(actions, label, () => run(async () => {
            if (today !== service.today || !service.current(item)) return false;
            first({ path: item.path, line: item.line, original: item.raw }, label + ' · ' + item.title);
            return true;
          }));
        }
      }
      if (kind === 'moved') splitCard(actions, service.splits, { path: item.path, line: item.line, original: item.raw }, t);
      if (kind === 'overdue') {
        note(actions, t('Only the checkbox changes. Dates stay as written.'));
        change(actions, t('Mark complete'), done);
      } else if (service.later) {
        note(actions, t('Review adding #{tag}. Dates and checkbox stay as written.', { tag: service.later.replace(/^#/u, '') }));
        change(actions, t('Move to Later'), { kind: 'tag', tag: service.later, present: true });
      }
      button(actions, t('Stop following this task'), () => run(() => service.respond(item, 'ignore')));
    }
    if (detail) {
      const history = card.createEl('details');
      history.createEl('summary', { text: t('Decisions and updates') });
      note(history, t('First seen {day}', { day: item.first }));
      for (const event of item.history) {
        const label = event.kind === 'plan' ? t('Change plan') : event.kind === 'due' ? t('Change deadline')
          : event.kind === 'snooze' ? t('Reminder') : event.kind === 'undo' ? t('Undo reminder')
          : event.kind === 'ignore' ? t('Stop following this task') : reason(t, event.kind, item.moves);
        note(history, [event.day, label, event.value].filter(Boolean).join(' · '));
      }
    }
  }
  render(row);
}
