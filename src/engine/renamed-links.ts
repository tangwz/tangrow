// Undo of a note this change set created, or of text it inserted (docs/AI-ENGINE.md section 7, step 5), after notes
// of the same change set were renamed. With "Automatically update internal links" on, Obsidian rewrites each link to a renamed note in the
// link format the user chose, so the created note no longer reads as written although nobody edited it. The record
// keeps only the digest of what was written, so the written text is rebuilt instead: each link Obsidian indexed that
// leads to a renamed note is turned back into a link to where that note was, in each shape the written link may have
// had, keeping only the ones Obsidian's update would turn into the current link, and a candidate counts only when
// it matches the written digest exactly. Any other difference, a changed alias or link text included, stays an edit.
// Text inserted into a note (an appended section, a connection, a task) is read back the same way, against the
// inserted text the record keeps.

import { revisionOfParts } from './revision';
import type { EngineHost, IndexedLinks, LinkFormat } from './types';

/** Most candidate texts tried for one note; past that the note is kept as edited, as before. */
const MAX_CANDIDATES = 256;

/** The link shapes read back, each as the whole text Obsidian indexed. Any other is left as it is. */
const WIKILINK = /^!?\[\[[^[\]\r\n]+\]\]$/u;
const MARKDOWN_LINK = /^(!?)\[([^[\]\r\n]*)\]\((\s*)(<[^<>\r\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)((?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?)(\s*)\)$/u;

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

/**
 * `resolve` is null when the host cannot say where links lead; then any may. `again`: the notes renamed more than
 * once, whose links are read back only without an alias or link text.
 */
interface Renames {
  notePath: string; writtenAt: string; renamedFrom: Readonly<Record<string, string>>; resolve: Resolve | null; formats: number;
  again: ReadonlySet<string>;
}

/** A link path leads to the renamed note now at `current`. */
function mayLeadTo(path: string, current: string, { resolve }: Renames): boolean {
  return !resolve || resolve(path) === current;
}

/**
 * Obsidian rewrites a link only when it no longer leads where it did. A written spelling that leads to another note
 * never pointed at the renamed one, and one that still leads to it was left alone, unless the note was renamed
 * back: then a spelling with a folder stopped leading to it while it was away and may have been rewritten on the
 * way. A bare name did only if the name changed, which the record does not keep, so it counts as left alone.
 */
function wasRewritten(shape: string, current: string, original: string, { resolve }: Renames): boolean {
  if (!resolve) return true;
  const leads = resolve(shape);
  return leads === null || (leads === current && current === original && shape.includes('/'));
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
  // Only where the name it would write leads can be asked: a name that leads to this note counts as its own (any
  // name does when the host cannot say).
  const own = !resolve || resolve(name) === target;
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

/** A wikilink as Obsidian reads it: the link before `|` (a table cell's escaping backslash left out) and the alias. */
function wikiParts(token: string): { embed: boolean; escaped: boolean; link: string; alias: string | null } {
  const embed = token.startsWith('!');
  const inner = token.slice(embed ? 3 : 2, -2);
  const bar = inner.indexOf('|');
  const escaped = bar > 0 && inner[bar - 1] === '\\';
  return { embed, escaped, link: bar < 0 ? inner : inner.slice(0, escaped ? bar - 1 : bar), alias: bar < 0 ? null : inner.slice(bar + 1) };
}

/** A rebuilt link reads back as a link to `path` with `subpath`: a name with `]`, `|`, `#` or `)` would not. */
function readsAs(text: string, path: string, subpath: string, markdown: boolean): boolean {
  if (!markdown) return WIKILINK.test(text) && `${path}${subpath}` === wikiParts(text).link && splitSubpath(wikiParts(text).link).path === path;
  const destination = MARKDOWN_LINK.exec(text)?.[4];
  if (destination === undefined) return false;
  const parts = splitSubpath(decode(destination.startsWith('<') ? destination.slice(1, -1) : destination));
  return parts.path === path && parts.subpath === subpath;
}

function wikilinkOptions(token: string, renames: Renames): Found {
  const { embed, escaped, link, alias } = wikiParts(token);
  const { path, subpath } = splitSubpath(link);
  const found: Found = { options: [], kept: false };
  // Obsidian writes the link with no space around it: any other spelling is the user's.
  if (link !== link.trim()) return found;
  for (const { current, original } of renamedTargets(path, renames)) {
    // Obsidian carries an alias along only while the link has a folder, which may have changed between renames.
    if (alias !== null && renames.again.has(current)) continue;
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
        const text = `${embed ? '!' : ''}[[${written}${name === null ? '' : `${escaped ? '\\|' : '|'}${name}`}]]`;
        if (readsAs(text, shape, subpath, false) && wikiParts(text).alias === name) found.options.push({ kind, target: current, formats, text });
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
    // Obsidian renames the text with the link when it repeated the link as it read just then, which may have changed between renames.
    if (renames.again.has(current)) continue;
    const formats = formatsOf(path, current, true, renames);
    for (const { kind, shape } of writtenShapes(original, renames.writtenAt, true)) {
      if (shape === path) found.kept = true;
      if (shape === path || !formats || !wasRewritten(shape, current, original, renames)) continue;
      const written = `${shape}${subpath}`;
      // As Obsidian writes it, as a whole URI, or each folder and name on its own (`R%26D.md`).
      const components = `${shape.split('/').map((part) => encodeURIComponent(part)).join('/')}${encodeDestination(subpath)}`;
      const destinations = angle ? [`<${written}>`] : unique([encodeDestination(written), encodeURI(written), components]);
      const texts = unique([shownName(shape), shownPath(shape), shown]).filter((text) => updatedText(text, shape, path) === shown);
      for (const text of texts) {
        for (const target of destinations) {
          const link = `${bang}[${text}](${before}${target}${title}${after})`;
          if (readsAs(link, shape, subpath, true) && MARKDOWN_LINK.exec(link)![2] === text) found.options.push({ kind, target: current, formats, text: link });
        }
      }
    }
  }
  return found;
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

/** The links a link's text may have been written as, for the shapes read back. */
function optionsFor(token: string, renames: Renames): Found {
  if (WIKILINK.test(token)) return wikilinkOptions(token, renames);
  const markdown = MARKDOWN_LINK.exec(token);
  return markdown ? markdownOptions(markdown, renames) : { options: [], kept: false };
}

/** Each string value in `fields` by its key path, joined with dots as Obsidian names property links. */
function propertyValues(fields: Record<string, unknown> | null): Map<string, { path: Array<string | number>; value: string }> {
  const values = new Map<string, { path: Array<string | number>; value: string }>();
  const walk = (value: unknown, path: Array<string | number>): void => {
    if (typeof value === 'string') values.set(path.join('.'), { path, value });
    else if (Array.isArray(value)) value.forEach((item, index) => walk(item, [...path, index]));
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, [...path, key]);
  };
  walk(fields, []);
  return values;
}

/**
 * Obsidian's index of a note that read `before`, carried over to the note now reading `after`, until Obsidian indexes
 * it again: links in the text before and after the change keep their place (moved by what the change added or took
 * out), links in the changed text are left out, and so are links in properties whose value changed.
 */
export function carriedIndex(host: Pick<EngineHost, 'split'>, index: IndexedLinks | null, before: string, after: string): IndexedLinks | null {
  if (!index) return null;
  const shorter = Math.min(before.length, after.length);
  let same = 0;
  while (same < shorter && before[same] === after[same]) same++;
  let tail = 0;
  while (tail < shorter - same && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const changedTo = before.length - tail;
  const moved = after.length - before.length;
  let fields: Record<string, unknown> | null = null;
  try { fields = host.split(after).fields; } catch { /* no properties to keep */ }
  const values = propertyValues(fields);
  return {
    body: index.body.filter(({ start, end }) => end <= same || start >= changedTo)
      .map((link) => link.start >= changedTo ? { ...link, start: link.start + moved, end: link.end + moved } : link),
    properties: index.properties.filter(({ key, original }) => values.get(key)?.value === original)
  };
}

type LinkHost = Pick<EngineHost, 'split' | 'resolveLink' | 'indexedLinks'>;

/** A note read back: its parts, and each link Obsidian indexed in it with the texts it may have been written as. */
interface ReadBack { fields: Record<string, unknown> | null; body: string; inBody: Occurrence[]; inFields: Occurrence[]; oneFormat: boolean }

/**
 * The links Obsidian indexed in the note at `notePath`, now reading `content`, each with what it may have been
 * written as before notes were renamed. Null when no note was renamed, the note is not indexed, or its index is of
 * other text.
 */
function readBack(
  host: LinkHost, content: string, notePath: string, renamedFrom: Readonly<Record<string, string>>, formats?: readonly LinkFormat[],
  renamedAgain: readonly string[] = []
): ReadBack | null {
  if (!Object.keys(renamedFrom).length) return null;
  const index: IndexedLinks | null = host.indexedLinks?.(notePath) ?? null;
  if (!index) return null;
  const resolveLink = host.resolveLink?.bind(host);
  const renames: Renames = {
    notePath, writtenAt: renamedFrom[notePath] ?? notePath, renamedFrom,
    resolve: resolveLink ? (path) => resolveLink(path, notePath) : null,
    formats: formats ? formats.reduce((bits, format) => bits | FORMAT_BITS[format], 0) : ANY_FORMAT,
    again: new Set(renamedAgain)
  };
  const oneFormat = !formats || new Set(formats).size <= 1;
  // The same parts the revision is computed from (revision.ts): properties and body, or else the raw text.
  let fields: Record<string, unknown> | null = null;
  let body = content;
  try {
    const parts = host.split(content);
    if (parts.fields) ({ fields, body } = parts);
  } catch { /* the revision covers the raw text */ }
  if (!content.endsWith(body)) return null;
  const offset = content.length - body.length;

  // An index of other text (Obsidian has not caught up with a change yet) says nothing about this one.
  const values = propertyValues(fields);
  if (!index.body.every(({ start, end, original }) => content.slice(start, end) === original)) return null;
  if (!index.properties.every(({ key, original }) => values.get(key)?.value === original)) return null;

  const inBody: Occurrence[] = [];
  for (const { start, end, original } of [...index.body].sort((left, right) => left.start - right.start)) {
    if (start < offset || (inBody.length && start - offset < inBody[inBody.length - 1]!.end!)) continue;
    inBody.push(occurrence(original, optionsFor(original, renames), { start: start - offset, end: end - offset }));
  }
  const inFields = index.properties.map(({ key, original }) => occurrence(original, optionsFor(original, renames), { field: values.get(key)!.path }));
  return { fields, body, inBody, inFields, oneFormat };
}

/**
 * True when the note at `notePath`, now reading `content`, differs from what was written (registered revision
 * `after`) only in links Obsidian updated after notes were renamed. `renamedFrom` maps where renamed notes are now
 * to where they were; `formats`, the link formats the vault was set to at those renames (any when not known);
 * `renamedAgain`, the renamed notes renamed more than once. Only the links Obsidian indexed in the note are read
 * back, and only when its index is of this very text.
 */
export function onlyRenamedLinksDiffer(
  host: LinkHost, content: string, notePath: string, renamedFrom: Readonly<Record<string, string>>, after: string, formats?: readonly LinkFormat[],
  renamedAgain?: readonly string[]
): boolean {
  const read = readBack(host, content, notePath, renamedFrom, formats, renamedAgain);
  if (!read) return false;
  const { fields, body, inBody, inFields, oneFormat } = read;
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

/** Most links matched in one inserted text, counting each spelling tried; past that it is kept as edited. */
const MAX_STEPS = 4096;

/**
 * Text this change set inserted into the note at `notePath`, as it reads now in `content`, when it differs from
 * what was inserted (`inserted`, which holds the change's `marker` once) only in links Obsidian updated after notes
 * were renamed; null otherwise. The links are read back as for onlyRenamedLinksDiffer, under the same rules, but
 * the inserted text is known whole, so it is matched exactly: it ends where the marker is now, and from there back,
 * the text between links must be as inserted and each link one of the spellings it may have been written as, read
 * back into exactly the inserted text at its place.
 */
export function renamedInsertion(
  host: LinkHost, content: string, notePath: string, renamedFrom: Readonly<Record<string, string>>,
  inserted: string, marker: string, formats?: readonly LinkFormat[], renamedAgain?: readonly string[]
): string | null {
  const at = inserted.indexOf(marker);
  if (at < 0 || inserted.indexOf(marker, at + 1) >= 0) return null;
  const read = readBack(host, content, notePath, renamedFrom, formats, renamedAgain);
  if (!read) return null;
  const { body, inBody, oneFormat } = read;
  // The marker, once in the note and in its text, and what followed it when inserted, still there.
  const markerAt = body.indexOf(marker);
  const end = markerAt + inserted.length - at;
  if (markerAt < 0 || content.indexOf(marker) !== content.lastIndexOf(marker) || body.slice(markerAt, end) !== inserted.slice(at)) return null;
  // Text was inserted at the start of a line unless it starts with a line break, and before one (or at the end)
  // unless it ends with one: still so, or the user joined it to their own text (indenting a task to nest it, say).
  const startsLine = !inserted.startsWith('\n');
  if (!inserted.endsWith('\n') && end < body.length && body[end] !== '\n') return null;
  if (inBody.some((link) => link.start! < end && link.end! > markerAt)) return null;
  const head = inserted.slice(0, at);
  const before = inBody.filter((link) => link.end! <= markerAt).reverse();
  const region: Occurrence[] = [];
  const choice: string[] = [];
  let steps = 0;
  let tried = 0;
  // Matches the first `left` characters of the inserted text back from `to`, with the links from `next` on (latest
  // first): where the inserted text starts now, or null.
  const match = (next: number, to: number, left: number): number | null => {
    const link = before[next];
    const gap = body.slice(link ? link.end! : 0, to);
    if (left <= gap.length) {
      // The inserted text starts after this link: the links it holds are all read back.
      const start = to - left;
      if (body.slice(start, to) !== head.slice(0, left) || (startsLine && start > 0 && body[start - 1] !== '\n') || tried++ >= MAX_CANDIDATES) return null;
      return consistent(region, choice, oneFormat) ? start : null;
    }
    if (!link || head.slice(left - gap.length, left) !== gap) return null;
    const rest = left - gap.length;
    region.push(link);
    // A link that may not have been rewritten (or leads to no renamed note) is tried as it reads, then each way it may have been written.
    for (const option of link.options.length ? link.options : [link.text]) {
      if (option.length > rest || head.slice(rest - option.length, rest) !== option || steps++ >= MAX_STEPS) continue;
      choice.push(option);
      const start = match(next + 1, link.start!, rest - option.length);
      choice.pop();
      if (start !== null) { region.pop(); return start; }
    }
    region.pop();
    return null;
  };
  const start = match(0, markerAt, head.length);
  return start === null ? null : body.slice(start, end);
}
