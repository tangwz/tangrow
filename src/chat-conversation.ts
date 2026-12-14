// State of one conversation in the AI panel (docs/AI-WORKSPACE.md 4.1), kept apart from rendering so that later
// steps can store, list and search conversations without touching the view. Obsidian-free.

import { answerText, scopeKey, type ChatApproval, type ChatHistoryEntry, type ChatSource, type SentSummary, type ValidatedAnswer } from './engine/chat';

export type ChatTurnState = 'preparing' | 'generating' | 'answered' | 'stopped' | 'cancelled' | 'error';

export interface ChatTurn {
  id: number;
  question: string;
  state: ChatTurnState;
  started: number;
  /** Start of the model request; unset while the preview waits for the user. */
  generating?: number;
  ended?: number;
  answer?: ValidatedAnswer;
  sent?: SentSummary[];
  error?: string;
  controller: AbortController;
}

export class Conversation {
  sources: ChatSource[] = [];
  readonly turns: ChatTurn[] = [];
  approval: ChatApproval | null = null;
  /** Suggested by the first answer; shown by the conversation list in a later step. */
  title: string | null = null;
  /** A source sent earlier is now excluded from AI: no further turns (docs/AI-WORKSPACE.md 4.4). */
  locked = false;
  /** Estimated tokens of the sources in the last answered turn, for the "Will send" line. */
  sourceTokens = 0;

  /** Adds a source; a note already present is replaced, so a passage and its whole note never both go. */
  addSource(source: ChatSource): void {
    const index = this.sources.findIndex((entry) => entry.path === source.path);
    if (index >= 0) this.sources.splice(index, 1, source);
    else this.sources.push(source);
  }

  removeSource(path: string): void {
    this.sources = this.sources.filter((entry) => entry.path !== path);
  }

  has(path: string): boolean { return this.sources.some((entry) => entry.path === path); }

  get scope(): string { return scopeKey(this.sources); }

  /** Answered turns as question and answer text, oldest first: all of it is sent (decision 5). */
  history(): ChatHistoryEntry[] {
    return this.turns.flatMap((turn) => turn.state === 'answered' && turn.answer ? [{ question: turn.question, answer: answerText(turn.answer) }] : []);
  }

  /** Notes whose text went out in any answered turn; their exclusion later locks the conversation. */
  sentPaths(): string[] {
    return [...new Set(this.turns.flatMap((turn) => turn.state === 'answered' ? (turn.sent ?? []).map((source) => source.path) : []))];
  }

  get firstTurn(): boolean { return !this.turns.some((turn) => turn.state === 'answered'); }

  /** The current sources would be sent again over the same connection without a new preview. */
  followUpWithoutPreview(connection: string | null): boolean {
    return !!this.sources.length && !!this.approval && this.approval.scope === this.scope && connection !== null && this.approval.service === connection;
  }
}
