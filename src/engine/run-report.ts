// Read-only results (docs/AI-ENGINE.md 8.6): what a task like "Review open tasks" or "Brief me on this project"
// answers. Nothing here writes to the vault: a result is kept with its run record, shown, copied and dismissed.
// Pure: no Obsidian imports.

import type { ContextPlan } from './types';
import { normalizePath } from './validate';

/** One line of a result: plain text, an optional reason, and the sent notes it rests on. */
export interface RunReportItem {
  text: string;
  reason?: string;
  notes: string[];
}

/** A group of items; its title comes from the task (`REPORT_SECTION_LABELS`), never from the model. */
export interface RunReportSection { id: ReportSectionId; items: RunReportItem[] }

export interface RunReport { sections: RunReportSection[] }

export const REPORT_SECTION_LABELS = {
  today: 'Do today',
  decide: 'Needs a decision',
  drop: 'Can be dropped',
  goal: 'Goal',
  status: 'Where it stands',
  stuck: 'Stuck or gone quiet',
  next: 'Next steps'
} as const;
export type ReportSectionId = keyof typeof REPORT_SECTION_LABELS;

const SECTION_IDS = Object.keys(REPORT_SECTION_LABELS) as ReportSectionId[];
export const REPORT_TEXT_LIMIT = 400;
export const REPORT_ITEM_LIMIT = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Plain text on one line: no HTML or Obsidian comments, tags, link or embed brackets or fences, capped. Results are shown as plain
 * text and copied into Markdown, so nothing in them may turn into a link, embed or comment.
 */
export function plainText(value: unknown, limit = REPORT_TEXT_LIMIT): string {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, ' ')
    .replace(/!?\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/gu, (_match, target: string, alias?: string) => (alias ?? target).trim())
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/<\/?[a-z][^>]*>/giu, ' ')
    .replace(/[[\]<>]|%%|`{3,}|~{3,}/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  return Array.from(text).slice(0, limit).join('').trim();
}

/**
 * Keeps a result within its run: known sections only, one-line plain text, and notes that were actually sent.
 * Empty items and sections go; returns null when nothing is left.
 */
export function scopeReport(report: RunReport | null | undefined, plan: Pick<ContextPlan, 'sources'>): RunReport | null {
  if (!report || !Array.isArray(report.sections)) return null;
  const sent = new Set(plan.sources.map((source) => normalizePath(source.path)));
  const sections: RunReportSection[] = [];
  for (const section of report.sections) {
    if (!isRecord(section) || !SECTION_IDS.includes(section.id as ReportSectionId) || sections.some((entry) => entry.id === section.id)) continue;
    const items: RunReportItem[] = [];
    for (const item of Array.isArray(section.items) ? section.items : []) {
      if (items.length >= REPORT_ITEM_LIMIT || !isRecord(item)) continue;
      const text = plainText(item.text);
      if (!text) continue;
      const reason = plainText(item.reason);
      const notes = [...new Set((Array.isArray(item.notes) ? item.notes : [])
        .filter((path): path is string => typeof path === 'string').map(normalizePath).filter((path) => sent.has(path)))];
      items.push({ text, ...(reason ? { reason } : {}), notes });
    }
    if (items.length) sections.push({ id: section.id as ReportSectionId, items });
  }
  return sections.length ? { sections } : null;
}

/** Reads a stored result back; anything malformed is dropped entry by entry. */
export function readRunReport(value: unknown): RunReport | null {
  if (!isRecord(value) || !Array.isArray(value.sections)) return null;
  const sections: RunReportSection[] = [];
  for (const section of value.sections) {
    if (!isRecord(section) || !SECTION_IDS.includes(section.id as ReportSectionId) || !Array.isArray(section.items)) continue;
    const items = section.items.flatMap((item): RunReportItem[] => {
      if (!isRecord(item) || typeof item.text !== 'string' || !item.text || !Array.isArray(item.notes)) return [];
      return [{
        text: item.text, ...(typeof item.reason === 'string' && item.reason ? { reason: item.reason } : {}),
        notes: item.notes.filter((path): path is string => typeof path === 'string' && path !== '')
      }];
    });
    if (items.length) sections.push({ id: section.id as ReportSectionId, items });
  }
  return sections.length ? { sections } : null;
}

export function reportItemCount(report: RunReport | null | undefined): number {
  return report?.sections.reduce((sum, section) => sum + section.items.length, 0) ?? 0;
}

/** Wikilink by full path without `.md`, shown with the note name, so it resolves the same from any note. */
function wikilink(path: string): string {
  const bare = path.replace(/\.md$/iu, '');
  const name = bare.slice(bare.lastIndexOf('/') + 1).replace(/[|\]]/gu, ' ');
  return name === bare ? `[[${bare}]]` : `[[${bare}|${name}]]`;
}

/** The result as Markdown for the clipboard: a heading, then each section as a list with links to its notes. */
export function reportMarkdown(report: RunReport, title: string, t: (source: string) => string): string {
  const lines = [`## ${title}`];
  for (const section of report.sections) {
    lines.push('', `### ${t(REPORT_SECTION_LABELS[section.id])}`, '');
    for (const item of section.items) {
      const links = item.notes.map(wikilink).join(' ');
      lines.push(`- ${item.text}${item.reason ? ` — ${item.reason}` : ''}${links ? ` ${links}` : ''}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
