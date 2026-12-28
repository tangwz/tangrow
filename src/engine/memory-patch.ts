import { containsFenceMarker } from '../markdown-blocks';
import type { MemoryChange } from './types';

export interface MemoryEdit {
  section: string;
  line: number;
  original: string | null;
  replacement: string | null;
  ending: '' | '\n' | '\r\n';
  prefix: boolean;
  fact?: { id: string; day: string; action: 'learned' | 'corrected' | 'retired'; heading: boolean };
}

export function plainEntry(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029<>\[\]`~]|^\s*(?:#|---|%%)|%%|:\/\//u.test(value);
}

export function rules(section: string) { return section === '你定的' || section === 'Your rules'; }
export function knownMemorySection(section: string) {
  return rules(section) || /^(?:关于你|About you|(?:项目|Project) · .+)$/u.test(section);
}

export function readMemoryEdit(value: Record<string, unknown>): MemoryEdit | null {
  const { section, line, original, replacement, ending, prefix } = value;
  const fact = value.fact as MemoryEdit['fact'];
  if (fact !== undefined && (!fact || typeof fact.id !== 'string' || !/^[a-f0-9]{32}$/u.test(fact.id)
    || typeof fact.day !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(fact.day) || typeof fact.heading !== 'boolean'
    || typeof section !== 'string' || rules(section) || (fact.heading && (!/^(项目|Project) · /u.test(section) || original !== null))
    || !(original === null ? fact.action === 'learned' : fact.action === 'corrected' || fact.action === 'retired')
    || typeof replacement !== 'string' || !replacement.startsWith('- ')
    || !(replacement.endsWith('（你说的 · ' + fact.day + '）') || replacement.endsWith(' (You said · ' + fact.day + ')')))) return null;
  if (!plainEntry(section) || !knownMemorySection(section) || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
    || (original !== null && !plainEntry(original)) || (replacement !== null && !plainEntry(replacement))
    || original === replacement || typeof prefix !== 'boolean' || (ending !== '' && ending !== '\n' && ending !== '\r\n')
    || (original === null && ((!rules(section) && !fact) || !replacement?.startsWith('- ') || (!ending && !prefix)))
    || (prefix && (original !== null || ending !== ''))) return null;
  return { section, line, original, replacement, ending, prefix, ...(fact ? {
    fact: { day: fact.day, action: fact.action, id: fact.id, heading: fact.heading }
  } : {}) };
}

export function template(path: string) {
  return path.endsWith('/Bot memory.md') ? '## Your rules\n\n## About you\n' : '## 你定的\n\n## 关于你\n';
}

export function sections(content: string) {
  // Do not guess section boundaries in complex user-authored Markdown.
  if (/^---|\r(?!\n)|\x00|<!--|%%|^ {0,3}(?:=+|-+)[ \t]*\r?$/mu.test(content) || containsFenceMarker(content)) return [];
  const rows = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const groups: { title: string; start: number; end: number; rows: string[] }[] = [];
  for (const [i, row] of rows.entries()) {
    if (!/^ {0,3}#+(?:\s|$)/u.test(row)) continue;
    const prev = groups.at(-1);
    if (prev) prev.end = i;
    const title = /^## (.+)$/u.exec(row.trimEnd())?.[1] ?? '';
    groups.push({ title, start: i + 1, end: rows.length, rows });
  }
  return groups.filter(g => knownMemorySection(g.title) && groups.filter(other => other.title === g.title).length === 1);
}

const ruleLimit = 2000;

export function oversizedRules(groups: ReturnType<typeof sections>) {
  return groups.some(g => rules(g.title) && g.rows.slice(g.start, g.end)
    .reduce((n, row) => n + [...row.trim()].length, 0) > ruleLimit);
}

export function memoryContent(content: string, edit: MemoryEdit, undo = false): string | null {
  const heading = '## ' + edit.section + edit.ending;
  if (edit.fact?.heading && !undo) {
    if (!content.endsWith('\n') || !edit.ending || !sections(content).length || content.split(/\r?\n/u).some(line => line.trimEnd() === heading.trimEnd())) return null;
    content += heading;
  }
  const group = sections(content).find(s => s.title === edit.section);
  if (!group) return null;
  const { rows, start, end } = group;
  const { line, ending, prefix } = edit;
  const before = undo ? edit.replacement : edit.original;
  const after = undo ? edit.original : edit.replacement;
  if (undo && edit.fact && before !== null) {
    const matches = rows.slice(start, end).flatMap((r, i) => r === before + ending ? [start + i] : []);
    if (matches.length !== 1 || line !== matches[0]) return null;
  }
  if (line < start || line > end || (before !== null && (line >= end || rows[line] !== before + ending))) return null;
  if (before === null && !undo && line !== end) return null;
  if (prefix) {
    if (line !== end - (undo ? 1 : 0) || end !== rows.length || !rows[line - 1]) return null;
    if (undo) rows[line - 1] = rows[line - 1]!.replace(/\r?\n$/u, '');
    else {
      if (rows[line - 1]!.endsWith('\n')) return null;
      rows[line - 1] += content.includes('\r\n') ? '\r\n' : '\n';
    }
  }
  if (!undo && after) {
    const chars = (text: string) => [...text.trim()].length;
    const count = rows.slice(start, end).reduce((n, row) => n + chars(row), 0);
    const size = count - chars(before ?? '') + chars(after);
    if (size > (rules(group.title) ? ruleLimit : 1000) && size >= count) return null;
    if (!before && rows.slice(start, end).some(r => r.trim() === after.trim())) return null;
  }
  rows.splice(line, before === null ? 0 : 1, ...(after === null ? [] : [after + ending]));
  const next = rows.join('');
  if (after && sections(next).find(s => s.title === group.title)?.rows[line] !== after + ending) return null;
  if (edit.fact?.heading && undo) return next.endsWith(heading) ? next.slice(0, -heading.length) : null;
  return next;
}

export function isMemoryTarget(path: string) {
  return /\/Bot (?:memory|记忆)\.md$/u.test(path);
}

export function checkedMemory(content: string | null, change: MemoryChange) {
  return content === null && change.original !== null ? null : memoryContent(content ?? template(change.target), change);
}
