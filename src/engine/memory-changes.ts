import { attribution, decisionFact, decisionSpans, eventText, learnedText, observedActions, memoryFile, memoryNames, memorySections, memorySize, plainMemoryText, projectName, revisedDecision, type MemorySection } from '../memory-format';
import type { EngineHost, MemoryChange, MemoryEdit, MemoryRow } from './types';
import { optedOut } from './context';
import { revisionOfParts } from './revision';

type LogEdit = Extract<MemoryEdit, { type: 'log' }>;
type Names = ReturnType<typeof memoryNames>;

function oneLine(line: unknown): line is string {
  return typeof line === 'string' && !!line.trim() && !/[\r\n\u0000]|^ {0,3}#|^\s*(?:---|~~~|<!--)/u.test(line);
}

function safeRow(row: MemoryRow) {
  return !!row && Number.isSafeInteger(row.at) && row.at >= 0 && row.before !== row.after
    && (row.before === null || oneLine(row.before))
    && (row.after === null || plainMemoryText(row.after) && /^- \S/u.test(row.after));
}

function validLog(edit: LogEdit) {
  return Array.isArray(edit.facts) && Array.isArray(edit.changes)
    && (edit.review === undefined || edit.review === true)
    && !!(edit.facts.length || edit.changes.length || edit.review)
    && [...edit.facts, ...edit.changes].every(line => plainMemoryText(line) && /^- (?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)? \S/u.test(line));
}

export function validMemoryEdit(target: string, edit: MemoryEdit) {
  const file = memoryFile(target);
  if (!file || !edit) return false;
  if (edit.type === 'log') return !!file.day && edit.day === file.day && validLog(edit);
  if (file.day) return false;
  const { about, rules, project } = memoryNames(file.zh);
  const projectHeading = (value: string) => plainMemoryText(value) && value.startsWith(project) && !!projectName(value)?.trim();
  switch (edit.type) {
    case 'rules':
      return (edit.initial === undefined || edit.initial === true) && Array.isArray(edit.lines) && edit.lines.length > 0 && edit.lines.every(line =>
        plainMemoryText(line) && /^- \S/u.test(line)) && memorySize(edit.lines) <= 2000;
    case 'manual':
      return (edit.heading === rules || edit.heading === about || projectHeading(edit.heading))
        && safeRow(edit.row) && edit.row.before !== null;
    case 'rename':
      return projectHeading(edit.from) && projectHeading(edit.to) && edit.from !== edit.to;
    case 'learn': {
      const proof = edit.proof;
      const log = proof && typeof proof.path === 'string' && memoryFile(proof.path);
      return !!log && !!log.day && log.folder === file.folder && oneLine(proof.line)
        && (edit.heading === about || projectHeading(edit.heading)) && Array.isArray(edit.rows)
        && edit.rows.length > 0 && edit.rows.some(row => row?.after)
        && edit.rows.every(row => safeRow(row) && (row.before === null || plainMemoryText(row.before) && !!attribution(row.before))
          && (row.after === null || attribution(row.after)?.day === log.day));
    }
    default: return false;
  }
}

function parsed(host: EngineHost, content: string) {
  let { fields, body } = host.split(content);
  if (!fields && content.startsWith('---\r\n')) {
    const split = host.split(content.replaceAll('\r\n', '\n'));
    const header = /^---\r\n[\s\S]*?\r\n---(?:\r\n|$)/u.exec(content)?.[0];
    if (!header || !split.fields || content.slice(header.length).replaceAll('\r\n', '\n') !== split.body) return;
    fields = split.fields;
    body = content.slice(header.length);
  }
  if ((!fields && /^---[ \t]*\r?\n/u.test(content)) || optedOut(fields) || !content.endsWith(body)
    || /^(?: {0,3}(?:\x60{3}|~{3})|---[ \t]*$)|<!--|%%|[\r](?!\n)/mu.test(body)) return;
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  if (newline === '\r\n' && /(^|[^\r])\n/u.test(body)) return;
  const lines = body.split(newline);
  const sections = memorySections(lines);
  if (!sections) return;
  const header = content.slice(0, content.length - body.length);
  return { fields, header: header && !header.endsWith('\n') ? header + newline : header, lines, sections, newline };
}

function append(lines: string[], section: MemorySection, added: string[]) {
  const at = (section.rows.at(-1)?.at ?? -1) + section.start + 2;
  lines.splice(at, 0, ...added);
}

function addSection(lines: string[], heading: string, at = lines.length) {
  const end = at === lines.length;
  if (end && lines.at(-1)?.trim()) lines.push('');
  lines.splice(end ? lines.length : at, 0, '## ' + heading, '');
}

