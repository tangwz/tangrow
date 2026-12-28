import { parseTaskDisplay, TASK_TOKENS } from './task-display';
import { TASK_LINE, parseTaskDate } from './task-tools';

/** The task view's only writes. Each one changes a single verified line and never inserts or removes lines. */
export type TaskEdit =
  | { kind: 'status'; done: boolean }
  | { kind: 'date'; marker: TaskDateMarker; date: string | null; precise?: true }
  | { kind: 'link'; path: string }
  | { kind: 'tag'; tag: string; present: boolean; precise?: true };

export type TaskDateMarker = '⏳' | '📅';

/** What the user saw: the line, its checkbox character and the text after the checkbox. */
export interface TaskLineRef { line: number; status: string; label: string }

export interface TaskEditResult { content: string; status: string; label: string }

const CHANGED = 'This task changed in its note. Open the note to review it.';
// Fields keep the order users already write them in: description, then priority, recurrence and dates.
const FIELD_RANK: Record<string, number> = { priority: 0, '🔁': 1, '➕': 2, '🛫': 3, '⏳': 4, '📅': 5, '❌': 6, '✅': 7 };
export const BLOCK_ID = /\s+\^[A-Za-z0-9-]+\s*$/;
const TAG_NAME = /^[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]+)*$/u;

interface Token { start: number; end: number; rank?: number; marker?: string; tag?: string }

function tokens(label: string): Token[] {
  const found: Token[] = [];
  for (const { 0: text, index, groups } of label.matchAll(TASK_TOKENS)) {
    if (index === undefined || !groups || groups.literal || groups.link) continue;
    const token: Token = { start: index, end: index + text.length };
    if (groups.priority) token.rank = FIELD_RANK.priority;
    else if (groups.dateMarker) {
      if (!parseTaskDate(groups.date ?? '')) continue;
      token.marker = groups.dateMarker;
      token.rank = FIELD_RANK[groups.dateMarker];
    } else if (groups.recurrence !== undefined) token.rank = FIELD_RANK['🔁'];
    else if (groups.tag) token.tag = groups.tag.slice(1);
    else continue;
    found.push(token);
  }
  return found;
}

function join(left: string, middle: string, right: string): string {
  return [left.replace(/\s+$/, ''), middle, right.replace(/^\s+/, '')].filter(Boolean).join(' ');
}

function remove(label: string, token: Token): string {
  return join(label.slice(0, token.start), '', label.slice(token.end));
}

/** Inserts before the first later field, or before a trailing block ID, so block references keep working. */
function insert(label: string, text: string, before: (token: Token) => boolean): string {
  const next = tokens(label).find(before);
  const block = BLOCK_ID.exec(label);
  const at = next?.start ?? block?.index ?? label.length;
  return join(label.slice(0, at), text, label.slice(at));
}

function insertPrecisely(label: string, text: string, before: (token: Token) => boolean): string {
  const at = tokens(label).find(before)?.start ?? BLOCK_ID.exec(label)?.index ?? label.length;
  const left = label.slice(0, at).trimEnd();
  const right = label.slice(left.length);
  return (left ? left + ' ' : '') + text + (right && !/^\s/u.test(right) ? ' ' : '') + right;
}

