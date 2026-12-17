// Undo of a note this change set created (docs/AI-ENGINE.md section 7, step 5) after notes of the same change set
// were renamed. With "Automatically update internal links" on, Obsidian rewrites each link to a renamed note in the
// link format the user chose, so the created note no longer reads as written although nobody edited it. The record
// keeps only the digest of what was written, so the written text is rebuilt instead: each link to a renamed note is
// turned back into a link to where that note was, in each shape the written link may have had, keeping only the
// ones Obsidian's update would turn into the current link, and a candidate counts only when it matches the written
// digest exactly. Any other difference, a changed alias or link text included, stays an edit.

import { revisionOfParts } from './revision';
import type { EngineHost, LinkFormat } from './types';

/** Most candidate texts tried for one note; past that the note is kept as edited, as before. */
const MAX_CANDIDATES = 256;

const WIKILINK = /!?\[\[[^[\]\r\n]+\]\]/gu;
const MARKDOWN_LINK = /(!?)\[([^[\]\r\n]*)\]\((\s*)(<[^<>\r\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)((?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?)(\s*)\)/gu;
/** A property Obsidian updates holds one link and nothing else (and no embed). */
const PROPERTY_WIKILINK = /^\[\[[^[\]\r\n]+\]\]$/u;
const PROPERTY_MARKDOWN_LINK = new RegExp(`^${MARKDOWN_LINK.source}$`, 'u');
/** Quote markers and list markers at the start of a line, in any nesting: the containers a block sits in. */
const CONTAINERS = /^(?:[ \t]*>|[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t]))*/u;

// Path helpers with the same results as Obsidian's own, which shape the rewritten links.
function basename(path: string): string { return path.slice(path.lastIndexOf('/') + 1); }
function withoutExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || dot === name.length - 1 ? name : name.slice(0, dot);
}
function withoutMd(path: string): string { return path.replace(/\.md$/iu, ''); }
/** Name shown for a link: the file name, without `.md` for a note. */
function shownName(path: string): string { return /\.md$/iu.test(path) ? withoutExtension(basename(path)) : basename(path); }
/** Path shown for a link: without `.md` for a note. */
function shownPath(path: string): string { return /\.md$/iu.test(basename(path)) ? withoutMd(path) : path; }
/** Obsidian's relative link format: `../` up to the first folder the target shares with the linking note. */
function relative(target: string, from: string): string {
  let up = '';
  let folder = from.slice(0, Math.max(0, from.lastIndexOf('/')));
  while (folder !== '' && folder !== '/' && !target.startsWith(`${folder}/`)) {
    up = `../${up}`;
    folder = folder.slice(0, Math.max(0, folder.lastIndexOf('/')));
  }
  return target.startsWith(`${folder}/`) ? up + target.slice(folder.length + 1) : up + target;
}
/** How Obsidian encodes a Markdown link destination it writes. */
function encodeDestination(path: string): string {
  return path.replace(/[\\\x00\x08\x0B\x0C\x0E-\x1F ]/gu, (character) => encodeURIComponent(character));
}
function decode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}
function splitSubpath(link: string): { path: string; subpath: string } {
  const hash = link.indexOf('#');
  return hash < 0 ? { path: link, subpath: '' } : { path: link.slice(0, hash), subpath: link.slice(hash) };
}
function unique<T>(values: readonly T[]): T[] { return [...new Set(values)]; }

type Resolve = (path: string) => string | null;

interface Renames { notePath: string; writtenAt: string; renamedFrom: Readonly<Record<string, string>>; resolve: Resolve; formats: number }

/** A link path may lead to the renamed note now at `current`: to it, or to nothing (no host to ask, say). */
function mayLeadTo(path: string, current: string, { resolve }: Renames): boolean {
  const leads = resolve(path);
  return leads === null || leads === current;
}

