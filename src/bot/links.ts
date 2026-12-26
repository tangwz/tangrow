import { codeSpanEnd, destinationAt, inlineDestinationAt } from '../markdown-links';
import { labelAt, markdownBlocks } from './markdown';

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

  references(from: string, body: string, visible = (_start: number, _end: number) => true, parsed = markdownBlocks(body)) {
    const refs: Reference[] = [];
    const definitions = new Map<string, string | null | undefined>();
    const uncertain = new Set<string>();
    const declared = new Set<number>();
    for (const { start, end, path, label, valid } of parsed.definitions) {
      const target = this.target(from, path, false);
      const id = referenceId(label);
      if (valid) {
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
    return refs.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  private inline(from: string, body: string, offset: number, definitions: Map<string, string | null | undefined>,
    declared: Set<number>, refs: Reference[]) {
    let openings: number[] = [];
    let code: { end: number; outer: number[] } | undefined;
    for (let i = 0; i < body.length; i++) {
      if (code && i >= code.end) { openings = code.outer; code = undefined; }
      if (body[i] === '\\') { i++; continue; }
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
      if (openings.at(-1) === start - 1 && body[end] === ']') {
        target = this.target(from, body.slice(start + 1, i).split(/\\?\|/u, 1)[0]!, true);
        start--;
        end++;
      } else if (body[end] === '(') {
        const range = inlineDestinationAt(body, end + 1) ?? destinationAt(body, end + 1);
        if (!range) continue;
        target = this.target(from, body.slice(range.start, range.end), false);
        end = range.after;
      } else if (definitions.size && !declared.has(offset + start)) {
        const label = labelAt(body, end);
        target = definitions.get(referenceId(label?.label || body.slice(start + 1, i)));
        if (label) end = label.after;
      }
      if (body[start - 1] === '!') start--;
      if (target !== undefined) refs.push({ start: start + offset, end: end + offset, target });
    }
  }

  async filter(path: string, body: string, allowed: (target: string) => Promise<boolean>, rows?: readonly number[]) {
    if (!rows) return this.mask(path, body, allowed);
    if (!body.includes('[')) {
      const lines = body.split(/\r?\n/u);
      return { body: rows.map(row => lines[row]).join('\n'), links: new Set<string>() };
    }
    const parsed = markdownBlocks(body);
    const included = new Uint8Array(body.length);
    for (const row of rows) included.fill(1, parsed.lines[row]!.start, parsed.lines[row + 1]?.start ?? body.length);
    const original = await this.mask(path, body, allowed, (start, end) => !included.subarray(start, end).includes(0), parsed);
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
    return this.mask(path, projected, async target => original.links.has(target), (start, end) => !gaps.subarray(start, end).includes(1));
  }

  private async mask(path: string, body: string, allowed: (target: string) => Promise<boolean>,
    visible = (_start: number, _end: number) => true, parsed?: ReturnType<typeof markdownBlocks>) {
    const links = new Set<string>();
    const refs = body.includes('[') ? this.references(path, body, visible, parsed) : [];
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
