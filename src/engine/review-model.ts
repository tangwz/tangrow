// Review list logic (docs/AI-ENGINE.md section 6), kept apart from the DOM so defaults and linkage are testable.

import { appendLine, appendToSection, connectionLine } from './markdown-edit';
import { readManagedBlock } from './managed-block';
import { readWikiReceipt } from './wiki-receipt';
import { closeSelection, defaultSelected, riskOf, type RiskTier } from './risk';
import type { Change, Confidence, Proposal } from './types';
import type { ChangeHint } from './registry';

export type ReviewGroup = 'suggested' | 'judge';

export interface ReviewItem {
  change: Change;
  risk: RiskTier;
  group: ReviewGroup;
  /** Depends on a source flagged as containing instruction-like text. */
  suspicious: boolean;
  /** Changes that must be selected with this one: validation prerequisites plus companions from hints. */
  needs: string[];
}

const CONFIDENCE_ORDER: Record<Confidence, number> = { high: 0, medium: 1, low: 2 };

/** A proposed note's body as the user reads it: a Wiki page's receipt is bookkeeping, so it is left out. */
export function newNoteText(change: Extract<Change, { kind: 'create-note' }>): string {
  const block = change.fields.tangrow_kind === 'wiki' ? readManagedBlock(change.body) : null;
  return block ? `${change.body.slice(0, block.start)}${readWikiReceipt(block.content).content}${change.body.slice(block.end)}` : change.body;
}

export interface ReviewInput {
  proposal: Pick<Proposal, 'changes'>;
  sources: ReadonlyArray<{ path: string; suspicious?: boolean }>;
  todayJournal?: string;
  hints?: Record<string, ChangeHint>;
}

/** Items in display order: default-checked first, then "needs your call"; confidence orders each group. */
export function reviewItems(input: ReviewInput): ReviewItem[] {
  const suspicious = new Set(input.sources.filter((source) => source.suspicious).map((source) => source.path));
  const context = input.todayJournal ? { todayJournal: input.todayJournal } : {};
  return input.proposal.changes.map((change, index) => ({
    index,
    item: {
      change,
      risk: riskOf(change, context),
      group: defaultSelected(change, suspicious, context) ? 'suggested' as const : 'judge' as const,
      suspicious: change.sources.some((source) => suspicious.has(source)),
      needs: [...new Set([...(change.requires ?? []), ...(input.hints?.[change.id]?.needs ?? [])])]
    }
  })).sort((left, right) => (left.item.group === right.item.group ? 0 : left.item.group === 'suggested' ? -1 : 1)
    || CONFIDENCE_ORDER[left.item.change.confidence] - CONFIDENCE_ORDER[right.item.change.confidence]
    || left.index - right.index).map(({ item }) => item);
}

/** The starting selection: risk-based defaults, closed over dependencies. */
function linked(items: readonly ReviewItem[]): Change[] {
  return items.map((item) => ({ ...item.change, requires: item.needs }));
}

export function initialSelection(items: readonly ReviewItem[]): Set<string> {
  return closeSelection(linked(items), new Set(items.filter((item) => item.group === 'suggested').map((item) => item.change.id)));
}

export function toggleSelection(items: readonly ReviewItem[], selected: ReadonlySet<string>, id: string, on: boolean): Set<string> {
  return closeSelection(linked(items), selected, { id, on });
}

/**
 * What checking or unchecking one item does to the others, so the review can say it before the user decides
 * (docs/AI-ENGINE.md 6.3): `brings` are the changes checked along with it (everything it needs, transitively),
 * `takes` the changes unchecked along with it (everything that needs it, transitively). Both in display order.
 */
