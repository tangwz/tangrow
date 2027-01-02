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
  let queued = false;
  let opening = false;
  const allowed = (): boolean => current(log) && !!bot.grants?.log && bot.briefs.approved && bot.authorized();
  async function open() {
    if (opening || !allowed()) return;
    if (bot.preview().loading) {
      queued = parent.ownerDocument.activeElement === log;
      return;
    }
    queued = false;
    opening = true;
    try {
      const opened = await bot.openLog().catch(() => false);
      if (!opened && allowed() && !bot.preview().loading) note(parent, t('No log available today.'));
    } finally { opening = false; }
  }
  const log = button(parent, t('Open today’s log'), open);
  log.addEventListener('blur', () => { queued = false; });
  log.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // Enter can reach this button without a subsequent native click.
    event.preventDefault();
    if (!event.repeat) log.click();
  });
  return { log, resume() {
    if (!queued) return;
    queued = false;
    if (parent.ownerDocument.activeElement === log) void open();
  } };
}
