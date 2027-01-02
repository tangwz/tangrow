import type { Bot } from '../entry';
import { button, note } from './controls';
import type { Translate } from './labels';

type Prior = ReturnType<Bot['memory']['previousLog']>;
export type DateRetry = 'auto' | 'manual';
interface Summary {
  key: string;
  file: unknown;
  count: number;
  retry?: DateRetry;
}

export function briefMemory(bot: Bot, repaint: () => void) {
  let summary: Summary | undefined;
  function clear() { summary = undefined; }
  function get(prior: Prior, changes: number, retry?: DateRetry) {
    const scope = prior && bot.memory.scope(prior.date);
    const state = scope?.inspect();
    if (!prior || !scope || !state || state.file === null) {
      clear();
      return;
    }
    const key = JSON.stringify([prior.path, scope.path, scope.grant, state.revision, changes]);
    const cached = summary?.key === key && summary.file === state.file ? summary : undefined;
    const shouldRetry = cached?.retry && (retry === 'manual' || retry === cached.retry);
    if (cached && !shouldRetry) return cached;
    const current: Summary = cached ?? { key, file: state.file, count: 0 };
    current.retry = undefined;
    summary = current;
    void bot.memory.page(prior.date).then(page => {
      if (summary !== current) return;
      if (!page?.authorized() || page.path !== scope.path) {
        clear();
        return;
      }
      current.count = page.groups.reduce((count, { title, rows, start, end }) =>
        count + rows.slice(start, end).filter(raw => page.recordedOn(title, raw)).length, 0);
      if (page.dateUnavailable) current.retry = cached ? 'manual' : 'auto';
      repaint();
    }).catch(() => {
      if (summary === current) clear();
    });
    return current;
  }
  return { get, clear };
}

export function todayLogButton(parent: HTMLElement, bot: Bot, t: Translate, current: (el: HTMLButtonElement) => boolean) {
  let request: { reading: boolean; focused: boolean } | undefined;
  const focused = (): boolean => parent.ownerDocument.activeElement === log;
  const allowed = (): boolean => current(log) && !!bot.grants?.log && bot.briefs.approved && bot.authorized();
  async function resume() {
    const pending = request;
    if (!pending || pending.reading) return;
    const valid = () => request === pending && allowed() && (!pending.focused || focused());
    if (!valid()) { request = undefined; return; }
    if (bot.preview().loading) return;
    pending.reading = true;
    const opened = await bot.openLog(undefined, () => valid() && !bot.preview().loading).catch(() => false);
    if (request !== pending) return;
    if (!opened && valid()) {
      // A second index refresh can invalidate the path while the note is being read.
      if (bot.preview().loading) { pending.reading = false; return; }
      note(parent, t('No log available today.'));
    }
    request = undefined;
  }
  const log = button(parent, t('Open today’s log'), () => {
    if (request || !allowed()) return;
    request = { reading: false, focused: focused() };
    return resume();
  });
  log.addEventListener('blur', () => { request = undefined; });
  log.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // Enter can reach this button without a subsequent native click.
    event.preventDefault();
    if (!event.repeat) log.click();
  });
  return { log, resume };
}