export function linkage(items: readonly ReviewItem[], id: string): { brings: ReviewItem[]; takes: ReviewItem[] } {
  const reach = (start: string, next: (id: string) => readonly string[]): Set<string> => {
    const seen = new Set<string>();
    const pending = [...next(start)];
    while (pending.length) {
      const current = pending.pop()!;
      if (current === start || seen.has(current)) continue;
      seen.add(current);
      pending.push(...next(current));
    }
    return seen;
  };
  const byId = new Map(items.map((item) => [item.change.id, item]));
  const brings = reach(id, (current) => byId.get(current)?.needs ?? []);
  const takes = reach(id, (current) => items.filter((item) => item.needs.includes(current)).map((item) => item.change.id));
  return { brings: items.filter((item) => brings.has(item.change.id)), takes: items.filter((item) => takes.has(item.change.id)) };
}

/** "Create 3, modify 2" for the checked items. */
export function selectionScale(changes: readonly Change[], selected: ReadonlySet<string>): { created: number; modified: number } {
  const chosen = changes.filter((change) => selected.has(change.id));
  const created = new Set(chosen.filter((change) => change.kind === 'create-note').map((change) => change.target));
  const modified = new Set(chosen.filter((change) => change.kind !== 'create-note' && !created.has(change.target)).map((change) => change.target));
  return { created: created.size, modified: modified.size };
}

export interface InsertionPreview {
  /** `section`: end of an existing section; `new-section`: a new section at the end; `end`: end of the note. */
  position: 'task' | 'section' | 'new-section' | 'end' | 'managed-block';
  before: string[];
  added: string[];
  after: string[];
  removed?: string[];
  protected?: boolean;
}

const CONNECTION_ALIASES = ['connection', 'connections', '关联', '观点连接'];

/** Where a body change lands in the current text and what it adds, without the change marker. */
export function insertionPreview(change: Change, body: string, locale: 'zh-CN' | 'en'): InsertionPreview | null {
  if (change.kind === 'update-bot-memory') {
    return { position: 'task', before: [], after: [], removed: change.original ? [change.original] : [], added: change.replacement ? [change.replacement] : [] };
  }
  if (change.kind === 'edit-task') {
    return { position: 'task', before: [], after: [], removed: [change.original], added: [change.replacement] };
  }
  if (change.kind === 'update-managed-block') {
    const block = readManagedBlock(body);
    const lines = (content: string): string[] => content === '' ? [] : content.split(/\r?\n/u);
    return {
      position: 'managed-block', before: [], after: [], protected: !block?.intact,
      removed: block ? lines(readWikiReceipt(block.content).content) : [], added: lines(readWikiReceipt(change.content).content)
    };
  }
  let result: { body: string; inserted: string };
  let position: InsertionPreview['position'];
  if (change.kind === 'add-task') {
    result = appendLine(body, `- [ ] ${change.text}`);
    position = 'end';
  } else if (change.kind === 'append-section' || change.kind === 'add-connection') {
    const fragment = change.kind === 'append-section' ? change.text.replace(/\s+$/u, '') : connectionLine(change, locale);
    result = appendToSection(body, change.heading, fragment, change.kind === 'add-connection' ? CONNECTION_ALIASES : []);
    position = result.inserted === `\n${fragment}` ? 'section' : 'new-section';
  } else return null;
  // The exact insertion point: the only offset where body + inserted reproduces the result.
  let offset = -1;
  for (let at = result.body.indexOf(result.inserted); at >= 0; at = result.body.indexOf(result.inserted, at + 1)) {
    if (result.body.slice(0, at) === body.slice(0, at) && result.body.slice(at + result.inserted.length) === body.slice(at)) { offset = at; break; }
  }
  if (offset < 0) return null;
  const insertedEnd = offset + result.inserted.length;
  const before = body.slice(0, offset).split('\n').filter((line) => line.trim() !== '').slice(-2);
  const added = result.body.slice(offset, insertedEnd).split('\n').filter((line, index, lines) => line !== '' || (index > 0 && index < lines.length - 1));
  const after = body.slice(offset).split('\n').filter((line) => line.trim() !== '').slice(0, 1);
  return { position, before, added, after };
}
