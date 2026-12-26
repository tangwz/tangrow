/** A heading from `line` to `end` (a Setext heading spans its text lines and underline). */
export interface Heading { line: number; end: number; level: number; text: string }
export interface Fence { character: string; length: number }
type CommentKind = '<!--' | '%%';

const QUOTE = /^(?:[ \t]*> ?)*/u;
const LIST_MARKER = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/u;
const DIVIDER = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/u;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| |$)/u;

export function openingFence(line: string): Fence | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)/u.exec(line);
  if (!match || (match[1]![0] === '`' && match[2]!.includes('`'))) return null;
  return { character: match[1]![0]!, length: match[1]!.length };
}

export function closesFence(line: string, fence: Fence): boolean {
  const run = /^ {0,3}(`+|~+)\s*$/u.exec(line)?.[1];
  return run !== undefined && run[0] === fence.character && run.length >= fence.length;
}

function expandIndent(line: string): string {
  const prefix = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/u.exec(line)![0];
  if (!prefix.includes('\t')) return line;
  let expanded = '';
  for (const character of prefix) expanded += character === '\t' ? ' '.repeat(4 - expanded.length % 4) : character;
  return expanded + line.slice(prefix.length);
}

function indentOf(line: string): number {
  return /^ */u.exec(line)![0].length;
}

class ListItems {
  private readonly indents: number[] = [];

  enclosing(indent: number): number {
    while (this.indents.length && this.indents.at(-1)! > indent) this.indents.pop();
    return this.indents.at(-1) ?? 0;
  }

  blockAt(line: string): { text: string; item: number } {
    let item = this.enclosing(indentOf(line));
    let text = line.slice(item);
    if (DIVIDER.test(text)) return { text, item };
    for (let marker = LIST_ITEM.exec(text); marker; marker = LIST_ITEM.exec(text)) {
      item += marker[0].length;
      this.indents.push(item);
      text = text.slice(marker[0].length);
    }
    return { text, item };
  }

  clear(): void { this.indents.length = 0; }
}

interface OpenFence extends Fence { item: number; indent: number }

function fenceAfter(line: string, fence: OpenFence): 'open' | 'closed' | 'item-ended' {
  const indent = indentOf(line);
  if (indent <= Math.max(fence.item + 3, fence.indent) && closesFence(line.trimStart(), fence)) return 'closed';
  return line.trim() && indent < fence.item ? 'item-ended' : 'open';
}

export function maskCodeSpans(text: string): string {
  if (!text.includes('`')) return text;
  return text.split(/(\n[ \t]*\r?\n)/u).map(maskParagraph).join('');
}

function maskParagraph(text: string): string {
  const runs = [...text.matchAll(/`+/gu)].map((match) => ({ start: match.index, length: match[0].length }));
  const later = new Map<number, number[]>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const { start, length } = runs[index]!;
    const starts = later.get(length);
    if (starts) starts.push(start); else later.set(length, [start]);
  }
  let result = '';
  let cursor = 0;
  for (const run of runs) {
    if (run.start < cursor) continue;
    let { start, length } = run;
    const slashes = /\\*$/u.exec(text.slice(cursor, start))![0].length;
    if (slashes % 2) { start++; length--; }
    if (!length) continue;
    const starts = later.get(length) ?? [];
    while (starts.length && starts.at(-1)! < start + length) starts.pop();
    const closing = starts.at(-1);
    if (closing === undefined) continue;
    const end = closing + length;
    result += text.slice(cursor, start) + text.slice(start, end).replace(/[^\n]/g, ' ');
    cursor = end;
  }
  return result + text.slice(cursor);
}

function visiblePart(line: string, open: CommentKind | null, gap = ' ', masked = open ? '' : maskCodeSpans(line)): { text: string; open: CommentKind | null; reopened: boolean } {
  let text = '';
  let at = 0;
  let reopened = false;
  for (;;) {
    if (open) {
      const close = open === '<!--' ? '-->' : '%%';
      const end = line.indexOf(close, at);
      if (end < 0) return { text, open, reopened };
      at = end + close.length;
      masked = ' '.repeat(at) + maskCodeSpans(line.slice(at));
      text += gap;
      open = null;
    }
    const html = masked.indexOf('<!--', at);
    const percent = masked.indexOf('%%', at);
    if (html < 0 && percent < 0) return { text: text + line.slice(at), open: null, reopened };
    open = percent < 0 || (html >= 0 && html < percent) ? '<!--' : '%%';
    const start = open === '<!--' ? html : percent;
    text += line.slice(at, start);
    at = start + open.length;
    reopened = true;
  }
}

export function headingTitle(text: string): string {
  return visiblePart(text, null, '').text.trim();
}

export function withoutComments(text: string): string {
  let open: CommentKind | null = null;
  return text.split('\n').map((line) => {
    const visible = visiblePart(line, open);
    open = visible.open;
    return visible.text;
  }).join('\n');
}

function paragraphMasks(lines: readonly string[]): (index: number) => string {
  let from = 0;
  let masked: string[] = [];
  return (index) => {
    if (index < from || index >= from + masked.length) {
      from = index;
      masked = maskedParagraph(lines, index);
    }
    return masked[index - from]!;
  };
}

export interface VisibleLine {
  text: string;
  startsInComment: boolean;
}


function quoteDepth(line: string): number {
  return QUOTE.exec(line)![0].split('>').length - 1;
}

function maskedParagraph(lines: readonly string[], from: number): string[] {
  let end = from + 1;
  const quotes = quoteDepth(lines[from]!);
  const heading = /^#{1,6}[ \t]/u.test(lines[from]!.slice(QUOTE.exec(lines[from]!)![0].length).trimStart());
  while (!heading && end < lines.length) {
    const block = lines[end]!.slice(QUOTE.exec(lines[end]!)![0].length).trimStart();
    if (!block || quoteDepth(lines[end]!) > quotes || LIST_MARKER.test(block) || /^#{1,6}[ \t]/u.test(block) || /^(?:<!--|%%|(?:=+|-+)[ \t]*$)/u.test(block) || openingFence(block)) break;
    end++;
  }
  return maskCodeSpans(lines.slice(from, end).join('\n')).split('\n');
}

export function visibleLines(body: string): VisibleLine[] {
  let fence: (OpenFence & { quotes: number }) | null = null;
  const items = new ListItems();
  let itemQuotes = 0;
  let comment: CommentKind | null = null;
  // Indented code (4+ columns after a blank line, outside a list) holds examples, not tasks; nested list items,
  // indented under an open list, stay tasks.
  let blankBefore = true;
  let indentedCode = false;
  let listOpen = false;
  const lines = body.split(/\r?\n/u);
  const maskedAt = paragraphMasks(lines);
  return lines.map((raw, index) => {
    const hidden = { text: '', startsInComment: false };
    const startsInComment = comment !== null;
    if (!startsInComment) {
      const quotes = quoteDepth(raw);
      const block = expandIndent(raw.slice(QUOTE.exec(raw)![0].length));
      if (fence && quotes < fence.quotes) fence = null;
      if (fence) {
        const state = quotes === fence.quotes ? fenceAfter(block, fence) : 'open';
        if (state !== 'open') fence = null;
        if (state !== 'item-ended') return hidden;
      }
      if (!raw.trim()) { blankBefore = true; return hidden; }
      const indent = (/^[ \t]*/u.exec(raw)![0]).replace(/\t/gu, '    ').length;
      const wasBlank = blankBefore;
      blankBefore = false;
      if (indent >= 4 && (indentedCode || (wasBlank && !listOpen))) { indentedCode = true; return hidden; }
      indentedCode = false;
      if (LIST_MARKER.test(block.trimStart())) listOpen = true;
      else if (indent === 0) listOpen = false;
      if (block.trim()) {
        if (quotes !== itemQuotes) items.clear();
        itemQuotes = quotes;
        const { text, item } = items.blockAt(block);
        const opened = openingFence(text.trimStart());
        if (opened) { fence = { ...opened, quotes, item, indent: block.length - text.trimStart().length }; return hidden; }
      }
    }
    const visible = visiblePart(raw, comment, ' ', comment ? '' : maskedAt(index));
    comment = visible.open;
    return { text: visible.text, startsInComment };
  });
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
export function scanBlocks(source: readonly string[]): { headings: Heading[]; openFrom: number | null; htmlClosers: Set<number> } {
  const lines = source.map((line) => expandIndent(line.replace(/\r$/u, '')));
  const maskedAt = paragraphMasks(lines);
  const found: Heading[] = [];
  // Blank lines that end an HTML block: text right before one of them would still be part of the block.
  const htmlClosers = new Set<number>();
  let fence: (OpenFence & { from: number }) | null = null;
  let comment: { kind: CommentKind; from: number } | null = null;
  const commentAfter = (line: string, index: number): typeof comment => {
    const { open, reopened } = visiblePart(line, comment?.kind ?? null, ' ', comment ? '' : maskedAt(index));
    return open && { kind: open, from: comment && !reopened ? comment.from : index };
  };
  // The paragraph a Setext underline (`===` or `---`) would turn into a heading.
  let paragraph: { start: number; text: string[] } | null = null;
  // Inside a list item or block quote: its lines, lazy or indented continuations included, never form a top-level
  // Setext heading. It ends at a line after a blank line that is not indented, or at an ATX heading.
  let container = false;
  const items = new ListItems();
  let quotedFence: (Fence & { quotes: number }) | null = null;
  let afterBlank = false;
  // An HTML block in progress: ends at a blank line or at its specific terminator.
  let html: { end: 'blank' | string; from: number } | null = null;
  lines.forEach((line, index) => {
    // The empty string after a final newline ends the last line; it is not a blank line that closes a block.
    if (index === lines.length - 1 && line === '' && index > 0) return;
    if (comment) { comment = commentAfter(line, index); paragraph = null; return; }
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
    if (fence) {
      const state = fenceAfter(line, fence);
      if (state !== 'open') { fence = null; afterBlank = true; }
      if (state !== 'item-ended') return;
    }
    const { text: block, item } = items.blockAt(line);
    const opened = openingFence(block);
    if (opened) {
      fence = { ...opened, from: index, item, indent: indentOf(line) };
      container = item > 0;
      paragraph = null;
      afterBlank = false;
      return;
    }
    const quotes = quoteDepth(block);
    if (quotedFence && quotes < quotedFence.quotes) quotedFence = null;
    if (quotes) {
      const quoted = block.slice(QUOTE.exec(block)![0].length).trimStart();
      const inFence = quotedFence !== null;
      if (!quotedFence) {
        const start = openingFence(new ListItems().blockAt(expandIndent(quoted)).text.trimStart());
        quotedFence = start && { ...start, quotes };
      } else if (quotes === quotedFence.quotes && closesFence(quoted, quotedFence)) quotedFence = null;
      if (inFence || quotedFence) {
        container = true;
        paragraph = null;
        afterBlank = true;
        return;
      }
    }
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
      comment = commentAfter(line, index);
      return;
    }
    const atx = item > 0 ? null : /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/u.exec(line);
    if (atx) {
      const text = headingTitle(atx[2]!);
      if (text) found.push({ line: index, end: index, level: atx[1]!.length, text });
      paragraph = null;
      container = false;
    } else if (underline && paragraph) {
      const open: { start: number; text: string[] } = paragraph;
      const text = headingTitle(open.text.join(' '));
      if (text) found.push({ line: open.start, end: index, level: underline[1]![0] === '=' ? 1 : 2, text });
      paragraph = null;
      afterBlank = false;
      return;
    } else if (/^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>)/u.test(line)) {
      container = true;
      paragraph = null;
    } else if (container && (!afterBlank || /^[ \t]/u.test(line))) {
      paragraph = null;
    } else if (DIVIDER.test(line) || (!paragraph && /^(?: {4}|\t)/u.test(line))) {
      // Thematic breaks and indented code do not take a Setext underline either.
      paragraph = null;
      container = false;
    } else {
      const open = paragraph as { start: number; text: string[] } | null;
      paragraph = open ? { start: open.start, text: [...open.text, line] } : { start: index, text: [line] };
      container = false;
    }
    afterBlank = false;
    comment = commentAfter(line, index);
    if (comment) paragraph = null;
  });
  // Still open at the end: a comment, a fence, or an HTML block (raw HTML until its closing tag, or until a blank line
  // that has not come yet), so text appended right after it would land inside.
  const openFence = fence as (OpenFence & { from: number }) | null;
  const open = (comment as { from: number } | null) ?? (openFence?.item ? null : openFence) ?? (html as { from: number } | null);
  return { headings: found, openFrom: open ? open.from : null, htmlClosers };
}
