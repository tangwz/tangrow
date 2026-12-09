// Pure Markdown edits used by the executor: append under a heading and render marked fragments.

import type { AddConnectionChange } from './types';

export function changeMarker(id: string): string {
  return `<!-- tangrow:change:${id} -->`;
}

/** Appends the marker to the last line so single-line tasks and connections keep their shape. */
export function markedFragment(text: string, id: string): string {
  return `${text.replace(/\s+$/u, '')} ${changeMarker(id)}`;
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

interface Heading { line: number; level: number; text: string }

function headings(lines: readonly string[]): Heading[] {
  const found: Heading[] = [];
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2]!;
      if (fence === null) {
        // A backtick fence's info string cannot contain backticks; such a line is ordinary text.
        if (marker[0] !== '`' || !rest.includes('`')) { fence = marker; return; }
      } else {
        // Only a fence of the same kind, at least as long, followed by nothing but spaces closes the block.
        if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim()) fence = null;
        return;
      }
    }
    if (fence !== null) return;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/u.exec(line);
    if (match) found.push({ line: index, level: match[1]!.length, text: match[2]!.trim() });
  });
  return found;
}

/**
 * Inserts `fragment` at the end of the section titled `heading` (any of `aliases`, case-insensitive).
 * A missing section is created at the end of the body. Returns the new body and the exact inserted text.
 */
export function appendToSection(body: string, heading: string, fragment: string, aliases: readonly string[] = []): { body: string; inserted: string } {
  const names = new Set([heading, ...aliases].map((name) => name.trim().toLowerCase()));
  const lines = body.split('\n');
  const all = headings(lines);
  const index = all.findIndex((item) => names.has(item.text.toLowerCase()));
  if (index < 0) {
    // Keep the original ending so removing `inserted` restores the exact previous text.
    const separator = body.trim() === '' || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
    const inserted = `${separator}## ${heading}\n\n${fragment}\n`;
    return { body: `${body}${inserted}`, inserted };
  }
  const section = all[index]!;
  const next = all.slice(index + 1).find((item) => item.level <= section.level);
  let end = next ? next.line : lines.length;
  while (end > section.line + 1 && lines[end - 1]!.trim() === '') end--;
  const before = lines.slice(0, end).join('\n');
  const after = lines.slice(end).join('\n');
  const inserted = `\n${fragment}`;
  return { body: `${before}${inserted}${end < lines.length ? `\n${after}` : ''}`, inserted };
}

/** Appends a line at the end of the body (task overview). */
export function appendLine(body: string, fragment: string): { body: string; inserted: string } {
  const separator = body === '' || body.endsWith('\n') ? '' : '\n';
  const inserted = `${separator}${fragment}\n`;
  return { body: `${body}${inserted}`, inserted };
}

/** Removes exactly one occurrence of text inserted earlier; returns null when it is gone. */
export function removeInserted(content: string, inserted: string): string | null {
  const at = content.indexOf(inserted);
  return at < 0 ? null : `${content.slice(0, at)}${content.slice(at + inserted.length)}`;
}
