import { calendarDay, parseTaskDisplay, TASK_TOKENS } from './task-display';
import { BLOCK_ID, editTaskLabel, editTaskLine, type TaskEdit, type TaskEditResult, type TaskLineRef } from './task-edit';
import { parseTaskDate, TASK_LINE } from './task-tools';

/** A line inserted above or removed from above a task: rows of the same note from `from` on move by `delta`. */
export interface LineShift { from: number; delta: 1 | -1 }

/** The next occurrence Tangrow wrote when it completed a task, so undoing that removes exactly the same line. */
export interface GeneratedTask { label: string; line: string }

export interface RecurringEditResult extends TaskEditResult {
  shift?: LineShift;
  /** Set when a next occurrence was inserted. */
  generated?: GeneratedTask;
  /** The record whose line was removed again. */
  undone?: GeneratedTask;
}

interface Rule { every: number; unit: 'day' | 'week' | 'month' | 'year' | 'weekday'; on?: number; whenDone: boolean }

const DAY = 86_400_000;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const UNREADABLE = 'Tangrow cannot read this repeat rule or its dates. Add the next occurrence in the note before completing this task.';
const NEXT_CHANGED = 'The next occurrence has changed. Undo this in the note instead.';
// A capture or change marker identifies one written line; a copy would count as a second result of the same capture.
const MARKER = /\s*<!--\s*tangrow[-:][^\n]*?-->/giu;

export function parseRecurrence(text: string): Rule | null {
  const whenDone = /\s+when\s+done$/i.test(text.trim());
  const rule = text.trim().replace(/\s+when\s+done$/i, '').replace(/\s+/g, ' ').toLowerCase();
  if (rule === 'every weekday') return { every: 1, unit: 'weekday', whenDone };
  const on = /^every week on ([a-z]+)$/.exec(rule);
  if (on) {
    const day = WEEKDAYS.indexOf(on[1]!);
    return day < 0 ? null : { every: 1, unit: 'week', on: day, whenDone };
  }
  const interval = /^every (?:([1-9]\d{0,2}) )?(day|week|month|year)(s?)$/.exec(rule);
  if (!interval || (!interval[1] && interval[3])) return null;
  return { every: Number(interval[1] ?? 1), unit: interval[2] as Rule['unit'], whenDone };
}

function nextDay(rule: Rule, base: number): number {
  const date = new Date(base);
  if (rule.unit === 'weekday') {
    do date.setUTCDate(date.getUTCDate() + 1); while (date.getUTCDay() === 0 || date.getUTCDay() === 6);
    return date.getTime();
  }
  if (rule.on !== undefined) return base + ((rule.on - date.getUTCDay() + 7) % 7 || 7) * DAY;
  if (rule.unit === 'day' || rule.unit === 'week') return base + rule.every * (rule.unit === 'week' ? 7 : 1) * DAY;
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + rule.every * (rule.unit === 'year' ? 12 : 1));
  // A month without this day ends on its last one: 31 January is followed by 28 or 29 February.
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return date.getTime();
}

const iso = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The label of the occurrence after this one, or `null` for a task that does not repeat. Throws when the rule or a date is unreadable. */
export function nextTaskLabel(raw: string, today: Date): string | null {
  const label = raw.replace(BLOCK_ID, '').replace(MARKER, '');
  const fields = [...label.matchAll(TASK_TOKENS)].filter(({ groups }) => groups && !groups.literal && !groups.link);
  const rules = fields.filter(({ groups }) => groups!.recurrence !== undefined);
  if (!rules.length) return null;
  const rule = rules.length === 1 ? parseRecurrence(rules[0]!.groups!.recurrence!) : null;
  const dates = fields.filter(({ groups }) => groups!.date !== undefined);
  if (!rule || dates.some(({ groups }) => !parseTaskDate(groups!.date!))) throw new Error(UNREADABLE);
  const { due, scheduled, start } = parseTaskDisplay(label);
  const anchor = (due ?? scheduled ?? start)?.getTime();
  const now = calendarDay(today);
  const next = nextDay(rule, rule.whenDone ? now : anchor ?? now);
  const moved = (time: number) => {
    const text = iso(time);
    if (!parseTaskDate(text)) throw new Error(UNREADABLE);
    return text;
  };
  let result = '';
  let end = 0;
  for (const { 0: text, index, groups } of dates) {
    const marker = groups!.dateMarker!.replace(/\uFE0F/gu, '');
    if (marker === '➕') continue;
    if (marker === '✅' || marker === '❌') {
      result = `${result}${label.slice(end, index)}`.trimEnd();
      end = index + text.length;
      continue;
    }
    const at = index + text.length - 10;
    result += label.slice(end, at) + moved(parseTaskDate(groups!.date!)!.getTime() + next - anchor!);
    end = at + 10;
  }
  result += label.slice(end);
  // Without a date the copy would equal the task just completed, so it is planned for its day.
  return anchor === undefined ? editTaskLabel(result, { kind: 'date', marker: '⏳', date: moved(next) }) : result;
}

/** Whether completing this task would be refused, so its checkbox can say so beforehand. */
export function recurrenceUnreadable(label: string): boolean {
  try { nextTaskLabel(label, new Date()); return false; }
  catch { return true; }
}

/** Where a line seen before some of the logged shifts is now. */
export function shiftedLine(line: number, shifts: readonly LineShift[]): number {
  return shifts.reduce((at, shift) => at >= shift.from ? at + shift.delta : at, line);
}

/** The record of a completed task. Tasks in one note may share a text, so the one whose occurrence is still above wins. */
export function generatedAbove<T extends GeneratedTask>(lines: readonly string[], ref: TaskLineRef, records: readonly T[]): T | undefined {
  const same = records.filter((entry) => entry.label === ref.label);
  return same.find((entry) => entry.line === lines[ref.line - 1]?.replace(/\r$/, '')) ?? same[0];
}

/**
 * `editTaskLine`, except that completing a repeating task also inserts its next occurrence above it, and reopening
 * that task removes the inserted line again. Both lines change in the same content, or neither does.
 */
export function editRecurringTaskLine(content: string, ref: TaskLineRef, edit: TaskEdit, today: Date, records: readonly GeneratedTask[] = []): RecurringEditResult {
  const result = editTaskLine(content, ref, edit);
  if (edit.kind !== 'status' || result.status === ref.status) return result;
  const lines = result.content.split('\n');
  if (!edit.done) {
    const undone = generatedAbove(lines, ref, records);
    if (!undone) return result;
    if (lines[ref.line - 1]?.replace(/\r$/, '') !== undone.line) throw new Error(NEXT_CHANGED);
    lines.splice(ref.line - 1, 1);
    return { ...result, content: lines.join('\n'), shift: { from: ref.line, delta: -1 }, undone };
  }
  const label = nextTaskLabel(ref.label, today);
  if (label === null) return result;
  const original = lines[ref.line]!;
  const match = TASK_LINE.exec(original.replace(/\r$/, ''))!;
  const line = `${match[1]} ${match[3]!.slice(0, match[3]!.length - ref.label.length)}${label}`;
  // The note's last line has no line ending of its own; its neighbour shows which one the note uses.
  const carriage = (ref.line === lines.length - 1 ? lines[ref.line - 1] : original)?.endsWith('\r') ? '\r' : '';
  lines.splice(ref.line, 0, line + carriage);
  return { ...result, content: lines.join('\n'), shift: { from: ref.line, delta: 1 }, generated: { label: result.label, line } };
}
