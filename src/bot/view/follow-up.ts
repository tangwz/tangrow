import { DATE_INPUT_MAX, dateInputValue } from '../../task-lists';
import { after, signal, type Follow, type FollowUps } from '../follow-up';
import { button, note } from './controls';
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

export function followCard(parent: HTMLElement, service: FollowUps, row: Follow, t: Translate, detail = false) {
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
    const reminder = (day: string) => t('Remind me on {day}. Deadline stays {due}. No notes change.', { day, due }) + overdue;
    if (item.reminder && !item.ignored) {
      note(card, reminder(item.reminder));
      if (item.history.at(-1)?.kind === 'snooze') button(card, t('Undo reminder'), () => run(() => service.respond(item, 'undo')));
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
        const late = item.due && day > item.due ? ' · ' + t('Later than the deadline. It will still be overdue.') : '';
        note(choices, t('Only the selected date changes after approval.') + late);
        button(choices, t('Plan for {day}', { day }), () => run(() =>
          service.review(item, { kind: 'date', marker: '⏳', date: day })));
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
      if (kind === 'moved' && service.canSplit) button(actions, t('Break it down'), () => run(() => service.review(item, 'split')));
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
  }
  render(row);
}