export function normalizeTag(value: string): string {
  const name = value.trim().replace(/^#/, '');
  if (!TAG_NAME.test(name) || /^\d+$/.test(name)) throw new Error('Use a tag made of letters, numbers, _, - or /.');
  return name;
}

/** Only an explicit date or checking an open, unambiguous task can skip review.
 * Tags (including Later), links, recurring tasks and ambiguous date syntax stay in review. */
export function quickTaskEdit(original: string, edit: TaskEdit) {
  const match = TASK_LINE.exec(original);
  if (!match || ![' ', '/'].includes(match[2]!) || !match[4]?.trim() || /[\r\n🔁✅❌<>\\`\[\]{}]|%%|::/u.test(match[4])) return false;
  const fields = tokens(match[4]);
  for (const marker of ['⏳', '📅']) {
    const count = fields.filter(token => token.marker === marker).length;
    if (count > 1 || match[4].split(marker).length !== count + 1) return false;
    const field = fields.find(token => token.marker === marker);
    if (field && (field.start && !/\s/u.test(match[4][field.start - 1]!)
      || field.end < match[4].length && !/\s/u.test(match[4][field.end]!))) return false;
  }
  return edit.kind === 'status' ? edit.done === true
    : edit.kind === 'date' && (edit.marker === '⏳' || edit.marker === '📅') && !!edit.date && !!parseTaskDate(edit.date);
}

/** Trailing whitespace (such as a two-space Markdown hard break) belongs to the line, not to any field, and is kept as written. */
export function editTaskLabel(label: string, edit: Exclude<TaskEdit, { kind: 'status' }>): string {
  const body = label.replace(/\s+$/, '');
  const next = editLabelBody(body, edit);
  return next === body ? label : `${next}${label.slice(body.length)}`;
}

function editLabelBody(label: string, edit: Exclude<TaskEdit, { kind: 'status' }>): string {
  if (edit.kind === 'date') {
    if (edit.date !== null && !parseTaskDate(edit.date)) throw new Error('Use an ISO calendar date.');
    const existing = tokens(label).filter((token) => token.marker === edit.marker);
    ownerBot: if (edit.precise) {
      if (existing.length > 1) throw new Error(CHANGED);
      if (existing[0] && edit.date) {
        const { end } = existing[0];
        return label.slice(0, end - 10) + edit.date + label.slice(end);
      }
    }
    let next = label;
    // Remove from the end so earlier positions stay valid.
    for (const token of existing.slice(edit.date === null ? 0 : 1).reverse()) next = remove(next, token);
    if (edit.date === null) return next;
    const first = existing[0];
    if (first) return join(next.slice(0, first.start), `${edit.marker} ${edit.date}`, next.slice(first.end));
    const rank = FIELD_RANK[edit.marker] ?? 0;
    ownerBot: if (edit.precise) return insertPrecisely(next, `${edit.marker} ${edit.date}`, (token) => token.rank !== undefined && token.rank > rank);
    return insert(next, `${edit.marker} ${edit.date}`, (token) => token.rank !== undefined && token.rank > rank);
  }
  if (edit.kind === 'link') {
    if (!edit.path.endsWith('.md') || /[\[\]#|^\\:\x00-\x1f]/u.test(edit.path)
      || edit.path.split('/').some(part => !part || part.startsWith('.'))) throw new Error(CHANGED);
    const link = `[[${edit.path.slice(0, -3)}]]`;
    if (label.includes(link)) return label;
    const at = tokens(label).find(t => t.rank !== undefined)?.start ?? BLOCK_ID.exec(label)?.index ?? label.length;
    const left = label.slice(0, at);
    return left.trimEnd() + ' ' + link + left.slice(left.trimEnd().length) + label.slice(at);
  }
  const name = normalizeTag(edit.tag);
  // Match as the tag index and list classification do: canonically equal spellings are one tag.
  const key = name.normalize('NFC').toLowerCase();
  const existing = tokens(label).filter((token) => token.tag?.normalize('NFC').toLowerCase() === key);
  ownerBot: if (edit.precise) if (edit.present) return existing.length ? label : insertPrecisely(label, `#${name}`, (token) => token.rank !== undefined);
  if (edit.present) return existing.length ? label : insert(label, `#${name}`, (token) => token.rank !== undefined);
  let next = label;
  for (const token of existing.reverse()) next = remove(next, token);
  return next;
}

export function editTaskLine(content: string, ref: TaskLineRef, edit: TaskEdit): TaskEditResult {
  const lines = content.split('\n');
  const line = lines[ref.line];
  const carriage = line?.endsWith('\r') ? '\r' : '';
  const match = line === undefined ? null : TASK_LINE.exec(line.slice(0, line.length - carriage.length));
  const label = match?.[4] ?? '';
  if (!match || match[2] !== ref.status || label !== ref.label) throw new Error(CHANGED);
  let status = ref.status;
  let next = label;
  if (edit.kind === 'status') {
    const open = status === ' ' || status === '/';
    if (edit.done === !open) return { content, status, label };
    status = edit.done ? 'x' : ' ';
  } else next = editTaskLabel(label, edit);
  if (status === ref.status && next === label) return { content, status, label };
  const spacing = match[3]!.slice(1, match[3]!.length - label.length) || ' ';
  lines[ref.line] = `${match[1]}${status}]${next ? `${spacing}${next}` : ''}${carriage}`;
  return { content: lines.join('\n'), status, label: next };
}

export function taskDescription(change: { target: string; line: number; replacement: string; edit: TaskEdit },
  t: (text: 'Unchanged' | 'The plan is after the deadline. This will still be overdue.') => string): string {
  const { scheduled, due } = parseTaskDisplay(change.replacement);
  const day = (date: Date | null) => date?.toISOString().slice(0, 10) ?? '—';
  const { edit } = change;
  ownerBot: if (scheduled && due && scheduled > due && edit.kind === 'date') {
    const start = new Date(due.getTime() + 86400000);
    return [change.target + ' · ' + (change.line + 1),
      ['⏳', day(scheduled), edit.marker === '📅' ? t('Unchanged') : ''].join(' ').trim(),
      ['📅', day(due), edit.marker === '⏳' ? t('Unchanged') : ''].join(' ').trim(),
      t('The plan is after the deadline. This will still be overdue.') + ' (' + day(start) + ')'
    ].join(' · ');
  }
  const unchanged = edit.kind === 'date' ? t('Unchanged') : '';
  return [change.target + ' · ' + (change.line + 1),
    ['⏳', day(scheduled), edit.kind === 'date' && edit.marker === '📅' ? unchanged : ''].join(' ').trim(),
    ['📅', day(due), edit.kind === 'date' && edit.marker === '⏳' ? unchanged : ''].join(' ').trim(),
    scheduled && due && scheduled > due ? t('The plan is after the deadline. This will still be overdue.') : ''
  ].filter(Boolean).join(' · ');
}