/**
 * Obsidian rewrites a link only when it no longer leads where it did. A written spelling that leads to another note
 * never pointed at the renamed one, and one that still leads to it was left alone, unless the note was renamed
 * back (its links may have been rewritten on the way).
 */
function wasRewritten(shape: string, current: string, original: string, { resolve }: Renames): boolean {
  const leads = resolve(shape);
  return leads === null || (leads === current && current === original);
}

/**
 * Renamed notes, where they are now and where they were, that a link path in the note could lead to after Obsidian
 * rewrote it: by full path, by name, or relative, with or without `.md`. A link that leads to another note is the user's.
 */
function renamedTargets(path: string, renames: Renames): Array<{ current: string; original: string }> {
  const { notePath, renamedFrom } = renames;
  return Object.entries(renamedFrom).filter(([current]) => [
    current, withoutMd(current), basename(current), withoutMd(basename(current)), relative(current, notePath), relative(withoutMd(current), notePath)
  ].includes(path) && mayLeadTo(path, current, renames)).map(([current, original]) => ({ current, original }));
}

/**
 * Every link path the written link may have used for a note that was at `original`, likeliest first: without `.md`
 * in a wikilink (Tangrow writes full paths, models mostly bare titles), with it in a Markdown link. The kind names
 * the shape, so every link can be tried in the same one first.
 */
function writtenShapes(original: string, writtenAt: string, markdown: boolean): Array<{ kind: string; shape: string }> {
  const shapes = (extension: string, path: string) => {
    const near = relative(path, writtenAt);
    return [
      { kind: `path${extension}`, shape: path }, { kind: `name${extension}`, shape: basename(path) },
      { kind: `relative${extension}`, shape: near }, ...(near.startsWith('../') ? [] : [{ kind: `here${extension}`, shape: `./${near}` }])
    ];
  };
  const bare = shapes('', withoutMd(original));
  const full = shapes('.md', original);
  return markdown ? [...full, ...bare] : [...bare, ...full];
}

/** Obsidian's new link formats, as bits: one rename writes every link it updates in one of them. */
const ABSOLUTE = 1;
const RELATIVE = 2;
const SHORTEST = 4;
const ANY_FORMAT = ABSOLUTE | RELATIVE | SHORTEST;
const FORMAT_BITS: Readonly<Record<LinkFormat, number>> = { absolute: ABSOLUTE, relative: RELATIVE, shortest: SHORTEST };

interface Option { text: string; kind: string; target: string; formats: number }

/** Written spellings a link may have had. `kept`: it may still read as written (a name kept by a folder move). */
interface Found { options: Option[]; kept: boolean }

/**
 * The link formats in which Obsidian, updating a link to the note now at `target`, writes `path`
 * (fileToLinktext): the full path, the relative path, or, for the shortest, the name when only this note has it and
 * the full path otherwise. A note's `.md` stays in a Markdown link and is left out of a wikilink. None: not
 * Obsidian's spelling.
 */
function formatsOf(path: string, target: string, markdown: boolean, { notePath, resolve, formats }: Renames): number {
  const note = target.endsWith('.md');
  const full = note && !markdown ? withoutMd(target) : target;
  const name = note && !markdown ? withoutMd(basename(target)) : basename(target);
  // Only where a name leads can be asked: a name that leads to this note, or nowhere, counts as its own.
  const leads = resolve(withoutMd(basename(target)));
  const own = leads === null || leads === target;
  return formats & ((path === full ? ABSOLUTE : 0) | (path === relative(full, notePath) ? RELATIVE : 0) | (path === (own ? name : full) ? SHORTEST : 0));
}

/** Obsidian renames an alias that repeated the name of a full-path link (`written`, the text before `|`) along with the link. */
function updatedAlias(alias: string, written: string, newPath: string): string {
  return written.includes('/') && withoutExtension(basename(written)) === alias.trim() ? withoutExtension(basename(newPath)) : alias;
}

