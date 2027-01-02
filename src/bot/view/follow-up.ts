import { questionAssignments } from '../drafts';
import { whenSeen } from './trial-visible';
import { splitCard } from './split';
import { DATE_INPUT_MAX, dateInputValue } from '../../task-lists';
import { after } from '../day';
import { signal, type Follow, type FollowUps } from '../follow-up';
import { button, note } from './controls';
import type { EmptyProject } from '../project-completion';
import type { Translate } from './labels';
import { failure, lastAnswer, planText } from './tomorrow';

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

export function projectCard(parent: HTMLElement, service: FollowUps, project: EmptyProject, t: Translate, questionId?: string) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  const title = card.createEl('strong', { text: t('No open tasks in {name}', { name: project.name }) });
  if (questionId) whenSeen(title, service.trial, { kind: 'showQuestion', id: questionId });
  if (!project.target) {
    note(card, t(project.blocked === 'access' ? 'Review folder access to prepare a project change.'
      : project.blocked === 'status' ? 'Check the project status fields in the note.' : 'No unique project note to update.'));
    return;
  }
  note(card, t('Review the status change before writing. Nothing will move.'));
  const action = button(card, t('This project is complete'), async () => {
    if (action.disabled) return;
    action.disabled = true;
    try { if (await service.completeProject(project, questionId)) return; }
    catch { /* Offer a new review after an index or permission change. */ }
    action.disabled = false;
    note(card, t('Project or access changed.')).setAttribute('role', 'alert');
  });
}

export type FirstAction = (row: import('../../engine/assignment').Row, goal: string) => void;

export function followQuestions(parent: HTMLElement, service: FollowUps, t: Translate, first?: FirstAction, status?: HTMLElement) {
  const receipt = service.actions?.receipt(service.tasks);
  lastAnswer(parent, service, t, receipt, status);
  const row = service.question;
  if (row && !(receipt?.state === 'applied' && receipt.tomorrow === 'confirmed' && service.actions.last?.row === row.id))
    followCard(parent, service, row, t, false, first, service.questionId, status);
  const project = service.projectQuestion;
  if (project) projectCard(parent, service, project, t, service.questionId);
}

export function followCard(parent: HTMLElement, service: FollowUps, row: Follow, t: Translate, detail = false, first?: FirstAction,
  questionId?: string, status?: HTMLElement, resultsHeading?: HTMLElement) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  function render(item: Follow) {
    card.empty();
    const today = service.today;
    const due = item.due ?? t('No deadline');
    const overdue = item.due && item.due < today ? ' · ' + t('Still overdue') : '';
    const kind = signal(item, today);
    card.createEl('strong', { text: reason(t, kind, item.moves) });
    if (!detail) {
      const title = card.createEl('p', { text: item.title });
      if (questionId && item.questionId === questionId) whenSeen(title, service.trial, { kind: 'showQuestion', id: questionId });
    }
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
        note(choices, t('Only the selected date changes after approval.'));
        note(choices, t('Deadline stays {due}.', { due }) + overdue + warning(day, item.due));
        button(choices, t('Plan for {day}', { day }), () => run(() =>
          service.review(item, { kind: 'date', marker: '⏳', date: day })));
        note(choices, t('Plan stays {plan}.', { plan: item.plan ?? t('Unscheduled') })
          + (day < today ? ' · ' + t('Still overdue') : '') + warning(item.plan ?? '', day));
        button(choices, t('Change deadline to {day}', { day }), () => run(() =>
          service.review(item, { kind: 'date', marker: '📅', date: day })));
        if (day > today) {
          note(choices, reminder(day));
          button(choices, t('Remind me on {day}', { day }), () => run(() => service.respond(item, 'snooze', day)));
        }
      };
      input.addEventListener('input', update);
      update();
      const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
      if (kind === 'idle') button(actions, t('Plan for today'), () => run(async () =>
        today === service.today && service.review(item, { kind: 'date', marker: '⏳', date: today })));
      if (kind === 'today') {
        const day = after(today, 1);
        const direct = service.tomorrow(item, day);
        const preview = direct && planText(t, item.path, item.line, item.plan, day, item.due);
        if (preview) note(actions, preview);
        const plan = button(actions, t('Do it tomorrow'), async () => {
          if (busy || plan.disabled || card.isConnected === false) return;
          if (today !== service.today) {
            plan.disabled = true;
            const current = service.lookup(item);
            if (current) render(current);
            else error.textContent = failure(t, 'unchanged');
            await service.poll().catch(() => note(card, failure(t, 'unchanged')).setAttribute('role', 'alert'));
            return;
          }
          if (!direct) return run(() => service.review(item, { kind: 'date', marker: '⏳', date: day }));
          if (plan.ownerDocument?.activeElement === plan) resultsHeading?.focus();
          busy = plan.disabled = true;
          const result = await direct().finally(() => { busy = false; });
          if (!result) return;
          if (result !== 'applied') { error.textContent = failure(t, result); return; }
          card.empty();
          if (service.actions.last?.id) lastAnswer(card, service, t, service.actions.receipt(service.tasks), status);
          else note(card, preview + ' · ' + t('Undo within 7 days on this device.'));
        });
        if (first) {
          const label = t('Help me take the first step');
          button(actions, label, () => run(async () => {
            if (today !== service.today || !service.current(item)) return false;
            const target = { path: item.path, line: item.line, original: item.raw };
            if (questionId && service.trial) questionAssignments.set(target, questionId);
            first(target, label + ' · ' + item.title);
            return true;
          }));
        }
      }
      if (kind === 'moved') splitCard(actions, service.splits, { path: item.path, line: item.line, original: item.raw }, t, undefined, undefined, questionId);
      if (kind === 'overdue') button(actions, t('Mark complete'), () => run(() => service.review(item, { kind: 'status', done: true })));
      else if (service.later) button(actions, t('Move to Later'), () => run(() =>
        service.review(item, { kind: 'tag', tag: service.later, present: true })));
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
    return error;
  }
  return render(row);
}
