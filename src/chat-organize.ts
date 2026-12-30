// From an answer to organizing (docs/AI-WORKSPACE.md 4.5): the two fixed actions under every answer, what each
// works on, and what it would send beyond what the conversation already sent. The answer is never material: it
// only goes along as a hint of what to focus on. Obsidian-free.

import type { ChatTurn, Conversation } from './chat-conversation';
import { answerText } from './engine/chat';

/** The fixed actions under an answer: compile into the Wiki, distill cards. */
export type AnswerAction = 'wiki-compile' | 'distill-cards';
export const ANSWER_ACTIONS: readonly AnswerAction[] = ['wiki-compile', 'distill-cards'];

/** A note an answer rests on, in the order it was first cited. */
export interface EvidenceNote { path: string; title: string }

export function evidenceNotes(turn: Pick<ChatTurn, 'state' | 'answer'>): EvidenceNote[] {
  if (turn.state !== 'answered' || !turn.answer) return [];
  const notes = new Map<string, EvidenceNote>();
  for (const block of turn.answer.blocks) for (const entry of block.evidence) {
    if (!notes.has(entry.path)) notes.set(entry.path, { path: entry.path, title: entry.title });
  }
  return [...notes.values()];
}

/**
 * Why an evidence note is not Wiki material (docs/AI-WORKSPACE.md 6.1): a topic page or another file in the Wiki
 * folder, a hub, a card, a note excluded from AI, one that is gone, or any other note that is not material.
 */
export type NotMaterial = 'wiki' | 'hub' | 'card' | 'excluded' | 'missing' | 'other';

export interface WikiScope {
  /** Materials to compile: only this answer's evidence that qualifies. */
  materials: string[];
  /** Evidence notes left out, each with its reason, listed for the user. */
  excluded: Array<{ path: string; reason: NotMaterial }>;
}

/** Splits the answer's evidence into Wiki material and the rest; nothing outside the evidence is ever added. */
export function wikiScope(turn: Pick<ChatTurn, 'state' | 'answer'>, judge: (path: string) => NotMaterial | null): WikiScope {
  const scope: WikiScope = { materials: [], excluded: [] };
  for (const { path } of evidenceNotes(turn)) {
    const reason = judge(path);
    if (reason) scope.excluded.push({ path, reason });
    else scope.materials.push(path);
  }
  return scope;
}

/** A note or passage to distill from, as the answer's evidence offers it. */
export interface DistillSource {
  path: string;
  title: string;
  /** The passage the conversation asked about, when its source was a selection; only kept until Obsidian closes. */
  focus?: string;
  section?: string;
}

/**
 * The notes (or passages) an answer can be distilled from: its evidence. A note the turn sent as a selected passage
 * is offered as that passage, so the cards stay with what was asked about.
 */
export function distillScope(turn: Pick<ChatTurn, 'state' | 'answer' | 'passages'>, judge: (path: string) => NotMaterial | null) {
  const sources: DistillSource[] = [];
  const excluded: WikiScope['excluded'] = [];
  for (const { path, title } of evidenceNotes(turn)) {
    const reason = judge(path);
    // A card is distilled already and a note excluded or gone cannot be sent; topic pages and hubs may be distilled.
    if (reason === 'card' || reason === 'excluded' || reason === 'missing') {
      excluded.push({ path, reason });
      continue;
    }
    // The passage this turn sent, never whatever the conversation holds now; once it is lost (after a restart) the
    // source is the whole note, which the scope dialog then names before anything goes.
    const passage = turn.passages?.find((entry) => entry.path === path);
    sources.push({ path, title, ...(passage ? { focus: passage.focus, ...(passage.section ? { section: passage.section } : {}) } : {}) });
  }
  return { sources, excluded };
}

/** Something an organizing action would send that this conversation has not sent yet (docs/AI-WORKSPACE.md 4.1). */
export type ScopeItem =
  | { kind: 'full'; path: string }
  | { kind: 'section'; path: string; section: string }
  | { kind: 'similar-cards' }
  | { kind: 'wiki-topics' };

/** Notes this conversation already sent whole (not as a passage) in an answered turn. */
export function sentInFull(conversation: Pick<Conversation, 'turns'>): Set<string> {
  return new Set(conversation.turns.flatMap((turn) => turn.state === 'answered' ? (turn.sent ?? []).filter((source) => !source.passage).map((source) => source.path) : []));
}

/**
 * What compiling these materials sends beyond the conversation: the full text of each material not yet sent whole,
 * and the titles and managed sections of existing topic pages.
 */
export function wikiAddedScope(conversation: Pick<Conversation, 'turns'>, materials: readonly string[]): ScopeItem[] {
  const full = sentInFull(conversation);
  return [...materials.filter((path) => !full.has(path)).map((path): ScopeItem => ({ kind: 'full', path })), { kind: 'wiki-topics' }];
}

/**
 * What distilling this source sends beyond the conversation: the section around a passage (or the whole note) when
 * it was not sent whole, and excerpts of similar cards.
 */
export function distillAddedScope(conversation: Pick<Conversation, 'turns'>, source: DistillSource): ScopeItem[] {
  const items: ScopeItem[] = [];
  if (!sentInFull(conversation).has(source.path)) {
    items.push(source.focus !== undefined && source.section ? { kind: 'section', path: source.path, section: source.section } : { kind: 'full', path: source.path });
  }
  items.push({ kind: 'similar-cards' });
  return items;
}

/** The answer as a hint of what to focus on: its text only, never its evidence quotes. */
export function answerHint(turn: Pick<ChatTurn, 'answer'>): string {
  return turn.answer ? answerText(turn.answer).trim() : '';
}
