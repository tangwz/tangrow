import { openTask, taskDate, taskLines } from '../engine/context-rules';
import { locateQuote, MAX_QUOTE_CHARS } from '../engine/chat';
import { looksLikeInstructions } from '../engine/injection';
import { searchTerms } from '../engine/knowledge-query';
import { dayKey } from '../model';
import { AccessChanged, accessibleProject, LookupAccess, projectFiles, specialSource, type SourceText } from './access';
import { oversizedRules, sections } from '../engine/memory-patch';
import { memoryPreview } from './setup';

export type { LookupScope, LookupVault } from './access';
export const READ_CHARS = 6000;
const SEARCH_LIMIT = 10;
const TASK_LIMIT = 40;

export interface ToolCall {
  tool: 'search' | 'read' | 'tasks' | 'project';
  query: string;
  note: string;
  from: number;
  before: string;
}

export interface SentPart {
  path: string;
  how: 'title' | 'full' | 'part' | 'tasks';
  date?: string;
  from?: number;
  to?: number;
  lines?: number[];
}

interface Fragment extends SentPart {
  id: string;
  text: string;
  original?: string;
  length?: number;
}

export interface ToolResult {
  label: string;
  text: string;
  fragments: Fragment[];
  suspicious: boolean;
}

const titleOf = (path: string) => path.slice(path.lastIndexOf('/') + 1, -3);
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const normalized = (text: string) => text.normalize().toLowerCase();

