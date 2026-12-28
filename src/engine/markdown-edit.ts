// Pure Markdown edits used by the executor: append under a heading and render marked fragments.

import { scanBlocks } from '../markdown-blocks';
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

/** Text that leaves a code fence, comment or HTML block open would swallow everything written after it in the target note. */
export function leavesBlockOpen(markdown: string): boolean {
  return scanBlocks(markdown.split(/\r?\n/u)).openFrom !== null;
}

/** Visible heading titles, parsed the same way as appendToSection. */
export function sectionTitles(body: string): string[] {
  const { headings, openFrom } = scanBlocks(body.split('\n'));
  return headings.filter(({ line, text }) => text && (openFrom === null || line < openFrom)).map(({ text }) => text);
}

/** Omit sections and their subheadings while checking the links in the rest of a note. */
export function withoutSections(body: string, excluded: ReadonlySet<string>): string {
  const lines = body.split('\n');
  const { headings } = scanBlocks(lines);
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
  const { headings: all, openFrom, htmlClosers } = scanBlocks(lines);
  const index = all.findIndex((item) => item.text && names.has(item.text.toLowerCase()) && (openFrom === null || item.line < openFrom));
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
  const { openFrom } = scanBlocks(lines);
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
