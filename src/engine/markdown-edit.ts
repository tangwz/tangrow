// Pure Markdown edits used by the executor: append under a heading and render marked fragments.

import type { AddConnectionChange } from './types';

export function changeMarker(id: string): string {
  return `<!-- tangrow:change:${id} -->`;
}

/**
 * Adds the change marker. Single-line tasks and connections keep it at the end of their line (reports read task
 * receipts there); block text gets it on a line of its own, so it cannot break a closing fence, table row or other
 * construct on the text's last line. Text ending in an HTML block keeps a blank line before the marker: that block
 * runs until a blank line, and without one the marker and the note's following content would become part of it.
 */
export function markedFragment(text: string, id: string, block = false): string {
  const trimmed = text.replace(/\s+$/u, '');
  if (!block) return `${trimmed} ${changeMarker(id)}`;
  return `${trimmed}${leavesBlockOpen(trimmed) ? '\n\n' : '\n'}${changeMarker(id)}`;
}

const RELATION_LABELS: Record<AddConnectionChange['relation'], { 'zh-CN': string; en: string }> = {
  supports: { 'zh-CN': '支撑', en: 'supports' },
  challenges: { 'zh-CN': '反驳', en: 'challenges' },
  extends: { 'zh-CN': '延伸', en: 'extends' },
  exemplifies: { 'zh-CN': '举例', en: 'exemplifies' },
  contrasts: { 'zh-CN': '对比', en: 'contrasts' },
  related: { 'zh-CN': '相关', en: 'related' }
};

/** Renders a connection line the knowledge index already parses: `- [[target]] — relation：reason`. */
export function connectionLine(change: Pick<AddConnectionChange, 'link' | 'relation' | 'note'>, locale: 'zh-CN' | 'en'): string {
  const label = RELATION_LABELS[change.relation][locale];
  const note = change.note.replace(/\s+/gu, ' ').trim();
  const separator = locale === 'zh-CN' ? '：' : ': ';
  return `- ${change.link} — ${label}${note ? `${separator}${note}` : ''}`;
}

/** A heading from `line` to `end` (a Setext heading spans its text lines and underline). */
interface Heading { line: number; end: number; level: number; text: string }
interface OpenComment { kind: '<!--' | '%%'; from: number }

/** Comment state after `line`: HTML comments and Obsidian `%%` comments hide what they contain, across lines too. */
export function commentAfter(line: string, open: OpenComment | null, index: number): OpenComment | null {
  // Outside a comment, code spans are literal text: `<!--` inside backticks opens nothing.
  const text = open ? line : line.replace(/(`+)(?:(?!\1)[^`]|`(?!`))*?\1/gu, (span) => ' '.repeat(span.length));
  let state = open;
  let at = 0;
  for (;;) {
    if (state) {
      const close = state.kind === '<!--' ? '-->' : '%%';
      const end = text.indexOf(close, at);
      if (end < 0) return state;
      at = end + close.length;
      state = null;
    } else {
      const html = text.indexOf('<!--', at);
      const percent = text.indexOf('%%', at);
      if (html < 0 && percent < 0) return null;
      const kind = percent < 0 || (html >= 0 && html < percent) ? '<!--' : '%%';
      at = (kind === '<!--' ? html : percent) + kind.length;
      state = { kind, from: index };
    }
  }
}

