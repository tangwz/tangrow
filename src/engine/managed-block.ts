import { leavesBlockOpen } from './markdown-edit';
import { revisionOfParts } from './revision';

const RESERVED_MARKER = /<!--\s*tangrow:wiki:/iu;
const MARKER_LINE = /(?:^|(?<=\n))<!-- tangrow:wiki:(?:start rev=([a-f0-9]{64})|end) -->(?=\r?\n|$)/gu;

function normalizeNewlines(content: string): string { return content.replace(/\r\n/gu, '\n'); }

/** Editor buffers can normalize CRLF; the digest identifies the same lines in either form. */
export function managedContentRevision(content: string): string {
  return revisionOfParts(null, '', normalizeNewlines(content)).slice(2);
}

/** Only complete Markdown fragments can be put between the reserved marker lines. */
export function validManagedContent(content: string): boolean {
  return !RESERVED_MARKER.test(content) && !/\r(?!\n)/u.test(content) && !leavesBlockOpen(content);
}

export function formatManagedBlock(content: string, newline: '\n' | '\r\n' = '\n'): string {
  const text = normalizeNewlines(content).replace(/\n/gu, newline);
  return `<!-- tangrow:wiki:start rev=${managedContentRevision(text)} -->${newline}${text}${newline}<!-- tangrow:wiki:end -->`;
}

export interface WikiManagedBlock {
  /** Offsets into the original body, from the start marker through the end marker. */
  start: number;
  end: number;
  raw: string;
  content: string;
  revision: string;
  intact: boolean;
  newline: '\n' | '\r\n';
}

/** Reads the single marked block, with its exact offsets. Ambiguous or misplaced markers cannot be written. */
export function readManagedBlock(body: string): WikiManagedBlock | null {
  const [start, end, extra] = body.matchAll(MARKER_LINE);
  if (!start?.[1] || !end || end[1] || extra) return null;
  const prefix = body.slice(0, start.index);
  const suffix = body.slice(end.index + end[0].length);
  if (RESERVED_MARKER.test(prefix) || RESERVED_MARKER.test(suffix) || leavesBlockOpen(prefix)) return null;
  const afterStart = start.index + start[0].length;
  const newline = body.startsWith('\r\n', afterStart) ? '\r\n' : '\n';
  const between = body.slice(afterStart + newline.length, end.index);
  if (!between.endsWith('\n')) return null;
  const content = between.slice(0, between.endsWith('\r\n') ? -2 : -1);
  const raw = body.slice(start.index, end.index + end[0].length);
  return {
    start: start.index, end: end.index + end[0].length, raw, content, revision: start[1], newline,
    intact: validManagedContent(content) && start[1] === managedContentRevision(content)
  };
}
