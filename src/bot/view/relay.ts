import { whenSeen } from './trial-visible';
import { splitCard } from './split';
import type { Relays, Step } from '../relay';
import type { Draft } from '../drafts';
import { button, note } from './controls';
import type { Translate } from './labels';

export function stepLabel(t: Translate, step: Step) {
  return step.owner === 'done' ? t('Is this task done?')
    : t('Next step · {who} · {step}', { who: step.owner === 'bot' ? t('Bot') : t('You'), step: step.text });
}

export function relayCard(parent: HTMLElement, service: Relays, initial: Draft, t: Translate, detail = false) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  function render(draft: Draft) {
    card.empty();
    const { previous, hidden } = draft.relay!;
    const row = service.row(draft);
    const next = service.displayStep(draft);
    const label = next ? stepLabel(t, next) : t('Next step removed');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', [row.original, t('Saved to vault'), label].join(' · '));
    note(card, row.original);
    const line = card.createEl('strong', { text: label });
    if (!hidden && next && next.owner !== 'done') whenSeen(line, service.trial, { kind: 'showRelay', id: draft.id, version: draft.relay!.version });
    let busy = false;
    const run = async (action: () => Promise<void | Draft>) => {
      if (busy) return;
      busy = true;
      try {
        const updated = await action();
        if (updated) render(updated);
      } catch { note(card, t('Action failed. Check the task and try again.')).setAttribute('role', 'alert'); }
      finally { busy = false; }
    };
    const group = service.splits.group(row);
    if (group?.first) { splitCard(card, service.splits, row, t); return; }
    if (previous) button(card, t('Restore previous step'), () => run(() => service.change(draft, 'undo')));
    if (!next) return;
    if (hidden) {
      if (detail) button(card, t('Show next step'), () => run(() => service.change(draft, 'show')));
      return;
    }
    if (next.owner === 'bot') {
      note(card, t('Same task. Review sources for this round. No new line or tag. Up to 12 steps.'));
      button(card, t('Start'), () => run(() => service.start(draft)), true);
      button(card, t('Hide'), () => run(() => service.change(draft, 'hide')));
    } else if (next.owner === 'user') {
      splitCard(card, service.splits, row, t, next.text, undefined, draft.id);
      if (service.splits.group(row)) return;
      if (service.canSchedule(draft)) {
        const today = service.isToday(draft);
        note(card, t(today ? 'Do it now?' : 'Plan for today?'));
        if (today) button(card, t('Do it now'), () => run(() => service.change(draft, 'now')));
        else button(card, t('Plan for today'), () => run(() => service.plan(draft, 'today')));
        button(card, t('Plan for tomorrow'), () => run(() => service.plan(draft, 'tomorrow')));
      }
      button(card, t('Leave it for now'), () => run(() => service.change(draft, 'hide')));
    } else {
      button(card, t('Mark complete'), () => run(() => service.plan(draft, 'done')));
      button(card, t('Not yet'), () => run(() => service.change(draft, 'hide')));
    }
    button(card, t('No thanks'), () => run(() => service.change(draft, 'remove')));
    const field = card.createEl('input', { attr: { type: 'text', maxlength: '280', 'aria-label': t('Replace next step'),
      placeholder: t('Reply to replace the next step') } });
    const send = () => run(() => service.change(draft, 'replace', field.value));
    field.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); void send(); }
    });
    button(card, t('Replace next step'), send);
    button(card, t('I will do it'), () => run(() => service.change(draft, 'replace', field.value || next.text, true)));
    if (detail) note(card, draft.changes.slice(0, 10).join('\n'));
  }
  render(initial);
}