/** Obsidian renames link text that repeated the linked note's name, or its path when that has a folder. */
function updatedText(text: string, writtenPath: string, newPath: string): string {
  const shown = text.trim();
  if (shown === shownName(writtenPath)) return shownName(newPath);
  return shown.includes('/') && shown === shownPath(writtenPath) ? shownPath(newPath) : text;
}

function wikilinkOptions(token: string, renames: Renames): Found {
  const embed = token.startsWith('!');
  const inner = token.slice(embed ? 3 : 2, -2);
  const bar = inner.indexOf('|');
  const escaped = bar > 0 && inner[bar - 1] === '\\';
  const link = bar < 0 ? inner : inner.slice(0, escaped ? bar - 1 : bar);
  const alias = bar < 0 ? null : inner.slice(bar + 1);
  const { path, subpath } = splitSubpath(link);
  const found: Found = { options: [], kept: false };
  // Obsidian writes the link with no space around it: any other spelling is the user's.
  if (link !== link.trim()) return found;
  for (const { current, original } of renamedTargets(path, renames)) {
    const formats = formatsOf(path, current, false, renames);
    for (const { kind, shape } of writtenShapes(original, renames.writtenAt, false)) {
      if (shape === path) found.kept = true;
      if (shape === path || !formats || !wasRewritten(shape, current, original, renames)) continue;
      const written = `${shape}${subpath}`;
      // What Obsidian compares the alias with: the text before `|`, the escaping backslash of a table cell included.
      const before = `${written}${escaped ? '\\' : ''}`;
      const aliases = alias === null ? [null]
        : unique([withoutExtension(basename(before)), alias]).filter((name) => updatedAlias(name, before, path) === alias);
      for (const name of aliases) {
        found.options.push({ kind, target: current, formats, text: `${embed ? '!' : ''}[[${written}${name === null ? '' : `${escaped ? '\\|' : '|'}${name}`}]]` });
      }
    }
  }
  return found;
}

function markdownOptions(match: RegExpMatchArray, renames: Renames): Found {
  const [, bang = '', shown = '', before = '', destination = '', title = '', after = ''] = match;
  const angle = destination.startsWith('<');
  const raw = angle ? destination.slice(1, -1) : destination;
  const decoded = decode(raw);
  const { path, subpath } = splitSubpath(decoded);
  const found: Found = { options: [], kept: false };
  // Obsidian encodes only spaces and control characters, and nothing inside angle brackets: any other spelling is the user's.
  if (raw !== (angle ? decoded : encodeDestination(decoded))) return found;
  for (const { current, original } of renamedTargets(path, renames)) {
    const formats = formatsOf(path, current, true, renames);
    for (const { kind, shape } of writtenShapes(original, renames.writtenAt, true)) {
      if (shape === path) found.kept = true;
      if (shape === path || !formats || !wasRewritten(shape, current, original, renames)) continue;
      const written = `${shape}${subpath}`;
      const destinations = angle ? [`<${written}>`] : unique([encodeDestination(written), encodeURI(written)]);
      const texts = unique([shownName(shape), shownPath(shape), shown]).filter((text) => updatedText(text, shape, path) === shown);
      for (const text of texts) for (const target of destinations) found.options.push({ kind, target: current, formats, text: `${bang}[${text}](${before}${target}${title}${after})` });
    }
  }
  return found;
}

/**
 * Spans of `body` where links are not indexed: fenced and indented code blocks, inline code and comments. Lines
 * indented after a blank line count as code even inside a list: taking too much for code only leaves links as they are.
 */
function hiddenRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let fence: { marker: string; start: number; quotes: number; base: number } | null = null;
  let afterBlank = true;
  let indented = false;
  for (const line of body.split(/(?<=\n)/u)) {
    const text = line.replace(/\r?\n$/u, '');
    // Fences count inside quotes and list items too, at any indent: taking too much for code only leaves links alone.
    const containers = CONTAINERS.exec(text)![0];
    const quotes = containers.split('>').length - 1;
    const item = /[-*+]|\d[.)]/u.test(containers);
    const rest = text.slice(containers.length);
    const match = /^(\s*)(`{3,}|~{3,})(.*)$/u.exec(rest);
    if (fence) {
      // Only a fence of the same kind, at least as long, followed by nothing but spaces closes the block, in the same
      // quote, in no new list item, and indented no more than three past where its container starts (a tab as four):
      // anything else leaves it open.
      const indent = [...match?.[1] ?? ''].reduce((width, character) => width + (character === '\t' ? 4 : 1), 0);
      if (match && !item && quotes === fence.quotes && indent <= fence.base + 3
        && match[2]![0] === fence.marker[0] && match[2]!.length >= fence.marker.length && !match[3]!.trim()) {
        ranges.push([fence.start, offset + line.length]);
        fence = null;
      }
    } else if (match && (match[2]![0] !== '`' || !match[3]!.includes('`'))) {
      // Where the container starts, not counting the space after a list marker: closing indents are measured from it.
      fence = { marker: match[2]!, start: offset, quotes, base: containers.length - containers.lastIndexOf('>') - 1 };
      indented = false;
    } else if (text.trim() && /^(?: {4}|\t)/u.test(text) && (afterBlank || indented)
      // In a quote or list item, any line indented that far past its marker counts: taking too much for code only
      // leaves links alone.
      || (containers && /^(?: {4}|\t)/u.test(rest))) {
      ranges.push([offset, offset + line.length]);
      indented = true;
    } else if (text.trim()) indented = false;
    afterBlank = !text.trim();
    offset += line.length;
  }
  if (fence) ranges.push([fence.start, body.length]);
  // Inline code and comments only in the text outside those blocks, so a backtick in a block never pairs with one after it.
  let outside = body;
  for (const [start, end] of ranges) outside = `${outside.slice(0, start)}${body.slice(start, end).replace(/[^\n]/gu, ' ')}${outside.slice(end)}`;
  // Comments read before code as well: whichever way Markdown pairs them, a link in either is left alone. An HTML
  // comment hides the rest of the line it ends on, which an HTML block keeps out of Markdown.
  const comments = [...outside.matchAll(/<!--[\s\S]*?(?:-->[^\n]*|$)|%%[\s\S]*?(?:%%|$)/gu)]
    .map((match): [number, number] => [match.index, match.index + match[0].length]);
  return [...ranges, ...inlineHidden(outside), ...comments];
}

/**
 * Inline code, HTML comments and Obsidian comments in `text`, read left to right as Markdown does: an escaped
 * backtick opens no code, a run of backticks closes only at a run as long, before a blank line. Comments run to
 * their end or the end of the text, escaped or not.
 */
function backticks(text: string, at: number): number {
  let end = at;
  while (text[end] === '`') end++;
  return end - at;
}

function inlineHidden(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let at = 0;
  while (at < text.length) {
    if (text[at] === '\\') { at += text[at + 1] === '\\' || text[at + 1] === '`' ? 2 : 1; continue; }
    const comment = text.startsWith('<!--', at) ? '-->' : text.startsWith('%%', at) ? '%%' : null;
    if (comment) {
      const end = text.indexOf(comment, at + (comment === '%%' ? 2 : 4));
      const stop = end < 0 ? text.length : end + comment.length;
      ranges.push([at, stop]);
      at = stop;
      continue;
    }
    if (text[at] !== '`') { at++; continue; }
    const run = backticks(text, at);
    const paragraph = /\n[ \t]*\n/gu;
    paragraph.lastIndex = at + run;
    const limit = paragraph.exec(text)?.index ?? text.length;
    let close = -1;
    for (let look = at + run; look < limit;) {
      if (text[look] !== '`') { look++; continue; }
      const length = backticks(text, look);
      if (length === run) { close = look; break; }
      look += length;
    }
    if (close < 0) { at += run; continue; }
    ranges.push([at, close + run]);
    at = close + run;
  }
  return ranges;
}

