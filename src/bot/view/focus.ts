import type { Bot } from '../entry';
import { button, note } from './controls';
import type { Translate } from './labels';

export function focusCard(parent: HTMLElement, bot: Bot, t: Translate) {
  const initial = bot.focus?.initial();
  if (!initial) return;
  const { projects, tasks, draft } = initial;
  const card = parent.createEl('details', { cls: 'tangrow-bot-card tangrow-bot-memory tangrow-bot-focus' });
  card.style.maxHeight = '45%';
  card.style.overflowY = 'auto';
  card.createEl('summary', { text: t('Your recent priorities') });
  card.open = draft.focus !== undefined || draft.about !== undefined;
  const field = (key: 'about' | 'focus', label: string, text: string) => {
    const wrapper = card.createEl('label');
    wrapper.createEl('strong', { text: label });
    const input = wrapper.createEl('textarea', { attr: { rows: '3', 'aria-label': label } });
    wrapper.style.display = input.style.display = 'block';
    input.style.width = '100%';
    input.value = draft[key] ?? text;
    if (draft[key] !== undefined) card.dataset.editing = 'true';
    input.addEventListener('input', () => {
      if (bot.focus.saving || bot.focus.initial() !== initial) return;
      card.dataset.editing = 'true';
      if (key === 'focus') initial.editFocus(input.value);
      else draft.about = input.value;
      preview();
    });
    return input;
  };
  const about = field('about', t('What I know about you'), projects.length ? t('I work on {projects}.', { projects: projects.join(' · ') }) : '');
  const focus = field('focus', t('Your recent priorities'), tasks.join('\n'));
  note(card, t('Save the first field as one line in Your rules. Your priorities are shared only for the first brief.'));
  const change = card.createEl('pre', { cls: 'tangrow-engine-diff' });
  const text = () => about.value.replace(/\r?\n/gu, ' ').trim();
  function preview() { change.textContent = text() ? '+ - ' + text() : ''; }
  preview();
  const status = card.createDiv({ attr: { role: 'status' } });
  const actions = card.createDiv({ cls: 'tangrow-bot-actions' });
  async function finish(save: boolean) {
    if (!initial || bot.focus.saving) return;
    if (bot.focus.initial() !== initial) {
      status.textContent = t('Priority or memory source changed. Return to the main thread to review it again.');
      return;
    }
    card.dataset.editing = 'true';
    about.disabled = focus.disabled = skip.disabled = confirm.disabled = true;
    try {
      await bot.focus.finish(initial, save ? text() : undefined, save ? focus.value : undefined);
      card.remove();
    } catch {
      about.disabled = focus.disabled = skip.disabled = confirm.disabled = false;
      status.textContent = t('Check the suggestions, access and current sources before retrying. Previously saved preferences remain in memory.');
    }
  }
  const confirm = button(actions, t('Confirm and continue'), () => finish(true), true);
  const skip = button(actions, t('Skip these suggestions'), () => finish(false));
}
