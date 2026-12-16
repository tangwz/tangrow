// State of one conversation in the AI panel (docs/AI-WORKSPACE.md 4.1), kept apart from rendering. Titles, anchors,
// storage and the list are in chat-sessions.ts. Obsidian-free.

import { answerText, scopeKey, type ChatApproval, type ChatHistoryEntry, type ChatSource, type SentSummary, type ValidatedAnswer } from './engine/chat';
import { runHistory, type ChatRun, type RunTextLabels } from './chat-runs';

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
  /**
   * Not stored: the passages this turn sent, as they were sent, so an organizing action on its answer works on the
   * passage the answer drew on even after the conversation's sources change (docs/AI-WORKSPACE.md 4.5).
   */
  passages?: Array<{ path: string; focus: string; section?: string }>;
  error?: string;
  /** Tokens the provider reported for this turn's request. */
  usage?: { input: number; output: number };
  controller: AbortController;
}

export function movePath(path: string, oldPath: string, newPath: string): string {
  return path === oldPath ? newPath : path.startsWith(`${oldPath}/`) ? `${newPath}${path.slice(oldPath.length)}` : path;
}

function followMoves(turn: ChatTurn, moves: ReadonlyArray<readonly [string, string]>): void {
  if (!moves.length) return;
  const moved = (path: string): string => moves.reduce((current, [from, to]) => movePath(current, from, to), path);
  if (turn.sent) turn.sent = turn.sent.map((source) => ({ ...source, path: moved(source.path) }));
  if (turn.passages) turn.passages = turn.passages.map((passage) => ({ ...passage, path: moved(passage.path) }));
  if (turn.answer) turn.answer = { ...turn.answer, blocks: turn.answer.blocks.map((block) => ({ ...block, evidence: block.evidence.map((entry) => ({ ...entry, path: moved(entry.path) })) })) };
}

export class Conversation {
  sources: ChatSource[] = [];
  readonly turns: ChatTurn[] = [];
  /** Organizing runs started in this conversation (docs/AI-WORKSPACE.md 3.6), shown and kept with its turns. */
  readonly runs: ChatRun[] = [];
  /** Labels for telling the model about earlier runs; without them runs are left out of the history. */
  runLabels: RunTextLabels | null = null;
  approval: ChatApproval | null = null;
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

  /**
   * Follows a note or folder that moved, so sources, what earlier turns sent and their evidence keep naming the
   * note itself: the exclusion check before each turn then sees where it lives now, and a different note that later
   * takes the old path is not mistaken for it.
   */
  rename(oldPath: string, newPath: string): void {
    this.moves.push([oldPath, newPath]);
    const name = (path: string): string => path.replace(/^.*\//u, '').replace(/\.md$/iu, '');
    const moved = (path: string): string => movePath(path, oldPath, newPath);
    this.sources = this.sources.map((entry) => entry.path === oldPath ? { ...entry, path: newPath, name: name(newPath) } : { ...entry, path: moved(entry.path) });
    for (const turn of this.turns) followMoves(turn, [[oldPath, newPath]]);
    for (const run of this.runs) {
      if (run.path !== null) run.path = moved(run.path);
      if (run.capture !== undefined) run.capture = moved(run.capture);
      if (run.sent) run.sent = run.sent.map(moved);
      if (run.scope) run.scope = run.scope.map(moved);
      if (run.excluded) run.excluded = run.excluded.map((entry) => ({ ...entry, path: moved(entry.path) }));
      // The saved result opens and links its notes where they are now.
      if (run.result) {
        for (const change of run.result.changes) change.target = moved(change.target);
        for (const section of run.result.report?.sections ?? []) for (const item of section.items) item.notes = item.notes.map(moved);
      }
      // So do the links under an applied or undone set ("Open the result", items undo left alone).
      for (const set of run.outcome?.sets ?? []) {
        if (set.targets) set.targets = set.targets.map(moved);
        if (set.skippedItems) set.skippedItems = set.skippedItems.map((item) => ({ ...item, target: moved(item.target) }));
      }
    }
  }

  /** Every move so far, in order; a turn that was generating while notes moved catches up with `catchUp`. */
  private readonly moves: Array<[string, string]> = [];
  get moveCount(): number { return this.moves.length; }

  /**
   * Applies the moves made since `since` to a turn whose reply arrived after them: its request named the notes by
   * their old paths, so what it sent and its evidence are moved like the rest of the conversation.
   */
  catchUp(turn: ChatTurn, since: number): void { followMoves(turn, this.moves.slice(since)); }

  /** Paths as they are after the moves made since `since`. */
  movedSince(paths: readonly string[], since: number): string[] {
    const moves = this.moves.slice(since);
    return paths.map((path) => moves.reduce((current, [from, to]) => movePath(current, from, to), path));
  }

  has(path: string): boolean { return this.sources.some((entry) => entry.path === path); }

  get scope(): string { return scopeKey(this.sources); }

  /**
   * Answered turns as question and answer text, oldest first: all of it is sent (decision 5). A run with a result is
   * an earlier turn too, so its result can be asked about (docs/AI-WORKSPACE.md 3.6).
   */
  history(): ChatHistoryEntry[] {
    const labels = this.runLabels;
    const entries: Array<{ at: number; entry: ChatHistoryEntry }> = [
      ...this.turns.flatMap((turn) => turn.state === 'answered' && turn.answer ? [{ at: turn.started, entry: { question: turn.question, answer: answerText(turn.answer) } }] : []),
      ...(labels ? this.runs.flatMap((run) => {
        const entry = runHistory(run, labels);
        return entry ? [{ at: run.started, entry }] : [];
      }) : [])
    ];
    return entries.sort((a, b) => a.at - b.at).map(({ entry }) => entry);
  }

  /** Every note the conversation involves: its sources, the notes earlier turns sent, and what its runs worked on. */
  involvedPaths(): string[] {
    return [...new Set([
      ...this.sources.map((source) => source.path),
      ...this.turns.flatMap((turn) => (turn.sent ?? []).map((source) => source.path)),
      ...this.runs.flatMap((run) => [...(run.path !== null ? [run.path] : []), ...(run.sent ?? [])])
    ])];
  }

  /**
   * Notes whose text went out in an answered turn, or in a run whose result is part of the history; their exclusion
   * later locks the conversation.
   */
  sentPaths(): string[] {
    return [...new Set([
      ...this.turns.flatMap((turn) => turn.state === 'answered' ? (turn.sent ?? []).map((source) => source.path) : []),
      ...this.runs.flatMap((run) => run.state === 'proposal' && run.result ? run.sent ?? [] : [])
    ])];
  }

  get firstTurn(): boolean { return !this.turns.some((turn) => turn.state === 'answered'); }

  /** The current sources would be sent again over the same connection without a new preview. */
  followUpWithoutPreview(connection: string | null): boolean {
    return !!this.sources.length && !!this.approval && this.approval.scope === this.scope && connection !== null && this.approval.service === connection;
  }
}
