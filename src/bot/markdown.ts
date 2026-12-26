import { destinationAt } from '../markdown-links';

type Container = { kind: 'quote' } | { kind: 'list'; indent: number };

interface Line {
  text: string;
  block: string;
  container?: Container;
  start: number;
  end: number;
  quotes: number;
  kind: 'blank' | 'code' | 'heading' | 'setext' | 'rule' | 'item' | 'text' | 'definition';
}

interface Definition {
  start: number;
  end: number;
  label: string;
  path: string;
  valid: boolean;
}

export function labelAt(body: string, start: number) {
  if (body[start] !== '[') return;
  const match = /^\[((?:\\.|[^\[\]\\])*)\]/u.exec(body.slice(start, start + 1001));
  if (!match || /\n[ \t]*\r?\n/u.test(match[1]!)) return;
  return { label: match[1]!, after: start + match[0].length };
}

const atx = /^ {0,3}#+(?:[ \t]|$)/u;
const underline = /^ {0,3}(?:=+|-+)[ \t]*$/u;
const rule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const item = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?:[ \t]{1,4}(?![ \t])|[ \t])/u;

function columns(prefix: string) {
  let width = 0;
  for (const char of prefix) width += char === '\t' ? 4 - width % 4 : 1;
  return width;
}

function titleEnd(body: string, lines: Line[], row: number, after: number, continues: (line: Line) => boolean) {
  let pos = after;
  while (pos < lines[row]!.end && /[ \t]/u.test(body[pos]!)) pos++;
  if (pos === lines[row]!.end) {
    const next = lines[++row];
    if (!next || !continues(next)) return;
    pos = next.end - next.block.trimStart().length;
  } else if (pos === after) return;
  const open = body[pos++];
  if (open !== '"' && open !== "'" && open !== '(') return;
  const close = open === '(' ? ')' : open;
  for (;;) {
    const end = lines[row]!.end;
    for (; pos < end; pos++) {
      if (body[pos] === '\\') pos++;
      else if (body[pos] === close) return body.slice(pos + 1, end).trim() ? undefined : row;
      else if (open === '(' && body[pos] === '(') return;
    }
    const next = lines[++row];
    if (!next || !continues(next)) return;
    pos = next.start;
  }
}

function definitionAt(body: string, lines: Line[], row: number) {
  const line = lines[row]!;
  const marker = line.kind === 'text' ? item.exec(line.block) : null;
  const start = line.end - line.block.slice(marker?.[0].length).trimStart().length;
  const label = labelAt(body, start);
  if (!label?.label.trim() || body[label.after] !== ':') return;
  const range = destinationAt(body, label.after + 1);
  if (!range || range.after <= label.after + 1) return;
  if (label.label.startsWith('^') && body[range.start - 1] !== '<') {
    const first = body[range.start] === '!' ? range.start + 1 : range.start;
    const link = labelAt(body, first);
    if (body.startsWith('[[', first) || link && (body[link.after] === '(' || body[link.after] === '[')) return;
  }
  const continues = (next: Line) => next.container === line.container && next.kind === 'text' && !underline.test(next.block);
  let sameBlock = true;
  while (row + 1 < lines.length && lines[row]!.end < range.after) {
    if (!continues(lines[++row]!)) sameBlock = false;
  }
  const title = sameBlock ? titleEnd(body, lines, row, range.after, continues) : undefined;
  const valid = sameBlock && (title !== undefined || !body.slice(range.after, lines[row]!.end).trim());
  if (title !== undefined) row = title;
  const end = valid ? lines[row]!.end : range.after;
  const path = body.slice(range.start, range.end);
  return { start, end, label: label.label, path, valid, row };
}

function scanLines(body: string) {
  const aligned = body.split('\n');
  const lines: Line[] = [];
  const containers: Container[] = [];
  let offset = 0;
  let fence: { marker: string; container?: Container } | undefined;
  for (const [row, raw] of aligned.entries()) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    let block = text;
    let quotes = 0;
    let quoteEnd = 0;
    let depth = 0;
    let isItem = false;
    for (;;) {
      block = block.replace(/^[ \t]*\t[ \t]*/u, spaces => ' '.repeat(columns(spaces)));
      const parent = containers[depth];
      if (parent?.kind === 'list' && (block.startsWith(' '.repeat(parent.indent)) || !block.trim())) {
        block = block.slice(parent.indent);
        depth++;
        continue;
      }
      const quote = /^ {0,3}>[ \t]?/u.exec(block);
      if (parent?.kind !== 'quote' || !quote) {
        containers.length = depth;
        if (fence && fence.container !== containers.at(-1)) fence = undefined;
        if (fence || underline.test(block) || rule.test(block)) break;
        if (!quote) {
          const marker = item.exec(block);
          if (!marker || (marker[1] && Number(marker[1]) !== 1 && lines.at(-1)?.kind === 'text')) break;
          containers.push({ kind: 'list', indent: columns(marker[0]) });
          block = block.slice(marker[0].length);
          isItem = true;
          depth++;
          continue;
        }
        containers.push({ kind: 'quote' });
      }
      quotes++;
      depth++;
      block = block.slice(quote[0].length);
      quoteEnd = text.length - block.length;
    }
    if (quoteEnd) aligned[row] = ' '.repeat(quoteEnd) + raw.slice(quoteEnd);
    const container = containers.at(-1);
    const marker = fenceMarker.exec(block);
    let kind: Line['kind'] = 'text';
    if (fence) {
      kind = 'code';
      if (marker?.[1]?.startsWith(fence.marker) && !marker[2]!.trim()) fence = undefined;
    } else if (marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      kind = 'code';
      fence = { marker: marker[1]!, container };
    } else if (!block.trim()) kind = 'blank';
    else if (atx.test(block)) kind = 'heading';
    else if (rule.test(block)) kind = 'rule';
    else if (isItem) kind = 'item';
    lines.push({ start: offset, end: offset + text.length, text, block, kind, quotes, container });
    offset += raw.length + 1;
  }
  return { lines, aligned: aligned.join('\n') };
}

export function markdownBlocks(body: string) {
  const { lines, aligned } = scanLines(body);
  const definitions: Definition[] = [];
  const blocks: { start: number; end: number }[] = [];
  let paragraphDepth = -1;
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!;
    const { block, quotes } = line;
    const paragraph = quotes <= paragraphDepth;
    const before = lines[row - 1];
    if (line.kind !== 'code' && before?.kind === 'text' && before.container === line.container && underline.test(block)) {
      line.kind = 'setext';
      for (let index = row - 1; lines[index]?.kind === 'text' && lines[index]!.container === line.container; index--) {
        lines[index]!.kind = 'setext';
      }
    } else if (line.kind === 'text' && /^ {0,3}-[ \t]*$/u.test(block)) line.kind = 'blank';
    else if ((!paragraph || line.kind === 'item') && block.startsWith('    ')) line.kind = 'code';

    const definition = definitionAt(aligned, lines, row);
    if (definition) {
      definition.valid &&= line.kind === 'item' || (line.kind === 'text' && !paragraph);
      definitions.push(definition);
      if (definition.valid) {
        for (let index = row; index <= definition.row; index++) lines[index]!.kind = 'definition';
        row = definition.row;
      }
    }
    const previous = blocks.at(-1);
    if (line.kind === 'text' && paragraph && previous) previous.end = line.end;
    else {
      paragraphDepth = line.kind === 'text' || line.kind === 'item' ? quotes : -1;
      if (line.kind !== 'blank') blocks.push({ start: line.start, end: lines[row]!.end });
    }
  }
  return { lines, definitions, blocks, aligned };
}