/** HTML blocks that run to the next blank line (CommonMark type 6); Markdown headings inside them are raw HTML. */
const HTML_BLOCK = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/>|$)/iu;
/** HTML blocks that run to their closing tag (CommonMark type 1). */
const RAW_HTML_BLOCK = /^ {0,3}<(pre|script|style|textarea)(?:[ \t>]|$)/iu;
/** Complete standalone HTML tags also run until a blank line when they start outside a paragraph. */
const STANDALONE_HTML_TAG = /^ {0,3}<\/?[a-z][a-z0-9-]*(?:[ \t]+[a-z_:][a-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$/iu;
const SPECIAL_HTML = [
  { start: /^ {0,3}<\?/u, end: '?>' },
  { start: /^ {0,3}<!\[CDATA\[/u, end: ']]>' },
  { start: /^ {0,3}<![A-Z]/u, end: '>' }
] as const;

/**
 * Visible headings (outside code fences, comments and HTML blocks), and the line where a fence, comment or HTML block
 * that never closes begins: anything appended after that line would land in it.
 */
function scan(lines: readonly string[]): { headings: Heading[]; openFrom: number | null; htmlClosers: Set<number> } {
  const found: Heading[] = [];
  // Blank lines that end an HTML block: text right before one of them would still be part of the block.
  const htmlClosers = new Set<number>();
  let fence: { marker: string; from: number } | null = null;
  let comment: OpenComment | null = null;
  // The paragraph a Setext underline (`===` or `---`) would turn into a heading.
  let paragraph: { start: number; text: string[] } | null = null;
  // Inside a list item or block quote: its lines, lazy or indented continuations included, never form a top-level
  // Setext heading. It ends at a line after a blank line that is not indented, or at an ATX heading.
  let container = false;
  let afterBlank = false;
  // An HTML block in progress: ends at a blank line or at its specific terminator.
  let html: { end: 'blank' | string; from: number } | null = null;
  const visible = (text: string): string => text.replace(/<!--.*?-->|%%.*?%%/gu, '').replace(/(?:<!--|%%).*$/u, '').trim();
  lines.forEach((line, index) => {
    // The empty string after a final newline ends the last line; it is not a blank line that closes a block.
    if (index === lines.length - 1 && line === '' && index > 0) return;
    if (comment) { comment = commentAfter(line, comment, index); paragraph = null; return; }
    if (html) {
      const end: string = html.end;
      if (end === 'blank' ? !line.trim() : line.toLowerCase().includes(end)) {
        if (end === 'blank') htmlClosers.add(index);
        html = null;
      }
      paragraph = null;
      afterBlank = !line.trim();
      return;
    }
    if (!fence && !line.trim()) { paragraph = null; afterBlank = true; return; }
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      // Only a fence of the same kind, at least as long, followed by nothing but spaces closes the block.
      if (fenceMatch && fenceMatch[1]![0] === fence.marker[0] && fenceMatch[1]!.length >= fence.marker.length && !fenceMatch[2]!.trim()) fence = null;
      return;
    }
    // A backtick fence's info string cannot contain backticks; such a line is ordinary text.
    if (fenceMatch && (fenceMatch[1]![0] !== '`' || !fenceMatch[2]!.includes('`'))) { fence = { marker: fenceMatch[1]!, from: index }; paragraph = null; return; }
    // Comment lines and HTML blocks interrupt a paragraph, so the text before them is never a Setext heading's.
    const raw = RAW_HTML_BLOCK.exec(line);
    const special = SPECIAL_HTML.find(({ start }) => start.test(line));
    if (raw || special || HTML_BLOCK.test(line) || (paragraph === null && STANDALONE_HTML_TAG.test(line))) {
      const end = raw ? `</${raw[1]!.toLowerCase()}>` : special?.end;
      html = end !== undefined && line.toLowerCase().includes(end) ? null : { end: end ?? 'blank', from: index };
      paragraph = null;
      afterBlank = false;
      return;
    }
    if (/^ {0,3}(?:<!--|%%)/u.test(line)) {
      paragraph = null;
      afterBlank = false;
      comment = commentAfter(line, null, index);
      return;
    }
    const atx = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/u.exec(line);
    if (atx) {
      const text = visible(atx[2]!);
      if (text) found.push({ line: index, end: index, level: atx[1]!.length, text });
      paragraph = null;
      container = false;
    } else if (underline && paragraph) {
      const open: { start: number; text: string[] } = paragraph;
      const text = visible(open.text.join(' '));
      if (text) found.push({ line: open.start, end: index, level: underline[1]![0] === '=' ? 1 : 2, text });
      paragraph = null;
      afterBlank = false;
      return;
    } else if (/^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>)/u.test(line)) {
      container = true;
      paragraph = null;
    } else if (container && (!afterBlank || /^[ \t]/u.test(line))) {
      paragraph = null;
    } else if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/u.test(line) || (!paragraph && /^(?: {4}|\t)/u.test(line))) {
      // Thematic breaks and indented code do not take a Setext underline either.
      paragraph = null;
      container = false;
    } else {
      const open = paragraph as { start: number; text: string[] } | null;
      paragraph = open ? { start: open.start, text: [...open.text, line] } : { start: index, text: [line] };
      container = false;
    }
    afterBlank = false;
    comment = commentAfter(line, null, index);
    if (comment) paragraph = null;
  });
  // Still open at the end: a comment, a fence, or an HTML block (raw HTML until its closing tag, or until a blank line
  // that has not come yet), so text appended right after it would land inside.
  const open = (comment as OpenComment | null) ?? (fence as { from: number } | null) ?? (html as { from: number } | null);
  return { headings: found, openFrom: open ? open.from : null, htmlClosers };
}

/** Text that leaves a code fence, comment or HTML block open would swallow everything written after it in the target note. */
export function leavesBlockOpen(markdown: string): boolean {
  return scan(markdown.split(/\r?\n/u)).openFrom !== null;
}

/** Visible heading titles, parsed the same way as appendToSection. */
export function sectionTitles(body: string): string[] {
  const { headings, openFrom } = scan(body.split('\n'));
  return headings.filter(({ line }) => openFrom === null || line < openFrom).map(({ text }) => text);
}

/** Omit sections and their subheadings while checking the links in the rest of a note. */
export function withoutSections(body: string, excluded: ReadonlySet<string>): string {
  const lines = body.split('\n');
  const { headings } = scan(lines);
  let next = 0;
  let excludedLevel = 0;
  return lines.filter((_line, index) => {
    const heading = headings[next];
    if (heading?.line === index) {
      next++;
      if (heading.level <= excludedLevel) excludedLevel = 0;
      if (!excludedLevel && excluded.has(heading.text.toLowerCase())) excludedLevel = heading.level;
    }
    return excludedLevel === 0;
  }).join('\n');
}

/** The lines before `at` (each with its newline) and the rest, so text inserted between them starts a line. */
function splitAt(lines: readonly string[], at: number): { head: string; tail: string } {
  return { head: lines.slice(0, at).map((line) => `${line}\n`).join(''), tail: lines.slice(at).join('\n') };
}

/**
 * Inserts `fragment` at the end of the section titled `heading` (any of `aliases`, case-insensitive).
 * A missing section is created at the end of the body. Returns the new body and the exact inserted text.
 * When the body ends inside a comment or code block that never closes, the text goes just before it so it stays visible.
 */
export function appendToSection(body: string, heading: string, fragment: string, aliases: readonly string[] = []): { body: string; inserted: string } {
  const names = new Set([heading, ...aliases].map((name) => name.trim().toLowerCase()));
  const lines = body.split('\n');
  const { headings: all, openFrom, htmlClosers } = scan(lines);
  const index = all.findIndex((item) => names.has(item.text.toLowerCase()) && (openFrom === null || item.line < openFrom));
  if (index < 0) {
    if (openFrom !== null) {
      const { head, tail } = splitAt(lines, openFrom);
      const separator = head.trim() === '' || head.endsWith('\n\n') ? '' : '\n';
      const inserted = `${separator}## ${heading}\n\n${fragment}\n\n`;
      return { body: `${head}${inserted}${tail}`, inserted };
    }
    // Keep the original ending so removing `inserted` restores the exact previous text.
    const separator = body.trim() === '' || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
    const inserted = `${separator}## ${heading}\n\n${fragment}\n`;
    return { body: `${body}${inserted}`, inserted };
  }
  const section = all[index]!;
  const next = all.slice(index + 1).find((item) => item.level <= section.level);
  let end = Math.min(next ? next.line : lines.length, openFrom ?? lines.length);
  while (end > section.end + 1 && lines[end - 1]!.trim() === '') end--;
  // An HTML block runs until a blank line: keep the one that ends it, or the fragment would become raw HTML.
  if (htmlClosers.has(end)) end++;
  const before = lines.slice(0, end).join('\n');
  const after = lines.slice(end).join('\n');
  // A Setext heading's text is paragraph text: right before it, keep a blank line so the fragment does not join it.
  // After an HTML block, the same blank line keeps the following content apart from the fragment.
  const separate = end < lines.length && lines[end]!.trim() !== '' && (htmlClosers.has(end - 1) || (next !== undefined && next.end > next.line && end === next.line));
  const inserted = separate ? `\n${fragment}\n` : `\n${fragment}`;
  return { body: `${before}${inserted}${end < lines.length ? `\n${after}` : ''}`, inserted };
}

/** Appends a line at the end of the body (task overview), or just before a comment or code block that never closes. */
export function appendLine(body: string, fragment: string): { body: string; inserted: string } {
  const lines = body.split('\n');
  const { openFrom } = scan(lines);
  if (openFrom !== null) {
    const { head, tail } = splitAt(lines, openFrom);
    const inserted = `${fragment}\n`;
    return { body: `${head}${inserted}${tail}`, inserted };
  }
  const separator = body === '' || body.endsWith('\n') ? '' : '\n';
  const inserted = `${separator}${fragment}\n`;
  return { body: `${body}${inserted}`, inserted };
}

/** Removes exactly one occurrence of text inserted earlier; returns null when it is gone. */
export function removeInserted(content: string, inserted: string): string | null {
  const at = content.indexOf(inserted);
  return at < 0 ? null : `${content.slice(0, at)}${content.slice(at + inserted.length)}`;
}
