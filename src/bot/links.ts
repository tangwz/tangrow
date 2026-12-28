import { codeSpanEnd, destinationAt, inlineDestinationAt } from '../markdown-links';
import { labelAt, markdownBlocks, type MarkdownBlocks } from './markdown';

interface Reference {
  start: number;
  end: number;
  target: string | null;
}

function key(path: string) {
  return path.replace(/\.md$/iu, '').normalize().toLowerCase();
}

function referenceId(label: string) {
  return label.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function taskReferenceId(label: string) {
  return referenceId(label.normalize()).toUpperCase().normalize();
}

function resolve(folder: string[], path: string) {
  const parts = folder.slice();
  for (const segment of path.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(segment);
  }
  return key(parts.join('/'));
}

export class VaultLinks {
  private direct = new Map<string, string | null>();
  private bySuffix = new Map<string, string | null>();

  constructor(paths: readonly { path: string }[]) {
    for (const { path } of paths) {
      const full = key(path);
      this.direct.set(full, this.direct.has(full) ? null : path);
      for (let slash = full.indexOf('/'); slash >= 0; slash = full.indexOf('/', slash + 1)) {
        const suffix = full.slice(slash + 1);
        this.bySuffix.set(suffix, this.bySuffix.has(suffix) ? null : path);
      }
    }
  }

  private target(from: string, raw: string, wiki: boolean): string | null | undefined {
    let path = raw.trim().replace(/\\([()[\]# ])/gu, '$1');
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#|$)/iu.test(path)) return;
    try { path = decodeURIComponent(path); } catch { return null; }
    path = path.split('#', 1)[0]!.replace(/\\/gu, '/');
    if (!path || path.startsWith('//') || /^[a-z][a-z\d+.-]*:/iu.test(path)) return null;
    const local = resolve(from.split('/').slice(0, -1), path);
    const root = resolve([], path);
    if (path.startsWith('/')) return root ? this.direct.get(root) ?? null : null;
    if (/^\.\.?\//u.test(path)) return local ? this.direct.get(local) ?? null : null;
    if (wiki && path.includes('/') && root && this.direct.has(root)) return this.direct.get(root);
    if (local && this.direct.has(local)) return this.direct.get(local);
    if (root && this.direct.has(root)) return this.direct.get(root);
    if (!path.includes('/') || (wiki && !path.split('/').some(part => !part || part === '.' || part === '..'))) {
      return this.bySuffix.get(key(path)) ?? null;
    }
    return null;
  }

  references(from: string, body: string, visible = (_start: number, _end: number) => true,
    parsed: MarkdownBlocks = markdownBlocks(body), confirmed?: ReadonlyMap<number, string>, rows?: readonly number[]) {
    const refs: Reference[] = [];
    const definitions = new Map<string, string | null | undefined>();
    const uncertain = new Set<string>();
    const declared = new Set<number>();
    for (const { first, start, end: parsedEnd, path, label, valid } of parsed.definitions) {
      const target = this.target(from, path, false);
      const id = referenceId(label);
      const original = rows ? confirmed?.get(rows[first]!)?.replace(/\r\n/gu, '\n') : confirmed?.get(first);
      const intact = original !== undefined && parsedEnd <= start + original.length && body.startsWith(original, start);
      const end = intact ? start + original.length : parsedEnd;
      if (valid || intact) {
        declared.add(start);
        if (!definitions.has(id)) definitions.set(id, visible(start, end) ? target : null);
        if (target !== undefined) refs.push({ start, end, target });
      } else if (target !== undefined && (target || /[/.]/u.test(path))) {
        uncertain.add(id);
        refs.push({ start, end, target: null });
      }
    }
    for (const id of uncertain) if (!definitions.has(id)) definitions.set(id, null);
    for (const { start, end } of parsed.blocks) {
      this.inline(from, parsed.aligned.slice(start, end), start, definitions, declared, refs);
    }
    return refs;
  }

  taskReferences(from: string, cached: readonly { id: string; link: string }[] = []) {
    const definitions = new Map<string, string | null | undefined>();
    for (const { id, link } of cached) {
      const key = taskReferenceId(id);
      const target = this.target(from, link, false) ?? null;
      definitions.set(key, definitions.has(key) && definitions.get(key) !== target ? null : target);
    }
    return (label: string) => {
      const refs: Reference[] = [];
      this.inline(from, label, 0, definitions, new Set(), refs, true);
      return refs;
    };
  }

  private inline(from: string, body: string, offset: number, definitions: Map<string, string | null | undefined>,
    declared: Set<number>, refs: Reference[], task = false) {
    let openings: number[] = [];
    let code: { end: number; outer: number[] } | undefined;
    for (let i = 0; i < body.length; i++) {
      if (code && i >= code.end) { openings = code.outer; code = undefined; }
      if (body[i] === '\\') { i++; continue; }
      if (task && body[i] === '`') { i = codeSpanEnd(body, i) - 1; continue; }
      if (!code && openings.length && body[i] === '`') {
        code = { end: codeSpanEnd(body, i), outer: openings };
        openings = [];
        continue;
      }
      if (body[i] === '[') { openings.push(i); continue; }
      if (body[i] !== ']' || !openings.length) continue;
      let start = openings.pop()!;
      let target;
      let end = i + 1;
      let consume = task;
      if (openings.at(-1) === start - 1 && body[end] === ']') {
        target = this.target(from, body.slice(start + 1, i).split(/\\?\|/u, 1)[0]!, true);
        if (task) target ??= null;
        if (task) openings.pop();
        start--;
        end++;
      } else if (body[end] === '(') {
        const complete = inlineDestinationAt(body, end + 1);
        const range = complete ?? destinationAt(body, end + 1);
        if (task && !complete) refs.push({ start: offset + start, end: offset + end, target: null });
        if (!range) continue;
        if (!complete) consume = false;
        const path = body.slice(range.start, range.end);
        target = this.target(from, path, false);
        if (task) target ??= null;
        if (task && complete && path.includes('[[')) {
          for (const match of path.matchAll(/\\.|!?\[\[((?:\\.|[^\[\]\\\r\n])+)\]\]/gu)) {
            if (!match[1]) continue;
            const nested = this.target(from, match[1].split(/\\?\|/u, 1)[0]!, true);
            const at = offset + range.start + match.index;
            if (nested !== undefined) refs.push({ start: at, end: at + match[0].length, target: nested });
          }
        }
        end = range.after;
      } else if ((task || definitions.size) && !declared.has(offset + start)) {
        const label = labelAt(body, end);
        const text = label?.label || body.slice(start + 1, i);
        const id = task ? taskReferenceId(text) : referenceId(text);
        target = task && !definitions.has(id) ? null : definitions.get(id);
        if (label) end = label.after;
      }
      if (body[start - 1] === '!') start--;
      if (target !== undefined) refs.push({ start: start + offset, end: end + offset, target });
      if (consume) i = end - 1;
    }
    if (task && openings.length) refs.push({ start: offset + openings[0]!, end: offset + body.length, target: null });
  }

  async filter(path: string, body: string, allowed: (target: string) => Promise<boolean>, rows?: readonly number[],
    parsed = rows && markdownBlocks(body, true)) {
    if (!rows || !parsed) return this.mask(path, body, allowed);
    if (!parsed.plain) return { body: rows.map(row => parsed.lines[row]!.text).join('\n'), links: new Set<string>() };
    const included = new Uint8Array(body.length);
    for (const row of rows) included.fill(1, parsed.lines[row]!.start, parsed.lines[row + 1]?.start ?? body.length);
    const visible = (start: number, end: number) => !included.subarray(start, end).includes(0);
    const confirmed = new Map(parsed.definitions.filter(d => d.valid && visible(d.start, d.end))
      .map(d => [d.first, body.slice(d.start, d.end)]));
    const refs = this.references(path, body, visible, parsed).concat(this.references(path, body, visible, parsed.plain, confirmed));
    const original = await this.mask(path, body, allowed, visible, refs);
    const lines = original.body.split(/\r?\n/u);
    const selected = rows.map(row => lines[row]!);
    const projected = selected.join('\n');
    const gaps = new Uint8Array(projected.length);
    let offset = 0;
    for (let i = 1; i < rows.length; i++) {
      offset += selected[i - 1]!.length;
      if (rows[i] !== rows[i - 1]! + 1) gaps[offset] = 1;
      offset++;
    }
    const contiguous = (start: number, end: number) => !gaps.subarray(start, end).includes(1);
    const joined = this.references(path, projected, contiguous, markdownBlocks(projected), confirmed, rows);
    return this.mask(path, projected, async target => original.links.has(target), contiguous, joined);
  }

  private async mask(path: string, body: string, allowed: (target: string) => Promise<boolean>,
    visible = (_start: number, _end: number) => true, refs = body.includes('[') ? this.references(path, body, visible) : []) {
    const links = new Set<string>();
    refs.sort((a, b) => a.start - b.start || b.end - a.end || Number(!!a.target) - Number(!!b.target));
    let cursor = 0;
    let text = '';
    for (let i = 0; i < refs.length; i++) {
      const { start, target } = refs[i]!;
      let end = refs[i]!.end;
      if (target && visible(start, end) && (links.has(target) || await allowed(target))) { links.add(target); continue; }
      while (i + 1 < refs.length && refs[i + 1]!.start < end) {
        i++;
        end = Math.max(end, refs[i]!.end);
      }
      const breaks = body.slice(start, end).match(/\r?\n(?: {0,3}>[ \t]?)*/gu);
      text += body.slice(cursor, start) + '[…]' + (breaks?.join('') ?? '');
      cursor = end;
    }
    text += body.slice(cursor);
    return { body: text, links };
  }
}
