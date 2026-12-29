import type { Row } from '../../engine/assignment';
import type { Splits, Group, FirstSource } from '../split';
import { button, note } from './controls';
import type { Translate } from './labels';

export function splitCard(parent: HTMLElement, service: Splits, row: Row, t: Translate, first?: string, source?: FirstSource, suggestionId = source?.version) {
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  const fail = () => note(card, t('Check the task and overview before trying again.')).setAttribute('role', 'alert');
  let busy = false;
  function groupActions(group: Group) {
    const count = group.children.length;
    const done = service.progress(group);
    if (done === undefined) { fail(); return; }
    note(card, t('{done} of {count} subtasks done', { done, count }));
    if (service.canUndo(group)) button(card, t('Undo'), async () => {
      try { await service.undo(group); card.empty(); splitCard(parent, service, row, t, first, source, suggestionId); } catch { fail(); }
    });
    if (group.dismissed) return;
    const run = async (action: () => Promise<void>) => {
      if (busy) return;
      busy = true;
      try { await action(); } catch { fail(); } finally { busy = false; }
    };
    const dismiss = () => run(async () => { await service.dismiss(group, count === done); card.empty(); });
    if (count === done) {
      if (!group.first) note(card, t('Is this task done?'));
      button(card, t('Mark complete'), () => run(() => service.edit(row, 'done')));
      button(card, t('Leave it for now'), dismiss);
    } else if (!group.first) {
      const child = service.handoffRow(group);
      if (!child) return;
      note(card, child.original);
      button(card, t('Review first subtask with Bot'), () => run(() => service.handoff(group)));
      button(card, t('I will do it'), dismiss);
    }
  }
  const existing = service.group(row);
  if (existing) { groupActions(existing); return; }
  const action = button(card, t(first ? 'Add as task' : 'Break it down'), () => render(service.request(row, first, source)));
  const pending = service.pendingFor(row, first, source);
  if (pending) void render(pending);
  async function render(promise: ReturnType<Splits['preview']>) {
    if (action.disabled) return;
    action.disabled = true;
    try {
      const plan = await promise;
      if (!card.isConnected || promise !== service.pendingFor(row, first, source)) return;
      card.empty();
      note(card, plan.overview + ' · ' + t('End of task overview'));
      for (const line of plan.lines) card.createEl('pre', { text: line });
      let choice: 'parent' | 'later' | 'done' = 'parent';
      if (!first) {
        const group = crypto.randomUUID();
        for (const [id, text] of [['parent', t('Keep as parent · No change')], ['later', t('Move to Later')], ['done', t('Mark complete')]] as const) {
          if (id === 'later' && !plan.later) continue;
          const label = card.createEl('label', { cls: 'tangrow-bot-check' });
          const radio = label.createEl('input', { attr: { type: 'radio', name: group } });
          radio.checked = id === 'parent';
          radio.addEventListener('change', () => { if (radio.checked) choice = id; });
          label.createSpan({ text });
        }
        note(card, t('Changes to the original task require separate approval.'));
      }
      const add = button(card, t('Add as task'), async () => {
        if (add.disabled) return;
        add.disabled = true;
        const selected = choice;
        try {
          const result = await plan.approve(suggestionId);
          card.empty();
          note(card, t('Added to task overview'));
          if (first) note(card, plan.lines[0]!);
          groupActions(result.group);
          if (selected !== 'parent') await service.edit(row, selected);
        } catch { fail(); }
      }, true);
      button(card, t('Cancel'), () => {
        if (!add.disabled) { service.clearPreview(row, first, source); card.empty(); splitCard(parent, service, row, t, first, source, suggestionId); }
      });
    } catch { service.clearPreview(row, first, source); fail(); action.disabled = false; }
  }
}
