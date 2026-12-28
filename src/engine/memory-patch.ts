import { containsFenceMarker } from '../markdown-blocks';
import type { MemoryChange } from './types';

export interface MemoryEdit {
  section: string;
  line: number;
  original: string | null;
  replacement: string | null;
  ending: '' | '\n' | '\r\n';
  prefix: boolean;
  fact?: {
    id: string; day: string; action: 'learned' | 'corrected' | 'retired'; heading: boolean;
    reference?: string; logReference?: string;
  };
}

export function plainEntry(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f\u2028\u2029<>\[\]`~]|^\s*(?:#|---|%%)|%%|:\/\//u.test(value);
}

export function rules(section: string) { return section === '你定的' || section === 'Your rules'; }
export function knownMemorySection(section: string) {
  return rules(section) || /^(?:关于你|About you|(?:项目|Project) · .+)$/u.test(section);
}

const fold = (name: string) => name.normalize().toLowerCase();
const unsafeMarkdown = /^---|\r(?!\n)|\x00|<!--|%%|^ {0,3}(?:=+|-+)[ \t]*\r?$/mu;

export const unlinkedProject = 'unlinked';

function validReference(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const stamp = /^[a-f0-9]{64}:(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})(?::[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})?$/u.exec(value)?.[1];
  if (!stamp) return false;
  const date = new Date(stamp + 'Z');
  return Number.isFinite(date.getTime()) && date.toISOString() === stamp + 'Z';
}

function marker(reference?: string) {
  return reference ? ' <!-- tangrow_bot_project:v1:' + reference + ' -->' : '';
}

function sameProject(reference: string, current?: string) {
  return reference.slice(0, 64) === current?.slice(0, 64);
}

function projectHeading(value: unknown) {
  if (typeof value !== 'string') return;
  const match = /^## ((?:\u9879\u76ee|Project) · )([^<>]*[^\s<>])(?: <!-- tangrow_bot_project:v1:([^\s<>]+) -->)?([ \t]*)$/u.exec(value);
  if (match && plainEntry(match[2]) && match[2].trim() === match[2] && !/[/\\#*|]|tangrow_bot_project:/iu.test(match[2])
    && (match[3] === undefined || match[3] === unlinkedProject || validReference(match[3]))) {
    return { prefix: match[1]!, name: match[2], reference: match[3], suffix: match[4]! };
  }
}

function projectIndex(content: string) {
  const names = new Set<string>();
  const ambiguous = new Set<string>();
  const refs = new Map<string, string>();
  const owners = new Map<string, string>();
  const body = content.split('\n').map(row => {
    const raw = row.replace(/\r$/u, '');
    const title = /^ {0,3}##[ \t]+(?:\u9879\u76ee|Project)[ \t]*·[ \t]*(.+)$/u.exec(raw)?.[1];
    if (!title) return row;
    const heading = projectHeading(raw);
    const name = heading?.name ?? title.split(/<|tangrow_bot_project:/iu, 1)[0]!.trim();
    if (!name) return row;
    const key = fold(name);
    if (names.has(key) || (!heading && /<|tangrow_bot_project:/iu.test(title))) ambiguous.add(key);
    names.add(key);
    if (!heading?.reference) return row;
    if (validReference(heading.reference)) {
      const fingerprint = heading.reference.slice(0, 64);
      const previous = owners.get(fingerprint);
      if (previous) {
        ambiguous.add(previous);
        ambiguous.add(key);
      }
      owners.set(fingerprint, key);
    }
    refs.set(name, heading.reference);
    return '## ' + heading.prefix + name + heading.suffix + row.slice(raw.length);
  }).join('\n');
  const unsafe = unsafeMarkdown.test(body) || containsFenceMarker(body);
  for (const name of refs.keys()) {
    const key = fold(name);
    if (unsafe) ambiguous.add(key);
    if (ambiguous.has(key)) refs.delete(name);
  }
  return { body: unsafe ? content : body, refs, ambiguous, names, owners, unsafe };
}

export function projectReferences(content: string) {
  const { body, refs, ambiguous, owners } = projectIndex(content);
  return { body, refs, ambiguous, occupied: new Set(owners.keys()) };
}

export function projectMove(edit: MemoryEdit) {
  if (edit.fact || edit.prefix || edit.original === edit.replacement) return;
  const before = projectHeading(edit.original);
  const after = projectHeading(edit.replacement);
  if (!before || !after || before.prefix !== after.prefix || before.suffix !== after.suffix
    || edit.section !== after.prefix + after.name) return;
  if (before.reference === unlinkedProject || after.reference === unlinkedProject) {
    if (!before.reference || !after.reference || before.name !== after.name) return;
  } else if (before.reference && !sameProject(before.reference, after.reference)) return;
  return { from: before.name, to: after.name };
}

export function factInSection(edit: MemoryEdit, section: string, content?: string): MemoryEdit | undefined {
  if (!edit.fact) return;
  if (edit.section === section && (!edit.fact.heading || content === undefined)) return edit;
  const before = projectHeading('## ' + edit.section);
  const after = projectHeading('## ' + section);
  if (!before || !after || before.reference || after.reference || before.prefix !== after.prefix) return;
  if (edit.fact.heading && content !== undefined) {
    const { refs, ambiguous } = projectReferences(content);
    const reference = refs.get(after.name);
    if (ambiguous.has(fold(after.name)) || edit.fact.reference && !sameProject(edit.fact.reference, reference)) return;
    if (edit.section === section && edit.fact.reference === reference) return edit;
  }
  const { id, day, action } = edit.fact;
  return { ...edit, section, fact: { id, day, action, heading: false } };
}

export function readMemoryEdit(value: Record<string, unknown>): MemoryEdit | null {
  const { section, line, original, replacement, ending, prefix } = value;
  const fact = value.fact as MemoryEdit['fact'];
  if (fact !== undefined && (!fact || typeof fact.id !== 'string' || !/^[a-f0-9]{32}$/u.test(fact.id)
    || typeof fact.day !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(fact.day) || typeof fact.heading !== 'boolean'
    || typeof section !== 'string' || rules(section) || (fact.heading && (!/^(项目|Project) · /u.test(section) || original !== null))
    || (fact.reference !== undefined && (!fact.heading || !ending || !validReference(fact.reference)
      || projectHeading('## ' + section)?.suffix !== ''))
    || (fact.logReference !== undefined && (fact.heading || !validReference(fact.logReference)
      || projectHeading('## ' + section)?.suffix !== ''))
    || !(original === null ? fact.action === 'learned' : fact.action === 'corrected' || fact.action === 'retired')
    || typeof replacement !== 'string' || !replacement.startsWith('- ')
    || !(replacement.endsWith('（你说的 · ' + fact.day + '）') || replacement.endsWith(' (You said · ' + fact.day + ')')))) return null;
  if (fact === undefined && typeof section === 'string' && typeof original === 'string' && typeof replacement === 'string'
    && typeof line === 'number' && Number.isSafeInteger(line) && line >= 0 && prefix === false
    && (ending === '' || ending === '\n' || ending === '\r\n')) {
    const edit: MemoryEdit = { section, line, original, replacement, ending, prefix };
    if (projectMove(edit)) return edit;
  }
  if (!plainEntry(section) || !knownMemorySection(section) || typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1
    || (original !== null && !plainEntry(original)) || (replacement !== null && !plainEntry(replacement))
    || original === replacement || typeof prefix !== 'boolean' || (ending !== '' && ending !== '\n' && ending !== '\r\n')
    || (original === null && ((!rules(section) && !fact) || !replacement?.startsWith('- ') || (!ending && !prefix)))
    || (prefix && (original !== null || ending !== ''))) return null;
  return { section, line, original, replacement, ending, prefix, ...(fact ? {
    fact: { day: fact.day, action: fact.action, id: fact.id, heading: fact.heading,
      ...(fact.reference !== undefined ? { reference: fact.reference } : {}),
      ...(fact.logReference !== undefined ? { logReference: fact.logReference } : {}) }
  } : {}) };
}

export function template(path: string) {
  return path.endsWith('/Bot memory.md') ? '## Your rules\n\n## About you\n' : '## 你定的\n\n## 关于你\n';
}

export function sections(content: string) {
  return sectionGroups(content, projectIndex(content));
}

function sectionGroups(content: string, projects: ReturnType<typeof projectIndex>) {
  // Do not guess section boundaries in complex user-authored Markdown.
  if (projects.unsafe) return [];
  const rows = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const titles = projects.body === content ? rows : projects.body.split('\n');
  const groups: { title: string; start: number; end: number; rows: string[] }[] = [];
  for (const [i, row] of rows.entries()) {
    if (!/^ {0,3}#+(?:\s|$)/u.test(row)) continue;
    const prev = groups.at(-1);
    if (prev) prev.end = i;
    const title = /^## (.+)$/u.exec(titles[i]!.trimEnd())?.[1] ?? '';
    const name = /^(?:\u9879\u76ee|Project) · (.+)$/u.exec(title)?.[1];
    groups.push({ title: name && projects.ambiguous.has(fold(name)) ? '' : title, start: i + 1, end: rows.length, rows });
  }
  return groups.filter(g => knownMemorySection(g.title) && groups.filter(other => other.title === g.title).length === 1);
}

const ruleLimit = 2000;

export function projectHeadingEdit(content: string, from: string, to: string, reference?: string): MemoryEdit | null {
  if (reference !== undefined && reference !== unlinkedProject && !validReference(reference)) return null;
  const projects = projectIndex(content);
  const owner = reference && projects.owners.get(reference.slice(0, 64));
  if (owner && owner !== fold(from)) return null;
  if (fold(from) !== fold(to) && projects.names.has(fold(to))) return null;
  for (const { rows, start } of sectionGroups(content, projects)) {
    const line = start - 1;
    const raw = rows[line]!;
    const original = raw.replace(/\r?\n$/u, '');
    const heading = projectHeading(original);
    if (heading?.name !== from) continue;
    const section = heading.prefix + to;
    const replacement = '## ' + section + marker(reference ?? heading.reference) + heading.suffix;
    const edit: MemoryEdit = { section, line, original, replacement,
      ending: raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '', prefix: false };
    return projectMove(edit)?.to === to ? edit : null;
  }
  return null;
}

export function oversizedRules(groups: ReturnType<typeof sections>) {
  return groups.some(g => rules(g.title) && g.rows.slice(g.start, g.end)
    .reduce((n, row) => n + [...row.trim()].length, 0) > ruleLimit);
}

export function memoryContent(content: string, edit: MemoryEdit, undo = false): string | null {
  const move = projectMove(edit);
  if (move) {
    if (undo) return null;
    const match = projectHeadingEdit(content, move.from, move.to, projectHeading(edit.replacement)?.reference);
    if (!match || match.line !== edit.line || match.ending !== edit.ending
      || match.original !== edit.original || match.replacement !== edit.replacement) return null;
    const rows = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
    rows[edit.line] = match.replacement! + edit.ending;
    return rows.join('');
  }
  if (!readMemoryEdit({ ...edit })) return null;
  const heading = '## ' + edit.section + marker(edit.fact?.reference) + edit.ending;
  if (edit.fact?.heading && !undo) {
    if (!content.endsWith('\n') || !edit.ending || !sections(content).length) return null;
    content += heading;
  }
  const group = sections(content).find(s => s.title === edit.section);
  if (!group) return null;
  const { rows, start, end } = group;
  if (!undo && edit.fact?.logReference && projectHeading(rows[start - 1]?.trimEnd())?.reference !== edit.fact.logReference) return null;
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
