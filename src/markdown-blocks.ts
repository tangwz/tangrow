/** A heading from `line` to `end` (a Setext heading spans its text lines and underline). */
export interface Heading { line: number; end: number; level: number; text: string }
export interface Fence { character: string; length: number }
type CommentKind = '<!--' | '%%';

const QUOTE_MARKER = /^ {0,3}> ?/u;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+|$)/u;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/u;
const DIVIDER = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/u;
const LIST_ITEM = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?= |$)( *)/u;

export function containsFenceMarker(content: string): boolean {
  return /^[^\S\n]*(?:```|~~~)/mu.test(content);
}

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
  const prefix = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+|>[ \t]*)*/u.exec(line)![0];
  if (!prefix.includes('\t')) return line;
  let expanded = '';
  for (const character of prefix) expanded += character === '\t' ? ' '.repeat(4 - expanded.length % 4) : character;
  return expanded + line.slice(prefix.length);
}

function indentOf(line: string): number {
  return /^ */u.exec(line)![0].length;
}

function indentedCode(line: string, text: string, item: number, blockStart: boolean): boolean {
  return /^ {4}/u.test(text) && (blockStart || item > indentOf(line));
}

function endsParagraph(text: string): boolean {
  return !text.trim() || DIVIDER.test(text) || ATX.test(text) || SETEXT.test(text);
}

function interruptsParagraph(text: string): boolean {
  return endsParagraph(text) || /^ {0,3}(?:<!--|%%)/u.test(text) || !!openingFence(text) || !!htmlEnd(text, false);
}

function listMarker(text: string, interrupting: boolean) {
  const marker = LIST_ITEM.exec(text);
  if (!marker) return null;
  const empty = marker[0].length === text.length;
  if (interrupting && (empty || (marker[1] && Number(marker[1]) !== 1))) return null;
  const padding = marker[2]!.length;
  const markerWidth = marker[0].length - padding;
  const width = markerWidth + (empty || padding > 4 ? 1 : padding);
  return { width, text: empty ? '' : text.slice(width) };
}

class ListItems {
  constructor(
    private readonly indents: number[] = [],
    private lazy: { indent: number; example: boolean } | null = null,
    private emptyItem = false
  ) {}

  copy(): ListItems { return new ListItems(this.indents.slice(), this.lazy, this.emptyItem); }

  private enclosing(indent: number): number {
    while (this.indents.length && this.indents.at(-1)! > indent) this.indents.pop();
    return this.indents.at(-1) ?? 0;
  }

  blockAt(line: string, continuing: boolean, paragraphInQuote: boolean): { text: string; item: number } {
    const blank = /^ *$/u.test(line);
    if (blank && this.emptyItem) this.indents.pop();
    this.emptyItem = false;
    if (blank) return { text: line, item: 0 };
    const indent = indentOf(line);
    const plain = line.slice(indent);
    const outdented = (this.indents.at(-1) ?? 0) > indent;
    if (continuing && outdented) {
      if (!LIST_ITEM.test(plain) && !QUOTE_MARKER.test(plain) && !interruptsParagraph(plain)) {
        this.lazy = { indent, example: false };
        return { text: plain, item: indent };
      }
    }
    const lazy = this.lazy;
    if (!continuing && lazy && indent >= lazy.indent + 4) {
      const parent = this.indents.find(width => width > lazy.indent);
      if (lazy.example || (indent !== parent && LIST_ITEM.test(plain))) {
        this.lazy = { indent: lazy.indent, example: true };
        return { text: line.slice(lazy.indent), item: lazy.indent };
      }
    }
    this.lazy = null;
    let item = this.enclosing(indent);
    let text = line.slice(item);
    if (DIVIDER.test(text)) return { text, item };
    const interrupting = continuing && !outdented && !paragraphInQuote;
    for (let marker = listMarker(text, interrupting); marker; marker = listMarker(text, false)) {
      item += marker.width;
      this.indents.push(item);
      text = marker.text;
      this.emptyItem = text === '';
    }
    return { text, item };
  }
}

interface OpenFence extends Fence { item: number; indent: number }

function blockFence(line: string, text: string, item: number): OpenFence | null {
  const indented = text.startsWith('    ');
  const marker = openingFence(indented ? text.trimStart() : text);
  return marker && { ...marker, item: indented ? item + 4 : item, indent: indentOf(line) };
}

class Containers {
  constructor(private readonly levels = [{ parent: 0, items: new ListItems() }]) {}

  copy(): Containers {
    return new Containers(this.levels.map(({ parent, items }) => ({ parent, items: items.copy() })));
  }

  blockAt(line: string, continuing: boolean) {
    let changed = false;
    let startsItem = false;
    for (let depth = 0; ; depth++) {
      const hadQuote = depth + 1 < this.levels.length;
      const { text, item } = this.levels[depth]!.items.blockAt(line, continuing && !changed, hadQuote);
      const marker = item > indentOf(line);
      startsItem ||= marker;
      const quote = QUOTE_MARKER.exec(text);
      if (!quote) {
        const quoteChanged = changed || hadQuote;
        this.levels.length = depth + 1;
        return { line, text, item, depth, startsItem, nested: depth > 0 || item > 0, quoteChanged };
      }
      if (this.levels[depth + 1]?.parent !== item || marker) {
        this.levels.length = depth + 1;
        this.levels.push({ parent: item, items: new ListItems() });
        changed = true;
      }
      line = text.slice(quote[0].length);
    }
  }

  private insideQuotes(line: string): string | null {
    for (let depth = 1; depth < this.levels.length; depth++) {
      const parent = this.levels[depth]!.parent;
      if (indentOf(line) < parent) return null;
      const quote = QUOTE_MARKER.exec(line.slice(parent));
      if (!quote) return null;
      line = line.slice(parent + quote[0].length);
    }
    return line;
  }

  insideItem(line: string, item: number): string | null {
    const content = this.insideQuotes(line);
    return content !== null && (!content.trim() || indentOf(content) >= item) ? content : null;
  }

  fenceAfter(raw: string, fence: OpenFence): 'open' | 'closed' | 'item-ended' {
    const line = this.insideQuotes(raw);
    if (line === null) return 'item-ended';
    const indent = indentOf(line);
    if (indent <= Math.max(fence.item + 3, fence.indent) && closesFence(line.trimStart(), fence)) return 'closed';
    return line.trim() && indent < fence.item ? 'item-ended' : 'open';
  }
}

function commentEnd(text: string, at: number, open: CommentKind): number {
  const close = open === '<!--' ? '-->' : '%%';
  const end = text.indexOf(close, at);
  return end < 0 ? -1 : end + close.length;
}

function paragraphEnd(lines: readonly string[], from: number, containers: Containers, current?: ContainerBlock): number {
  const first = current ?? containers.blockAt(expandIndent(lines[from]!), false);
  let end = from + 1;
  if (endsParagraph(first.text)) return end;
  while (end < lines.length) {
    const { text, depth, startsItem } = containers.blockAt(expandIndent(lines[end]!), true);
    if (startsItem || depth > first.depth || interruptsParagraph(text)) break;
    end++;
  }
  return end;
}

function blankCode(text: string): string {
  return text.replace(/[^\r\n]/g, ' ');
}

function nextUnescaped(pattern: RegExp, text: string): RegExpExecArray | null {
  for (let token = pattern.exec(text); token; token = pattern.exec(text)) {
    let before = token.index;
    while (before > 0 && text[before - 1] === '\\') before--;
    if ((token.index - before) % 2 === 0) return token;
    pattern.lastIndex = token.index + 1;
  }
  return null;
}

class CodeSpans {
  private readonly runs = new Map<number, { line: number; start: number }[]>();
  private end = 0;
  private previous = -1;
  private closing: { line: number; end: number } | null = null;

  constructor(private readonly lines: readonly string[], private readonly containers?: Containers) {}

  private indexParagraph(from: number, current?: ContainerBlock): void {
    this.end = this.lines.length === from + 1
      ? from + 1
      : paragraphEnd(this.lines, from, this.containers?.copy() ?? new Containers(), current);
    this.runs.clear();
    for (let line = from; line < this.end; line++) {
      for (const run of this.lines[line]!.matchAll(/`+/gu)) {
        const length = run[0].length;
        const entries = this.runs.get(length) ?? [];
        entries.push({ line, start: run.index });
        this.runs.set(length, entries);
      }
    }
    for (const entries of this.runs.values()) entries.reverse();
  }

  private closeAfter(line: number, start: number, length: number) {
    const entries = this.runs.get(length);
    while (entries?.length) {
      const next = entries.at(-1)!;
      if (next.line > line || (next.line === line && next.start >= start + length)) {
        return { line: next.line, end: next.start + length };
      }
      entries.pop();
    }
    return null;
  }

  continues(index: number): boolean {
    return this.closing !== null && index === this.previous + 1;
  }

  mask(index: number, open: CommentKind | null, current?: ContainerBlock): string {
    const text = this.lines[index]!;
    if (index !== this.previous + 1 || open) this.closing = null;
    this.previous = index;
    if (this.closing && index < this.closing.line) return blankCode(text);
    if (!text.includes('`')) return text;
    if (index >= this.end) this.indexParagraph(index, current);
    let cursor = this.closing?.end ?? 0;
    let result = blankCode(text.slice(0, cursor));
    this.closing = null;
    let afterComment = open ? commentEnd(text, 0, open) : 0;
    const tokens = /`+|<!--|%%/gu;
    for (let run = nextUnescaped(tokens, text); run; run = nextUnescaped(tokens, text)) {
      if (afterComment < 0) break;
      if (run.index < cursor || run.index < afterComment) continue;
      const token = run[0];
      if (token === '<!--' || token === '%%') {
        afterComment = commentEnd(text, run.index + token.length, token);
        continue;
      }
      const start = run.index;
      const closing = this.closeAfter(index, start, token.length);
      if (!closing) continue;
      result += text.slice(cursor, start);
      if (closing.line > index) {
        this.closing = closing;
        return result + blankCode(text.slice(start));
      }
      result += blankCode(text.slice(start, closing.end));
      cursor = closing.end;
    }
    return result + text.slice(cursor);
  }
}

function visiblePart(line: string, open: CommentKind | null, gap = ' ', masked = new CodeSpans([line]).mask(0, open)) {
  let text = '';
  let linkText = '';
  let at = 0;
  let openedAt: number | null = null;
  const markers = /<!--|%%/gu;
  for (;;) {
    if (open) {
      at = commentEnd(line, at, open);
      if (at < 0) return { text, linkText: linkText.padEnd(line.length), open, openedAt };
      linkText = linkText.padEnd(at);
      text += gap;
      open = null;
    }
    markers.lastIndex = at;
    const next = nextUnescaped(markers, masked);
    if (!next) return { text: text + line.slice(at), linkText: linkText + masked.slice(at), open: null, openedAt };
    open = next[0] === '%%' ? '%%' : '<!--';
    text += line.slice(at, next.index);
    linkText += masked.slice(at, next.index);
    at = markers.lastIndex;
    openedAt = next.index;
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

export interface VisibleLine {
  text: string;
  linkText: string;
  startsItem: boolean;
}

type ContainerBlock = ReturnType<Containers['blockAt']>;

function contentStart(line: string, block: ContainerBlock): number {
  return line.length - block.text.trimStart().length;
}

class Comments {
  private active: { kind: CommentKind; from: number; item: number | null } | null = null;

  constructor(private readonly containers: Containers, private readonly spans: CodeSpans) {}

  get openFrom(): number | null {
    return this.active?.item === null ? this.active.from : null;
  }

  startsInside(line: string): boolean {
    if (this.active && this.active.item !== null && this.containers.insideItem(line, this.active.item) === null) this.active = null;
    return this.active !== null;
  }

  read(line: string, index: number, block?: ContainerBlock) {
    const kind = this.active?.kind ?? null;
    const visible = visiblePart(line, kind, ' ', this.spans.mask(index, kind, block));
    if (!visible.open) this.active = null;
    else if (visible.openedAt !== null) {
      const scoped = visible.open === '<!--' && block?.nested && /^ {0,3}<!--/u.test(block.text) &&
        visible.openedAt === contentStart(line, block);
      this.active = { kind: visible.open, from: index, item: scoped ? block.item : null };
    }
    return visible;
  }
}

export function visibleLines(body: string): VisibleLine[] {
  const source = body.split('\n');
  const lines = source.map(line => line.replace(/\r$/u, ''));
  const visible = lines.map(line => ({ text: '', linkText: ' '.repeat(line.length), startsItem: false }));
  readBlocks(lines, visible);
  source.forEach((raw, index) => {
    if (raw.endsWith('\r')) visible[index]!.linkText += '\r';
  });
  return visible;
}

export function maskCodeSpans(text: string): string {
  return visibleLines(text).map(line => line.linkText).join('\n');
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

function htmlEnd(text: string, blockStart: boolean): string | null {
  const raw = RAW_HTML_BLOCK.exec(text);
  if (raw) return `</${raw[1]!.toLowerCase()}>`;
  if (HTML_BLOCK.test(text) || (blockStart && STANDALONE_HTML_TAG.test(text))) return 'blank';
  return SPECIAL_HTML.find(({ start }) => start.test(text))?.end ?? null;
}

class HtmlBlocks {
  private active: { end: string; item: number; from: number | null } | null = null;

  constructor(private readonly containers: Containers, private readonly closers?: Set<number>) {}

  get openFrom(): number | null { return this.active?.from ?? null; }

  start(block: ContainerBlock, index: number, blockStart: boolean): boolean {
    const { text, item, nested, quoteChanged, startsItem } = block;
    const end = htmlEnd(text, blockStart || quoteChanged || startsItem);
    if (!end) return false;
    if (end === 'blank' || !text.toLowerCase().includes(end)) {
      this.active = { end, item, from: nested ? null : index };
    }
    return true;
  }

  contains(line: string, index: number): boolean {
    if (!this.active) return false;
    const { end, item, from } = this.active;
    const content = this.containers.insideItem(line, item);
    if (content === null) {
      this.active = null;
      return false;
    }
    if (end === 'blank' ? !content.trim() : content.toLowerCase().includes(end)) {
      if (end === 'blank' && from !== null) this.closers?.add(index);
      this.active = null;
    }
    return true;
  }
}

/**
 * Visible headings (outside code fences, comments and HTML blocks), and the line where a fence, comment or HTML block
 * that never closes begins: anything appended after that line would land in it.
 */
export function scanBlocks(source: readonly string[]): { headings: Heading[]; openFrom: number | null; htmlClosers: Set<number> } {
  return readBlocks(source.map((line) => line.replace(/\r$/u, '')));
}

function readBlocks(lines: readonly string[], visible?: VisibleLine[]) {
  const containers = new Containers();
  const spans = new CodeSpans(lines, containers);
  const found: Heading[] = [];
  // Blank lines that end an HTML block: text right before one of them would still be part of the block.
  const htmlClosers = new Set<number>();
  let fence: (OpenFence & { from: number | null }) | null = null;
  const comments = new Comments(containers, spans);
  // The paragraph a Setext underline (`===` or `---`) would turn into a heading.
  let paragraph: number | 'container' | null = null;
  const html = new HtmlBlocks(containers, htmlClosers);
  lines.forEach((raw, index) => {
    // The empty string after a final newline ends the last line; it is not a blank line that closes a block.
    if (index === lines.length - 1 && raw === '' && index > 0) return;
    const line = expandIndent(raw);
    if (comments.startsInside(line) || spans.continues(index)) {
      const part = comments.read(raw, index);
      if (visible) visible[index] = { text: part.text, linkText: part.linkText, startsItem: false };
      if (part.open) paragraph = null;
      return;
    }
    if (html.contains(line, index)) return;
    if (fence) {
      const state = containers.fenceAfter(line, fence);
      if (state !== 'open') fence = null;
      if (state !== 'item-ended') return;
    }
    if (typeof paragraph === 'number') {
      const underline = SETEXT.exec(line);
      if (underline) {
        if (visible) visible[index] = { text: raw, linkText: raw, startsItem: false };
        else {
          const text = headingTitle(lines.slice(paragraph, index).map(expandIndent).join(' '));
          found.push({ line: paragraph, end: index, level: underline[1]![0] === '=' ? 1 : 2, text });
        }
        paragraph = null;
        return;
      }
    }
    const current = containers.blockAt(line, paragraph !== null);
    const { line: inner, text: block, item, nested, quoteChanged } = current;
    if (!inner.trim() || indentedCode(inner, block, item, quoteChanged || paragraph === null)) { paragraph = null; return; }
    const opened = blockFence(inner, block, item);
    if (opened) {
      fence = { ...opened, from: nested || opened.item ? null : index };
      paragraph = null;
      return;
    }
    // Comment lines and HTML blocks interrupt a paragraph, so the text before them is never a Setext heading's.
    if (html.start(current, index, paragraph === null)) { paragraph = null; return; }
    const part = comments.read(raw, index, current);
    if (visible) visible[index] = { text: part.text, linkText: part.linkText, startsItem: current.startsItem };
    if (/^ {0,3}(?:<!--|%%)/u.test(block) || !part.text.slice(contentStart(raw, current)).trim()) {
      paragraph = null;
      return;
    }
    const atx = nested ? null : ATX.exec(line);
    if (atx) {
      if (!visible) {
        let end = line.trimEnd().length;
        while (end > atx[0].length && line[end - 1] === '#') end--;
        const text = headingTitle(line.slice(atx[0].length, end));
        found.push({ line: index, end: index, level: atx[1]!.length, text });
      }
      paragraph = null;
    } else if (part.open || DIVIDER.test(block)) {
      // Thematic breaks and indented code do not take a Setext underline either.
      paragraph = null;
      return;
    } else if (nested || paragraph === 'container') {
      paragraph = endsParagraph(block) ? null : 'container';
    } else {
      paragraph ??= index;
    }
  });
  // Still open at the end: a comment, a fence, or an HTML block (raw HTML until its closing tag, or until a blank line
  // that has not come yet), so text appended right after it would land inside.
  const open = fence as OpenFence & { from: number | null } | null;
  return { headings: found, openFrom: comments.openFrom ?? open?.from ?? html.openFrom, htmlClosers };
}
