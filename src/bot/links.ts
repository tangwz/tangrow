import { codeSpanEnd, destinationAt, inlineDestinationAt } from '../markdown-links';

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
  private byName = new Map<string, string | null>();

  constructor(paths: readonly { path: string }[]) {
    for (const { path } of paths) {
      const name = key(path.slice(path.lastIndexOf('/') + 1));
      this.direct.set(key(path), this.direct.has(key(path)) ? null : path);
      this.byName.set(name, this.byName.has(name) ? null : path);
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
    if (!path.includes('/')) return this.byName.get(key(path)) ?? null;
    return null;
  }

  references(from: string, body: string, visible = (_start: number, _end: number) => true) {
    const refs: Reference[] = [];
    const definitions = new Map<string, string | null | undefined>();
    const blocks = /^([ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*)\[((?:\\.|[^\[\]\\\r\n])+)\]:[ \t]*/gmu;
    for (const match of body.matchAll(blocks)) {
      const range = destinationAt(body, match.index + match[0].length);
      if (!range) continue;
      const target = this.target(from, body.slice(range.start, range.end), false);
      const id = referenceId(match[2]!);
      const newline = body.indexOf('\n', range.after);
      const start = match.index + match[1]!.length;
      const end = newline < 0 ? body.length : newline;
      if (!definitions.has(id)) definitions.set(id, visible(start, end) ? target : null);
      if (target !== undefined) refs.push({ start, end, target });
    }
    let openings: number[] = [];
    let code: { end: number; outer: number[] } | undefined;
    for (let i = 0; i < body.length; i++) {
      if (code && i >= code.end) { openings = code.outer; code = undefined; }
      if (body[i] === '\n' && /^[ \t]*\r?\n/u.test(body.slice(i + 1))) openings.length = 0;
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
      } else if (definitions.size && body[end] !== ':') {
        const label = /^\[((?:\\.|[^\[\]\\])*)\]/u.exec(body.slice(end));
        target = definitions.get(referenceId(label?.[1] || body.slice(start + 1, i)));
        if (label) end += label[0].length;
      }
      if (body[start - 1] === '!') start--;
      if (target !== undefined) refs.push({ start, end, target });
    }
    return refs.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  async filter(path: string, body: string, allowed: (target: string) => Promise<boolean>, rows?: readonly number[]) {
    const links = new Set<string>();
    const included = rows && new Uint8Array(body.length);
    if (included) {
      const selected = new Set(rows);
      let offset = 0;
      for (const [row, line] of body.split('\n').entries()) {
        const next = offset + line.length + 1;
        if (selected.has(row)) included.fill(1, offset, next);
        offset = next;
      }
    }
    const visible = (start: number, end: number) => !included || !included.subarray(start, end).includes(0);
    const refs = this.references(path, body, visible);
    let cursor = 0;
    let text = '';
    for (const { start, end, target } of refs) {
      if (start < cursor) continue;
      if (target && visible(start, end) && (links.has(target) || await allowed(target))) { links.add(target); continue; }
      text += body.slice(cursor, start) + '[…]' + '\n'.repeat(body.slice(start, end).split('\n').length - 1);
      cursor = end;
    }
    text += body.slice(cursor);
    if (!rows) return { body: text, links };
    const lines = text.split(/\r?\n/u);
    return { body: rows.map(row => lines[row]).join('\n'), links };
  }
}
