interface InlineState {
  closing: string | null;
  codeEnd?: { line: number; column: number };
}

function inlineCodeEnd(lines: string[], line: number, column: number, delimiter: string): InlineState['codeEnd'] {
  const runs = /`+/g;
  for (let index = line; index < lines.length; index++) {
    const source = lines[index]!;
    if (index > line && (!source.trim() || /^ {0,3}(?:#{1,6}(?:\s|$)|~{3,}|`{3,}(?:[^`]*$)|>|[-*+]\s)/.test(source))) break;
    runs.lastIndex = index === line ? column : 0;
    for (let run = runs.exec(source); run; run = runs.exec(source)) {
      if (run[0] === delimiter) return { line: index, column: runs.lastIndex };
    }
  }
}

// Keep source columns intact so edits can be inserted outside a trailing comment.
function visibleHeadingText(lines: string[], lineNumber: number, state: InlineState): string {
  const line = lines[lineNumber]!;
  let visible = '';
  let index = 0;
  while (index < line.length) {
    if (state.codeEnd) {
      const end = state.codeEnd.line === lineNumber ? state.codeEnd.column : line.length;
      visible += line.slice(index, end);
      index = end;
      if (state.codeEnd.line === lineNumber) state.codeEnd = undefined;
      continue;
    }
    if (state.closing) {
      const closing = line.indexOf(state.closing, index);
      const end = closing < 0 ? line.length : closing + state.closing.length;
      visible += ' '.repeat(end - index);
      index = end;
      if (closing >= 0) state.closing = null;
      continue;
    }
    if (line[index] === '\\') {
      visible += line.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (line[index] === '`') {
      const delimiter = /^`+/.exec(line.slice(index))![0];
      index += delimiter.length;
      visible += delimiter;
      state.codeEnd = inlineCodeEnd(lines, lineNumber, index, delimiter);
      continue;
    }
    const delimiter = line.startsWith('<!--', index) ? '<!--' : line.startsWith('%%', index) ? '%%' : null;
    if (delimiter) {
      state.closing = delimiter === '%%' ? '%%' : '-->';
      visible += ' '.repeat(delimiter.length);
      index += delimiter.length;
    } else visible += line[index++];
  }
  return visible;
}

function quoteBlock(line: string): { depth: number; text: string } {
  // Markdown indentation is measured in columns, even after a blockquote marker.
  const expanded = line.replace(/^[ >\t]*\t[ >\t]*/, (prefix) => {
    let result = '';
    for (const character of prefix) result += character === '\t' ? ' '.repeat(4 - result.length % 4) : character;
    return result;
  });
  const prefix = /^(?: {0,3}> ?)+/.exec(expanded)?.[0] ?? '';
  return { depth: prefix.split('>').length - 1, text: expanded.slice(prefix.length) };
}

export function stampHeadingDate(content: string, title: string, date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Use an ISO calendar date.');
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  let bodyStart = 0;
  if (/^\uFEFF?---\s*$/.test(lines[0] ?? '')) {
    const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
    if (end === -1) throw new Error('Close the frontmatter block before adding a heading date.');
    bodyStart = end + 1;
  }
  let fence: { character: string; length: number; quoteDepth: number } | null = null;
  const inline: InlineState = { closing: null };
  let previousText = -1;
  let previousVisible = '';
  for (let index = bodyStart; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const { depth, text: block } = quoteBlock(line);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(block);
    if (fence && depth < fence.quoteDepth) fence = null;
    if (fence) {
      if (depth === fence.quoteDepth && marker && marker[1]![0] === fence.character && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
      continue;
    }
    if (marker && !inline.closing && !inline.codeEnd && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) {
      fence = { character: marker[1]![0]!, length: marker[1]!.length, quoteDepth: depth };
      previousText = -1;
      continue;
    }
    if (!inline.closing && !inline.codeEnd && /^(?: {4}|\t)/.test(block)) { previousText = -1; continue; }
    const visible = visibleHeadingText(lines, index, inline);
    const atx = /^( {0,3}#[ \t]+)(.*?)([ \t]+#+[ \t]*)?$/.exec(visible);
    if (atx && /^( {0,3}#)[ \t]+/.test(line)) {
      if (atx[2]?.includes(date)) return content;
      const end = (atx[1]! + atx[2]!).trimEnd().length;
      lines[index] = `${line.slice(0, end)} · ${date}${line.slice(end)}`;
      return lines.join(newline);
    }
    if (/^ {0,3}=+[ \t]*$/.test(line) && visible.includes('=') && previousText >= 0 && previousText === index - 1) {
      const heading = lines[previousText]!;
      if (previousVisible.includes(date)) return content;
      const end = previousVisible.trimEnd().length;
      lines[previousText] = `${heading.slice(0, end)} · ${date}${heading.slice(end)}`;
      return lines.join(newline);
    }
    previousVisible = visible;
    previousText = visible.trim() && !/^( {4}|\t| {0,3}[>#]| {0,3}[-*+]\s)/.test(line) ? index : -1;
  }
  const prefix = lines.slice(0, bodyStart).join(newline);
  const body = lines.slice(bodyStart).join(newline);
  return `${prefix ? `${prefix}${newline}${newline}` : ''}# ${title} · ${date}${newline}${newline}${body}`;
}