function updateLog(host: EngineHost, edit: LogEdit, names: Names, current: string | null) {
  if (current === null && edit.review) return null;
  const state = parsed(host, current ?? '');
  if (!state) return null;
  const { lines, newline, fields } = state;
  if (fields?.tangrow_bot_log !== undefined && fields.tangrow_bot_log !== edit.day) return null;
  const legacy = names.facts === 'What happened today' && !state.sections.has(names.facts) && state.sections.has("Today's events");
  if (current !== null && fields?.tangrow_bot_log !== edit.day && !legacy
    && !state.sections.has(names.facts) && !state.sections.has(names.changes)) return null;
  if (edit.review && fields?.tangrow_bot_log_reviewed === true) return current;
  let header = state.header;
  if (!header) header = ['---', 'tangrow_bot_log: ' + edit.day, '---', ''].join(newline);
  else if (fields?.tangrow_bot_log === undefined) header = header.replace(/^---\r?\n/u, start => start + 'tangrow_bot_log: ' + edit.day + newline);
  if (edit.review) {
    if (fields && 'tangrow_bot_log_reviewed' in fields || !/^---\r?\n/u.test(header)) return null;
    header = header.replace(/^---\r?\n/u, start => start + 'tangrow_bot_log_reviewed: true' + newline);
  }
  if (lines.length === 1 && lines[0] === '') lines.length = 0;
  for (const [heading, rows] of [[legacy ? "Today's events" : names.facts, edit.facts], [names.changes, edit.changes]] as const) {
    let section = memorySections(lines)?.get(heading);
    if (!section) {
      addSection(lines, heading, heading === names.facts ? state.sections.get(names.changes)?.start : undefined);
      section = memorySections(lines)?.get(heading);
    }
    if (!section) return null;
    const fresh = rows.filter((line, i) => rows.slice(0, i).filter(previous => previous === line).length
      >= section.rows.filter(r => r.raw === line).length);
    if (edit.review && heading === names.changes && !section.rows.length && !fresh.length) fresh.push('- ' + names.empty);
    append(lines, section, fresh);
  }
  return header + lines.join(newline);
}

export async function memoryProof(host: EngineHost, change: MemoryChange) {
  const { edit } = change;
  if (edit.type !== 'learn') return true;
  const file = memoryFile(edit.proof.path);
  if (!file?.day || !host.memoryAllowed?.(change, false)) return false;
  const additions = edit.rows.filter(row => row.after);
  const before = additions[0]?.before;
  const after = additions[0]?.after;
  const item = after && attribution(after);
  if (!item || additions.length !== 1) return false;
  const zh = memoryFile(change.target)!.zh;
  const originals = edit.rows.flatMap(row => row.before ? [{ raw: row.before }] : []);
  const history = originals.length && host.memoryParts ? await host.memoryParts(change.target, edit.heading, originals) : undefined;
  if (history && originals.some(({ raw }) => {
    const parts = history.get(raw);
    return !parts?.length || parts.join(zh ? '，' : ', ') !== attribution(raw)?.text
      || parts.some(part => !decisionSpans(part));
  })) return false;
  const read = host.readForWrite ? await host.readForWrite(edit.proof.path) : { content: await host.read(edit.proof.path), fromEditor: false };
  if (read.fromEditor || !read.content) return false;
  const state = parsed(host, read.content);
  if (!state || state.fields?.tangrow_bot_log_reviewed === true
    || state.fields?.tangrow_bot_log !== undefined && state.fields.tangrow_bot_log !== file.day) return false;
  const names = memoryNames(file.zh);
  const changes = state.sections.get(names.changes)?.rows ?? [];
  if (changes.filter(row => /^(?:新记|顶掉|合并|Added|Replaced|Merged) · /u.test(eventText(row.raw) ?? '')).length >= 5) return false;
  const facts = (state.sections.get(names.facts) ?? (!file.zh ? state.sections.get("Today's events") : undefined))?.rows;
  if (!facts?.some(row => row.raw === edit.proof.line)) return false;
  const evidence = eventText(edit.proof.line);
  if (!evidence || after !== learnedText(item.text, file.day, zh, item.count)) return false;
  if (edit.merged !== undefined) {
    if (item.count || !Array.isArray(edit.merged) || !edit.merged.length || new Set(edit.merged).size !== edit.merged.length) return false;
    const parts = edit.merged.map(line => {
      const source = attribution(line);
      return source && !source.count && edit.rows.some(row => row.before === line) ? source.text : null;
    });
    const prefix = [...parts, ''].join(zh ? '，' : ', ');
    return parts.every(Boolean) && item.text.startsWith(prefix) && item.text.length > prefix.length
      && decisionFact(edit.heading, item.text.slice(prefix.length), file.zh) === evidence;
  }
  if (!item.count) {
    const prefix = decisionFact(edit.heading, '', file.zh);
    if (!evidence.startsWith(prefix)) return false;
    const next = evidence.slice(prefix.length);
    const consolidation = edit.rows.length > 1 && edit.rows.every(row => {
      if (!row.before) return false;
      const source = attribution(row.before);
      return source && !source.count && (history?.get(row.before) ?? [source.text]).every(part => decisionSpans(part)?.length === 0);
    });
    if (!before || consolidation) return next === item.text;
    const previous = attribution(before);
    if (!previous || previous.count) return false;
    return revisedDecision(history?.get(before) ?? [previous.text], { after: item.text }, zh)?.next === next;
  }
  const action = observedActions(file.zh).findIndex(([event]) => event === evidence);
  return action >= 0 && edit.heading === memoryNames(zh).about && item.count >= 2 && item.text === observedActions(zh)[action]![1]
    && facts.filter(row => eventText(row.raw) === evidence).length === item.count;
}

