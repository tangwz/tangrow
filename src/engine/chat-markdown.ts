// The safe Markdown subset for answers (docs/AI-WORKSPACE.md 4.2): paragraphs, lists, bold, inline code, code
// blocks and tables. Nothing else is interpreted: HTML stays literal text, images and embeds are never loaded,
// external links are plain text the user can copy, and a [[wikilink]] is a link only when it points at a note
// sent in this turn. Answers can be steered by injected note text, and a remote image could carry data out.
//
// The parser returns plain data; the panel builds DOM from it with text nodes only (never innerHTML).

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'code'; text: string }
  /** A wikilink to a note sent this turn; `path` is that note, `subpath` the heading after `#`. */
  | { kind: 'note'; text: string; path: string; subpath: string | null };

export type SafeBlock =
  | { kind: 'paragraph'; inlines: Inline[] }
  | { kind: 'list'; ordered: boolean; items: Inline[][] }
  | { kind: 'code'; text: string }
  | { kind: 'table'; header: Inline[][]; rows: Inline[][][] };

/** Resolves a wikilink target to a note path that was sent this turn, or null. */
export type SentLinkResolver = (target: string) => string | null;

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const BULLET = /^ {0,3}([-*+])[ \t]+(.*)$/u;
const ORDERED = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/u;
const TABLE_RULE = /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/u;

function cells(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i++) {
    const char = row[i]!;
    if (char === '\\' && row[i + 1] === '|') { current += '|'; i++; continue; }
    if (char === '|') { out.push(current.trim()); current = ''; continue; }
    current += char;
  }
  out.push(current.trim());
  return out;
}

export function parseSafeMarkdown(source: string, resolve: SentLinkResolver): SafeBlock[] {
  const lines = source.replace(/\r\n?/gu, '\n').split('\n');
  const blocks: SafeBlock[] = [];
  const inline = (text: string): Inline[] => parseInline(text, resolve);
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', inlines: inline(paragraph.join('\n')) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1]!;
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(marker); i++) body.push(lines[i]!);
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '')) {
      flush();
      const header = cells(line).map(inline);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|') && lines[i]!.trim(); i++) rows.push(cells(lines[i]!).map(inline));
      i--;
      blocks.push({ kind: 'table', header, rows });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = !!ordered;
      const items: string[] = [];
      for (; i < lines.length; i++) {
        const current = lines[i]!;
        const item = isOrdered ? ORDERED.exec(current) : BULLET.exec(current);
        if (item) { items.push(item[2]!); continue; }
        // An indented line continues the item above (nested lists are shown flat).
        if (current.trim() && /^[ \t]/u.test(current) && items.length) {
          const nested = BULLET.exec(current.trimStart()) ?? ORDERED.exec(current.trimStart());
          if (nested) items.push(nested[2]!);
          else items[items.length - 1] += `\n${current.trim()}`;
          continue;
        }
        break;
      }
      i--;
      blocks.push({ kind: 'list', ordered: isOrdered, items: items.map(inline) });
      continue;
    }
    // A heading or quote marker is not part of the subset; its text is kept as a bold line or plain text.
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(line);
    if (heading) { flush(); blocks.push({ kind: 'paragraph', inlines: [{ kind: 'strong', children: inline(heading[1]!) }] }); continue; }
    paragraph.push(line.replace(/^ {0,3}>[ \t]?/u, ''));
  }
  flush();
  return blocks;
}

function pushText(out: Inline[], text: string): void {
  if (!text) return;
  const last = out.at(-1);
  if (last?.kind === 'text') last.text += text;
  else out.push({ kind: 'text', text });
}

/** `[[target#heading|alias]]`: the alias, else the target as written. */
function wikilink(inner: string, resolve: SentLinkResolver): Inline {
  const bar = inner.indexOf('|');
  const target = (bar >= 0 ? inner.slice(0, bar) : inner).trim();
  const alias = bar >= 0 ? inner.slice(bar + 1).trim() : '';
  const hash = target.indexOf('#');
  const file = (hash >= 0 ? target.slice(0, hash) : target).trim();
  const subpath = hash >= 0 ? target.slice(hash + 1).trim() || null : null;
  const text = alias || target;
  const path = file ? resolve(file) : null;
  return path ? { kind: 'note', text, path, subpath } : { kind: 'text', text };
}

export function parseInline(text: string, resolve: SentLinkResolver): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    // Inline code: everything inside is literal.
    const code = /^(`+)([\s\S]*?[^`])\1(?!`)/u.exec(rest);
    if (code) { out.push({ kind: 'code', text: code[2]!.replace(/^ (.*) $/u, '$1') }); i += code[0].length; continue; }
    // Embeds are never loaded: `![[x]]` reads as its target name, not a link.
    const embed = /^!\[\[([^\]\n]+)\]\]/u.exec(rest);
    if (embed) { pushText(out, embed[1]!.split('|')[0]!.trim()); i += embed[0].length; continue; }
    const link = /^\[\[([^\]\n]+)\]\]/u.exec(rest);
    if (link) {
      const node = wikilink(link[1]!, resolve);
      if (node.kind === 'text') pushText(out, node.text); else out.push(node);
      i += link[0].length;
      continue;
    }
    // Markdown images and links become plain text: the label, then the address to copy.
    const external = /^!?\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/u.exec(rest);
    if (external) {
      const label = external[1]!.trim();
      const address = external[2]!.trim();
      pushText(out, label && address && label !== address ? `${label} (${address})` : label || address);
      i += external[0].length;
      continue;
    }
    const strong = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/u.exec(rest);
    if (strong) { out.push({ kind: 'strong', children: parseInline(strong[2]!, resolve) }); i += strong[0].length; continue; }
    // Everything else, HTML included, is literal text; jump to the next character that may start a construct.
    const next = rest.slice(1).search(/[`![*_]/u);
    const take = next < 0 ? rest.length : next + 1;
    pushText(out, rest.slice(0, take));
    i += take;
  }
  return out;
}

/** The text a reader sees, for tests and screen-reader labels. */
export function inlineText(inlines: readonly Inline[]): string {
  return inlines.map((node) => node.kind === 'strong' ? inlineText(node.children) : node.text).join('');
}
