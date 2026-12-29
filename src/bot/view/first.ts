import { whenSeen } from './trial-visible';
import { openTaskLabel } from '../../task-tools';
import type { Relays } from '../relay';
import { button, note } from './controls';
import type { Translate } from './labels';
import { splitCard } from './split';
import { stepLabel } from './relay';

export function firstCard(parent: HTMLElement, service: Relays, item: ReturnType<Relays['firstFor']>[number], t: Translate, detail = false) {
  const { row, step, group, progress } = item;
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  const title = t('First step for {task}', { task: openTaskLabel(row.original) || row.original });
  const label = step.removed ? t('Next step removed') : progress === 1 ? t('Is this task done?')
    : stepLabel(t, { owner: 'user', text: step.text });
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', [title, label].join(' · '));
  card.createEl('strong', { text: title });
  const line = note(card, label);
  if (!step.removed && progress !== 1) whenSeen(line, service.trial, { kind: 'show', id: step.version });
  note(card, t('Local suggestion from the authorized brief · {day} · {path} · line {line}', {
    day: step.day, path: row.path, line: row.line + 1
  }));
  if (group) {
    splitCard(card, service.splits, row, t);
    return;
  }
  let busy = false;
  async function update(action: 'remove' | 'replace' | 'undo', text?: string) {
    if (busy) return;
    busy = true;
    try {
      await service.changeFirst(step, action, text);
      if (!card.isConnected) return;
      card.empty();
      const updated = service.firstFor().find(f => f.row.path === row.path && f.row.line === row.line);
      if (updated && (detail || !updated.step.removed)) firstCard(card, service, updated, t, detail);
    } catch { note(card, t('Action failed. Check the task and try again.')).setAttribute('role', 'alert'); }
    finally { busy = false; }
  }
  if (step.previous) button(card, t('Restore previous step'), () => update('undo'));
  if (step.removed) return;
  note(card, t('Only “Add as task” appends a line to the task overview after review. No automatic work.'));
  splitCard(card, service.splits, row, t, step.text, { version: step.version, valid: () => service.validFirst(step) });
  button(card, t('No thanks'), () => update('remove'));
  const field = card.createEl('input', { attr: { type: 'text', maxlength: '180',
    'aria-label': t('Replace next step'), placeholder: t('Reply to replace the next step') } });
  const replace = () => update('replace', field.value);
  field.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); void replace(); }
  });
  button(card, t('Replace next step'), replace);
}
