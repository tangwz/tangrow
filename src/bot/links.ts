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
    for (const match of body.matchAll(/!?\[\[([^\]\n]+)\]\]|!?\[((?:\\.|[^\]\\\n])*)\](\(|\[([^\]\n]*)\])?/gu)) {
      const start = match.index;
      let end = start + match[0].length;
      let target;
      if (match[1]) {
        target = this.target(from, match[1].split(/\\?\|/u, 1)[0]!, true);
      } else if (match[3] === '(') {
        const range = destinationAt(body, end);
        if (!range) continue;
        target = this.target(from, body.slice(range.start, range.end), false);
        const close = body.indexOf(')', range.after);
        end = close < 0 ? range.after : close + 1;
      } else {
        target = definitions.get((match[4] || match[2] || '').toLowerCase());
      }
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