export function sectionRevision(host: EngineHost, change: MemoryChange, content: string) {
  const { edit } = change;
  if (edit.type !== 'manual' && edit.type !== 'learn') return;
  const state = parsed(host, content);
  const section = state?.sections.get(edit.heading);
  if (!state || !section) return;
  const text = state.lines.slice(section.start, section.end).join(state.newline);
  return revisionOfParts(null, text, text);
}

function updateRows(lines: string[], section: MemorySection, rows: MemoryRow[], undo: boolean) {
  const start = section.start + 1;
  const original = lines.slice(start, section.end);
  const edits = rows.map(({ at, before, after }) => {
    const from = undo ? after : before;
    const to = undo ? before : after;
    const index = from === null ? at : original.indexOf(from);
    if (index < 0 || from !== null && original.lastIndexOf(from) !== index
      || !undo && to === null && at !== index
      || to !== null && original.includes(to)) return null;
    return { index, from, to };
  });
  if (edits.some(item => !item)) return false;
  const fixed = edits.filter(item => item !== null);
  const replace = fixed.filter(item => item.from !== null).sort((a, b) => b.index - a.index);
  if (new Set(replace.map(item => item.index)).size !== replace.length) return false;
  for (const { index, to } of replace) original.splice(index, 1, ...to === null ? [] : [to]);
  for (const { index, to } of fixed.filter(item => item.from === null).sort((a, b) => a.index - b.index)) {
    if (index > original.length || to === null) return false;
    original.splice(index, 0, to);
  }
  if (fixed.some(item => item.to && original.indexOf(item.to) !== original.lastIndexOf(item.to))) return false;
  lines.splice(start, section.end - start, ...original);
  return true;
}

export function memoryResult(host: EngineHost, change: MemoryChange, current: string | null, undo = false) {
  const { edit, target } = change;
  if (!validMemoryEdit(target, edit) || !host.memoryAllowed?.(change, undo)) return null;
  const names = memoryNames(memoryFile(target)!.zh);
  if (edit.type === 'log') return undo ? null : updateLog(host, edit, names, current);
  if (current === null && (undo || edit.type === 'manual' || edit.type === 'rename')) return null;
  const state = parsed(host, current ?? '');
  if (!state) return null;
  if (current !== null && !state.sections.has(names.rules) && !state.sections.has(names.about)
    && ![...state.sections.keys()].some(heading => heading.startsWith(names.project) && projectName(heading))) return null;
  const { header, lines, newline } = state;
  if (edit.type === 'rename') {
    const from = undo ? edit.to : edit.from;
    const to = undo ? edit.from : edit.to;
    const section = state.sections.get(from);
    if (!section || state.sections.has(to) || lines[section.start] !== '## ' + from) return null;
    lines[section.start] = '## ' + to;
  } else {
    const heading = edit.type === 'rules' ? names.rules : edit.heading;
    if (!state.sections.has(heading) && !undo && edit.type !== 'manual') {
      if (lines.length === 1 && lines[0] === '') lines.length = 0;
      if (!lines.length) lines.push('## ' + names.rules, '', '## ' + names.about, '');
      if (!memorySections(lines)?.has(heading)) {
        const first = [...state.sections.values()].find(s => heading === names.rules || heading === names.about && projectName(s.heading));
        addSection(lines, heading, first?.start);
      }
    }
    const section = memorySections(lines)?.get(heading);
    if (!section) return null;
    if (edit.type === 'rules' && !undo) {
      const previous = section.rows.map(r => r.raw);
      const all = [...previous, ...edit.lines];
      if (memorySize(all) > 2000 || edit.lines.some(line => all.indexOf(line) !== all.lastIndexOf(line))) return null;
      append(lines, section, edit.lines);
    } else {
      const rows = edit.type === 'manual' ? [edit.row] : edit.type === 'learn' ? edit.rows
        : edit.lines.map(after => ({ at: 0, before: null, after }));
      if (!updateRows(lines, section, rows, undo)) return null;
      const result = memorySections(lines)?.get(heading);
      if (!result || !undo && edit.type === 'learn' && memorySize(result.rows.map(r => r.raw)) > 1000) return null;
    }
  }
  return header + lines.join(newline);
}