interface Occurrence {
  text: string; options: string[]; kinds: Map<string, string>; rewrites: Map<string, { target: string; formats: number }>;
  start?: number; end?: number; field?: Array<string | number>;
}

function occurrence(text: string, found: Found, place: Pick<Occurrence, 'start' | 'end' | 'field'>): Occurrence {
  const kinds = new Map<string, string>();
  const rewrites = new Map<string, { target: string; formats: number }>();
  for (const option of found.options) {
    if (!kinds.has(option.kind)) kinds.set(option.kind, option.text);
    rewrites.set(option.text, { target: option.target, formats: (rewrites.get(option.text)?.formats ?? 0) | option.formats });
  }
  // A link to a renamed note was rewritten unless it may still read as written; then the link as it is comes first.
  const options = unique([...(found.kept ? [text] : []), ...found.options.map((option) => option.text)]);
  return { text, options, kinds, rewrites, ...place };
}

/**
 * The links read back as rewritten were written in one link format: those to one note always, as one rename
 * rewrote them together; all of them when the renames were made with one format, or with formats not recorded.
 */
function consistent(links: readonly Occurrence[], choice: readonly string[], oneFormat: boolean): boolean {
  let all = ANY_FORMAT;
  const byTarget = new Map<string, number>();
  for (const [index, link] of links.entries()) {
    if (choice[index] === link.text) continue;
    const rewrite = link.rewrites.get(choice[index]!);
    if (!rewrite) return false;
    const formats = (byTarget.get(rewrite.target) ?? ANY_FORMAT) & rewrite.formats;
    all &= rewrite.formats;
    if (!formats || (oneFormat && !all)) return false;
    byTarget.set(rewrite.target, formats);
  }
  return true;
}

/**
 * Which text to put at each changeable link, in the order tried: the same written shape for every link (Tangrow
 * and models write one way throughout); then one choice per distinct link text; then each link on its own, for the
 * same current text written two ways. Combinations closer to the current text come first.
 */
function* choices(links: readonly Occurrence[]): Generator<string[]> {
  for (const kind of unique(links.flatMap((link) => [...link.kinds.keys()]))) yield links.map((link) => link.kinds.get(kind) ?? link.options[0]!);
  const texts = unique(links.map((link) => link.text));
  const groups = texts.map((text) => links.find((link) => link.text === text)!.options);
  for (const choice of combinations(groups.map((options) => options.length))) {
    const pick = new Map(texts.map((text, index) => [text, groups[index]![choice[index]!]!]));
    yield links.map((link) => pick.get(link.text)!);
  }
  if (texts.length === links.length) return;
  for (const choice of combinations(links.map((link) => link.options.length))) yield links.map((link, index) => link.options[choice[index]!]!);
}

/** Option indexes, fewest steps away from the likeliest choice (index 0 everywhere) first. */
function* combinations(sizes: readonly number[]): Generator<number[]> {
  const room = sizes.map((size) => size - 1);
  // Steps the groups from `index` on can still take.
  const left = room.map((_, index) => room.slice(index).reduce((sum, steps) => sum + steps, 0));
  function* spread(index: number, steps: number, prefix: number[]): Generator<number[]> {
    if (index === sizes.length) { yield prefix; return; }
    for (let step = Math.max(0, steps - (left[index + 1] ?? 0)); step <= Math.min(steps, room[index]!); step++) {
      yield* spread(index + 1, steps - step, [...prefix, step]);
    }
  }
  for (let steps = 0; steps <= (left[0] ?? 0); steps++) yield* spread(0, steps, []);
}

function setAt(value: unknown, path: ReadonlyArray<string | number>, next: string): void {
  let parent = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  parent[path[path.length - 1]!] = next;
}

