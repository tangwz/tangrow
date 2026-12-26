import { destinationAt } from '../markdown-links';

interface Line {
  text: string;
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

const title = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))$/u;
const atx = /^ {0,3}#+(?:[ \t]|$)/u;
const underline = /^ {0,3}(?:=+|-+)[ \t]*$/u;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

function definitionAt(body: string, start: number, lines: Line[], row: number) {
  const label = labelAt(body, start);
  if (!label?.label.trim() || body[label.after] !== ':') return;
  const range = destinationAt(body, label.after + 1);
  if (!range || range.after <= label.after + 1) return;
  if (label.label.startsWith('^') && body[range.start - 1] !== '<') {
    const first = body[range.start] === '!' ? range.start + 1 : range.start;
    const link = labelAt(body, first);
    if (body.startsWith('[[', first) || link && (body[link.after] === '(' || body[link.after] === '[')) return;
  }
  const depth = lines[row]!.quotes;
  let sameBlock = true;
  while (row + 1 < lines.length && lines[row]!.end < range.after) {
    const line = lines[++row]!;
    if (line.quotes !== depth || atx.test(line.text) || underline.test(line.text) || fenceMarker.test(line.text)) sameBlock = false;
  }
  const tail = body.slice(range.after, lines[row]!.end);
  const valid = sameBlock && (!tail.trim() || (/^[ \t]/u.test(tail) && title.test(tail.trim())));
  const next = lines[row + 1];
  if (valid && !tail.trim() && next?.quotes === depth && title.test(body.slice(next.start, next.end).trim())) row++;
  const end = valid ? lines[row]!.end : range.after;
  const path = body.slice(range.start, range.end);
  return { start, end, label: label.label, path, valid, row };
}

export function markdownBlocks(body: string) {
  let offset = 0;
  const alignedLines = body.split('\n');
  const lines: Line[] = [];
  let quoted = false;
  for (const [row, raw] of alignedLines.entries()) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const start = offset;
    offset += raw.length + 1;
    const prefix = /^(?: {0,3}>[ \t]?)+/u.exec(text)?.[0] ?? '';
    if (prefix) {
      quoted = true;
      alignedLines[row] = ' '.repeat(prefix.length) + raw.slice(prefix.length);
    }
    lines.push({ start, end: start + text.length, text, kind: 'text', quotes: prefix ? prefix.split('>').length - 1 : 0 });
  }
  const aligned = quoted ? alignedLines.join('\n') : body;
  const definitions: Definition[] = [];
  const blocks: { start: number; end: number }[] = [];
  let fence: { marker: string; quotes: number } | undefined;
  let paragraphDepth = -1;
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!;
    const { text, quotes } = line;
    const paragraph = quotes <= paragraphDepth;
    const prefix = /^(?: {0,3}(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+))*/u.exec(text)![0];
    const content = text.slice(prefix.length);
    const ordered = /^ {0,3}(\d{1,9})[.)]/u.exec(prefix);
    const continuation = paragraph && lines[row - 1]?.kind === 'text' && ordered && Number(ordered[1]) !== 1;
    const marker = continuation ? null : fenceMarker.exec(content);
    if (fence && quotes < fence.quotes) fence = undefined;
    if (fence) {
      line.kind = 'code';
      if (marker?.[1]?.startsWith(fence.marker) && !marker[2]!.trim() && fence.quotes === quotes && !/[^> \t]/u.test(prefix)) fence = undefined;
    } else if (marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      line.kind = 'code';
      fence = { marker: marker[1]!, quotes };
    } else if (!content.trim()) line.kind = 'blank';
    else if (!paragraph && /^(?: {4}|\t)/u.test(content)) line.kind = 'code';
    else if (atx.test(text)) line.kind = 'heading';
    else if (paragraph && lines[row - 1]?.kind === 'text' && lines[row - 1]!.quotes === quotes && underline.test(text)) {
      line.kind = 'setext';
      for (let index = row - 1; lines[index]?.kind === 'text' && lines[index]!.quotes === quotes; index--) lines[index]!.kind = 'setext';
    } else if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(text)) line.kind = 'rule';
    else if (/[^> \t]/u.test(prefix) && !continuation) line.kind = 'item';

    const start = line.start + prefix.length + content.length - content.trimStart().length;
    const definition = definitionAt(aligned, start, lines, row);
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
