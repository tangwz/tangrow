// Helpers shared by the E1a organizing tasks (docs/AI-ENGINE.md 8.2, 8.3). Pure: no Obsidian imports.

import type { ContextPlan, Confidence } from '../types';
import { normalizePath } from '../validate';

const UNSAFE_TITLE = /[\\/:*?"<>|#^[\]\r\n\t]/gu;
export const TITLE_LIMIT = 80;

/** A file-name-safe title on one line, or '' when nothing usable is left. */
export function cleanTitle(value: unknown, limit = TITLE_LIMIT): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(UNSAFE_TITLE, ' ').replace(/\s+/gu, ' ').trim().replace(/^\.+/u, '').trim();
  return Array.from(text).slice(0, limit).join('').trim();
}

/** Plain one-line text, capped. */
export function oneLine(value: unknown, limit = 240): string {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('').trim();
}

export function readConfidence(value: unknown): Confidence {
  return value === 'high' || value === 'medium' || value === 'low' ? value : 'low';
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function bare(path: string): string {
  return normalizePath(path).replace(/\.md$/iu, '');
}

/** Vault wikilink to a note by its full path, shown with its title, so it resolves the same from any folder. */
export function noteLink(path: string, title?: string): string {
  const target = bare(path);
  const label = (title ?? target.slice(target.lastIndexOf('/') + 1)).replace(/[|\]\r\n]/gu, ' ').trim();
  return label && label !== target ? `[[${target}|${label}]]` : `[[${target}]]`;
}

/** Plain full-path wikilink without alias, the shape capture receipts use (`[[folder/note]]`). */
export function plainLink(path: string): string {
  return `[[${bare(path)}]]`;
}

/**
 * Finds a context note the model referred to by path (with or without `.md`) or by title. Only sent notes and
 * registered targets count; anything else returns null.
 */
export function contextResolver(plan: Pick<ContextPlan, 'sources' | 'targets'>, titles: ReadonlyMap<string, string> = new Map()): (reference: string) => string | null {
  // Exact paths win; a case-insensitive path or title is used only when it names a single note.
  const exact = new Map<string, string>();
  const byPath = new Map<string, string | null>();
  const byTitle = new Map<string, string | null>();
  for (const entry of [...plan.sources, ...plan.targets]) {
    const path = normalizePath(entry.path);
    exact.set(bare(path), path);
    const lower = bare(path).toLowerCase();
    byPath.set(lower, byPath.has(lower) && byPath.get(lower) !== path ? null : path);
    const names = new Set([bare(path).slice(bare(path).lastIndexOf('/') + 1), titles.get(path) ?? ''].filter(Boolean).map((name) => name.toLowerCase()));
    for (const name of names) byTitle.set(name, byTitle.has(name) && byTitle.get(name) !== path ? null : path);
  }
  return (reference) => {
    const written = bare(reference.trim());
    if (!written) return null;
    const exactPath = exact.get(written);
    if (exactPath) return exactPath;
    const wanted = written.toLowerCase();
    if (byPath.has(wanted)) return byPath.get(wanted) ?? null;
    return byTitle.get(wanted) ?? null;
  };
}

/**
 * Rewrites the links in model-written Markdown so every link points at a context note: known wikilinks are
 * rewritten to full-path links, unknown wikilinks, embeds and relative Markdown links become their plain text,
 * and reference definitions (`[label]: target` at a line start) lose their brackets.
 * Validation would otherwise drop the whole note for one stray link (section 4 "结果校验").
 * Nothing written here may load from elsewhere when the note renders: a model steered by a source note could put
 * private context into an address. Remote image embeds become ordinary links (opened only on a click) and raw
 * HTML tags are escaped so they show as text; external hyperlinks are kept.
 */
export function keepContextLinks(markdown: string, resolve: (reference: string) => string | null): string {
  // Anchors are dropped: the model only saw note text, not stable heading or block ids.
  const wiki = markdown.replace(/(!?)\[\[([^\]|#^]*)(?:[#^][^\]|]*)?(?:\|([^\]]*))?\]\]/gu, (_match, embed: string, target: string, alias: string | undefined) => {
    const path = embed ? null : resolve(target);
    const label = (alias ?? target).trim() || target.trim();
    if (!path) return label;
    // Without an alias the link shows the note's title, not the path (and `.md`) the model may have written.
    return noteLink(path, alias?.trim() || undefined);
  });
  const inline = wiki.replace(/(!?)\[([^\]]*)\]\(\s*(?:<([^<>\r\n]+)>|([^)\s<>]+))(?:\s+"[^"]*")?\s*\)/gu, (match, embed: string, label: string, angled?: string, plain?: string) => {
    const target = (angled ?? plain ?? '').trim();
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target) && embed) {
      // `![x](https://…)` would be fetched as soon as the note renders; `[x](https://…)` waits for a click.
      return label.trim() ? match.slice(1) : `[${target.replace(/[[\]\\]/gu, '\\$&')}]${match.slice(3 + label.length)}`;
    }
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(target)) return match;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep raw */ }
    const path = embed ? null : resolve(decoded.split('#')[0]!);
    if (!path) return label;
    return noteLink(path, label.trim() || undefined);
  });
  // What is left that validation would still read as a link destination (it reads generously): a `](` not
  // followed by an external address, and a line-start reference definition `[label]:` (footnotes `[^1]:` stay).
  return inline
    // Raw HTML (`<img src>`, `<iframe>`, a `style` with `url()`…) could load remote content; `\<` shows it as text.
    // Code is shown as written and never loads anything, so fenced blocks and inline code are left alone.
    .split(/((?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)|(`+)[^`]*?[^`]\3(?!`)|``)/u)
    .map((part, index) => index % 4 === 0 ? part.replace(/(\\*)<(?=[a-z][a-z\d-]*(?:[\s/>]|$))/giu, (match, slashes: string) => slashes.length % 2 ? match : `${slashes}\\<`) : index % 4 === 1 ? part : '')
    .join('')
    .replace(/\]\((?!\s*<?(?:[a-z][a-z\d+.-]*:|\/\/|#))/giu, '] (')
    .replace(/^((?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*)\[(?!\^)((?:\\.|[^[\]\\\n]){1,999})\]:/gmu, '$1$2:');
}

/**
 * `folder/title.md`, numbered `title (2).md`, … past paths that exist or are already taken in this proposal, and past
 * the lowercased note names in `avoid`.
 */
export function uniqueTarget(folder: string, title: string, taken: Set<string>, exists: (path: string) => boolean, avoid: readonly string[] = []): string {
  const base = normalizePath(folder);
  let path = `${base}/${title}.md`;
  const avoided = (candidate: string) => avoid.includes(candidate.slice(base.length + 1, -3).toLowerCase());
  for (let n = 2; taken.has(path.toLowerCase()) || exists(path) || avoided(path); n++) path = `${base}/${title} (${n}).md`;
  taken.add(path.toLowerCase());
  return path;
}