/**
 * True when the note at `notePath`, now reading `content`, differs from what was written (registered revision
 * `after`) only in links Obsidian updated after notes were renamed. `renamedFrom` maps where renamed notes are now
 * to where they were; `formats`, the link formats the vault was set to at those renames (any when not known).
 */
export function onlyRenamedLinksDiffer(
  host: Pick<EngineHost, 'split' | 'resolveLink'>, content: string, notePath: string, renamedFrom: Readonly<Record<string, string>>,
  after: string, formats?: readonly LinkFormat[]
): boolean {
  if (!Object.keys(renamedFrom).length) return false;
  const renames: Renames = {
    notePath, writtenAt: renamedFrom[notePath] ?? notePath, renamedFrom, resolve: (path) => host.resolveLink?.(path, notePath) ?? null,
    formats: formats ? formats.reduce((bits, format) => bits | FORMAT_BITS[format], 0) : ANY_FORMAT
  };
  const oneFormat = !formats || new Set(formats).size <= 1;
  // The same parts the revision is computed from (revision.ts): properties and body, or else the raw text.
  let fields: Record<string, unknown> | null = null;
  let body = content;
  try {
    const parts = host.split(content);
    if (parts.fields) ({ fields, body } = parts);
  } catch { /* the revision covers the raw text */ }

  const found: Occurrence[] = [];
  const hidden = hiddenRanges(body);
  const visible = (index: number): boolean => {
    // A backslash before the opening bracket makes it plain text, which Obsidian leaves alone.
    let escapes = 0;
    while (body[index - 1 - escapes] === '\\') escapes++;
    return escapes % 2 === 0 && !hidden.some(([start, end]) => index >= start && index < end);
  };
  for (const match of body.matchAll(WIKILINK)) {
    if (!visible(match.index)) continue;
    found.push(occurrence(match[0], wikilinkOptions(match[0], renames), { start: match.index, end: match.index + match[0].length }));
  }
  for (const match of body.matchAll(MARKDOWN_LINK)) {
    if (!visible(match.index)) continue;
    found.push(occurrence(match[0], markdownOptions(match, renames), { start: match.index, end: match.index + match[0].length }));
  }
  found.sort((left, right) => left.start! - right.start!);
  const inBody: Occurrence[] = [];
  for (const link of found) if (!inBody.length || link.start! >= inBody[inBody.length - 1]!.end!) inBody.push(link);
  const inFields: Occurrence[] = [];
  const walk = (value: unknown, path: Array<string | number>): void => {
    if (typeof value === 'string') {
      const markdown = PROPERTY_MARKDOWN_LINK.exec(value);
      if (PROPERTY_WIKILINK.test(value)) inFields.push(occurrence(value, wikilinkOptions(value, renames), { field: path }));
      else if (markdown && !markdown[1]) inFields.push(occurrence(value, markdownOptions(markdown, renames), { field: path }));
    } else if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index]));
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
  };
  walk(fields, []);

  const links = [...inBody, ...inFields].filter((link) => link.options.some((option) => option !== link.text));
  if (!links.length) return false;
  let tried = 0;
  for (const choice of choices(links)) {
    if (tried++ === MAX_CANDIDATES) return false;
    if (!consistent(links, choice, oneFormat)) continue;
    const pick = new Map(links.map((link, index) => [link, choice[index]!]));
    let text = '';
    let at = 0;
    for (const link of inBody) {
      text += body.slice(at, link.start) + (pick.get(link) ?? link.text);
      at = link.end!;
    }
    text += body.slice(at);
    let nextFields = fields;
    if (fields && inFields.some((link) => pick.has(link))) {
      nextFields = structuredClone(fields);
      for (const link of inFields) if (pick.has(link)) setAt(nextFields, link.field!, pick.get(link)!);
    }
    if (revisionOfParts(nextFields, text, text) === after) return true;
  }
  return false;
}