function searchable(source: SourceText) {
  const text = normalized(source.body);
  const tags = normalized(source.tags).split(/[,\s]+/u).map(tag => tag.replace(/^#/, ''));
  for (const match of text.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)) tags.push(match[1]!);
  const { links } = source;
  return { text, tags, links, revision: source.revision };
}

type Searchable = ReturnType<typeof searchable>;

export class SearchCache {
  private items = new Map<string, Searchable>();
  private chars = 0;

  invalidate(path?: string) {
    if (path === undefined) { this.items.clear(); this.chars = 0; return; }
    this.chars -= this.items.get(path)?.text.length ?? 0;
    this.items.delete(path);
  }

  async get(access: LookupAccess, path: string) {
    const file = access.live(path);
    if (!file) { this.invalidate(path); return null; }
    const cached = this.items.get(path);
    if (file.revision !== undefined && cached?.revision === file.revision) return cached;
    this.invalidate(path);
    const source = await access.open(path);
    if (!source) return null;
    const data = searchable(source);
    if (!source.filtered && source.revision !== undefined && !specialSource(path, file.exclusions)) {
      this.items.set(path, data);
      this.chars += data.text.length;
      while (this.chars > 16_000_000 || this.items.size > 20000) this.invalidate(this.items.keys().next().value!);
    }
    return data;
  }
}

function linked(data: Searchable, path: string) {
  return data.links.has(path);
}

function result(label: string, text: string, fragments: Fragment[] = []): ToolResult {
  return { label, text, fragments, suspicious: looksLikeInstructions(label + '\n' + text)
    || fragments.some(part => looksLikeInstructions(part.path + '\n' + part.text)) };
}

function windowOf(body: string, offset: number) {
  let start = Number.isSafeInteger(offset) ? Math.max(0, Math.min(offset, body.length)) : 0;
  if (/[\uDC00-\uDFFF]/.test(body.charAt(start))) start--;
  let end = Math.min(start + READ_CHARS, body.length);
  if (/[\uDC00-\uDFFF]/.test(body.charAt(end))) end--;
  return { start, end };
}

export class ReadTools {
  private readonly ids = new Map<string, string>();
  private readonly issued = new Map<string, string>();
  private readonly segments = new Map<string, Fragment[]>();
  private readonly seen = new Set<string>();

  constructor(readonly access: LookupAccess, private cache: SearchCache) {}

  private fragment(path: string, how: SentPart['how'], text = ''): Fragment {
    const id = this.ids.get(path) ?? 'N' + (this.ids.size + 1);
    this.ids.set(path, id);
    const special = specialSource(path, this.access.index.exclusions);
    return { id, path, how, text, ...(special?.kind === 'log' ? { date: special.date } : {}) };
  }

  record(results: ToolResult[]) {
    const sent: SentPart[] = [];
    for (const { fragments } of results) {
      for (const fragment of fragments) {
        const { id, text, original, length, ...part } = fragment;
        this.issued.set(id, part.path);
        const segments = this.segments.get(part.path) ?? [];
        segments.push(fragment);
        this.segments.set(part.path, segments);
        sent.push(part);
      }
    }
    return sent;
  }

  summary(): SentPart[] {
    return [...this.segments].map(([path, segments]) => {
      const date = segments[0]?.date;
      const base = { path, ...(date ? { date } : {}) };
      const ranges = segments.filter(s => s.from !== undefined).sort((a, b) => a.from! - b.from!);
      const length = ranges[0]?.length;
      let end = 0;
      for (const range of ranges) if (range.from! <= end) end = Math.max(end, range.to!);
      if (segments.some(s => s.how === 'full') || length !== undefined && length === end) return { ...base, how: 'full' };
      if (segments.some(s => s.how === 'part')) return { ...base, how: 'part' };
      const lines = [...new Set(segments.flatMap(s => s.lines ?? []))];
      return lines.length ? { ...base, how: 'tasks', lines } : { ...base, how: 'title' };
    });
  }

  citationExcerpts() {
    return [...this.segments.values()].flatMap(parts => parts
      .filter(part => part.how === 'full' || part.how === 'part')
      .map(part => result(part.id, part.text, [part])));
  }

  evidence(id: string, quote: string) {
    const path = this.issued.get(id.trim().toUpperCase());
    if (!path) return;
    for (const part of this.segments.get(path)!) {
      if (!part.text || !locateQuote(part.text, quote)) continue;
      if (part.original !== undefined && !locateQuote(part.original, quote)) continue;
      return part.how === 'tasks' ? { path, quote, line: part.lines![0]! } : { path, quote };
    }
  }

  completeCitation(path: string, quote: string) {
    if (!quote.trim()) return false;
    return this.segments.get(path)?.some(part => {
      if (part.how !== 'full' && part.how !== 'part') return false;
      for (let at = part.text.indexOf(quote); at >= 0; at = part.text.indexOf(quote, at + 1)) {
        const before = part.text.slice(0, at);
        const after = part.text.slice(at + quote.length);
        const start = (!part.from && !before.trim()) || /(?:\n|[。！？]|[.!?]\s)\s*$/u.test(before);
        const end = /[。！？]$/u.test(quote) || (/[.!?]$/u.test(quote) && /^\s/u.test(after))
          || /^[ \t]*(?:\n|[。！？]|[.!?](?:\s|$))/u.test(after)
          || (!after.trim() && (part.how === 'full' || part.to === part.length));
        if (start && end) return true;
      }
      return false;
    }) ?? false;
  }

  selectedExcerpt(text: string) {
    const selected = this.access.scope.selected;
    if (selected?.length !== 1) return;
    const path = selected[0]!;
    const part = this.segments.get(path)?.find(fragment => fragment.how === 'full');
    const title = titleOf(path);
    if (!part) return;
    const header = part.id + ' | ' + title + '\n';
    if (!text.startsWith(header)) return;
    const match = locateQuote(part.text, text.slice(header.length));
    if (!match || part.text.slice(0, match.start).trim()) return;
    const rest = part.text.slice(match.end);
    if (rest.trim() && !/^[^\S\n]*\n[^\S\n]*\n/u.test(rest)) return;
    const quote = part.text.slice(match.start, match.end);
    if (Array.from(quote).length > MAX_QUOTE_CHARS) return;
    const source = this.evidence(part.id, quote);
    if (source) return { title, source };
  }

  async initial(confirmed?: readonly string[], onLongRules?: () => void) {
    const { scope, anchor, entries, index } = this.access;
    const results: ToolResult[] = [];
    if (scope.selected) {
      if (!scope.selected.length) throw new AccessChanged();
      for (const path of new Set(scope.selected)) {
        const source = await this.access.require(path);
        if (confirmed && confirmed[results.length] !== source.body) throw new AccessChanged();
        results.push(this.excerpt(source, 0));
      }
      return results;
    }
    if (anchor?.notePath) await this.access.require(anchor.notePath);
    if (scope.channel === 'main' && scope.memory) {
      const path = [...entries.keys()].find(path => specialSource(path, index.exclusions)?.kind === 'memory');
      const source = path && await this.access.open(path);
      if (source) {
        const relevant = this.access.memoryProject ?? anchor;
        const text = memoryPreview(source.body, new Set(relevant ? [relevant.name] : []), !scope.historyFolder).join('\n');
        if (text) {
          this.access.track(source);
          const part = this.fragment(source.path, 'part', text);
          part.original = source.original;
          if (onLongRules && oversizedRules(sections(source.body))) onLongRules();
          results.push(result('memory', part.id + ' | ' + titleOf(source.path) + '\n' + text, [part]));
        }
      }
    }
    return results;
  }

  async run(call: ToolCall) {
    this.access.check();
    const path = this.issued.get(call.note.trim().toUpperCase());
    if (this.access.scope.historyFolder) {
      // Memory was already sent in the main-thread preview. Never expand it via a tool.
      if (call.tool === 'tasks' || call.tool === 'project' || path && specialSource(path, this.access.index.exclusions)?.kind !== 'log')
        return result(call.tool, 'Only permitted Bot log entries can be looked up.');
    }
    if (call.tool === 'read') {
      if (!path) return result('read', 'This note cannot be read. Use an id supplied in a previous reply.');
      return this.excerpt(await this.access.require(path), call.from);
    }
    if (call.tool === 'search') {
      if (call.note && !path) return result('search', 'This note cannot be read.');
      return this.search(call.query, path);
    }
    return this.list(call);
  }

  private excerpt(source: SourceText, offset: number) {
    const { path, body } = source;
    const { start, end } = windowOf(body, offset);
    const key = JSON.stringify([path, start]);
    if (this.seen.has(key)) return result('read', 'Already given above.');
    this.seen.add(key);
    const text = body.slice(start, end);
    const part = this.fragment(path, text ? 'part' : 'title', text);
    if (source.filtered) part.original = source.original;
    if (text && !source.filtered && !start && end === body.length) part.how = 'full';
    if (text) Object.assign(part, { from: start, to: end, length: source.filtered ? undefined : body.length });
    const more = end < body.length ? '\n(Continues: read with from=' + end + '.)' : '';
    return result('read ' + part.id, part.id + ' | ' + titleOf(path) + '\n' + text + more, [part]);
  }

  private heading(path: string) {
    const part = this.fragment(path, 'title');
    const date = part.date ?? dayKey(this.access.entries.get(path)!.modified);
    return { part, line: [part.id, titleOf(path), folderOf(path), date].join(' | ') };
  }

  private async search(query: string, near?: string) {
    const label = 'search ' + query;
    const tag = query.startsWith('#') ? normalized(query.slice(1)) : '';
    const wanted = [...new Set(searchTerms(query))].slice(0, 32);
    if (!tag && !wanted.length && !near) return result(label, 'No usable keywords.');
    const origin = near ? searchable(await this.access.require(near)) : null;
    const score = (path: string, data: Searchable) => {
      if (near && origin && !linked(origin, path) && !linked(data, near)) return 0;
      if (tag) return data.tags.some(t => t === tag || t.startsWith(tag + '/')) ? 1 : 0;
      if (!wanted.length) return 1;
      const title = normalized(titleOf(path));
      return wanted.reduce((n, term) => n + (title.includes(term) ? 4 : 0)
        + (data.text.includes(term) || data.tags.some(t => t.includes(term)) ? 1 : 0), 0);
    };
    const hits: { path: string; score: number; modified: number; date?: string }[] = [];
    const entries = [...this.access.entries.values()].filter(entry => !this.access.scope.historyFolder
      || specialSource(entry.path, this.access.index.exclusions)?.kind === 'log');
    for (let i = 0; i < entries.length; i += 12) {
      this.access.check();
      await Promise.all(entries.slice(i, i + 12).map(async ({ path, modified }) => {
        if (path === near) return;
        const data = await this.cache.get(this.access, path);
        const value = data && score(path, data);
        const source = specialSource(path, this.access.index.exclusions);
        if (value) hits.push({ path, score: value, modified, date: source?.kind === 'log' ? source.date : undefined });
      }));
      if (i && i % 600 === 0) await new Promise(resolve => setTimeout(resolve, 0));
    }
    hits.sort((a, b) => b.score - a.score || b.modified - a.modified || a.path.localeCompare(b.path));
    const lines: string[] = [];
    const parts: Fragment[] = [];
    const logs = hits.filter(item => item.date).sort((a, b) => b.score - a.score || b.date!.localeCompare(a.date!));
    let nextLog = 0;
    for (const hit of hits) {
      const { path } = hit.date ? logs[nextLog++]! : hit;
      const source = await this.access.open(path);
      if (!source || !score(path, searchable(source))) { this.cache.invalidate(path); continue; }
      this.access.track(source);
      const { part, line } = this.heading(path);
      lines.push(line);
      parts.push(part);
      if (lines.length === SEARCH_LIMIT) break;
    }
    if (lines.length === SEARCH_LIMIT) lines.push('Result limit reached. Narrow the search.');
    return result(label, lines.join('\n') || 'Nothing found.', parts);
  }

  private async list(call: ToolCall) {
    const project = call.tool === 'project';
    const query = normalized(call.query);
    const wanted = project ? [] : searchTerms(query).slice(0, 32);
    const limit = /^\d{4}-\d{2}-\d{2}$/.test(call.before) ? call.before : '';
    const label = call.tool + ' ' + call.query;
    let paths = [...this.access.entries.keys()];
    let members: Set<string> | undefined;
    const external = new Map<string, Map<number, string>>();
    if (project) {
      const matches = this.access.index.projects.filter(p => p.status === 'open' && normalized(p.name) === query);
      const match = matches.length === 1 && accessibleProject(this.access.index, matches[0]!.path);
      if (!match || (match.notePath && !this.access.entries.has(match.notePath))) return result(label, 'No accessible project.');
      if (match.notePath) await this.access.require(match.notePath);
      this.access.watchProject(match);
      members = projectFiles(match);
      for (const task of match.tasks) {
        if (task.done || task.labelPending || members.has(task.path)) continue;
        const original = this.access.index.original(task);
        if (!original) continue;
        const rows = external.get(task.path) ?? new Map<number, string>();
        rows.set(task.line, original);
        external.set(task.path, rows);
      }
      paths = paths.filter(path => members!.has(path) || external.has(path));
    }
    const lines: string[] = [];
    const parts: Fragment[] = [];
    let count = 0;
    for (const path of paths) {
      const source = await this.access.open(path);
      if (!source) continue;
      const rows = external.get(path);
      const original = source.original.split(/\r?\n/u);
      const rowOf = (line: number) => source.rows?.[line - 1] ?? line - 1;
      const tasks = taskLines(source.body).filter(line => {
        if (rows) {
          const row = rowOf(line.line);
          const expected = rows.get(row + source.lineOffset);
          if (!expected || original[row] !== expected) return false;
        }
        const due = taskDate(line.text, 'due');
        return openTask(line) && (!limit || (!!due && due <= limit)) &&
          (!wanted.length || wanted.some(t => normalized(line.text + ' ' + titleOf(path)).includes(t)));
      });
      if (!members?.has(path) && !tasks.length) continue;
      this.access.track(source);
      const { part, line } = this.heading(path);
      lines.push(line);
      if (!tasks.length) parts.push(part);
      for (const task of tasks) {
        if (count >= TASK_LIMIT) break;
        const row = rowOf(task.line);
        const raw = original[row] ?? '';
        const marker = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[.\]/u.exec(raw)?.[0].trim();
        const text = (marker ?? '- [' + task.status + ']') + ' ' + task.text;
        lines.push(text);
        parts.push({ ...this.fragment(path, 'tasks', text), original: raw, lines: [row + 1 + source.lineOffset] });
        count++;
      }
      if (count >= TASK_LIMIT || parts.length >= 80) { lines.push('Result limit reached.'); break; }
    }
    return result(label, lines.join('\n') || 'No matches.', parts);
  }
}
