// Undo of a note this change set created (docs/AI-ENGINE.md section 7, step 5) after notes of the same change set
// were renamed. With "Automatically update internal links" on, Obsidian rewrites each link to a renamed note in the
// link format the user chose, so the created note no longer reads as written although nobody edited it. The record
// keeps only the digest of what was written, so the written text is rebuilt instead: each link to a renamed note is
// turned back into a link to where that note was, in each shape the written link may have had, and a candidate
// counts only when it matches the written digest exactly. Any other difference, a changed alias included, stays an edit.

/** Most candidate texts tried for one note; past that the note is kept as edited, as before. */
const MAX_CANDIDATES = 256;

const WIKILINK = /!?\[\[[^[\]\r\n]+\]\]/gu;
const MARKDOWN_LINK = /(!?)\[([^[\]\r\n]*)\]\((\s*)(<[^<>\r\n]*>|[^\s()<>]+)((?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?)(\s*)\)/gu;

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
function unique(values: readonly string[]): string[] { return [...new Set(values)]; }

/**
 * Where each renamed note was, for a link path in the note at `notePath` that Obsidian could have written for
 * it after the rename: by full path, by name, or relative, with or without `.md`.
 */
function originalsOf(path: string, notePath: string, renamedFrom: Readonly<Record<string, string>>): string[] {
  const found: string[] = [];
  for (const [current, original] of Object.entries(renamedFrom)) {
    const shapes = [current, withoutMd(current), basename(current), withoutMd(basename(current)), relative(current, notePath), relative(withoutMd(current), notePath)];
    if (shapes.includes(path)) found.push(original);
  }
  return found;
}

/**
 * Every link path the written link may have used for a note that was at `original`, likeliest first: without `.md`
 * in a wikilink (Tangrow writes full paths, models mostly bare titles), with it in a Markdown link.
 */
function writtenShapes(original: string, writtenAt: string, markdown: boolean): string[] {
  const bare = [withoutMd(original), withoutMd(basename(original)), relative(withoutMd(original), writtenAt)];
  const full = [original, basename(original), relative(original, writtenAt)];
  return unique(markdown ? [...full, ...bare] : [...bare, ...full]);
}

function wikilinkCandidates(token: string, notePath: string, writtenAt: string, renamedFrom: Readonly<Record<string, string>>): string[] {
  const embed = token.startsWith('!');
  const inner = token.slice(embed ? 3 : 2, -2);
  const bar = inner.indexOf('|');
  const escaped = bar > 0 && inner[bar - 1] === '\\';
  const link = bar < 0 ? inner : inner.slice(0, escaped ? bar - 1 : bar);
  const alias = bar < 0 ? null : inner.slice(bar + 1);
  const { path, subpath } = splitSubpath(link.trim());
  const candidates: string[] = [];
  for (const original of originalsOf(path, notePath, renamedFrom)) {
    for (const shape of writtenShapes(original, writtenAt, false)) {
      const written = `${shape}${subpath}`;
      // Obsidian renames an alias that repeated the name of a full-path link along with the link.
      const linkText = `${written}${escaped ? '\\' : ''}`;
      const aliases = alias === null ? [null]
        : unique([...(alias === withoutExtension(basename(path)) && linkText.includes('/') ? [withoutExtension(basename(linkText))] : []), alias]);
      for (const name of aliases) {
        candidates.push(`${embed ? '!' : ''}[[${written}${name === null ? '' : `${escaped ? '\\|' : '|'}${name}`}]]`);
      }
    }
  }
  return candidates;
}

function markdownCandidates(match: RegExpMatchArray, notePath: string, writtenAt: string, renamedFrom: Readonly<Record<string, string>>): string[] {
  const [, bang = '', shown = '', before = '', destination = '', title = '', after = ''] = match;
  const angle = destination.startsWith('<');
  const { path, subpath } = splitSubpath(decode(angle ? destination.slice(1, -1) : destination));
  const candidates: string[] = [];
  for (const original of originalsOf(path, notePath, renamedFrom)) {
    for (const shape of writtenShapes(original, writtenAt, true)) {
      const written = `${shape}${subpath}`;
      const destinations = angle ? [`<${written}>`] : unique([encodeDestination(written), encodeURI(written)]);
      // Obsidian renames link text that repeated the linked note's name or path.
      const texts = unique([
        ...(shown === shownName(path) ? [shownName(shape)] : []),
        ...(shown.includes('/') && shown === shownPath(path) && shownPath(shape).includes('/') ? [shownPath(shape)] : []), shown]);
      for (const text of texts) for (const target of destinations) candidates.push(`${bang}[${text}](${before}${target}${title}${after})`);
    }
  }
  return candidates;
}

/**
 * True when `content` differs from what was written only in links Obsidian rewrote after notes were renamed:
 * some text that turns those links back into links to the notes' earlier paths satisfies `written`.
 * `renamedFrom` maps where renamed notes are now to where they were; `notePath` is where this note is now.
 */
export function onlyRenamedLinksDiffer(
  content: string, notePath: string, renamedFrom: Readonly<Record<string, string>>, written: (candidate: string) => boolean
): boolean {
  if (!Object.keys(renamedFrom).length) return false;
  const writtenAt = renamedFrom[notePath] ?? notePath;
  const found: Array<{ start: number; end: number; options: string[] }> = [];
  for (const match of content.matchAll(WIKILINK)) {
    found.push({ start: match.index, end: match.index + match[0].length, options: wikilinkCandidates(match[0], notePath, writtenAt, renamedFrom) });
  }
  for (const match of content.matchAll(MARKDOWN_LINK)) {
    found.push({ start: match.index, end: match.index + match[0].length, options: markdownCandidates(match, notePath, writtenAt, renamedFrom) });
  }
  found.sort((left, right) => left.start - right.start);
  const links: typeof found = [];
  for (const link of found) if (!links.length || link.start >= links[links.length - 1]!.end) links.push(link);
  // One choice per distinct link text: every copy of a rewritten link came from the same written link.
  const choices = new Map<string, string[]>();
  for (const link of links) {
    const text = content.slice(link.start, link.end);
    const options = unique([text, ...link.options]);
    if (options.length > 1) choices.set(text, options);
  }
  const texts = [...choices.keys()];
  const groups = [...choices.values()];
  let tried = 0;
  for (const choice of combinations(groups.map((options) => options.length))) {
    if (tried++ === MAX_CANDIDATES) return false;
    const pick = new Map(texts.map((text, index) => [text, groups[index]![choice[index]!]!]));
    let candidate = '';
    let at = 0;
    for (const link of links) {
      const text = content.slice(link.start, link.end);
      candidate += content.slice(at, link.start) + (pick.get(text) ?? text);
      at = link.end;
    }
    candidate += content.slice(at);
    if (written(candidate)) return true;
  }
  return false;
}

/**
 * Option indexes for each group, fewest steps away from the current text first (index 0 is a link as it is now,
 * and each group lists its likeliest options first), so a cap cuts off only the unlikely combinations.
 */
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
  for (let steps = 1; steps <= (left[0] ?? 0); steps++) yield* spread(0, steps, []);
}
