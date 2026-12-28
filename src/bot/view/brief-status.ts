import type { BriefPage } from '../brief';
import type { Bot } from '../entry';
import type { Translate } from './labels';

export function readyAt(page: BriefPage, t: Translate) {
  if (!page.preparedAt) return page.day;
  const time = new Date(page.preparedAt).toTimeString().slice(0, 5);
  return page.day + ' · ' + t('Ready at {time}', { time });
}

export function unfinishedBrief(retryPending: boolean, t: Translate) {
  return retryPending
    ? t('The local tool could not start preparing the brief. Nothing was sent. One automatic retry is possible after a minute. Each attempt counts toward the daily limit.')
    : t('Today’s automatic brief has no result yet. It won’t run again today, but you can prepare one now.');
}

export function localNotes(local: ReturnType<Bot['briefs']['localSignals']>, t: Translate) {
  const lines: string[] = [];
  if (!local) return lines;
  for (const [key, label] of [
    ['captures', 'Captures to process · {count}'], ['proposals', 'Proposals to review · {count}'],
    ['materials', 'Materials to compile · {count}'], ['cards', 'Cards to connect · {count}']
  ] as const) {
    const count = local.counts?.[key];
    if (count && count > 0) lines.push(t(label, { count }));
  }
  return lines;
}
