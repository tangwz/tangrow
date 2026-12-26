import { destinationAt } from '../markdown-links';

interface Reference {
  start: number;
  end: number;
  target: string | null;
}

function key(path: string) {
  return path.replace(/\.md$/iu, '').normalize().toLowerCase();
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

  references(from: string, body: string) {
    const refs: Reference[] = [];
    const definitions = new Map<string, string | null>();
    for (const match of body.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*/gmu)) {
      const range = destinationAt(body, match.index + match[0].length);
      if (!range) continue;
      const target = this.target(from, body.slice(range.start, range.end), false);
      if (target === undefined) continue;
      definitions.set(match[1]!.toLowerCase(), target);
      const newline = body.indexOf('\n', range.after);
      refs.push({ start: match.index, end: newline < 0 ? body.length : newline, target });
    }
    const openings: number[] = [];
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '\n') { openings.length = 0; continue; }
      if (body[i] === '\\' && (body[i + 1] === '\\' || body[i + 1] === ']' && body[i + 2] !== ']'
        || body[i + 1] === '[' && body[i + 2] !== '[')) { i++; continue; }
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
        const range = destinationAt(body, end + 1);
        if (!range) continue;
        target = this.target(from, body.slice(range.start, range.end), false);
        const close = body.indexOf(')', range.after);
        end = close < 0 ? range.after : close + 1;
      } else if (definitions.size) {
        const label = /^\[([^\[\]\n]*)\]/u.exec(body.slice(end));
        target = definitions.get((label?.[1] || body.slice(start + 1, i)).toLowerCase());
        if (label) end += label[0].length;
      }
      if (body[start - 1] === '!') start--;
      if (target !== undefined) refs.push({ start, end, target });
    }
    return refs.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  async filter(path: string, body: string, allowed: (target: string) => Promise<boolean>) {
    const links = new Set<string>();
    const refs = this.references(path, body);
    if (!refs.length) return { body, links };
    let cursor = 0;
    let text = '';
    for (const { start, end, target } of refs) {
      if (start < cursor) continue;
      if (target && (links.has(target) || await allowed(target))) { links.add(target); continue; }
      text += body.slice(cursor, start) + '[…]' + '\n'.repeat(body.slice(start, end).split('\n').length - 1);
      cursor = end;
    }
    return { body: text + body.slice(cursor), links };
  }
}
