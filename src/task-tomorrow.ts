import { TASK_TOKENS } from './task-display';
import { editTaskLine } from './task-edit';
import { parseTaskDate, TASK_LINE } from './task-tools';

export interface TomorrowRequest { path: string; line: number; original: string; day: string; revision: string }
export type TomorrowResult = 'applied' | 'unchanged' | 'unverified' | 'history';
export type PlanTomorrow = (request: TomorrowRequest, valid: () => boolean, saved?: (id: string) => void,
  staged?: (id: string) => void) => Promise<TomorrowResult>;

// The button and the engine must agree on what a single unambiguous date edit looks like.
export function tomorrowLine(original: string, day: string) {
  const match = TASK_LINE.exec(original);
  const label = match?.[4];
  if (!match || !label?.trim() || ![' ', '/'].includes(match[2]!) || !parseTaskDate(day)
    || /[\r\n🔁✅❌<>\\`{}]|%%|::|\[[^\]]*[⏳📅🛫➕]/u.test(label)) return;
  const fields = [...label.matchAll(TASK_TOKENS)];
  for (const marker of ['⏳', '📅', '🛫', '➕']) {
    const dates = fields.filter(token => token.groups?.dateMarker === marker);
    if (dates.length > 1 || label.split(marker).length !== dates.length + 1) return;
    const field = dates[0];
    if (!field) continue;
    const end = field.index + field[0].length;
    if (!parseTaskDate(field.groups!.date!) || (field.index && !/\s/u.test(label[field.index - 1]!))
      || (end < label.length && !/\s/u.test(label[end]!))) return;
  }
  const { content } = editTaskLine(original, { line: 0, status: match[2]!, label },
    { kind: 'date', marker: '⏳', date: day, precise: true });
  if (content !== original) return content;
}
