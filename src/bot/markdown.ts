import { codeSpanEnd, destinationAt, inlineDestinationAt } from '../markdown-links';
import { indexedTaskLabel } from '../task-tools';

type Container = { kind: 'quote' } | { kind: 'list'; indent: number };

interface Line {
  text: string;
  block: string;
  container?: Container;
  start: number;
  end: number;
  continues: boolean;
  quoted: boolean;
  hidden?: boolean;
  uncertainSpan?: boolean;
  kind: 'blank' | 'code' | 'heading' | 'setext' | 'rule' | 'item' | 'text' | 'definition';
}

interface Definition {
  first: number;
  start: number;
  end: number;
  label: string;
  path: string;
  valid: boolean;
  angle?: number;
}

export interface MarkdownBlocks {
  lines: Line[];
  definitions: Definition[];
  blocks: { start: number; end: number }[];
  aligned: string;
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

function columns(prefix: string, start: number) {
  let column = start;
  for (const char of prefix) column += char === '\t' ? 4 - column % 4 : 1;
  return column - start;
}

function paragraphLine(line: Line | undefined) {
  return line?.kind === 'text' || line?.kind === 'item';
}

function paragraphIn(line: Line | undefined, container: Container | undefined) {
  return paragraphLine(line) && line?.container === container;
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

function definitionAt(body: string, lines: Line[], row: number, inspect: (next: Line) => void) {
  const first = row;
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
  const continues = (next: Line) => {
    inspect(next);
    return !next.hidden && paragraphIn(next, line.container) && !underline.test(next.block);
  };
  let sameBlock = true;
  while (row + 1 < lines.length && lines[row]!.end < range.after) {
    if (!continues(lines[++row]!)) sameBlock = false;
  }
  const title = sameBlock ? titleEnd(body, lines, row, range.after, continues) : undefined;
  const valid = sameBlock && (title !== undefined || !body.slice(range.after, lines[row]!.end).trim());
  if (title !== undefined) row = title;
  const end = valid ? lines[row]!.end : range.after;
  const path = body.slice(range.start, range.end);
  const angle = valid && body[range.start - 1] === '<' ? range.start - 1 : undefined;
  return { start, end, label: label.label, path, valid, row, first, angle };
}

type Fence = { marker: string; container?: Container };

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

function angleDestinations(plain?: MarkdownBlocks) {
  const positions = new Set<number>();
  if (!plain?.aligned.includes('<')) return positions;
  const notePath = (path: string) => /\/\S|\.md(?:#|$)/iu.test(path) && !/[="'<>]|%%/u.test(path);
  for (const { angle, path } of plain.definitions) {
    if (angle !== undefined && notePath(path)) positions.add(angle);
  }
  for (const { start, end } of plain.blocks) {
    const block = plain.aligned.slice(start, end);
    if (!block.includes('<')) continue;
    for (const match of block.matchAll(/\\.|\[/gu)) {
      if (match[0] !== '[') continue;
      const label = labelAt(block, match.index);
      if (!label || block[label.after] !== '(') continue;
      const range = inlineDestinationAt(block, label.after + 1);
      if (!range || block[range.start - 1] !== '<' || !notePath(block.slice(range.start, range.end))) continue;
      positions.add(start + range.start - 1);
    }
  }
  return positions;
}

type Markup = { stack: string[]; destinations: Set<number>; comment?: boolean };

function hiddenLogLine(line: Line, text: string, offset: number, markup: Markup) {
  const { stack, destinations } = markup;
  let hidden = stack.length > 0;
  const tokens = /<!--|-->|%%|<!\[CDATA\[|\]\]>|<\?|\?>|<\/[a-z][\w-]*[ \t]*>|<([a-z][\w-]*)(?=[\s>]|\/>|$)|\/?>|["']|`+/giu;
  for (let match; (match = tokens.exec(text)); ) {
    const token = match[0].toLowerCase().replace(/[ \t]+>$/u, '>');
    const end = stack.at(-1);
    // In ordinary Markdown a backslash quotes one punctuation character.
    // Count pairs so a literal backslash before a real opener stays literal.
    if (!end && (token === '%%' || token === '<!--')) {
      let start = match.index;
      while (start > 0 && text[start - 1] === '\\') start--;
      if ((match.index - start) % 2) {
        tokens.lastIndex = match.index + 1;
        continue;
      }
    }
    if (end?.startsWith('<') && !end.startsWith('</')) {
      if (token === '"' || token === "'") stack.push(token);
      if (token === '>' || token === '/>') {
        stack.pop();
        const tag = end.slice(1);
        if (token === '>' && !voidTags.has(tag)) stack.push('</' + tag + '>');
      }
      continue;
    }
    if (end && token === end) {
      stack.pop();
      continue;
    }
    if (end && (!end.startsWith('</') || ['</pre>', '</script>', '</style>', '</textarea>'].includes(end))) continue;
    if (!end && match[1] && destinations.has(offset + match.index)) continue;
    if (!end && token[0] === '`') {
      const after = codeSpanEnd(text, match.index);
      if (after === tokens.lastIndex || text[match.index - 1] === '\\') line.uncertainSpan = true;
      tokens.lastIndex = after;
      continue;
    }
    if (token === '<!--' || token === '%%') {
      if (!end) markup.comment = /^[ \t>]*$/u.test(text.slice(0, match.index));
      stack.push(token === '<!--' ? '-->' : '%%');
    } else if (token === '<![cdata[') stack.push(']]>');
    else if (token === '<?') stack.push('?>');
    else if (match[1]) stack.push(token);
    else if (!token.startsWith('</')) continue;
    hidden = true;
  }
  return hidden;
}

function scanLine(line: Line, containers: Container[], paragraph: boolean, fence?: Fence, markup?: Markup) {
  const { text } = line;
  const inside = !!markup?.stack.length;
  if (inside) {
    const comment = markup.comment && (markup.stack[0] === '-->' || markup.stack[0] === '%%');
    let content = text;
    for (const parent of containers) if (parent.kind === 'quote') content = content.replace(/^[ \t]*>[ \t]?/u, '');
    line.hidden = hiddenLogLine(line, content, line.end - content.length, markup);
    if (comment) {
      line.kind = 'text';
      line.block = '';
      line.container = containers.at(-1);
      line.continues = paragraph;
      return { quoteEnd: 0, fence };
    }
  }
  let block = text;
  let quoteEnd = 0;
  let depth = 0;
  let column = 0;
  let isItem = false;
  for (;;) {
    block = block.replace(/^[ \t]*\t[ \t]*/u, spaces => ' '.repeat(columns(spaces, column)));
    const parent = containers[depth];
    if (parent?.kind === 'list' && (block.startsWith(' '.repeat(parent.indent)) || !block.trim())) {
      block = block.slice(parent.indent);
      column += parent.indent;
      depth++;
      continue;
    }
    const quote = /^ {0,3}>[ \t]?/u.exec(block);
    if (parent?.kind !== 'quote' || !quote) {
      if (fence && fence.container !== containers[depth - 1]) fence = undefined;
      if (fence || underline.test(block) || rule.test(block)) break;
      if (!quote) {
        const marker = item.exec(block);
        if (!marker || (marker[1] && Number(marker[1]) !== 1 && paragraph && parent?.kind !== 'list')) break;
        paragraph = false;
        containers.length = depth;
        const indent = columns(marker[0], column);
        containers.push({ kind: 'list', indent });
        column += indent;
        block = block.slice(marker[0].length);
        isItem = true;
        depth++;
        continue;
      }
      paragraph = false;
      containers.length = depth;
      containers.push({ kind: 'quote' });
    }
    depth++;
    column += columns(quote[0], column);
    block = block.slice(quote[0].length);
    quoteEnd = text.length - block.length;
  }
  const container = containers[depth - 1];
  const marker = fenceMarker.exec(block);
  let kind: Line['kind'] = 'text';
  if (fence) {
    kind = 'code';
    if (marker?.[1]?.startsWith(fence.marker) && !marker[2]!.trim()) fence = undefined;
  } else if (!inside && marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
    kind = 'code';
    fence = { marker: marker[1]!, container };
  } else if (!block.trim()) kind = 'blank';
  else if (!paragraph && block.startsWith('    ')) kind = 'code';
  else if (atx.test(block)) kind = 'heading';
  else if (rule.test(block)) kind = 'rule';
  else if (isItem) kind = 'item';
  if (!inside) line.hidden = !!markup && kind !== 'code' && hiddenLogLine(line, text, line.start, markup);
  if (!paragraph || kind !== 'text') containers.length = depth;
  Object.assign(line, { block, kind, continues: paragraph, container });
  return { quoteEnd, fence };
}

function scanBlocks(body: string, markup?: Markup): MarkdownBlocks {
  const aligned = body.split('\n');
  let offset = 0;
  const lines = aligned.map((raw): Line => {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const start = offset;
    offset += raw.length + 1;
    return { start, end: start + text.length, text, block: text, kind: 'blank', continues: false, quoted: false };
  });
  const definitions: Definition[] = [];
  const blocks: { start: number; end: number }[] = [];
  const containers: Container[] = [];
  const quoted = body.replace(/^[ \t>]*>/gmu, prefix => ' '.repeat(prefix.length));
  let fence: Fence | undefined;
  let paragraphStart = 0;
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row]!;
    const before = lines[row - 1];
    const scanned = scanLine(line, containers, paragraphLine(before), fence, markup);
    fence = scanned.fence;
    const { quoteEnd } = scanned;
    line.quoted = quoteEnd > 0 || (line.continues && line.kind === 'text' && before?.quoted === true);
    if (quoteEnd) aligned[row] = ' '.repeat(quoteEnd) + aligned[row]!.slice(quoteEnd);
    const { block, container, continues: paragraph } = line;
    if (!paragraph) paragraphStart = row;
    if (paragraph && underline.test(block) && (paragraphIn(before, container) || paragraphIn(lines[paragraphStart], container))) {
      let first = paragraphStart;
      if (lines[first]!.container !== container) {
        first = row - 1;
        while (paragraphIn(lines[first - 1], container)) first--;
      }
      const start = lines[first]!;
      const taskDivider = line.kind === 'rule' && first === row - 1 && !start.hidden && start.kind === 'item' && indexedTaskLabel(start.text)?.trim();
      if (!taskDivider) {
        for (let index = first; index <= row; index++) lines[index]!.kind = 'setext';
      }
    } else if (line.kind === 'text' && /^ {0,3}-[ \t]*$/u.test(block)) line.kind = 'blank';

    const definition = !line.hidden && definitionAt(quoted, lines, row, next => {
      scanLine(next, containers.slice(), true, undefined, markup && { ...markup, stack: markup.stack.slice() });
    });
    if (definition) {
      definition.valid &&= line.kind === 'item' || (line.kind === 'text' && !paragraph);
      definitions.push(definition);
      if (definition.valid) {
        for (let index = row; index <= definition.row; index++) {
          const part = lines[index]!;
          part.kind = 'definition';
          if (index > row) aligned[index] = quoted.slice(part.start, part.start + aligned[index]!.length);
        }
        row = definition.row;
      }
    }
    const previous = blocks.at(-1);
    const continuation = (line.kind === 'text' || line.hidden) && (paragraph || before?.hidden);
    if (continuation && previous) previous.end = line.end;
    else if (line.kind !== 'blank') blocks.push({ start: line.start, end: lines[row]!.end });
  }
  return { lines, definitions, blocks, aligned: aligned.join('\n') };
}

export function markdownBlocks(body: string, log = false) {
  const plain = log && body.includes('[') ? scanBlocks(body) : undefined;
  const markup = log ? { stack: [], destinations: angleDestinations(plain) } : undefined;
  return { ...scanBlocks(body, markup), plain };
}
