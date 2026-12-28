import type { Briefs } from '../briefs';
import { button, note } from './controls';
import type { Translate } from './labels';

export function evidence(parent: HTMLElement, briefs: Briefs, task: NonNullable<ReturnType<Briefs['page']>>['visible'][number], t: Translate, main = false) {
  const source = task.completed;
  if (!source) return;
  const card = parent.createDiv({ cls: 'tangrow-bot-card' });
  if (main) note(card, task.raw);
  note(card, t('Is this task finished?'));
  note(card, source.quote + ' · ' + source.path);
  let busy = false;
  const answer = async (done: boolean) => {
    if (busy) return;
    busy = true;
    try { await briefs.answerCompletion(task.key, task.raw, source, done); }
    catch { note(card, t('No change prepared. Check the task, date and access.')).setAttribute('role', 'alert'); }
    finally { busy = false; }
  };
  button(card, t('Yes, I finished it'), () => answer(true));
  button(card, t('Not yet'), () => answer(false));
  if (main) button(card, t('Ask later'), () => card.remove());
}
