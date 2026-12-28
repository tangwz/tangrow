import type { Bot } from '../entry';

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
    // Keep full dates visible. Only the next independent render retries without a click.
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
      // Two corrections of one decision still leave a single visible entry.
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
