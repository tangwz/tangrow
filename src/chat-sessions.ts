// Conversations of the AI panel (docs/AI-WORKSPACE.md 3.2, 4.4): titles, anchors, the list and its search, the
// single foreground request, and storage. One instance per plugin, shared by the panels of every window of the
// vault, so a conversation shows the same turns wherever it is open and only one place can send at a time.
// Obsidian-free: the plugin passes in the model call, exclusions and the store.

import { Conversation, movePath, type ChatTurn } from './chat-conversation';
import { CHAT_RECORD_VERSION, type ChatAnchor, type ChatRecord, type ChatStore, type StoredTurn } from './chat-store';
import { nextOutcome, sameOutcome, storedRun, withEdits, type ChatRun, type RunRecordView, type RunResult, type RunTextLabels } from './chat-runs';
import { headingTitle } from './markdown-blocks';
import { digest, headingFinder, MAX_QUOTE_CHARS, type ChatSource, type ChatTurnOutcome, type ChatTurnRequest } from './engine/chat';
import { isEffortLevel, type ModelChoice } from './engine/providers/models';

/** Characters of the first question in a provisional title (docs/AI-WORKSPACE.md 3.2 item 1). */
export const PROVISIONAL_QUESTION_CHARS = 16;

export function noteName(path: string): string { return path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, ''); }

/** Count distinct paths: the same note can appear in both history and the current turn. */
export function chatSourceLabels(sources: readonly Pick<ChatSource, 'path' | 'name'>[]): ReadonlyMap<string, string> {
  const labels = new Map(sources.map(({ path, name }) => [path, name]));
  const counts = new Map<string, number>();
  for (const name of labels.values()) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [path, name] of labels) {
    if ((counts.get(name.toLowerCase()) ?? 0) > 1) labels.set(path, path);
  }
  return labels;
}

/** "Anchor · first 16 characters of the question", or the question alone without an anchor. */
export function provisionalTitle(anchor: string | null, question: string): string {
  const head = Array.from(question.replace(/\s+/gu, ' ').trim()).slice(0, PROVISIONAL_QUESTION_CHARS).join('').trimEnd();
  return anchor ? `${anchor} · ${head}` : head;
}

/** The anchor for a source: a passage, a Wiki topic page, a card, or a note. */
export function anchorFor(source: ChatSource, kind: string): ChatAnchor {
  return { path: source.path, kind: source.focus !== undefined ? 'selection' : kind === 'wiki' ? 'topic' : kind === 'card' ? 'card' : 'note' };
}

export class ChatSession extends Conversation {
  title: string | null = null;
  /** The user renamed it; Tangrow no longer changes the title. */
  titleEdited = false;
  anchor: ChatAnchor | null = null;
  created: number;
  /** Last activity: the newest question or answer. */
  updated: number;
  /** An answer arrived while the conversation was open nowhere. */
  unread = false;
  /** The conversation's own model (docs/AI-WORKSPACE.md 4.6); unset until the user picks one or first asks. */
  connection: string | null = null;
  model: string | null = null;
  effort: string | null = null;
  /** Kept in the store: it has had a question. Empty conversations are never stored or listed. */
  stored = false;
  persisted = false;
  declare pendingParent?: boolean;

  constructor(readonly id: string, now: number) {
    super();
    this.created = now;
    this.updated = now;
  }

  /** Notes besides the anchor (sources and notes sent), for "Anchor +1". */
  otherNotes(): string[] { return this.involvedPaths().filter((path) => path !== this.anchor?.path); }

  /** The model this conversation uses, as saved; null until one was picked or the first question went out. */
  choice(): ModelChoice | null {
    if (this.connection === null) return null;
    return { connection: this.connection, model: this.model ?? '', effort: isEffortLevel(this.effort) ? this.effort : null };
  }

  /** The note is this conversation's anchor or one of its sources (now or in an earlier turn). */
  involves(path: string): boolean { return this.anchor?.path === path || this.involvedPaths().includes(path); }
}

/** Related to the open note first, then the most recent activity first; no groups, no pinning, no numbers. */
export function orderSessions<T extends ChatSession>(sessions: readonly T[], current: string | null): T[] {
  const related = (session: ChatSession): number => Number(current !== null && session.involves(current));
  return [...sessions].sort((a, b) => related(b) - related(a) || b.updated - a.updated || b.created - a.created);
}

/** Local search over titles, questions and the names of the notes involved; every word must match. No model call. */
export function matchesSearch(session: ChatSession, query: string, questions = ''): boolean {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return true;
  const names = [...(session.anchor ? [session.anchor.path] : []), ...session.involvedPaths()].map(noteName);
  const text = [session.title ?? '', questions, ...session.turns.map((turn) => turn.question), ...session.runs.map((run) => run.name), ...names].join('\n').toLowerCase();
  return words.every((word) => text.includes(word));
}

/** Characters kept from each end of a long passage; a passage up to MAX_QUOTE_CHARS is kept whole. */
export const PASSAGE_EXCERPT_CHARS = 40;

/** A source as stored: a long passage keeps only its start, end and length, never the selected text in full. */
export function storedSource(source: ChatSource): ChatSource {
  const chars = source.focus === undefined ? [] : Array.from(source.focus);
  if (source.focus === undefined || chars.length <= MAX_QUOTE_CHARS) return source;
  const { focus, ...rest } = source;
  return { ...rest, excerpt: { head: chars.slice(0, PASSAGE_EXCERPT_CHARS).join(''), tail: chars.slice(-PASSAGE_EXCERPT_CHARS).join(''), length: focus.length, digest: digest(focus) } };
}

/** The passage a stored excerpt stands for, as it is in the note now; null when it changed or is gone. */
export function resolveExcerpt(content: string, excerpt: NonNullable<ChatSource['excerpt']>, section: string | undefined): string | null {
  const matches: number[] = [];
  for (let at = content.indexOf(excerpt.head); at >= 0; at = content.indexOf(excerpt.head, at + 1)) {
    // Only the very same text counts: a digest of the whole selection, not just its ends, has to match.
    const candidate = content.slice(at, at + excerpt.length);
    if (candidate.endsWith(excerpt.tail) && digest(candidate) === excerpt.digest) matches.push(at);
  }
  const under = section !== undefined && matches.length > 1 ? headingFinder(content) : null;
  const wanted = headingTitle(section ?? '');
  const start = (under && matches.find((at) => under(at) === wanted)) ?? matches[0];
  return start === undefined ? null : content.slice(start, start + excerpt.length);
}

export function toRecord(session: ChatSession): ChatRecord {
  const turns = session.turns.map((turn): StoredTurn => {
    const stored = {
      id: turn.id, question: turn.question, state: turn.state, started: turn.started,
      ...(turn.generating !== undefined ? { generating: turn.generating } : {}),
      ...(turn.ended !== undefined ? { ended: turn.ended } : {}),
      ...(turn.answer ? { answer: turn.answer } : {}),
      ...(turn.sent ? { sent: turn.sent } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      ...(turn.usage ? { usage: turn.usage } : {})
    };
    // A turn still waiting is saved as it is; reading it back shows it stopped (see readChatRecord).
    return stored as StoredTurn;
  });
  return JSON.parse(JSON.stringify({
    v: CHAT_RECORD_VERSION, id: session.id, title: session.title, titleEdited: session.titleEdited, anchor: session.anchor,
    created: session.created, updated: session.updated, unread: session.unread, sources: session.sources.map(storedSource), approval: session.approval,
    sourceTokens: session.sourceTokens, connection: session.connection, model: session.model, effort: session.effort, turns,
    runs: session.runs.map(storedRun)
  })) as ChatRecord;
}

export function fromRecord(record: ChatRecord): ChatSession {
  const session = new ChatSession(record.id, record.created);
  session.persisted = true;
  Object.assign(session, {
    title: record.title, titleEdited: record.titleEdited, anchor: record.anchor, updated: record.updated, unread: record.unread,
    sources: record.sources, approval: record.approval, sourceTokens: record.sourceTokens, connection: record.connection ?? null, model: record.model, effort: record.effort, stored: true
  });
  for (const turn of record.turns) session.turns.push({ ...turn, controller: new AbortController() });
  for (const run of record.runs ?? []) session.runs.push({ ...run, controller: new AbortController() });
  return session;
}

type RetryChat = { id: string; at: number; title: string };

export interface ChatSessionsDeps {
  forget?(id: string, coordinated: boolean): Promise<void> | undefined;
  prepareDelete?(id: string, protect: () => Promise<void>): Promise<void> | undefined;
  parentSaved?(id: string): Promise<void> | undefined;
  retryWarning?(): void;
  retryChats?(): Promise<RetryChat[]> | undefined;
  searchQuestions?(ids: string[]): Promise<ReadonlyMap<string, string>> | undefined;
  /** Opens the store; null or an error leaves conversations in memory only, with a notice in the panel. */
  store(): ChatStore | null;
  askChat(request: ChatTurnRequest): Promise<ChatTurnOutcome>;
  /** A note's current text, to find a stored passage again; null when the note is gone. */
  read(path: string): Promise<string | null>;
  /** The current exclusion rule: false for notes AI may not read (`tangrow_ai: false`, excluded folders). */
  allowed(): (path: string) => boolean;
  /** Whether a note exists now, for "the original note was deleted". */
  exists(path: string): boolean;
  /** The note's `tangrow_kind`, for the anchor's icon. */
  kind(path: string): string;
  t(source: string, values?: Record<string, string | number>): string;
  describeError(error: unknown): string;
  canOrganize?(): boolean;
  /** Runs an organizing task for the panel (src/main.ts organize): preview, model, proposal; nothing is written. */
  organize?(task: string, path: string | null, options: RunOptions): Promise<{ state: 'proposal' | 'empty' | 'cancelled'; proposalId: string | null; deferred?: number }>;
  /** What a run's proposal shows and which notes it sent, read once the run ends. */
  runResult?(proposalId: string): { result: RunResult; sent: string[] } | null;
  /** The proposal's state in the run records now; null when the records cannot be read. */
  runRecord?(proposalId: string): RunRecordView | null;
  /** Takes a follow-up out of the proposal that suggested it, once it was started. */
  takeFollowUp?(proposalId: string, path: string): Promise<unknown>;
  /** Labels for telling the model about earlier runs (docs/AI-WORKSPACE.md 3.6). */
  runLabels?: RunTextLabels;
  now?(): number;
  id?(): string;
}

/** Progress of an organizing run, as `organize` reports it. */
export type RunStep = { step: 'context'; notes: number; tokens: number; items?: number } | { step: 'generating'; service: string } | { step: 'waiting' };

export interface RunOptions {
  focus?: string;
  section?: string;
  /** An answer as a hint of what to focus on (docs/AI-WORKSPACE.md 4.5). */
  hint?: string;
  /** Notes the hint may carry text of: every note the conversation sent, checked again before the hint goes out. */
  hintPaths?: () => readonly string[];
  /** Wiki: only these materials. */
  scope?: readonly string[];
  signal: AbortSignal;
  onStep(step: RunStep): void;
}

/** What the panel asks to run, and how an empty conversation is named after it (docs/AI-WORKSPACE.md 3.6). */
export interface RunSpec {
  task: string;
  path: string | null;
  name: string;
  focus?: { focus?: string; section?: string };
  /** "Task · object" for a conversation that starts with this run. */
  title: string;
  /** The title once the run knows how many items it covers ("Sort the inbox · 12 items"). */
  countedTitle?(count: number): string;
  /** The task's object, when it is a note. */
  anchor?: ChatAnchor | null;
  capture?: string;
  followUpOf?: string;
  /** Started from this turn's answer: its text goes along as a hint, never as material (docs/AI-WORKSPACE.md 4.5). */
  fromTurn?: number;
  hint?: string;
  /** Wiki materials chosen from the answer's evidence, and the evidence left out (with reasons). */
  scope?: string[];
  excluded?: Array<{ path: string; reason: string }>;
  /**
   * Asks to send more than the conversation already sent (docs/AI-WORKSPACE.md 4.1). False: nothing is sent and the
   * run ends as cancelled; the conversation goes on.
   */
  /** Asks before sending more; the run's stop signal closes the question (nothing is sent). */
  consent?(signal: AbortSignal): Promise<boolean>;
}

/** Why conversations may not be kept: the saved ones could not be read, or the latest change could not be saved. */
export type StorageProblem = 'load' | 'save' | null;

export class ChatSessions {
  private readonly sessions = new Map<string, ChatSession>();
  private readonly listeners = new Set<() => void>();
  /** Which conversation each mounted panel shows; an answer for one shown nowhere marks it unread. */
  private readonly viewers = new Map<object, string>();
  private store: ChatStore | null | undefined;
  private queue: Promise<void> = Promise.resolve();
  private loading?: Promise<void>;
  private clearing?: Promise<'deleted' | 'changed'>;
  private disposed = false;
  loaded = false;
  problem: StorageProblem = null;
  /**
   * The model chosen last in any conversation, which a new conversation starts with (docs/AI-WORKSPACE.md 4.6).
   * After a restart it is the one of the most recently active saved conversation.
   */
  lastChoice: ModelChoice | null = null;
  private lastChoiceAt = -1;
  /** The one foreground conversation request (shared with organizing runs through the plugin). */
  inFlight: { session: ChatSession; turn: ChatTurn; settled?: (turn: ChatTurn) => void } | null = null;
  /** The one foreground organizing run started from a panel (docs/AI-WORKSPACE.md 3.6). */
  running: { session: ChatSession; run: ChatRun } | null = null;

  /** A conversation turn or an organizing run is in the foreground: only one request at a time (section 3.2 item 7). */
  get busy(): { session: ChatSession; turn?: ChatTurn; run?: ChatRun } | null {
    return this.inFlight ? { session: this.inFlight.session, turn: this.inFlight.turn } : this.running ? { session: this.running.session, run: this.running.run } : null;
  }

  constructor(private readonly deps: ChatSessionsDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch (error) { console.error('Tangrow could not update the AI panel', error); }
    }
  }

  /** Saved conversations this version cannot read. They are left alone unless the user confirms deleting them. */
  unreadable: ReadonlySet<string> = new Set();

  private async readSessions(store: ChatStore) {
    const result = await store.load();
    const sessions: ChatSession[] = [];
    let skipped = result.skipped;
    const unreadable = new Set(result.unreadable);
    for (const record of result.records) {
      try {
        const session = fromRecord(record);
        session.runLabels = this.deps.runLabels ?? null;
        sessions.push(session);
      } catch { skipped++; unreadable.add(record.id); }
    }
    this.parentProofs = new Set(result.savedParents);
    this.unreadable = unreadable;
    return { sessions, skipped, unreadable };
  }

  /** Reads the saved conversations once; conversations started meanwhile are kept. */
  load(): Promise<void> {
    this.loading ??= this.enqueue(async (store) => {
      const { sessions, skipped } = await this.readSessions(store);
      this.mergeHistory(sessions);
      if (skipped) console.warn(`Tangrow skipped ${skipped} saved conversations it could not read`);
    }, 'load').then(() => { this.loaded = true; this.syncRuns(); this.notify(); });
    return this.loading;
  }

  private mergeHistory(sessions: ChatSession[], ids?: Set<string>) {
    for (const session of sessions) {
      if (ids?.has(session.id)) continue;
      ids?.add(session.id);
      if (!this.sessions.has(session.id)) {
        this.sessions.set(session.id, session);
        const choice = session.choice();
        // A choice made since start-up is newer than anything saved.
        if (choice && this.lastChoiceAt !== Number.POSITIVE_INFINITY && session.updated > this.lastChoiceAt) {
          this.lastChoice = choice;
          this.lastChoiceAt = session.updated;
        }
      }
    }
  }

  private openStore(): ChatStore | null | undefined {
    if (this.store !== undefined) return this.store;
    try { this.store = this.deps.store(); } catch (error) {
      console.error('Tangrow could not open conversation storage', error);
      return undefined;
    }
    return this.store;
  }

  /** Store work in order, so a late save never brings back a deleted conversation. Failures become a notice. */
  /** Resolves true once the work is done, false if storage failed (or is missing: `ok` says what then counts as done). */
  private enqueue(work: (store: ChatStore) => Promise<void>, kind: 'load' | 'save' = 'save', withoutStore = false): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const next = this.queue.then(async () => {
      const store = this.openStore();
      if (!store) { this.fail(kind); return store === null && withoutStore; }
      try {
        await work(store);
        return true;
      } catch (error) {
        console.error('Tangrow could not use conversation storage', error);
        this.fail(kind);
        return false;
      }
    });
    this.queue = next.then(() => undefined);
    return next;
  }

  private fail(kind: 'load' | 'save'): void {
    if (this.problem === 'load' && kind === 'save') return;
    this.problem = kind;
    this.notify();
  }

  /** Conversations whose latest change could not be written; the notice stays until each is saved or deleted. */
  private readonly unsaved = new Set<string>();

  private saved(id: string, ok: boolean): void {
    if (ok) this.unsaved.delete(id); else this.unsaved.add(id);
    if (!this.unsaved.size && this.problem === 'save') { this.problem = null; this.notify(); }
  }

  private warnedAboutRetries = false;

  // A proof means the ordinary parent did commit. Absence after that point
  // is a deletion, not permission to reconstruct the conversation.
  private parentProofs = new Set<string>();

  private async confirmParents(ids: Iterable<string>, store: ChatStore) {
    if (!this.deps.parentSaved) return true;
    let cleaned = true;
    for (const id of ids) {
      try {
        const clear = this.deps.parentSaved(id);
        if (!clear) continue;
        await clear;
        ownerBot: if (this.parentProofs.has(id)) {
          await store.forgetParent?.(id);
          this.parentProofs.delete(id);
          const session = this.sessions.get(id);
          if (session) session.pendingParent = false;
        }
      } catch { cleaned = false; }
    }
    if (!cleaned && !this.warnedAboutRetries) this.deps.retryWarning?.();
    this.warnedAboutRetries = !cleaned;
    return cleaned;
  }

  private async saveRecord(store: ChatStore, session: ChatSession) {
    try {
      const remember = session.pendingParent;
      await store.put(toRecord(session), remember);
      ownerBot: if (remember) this.parentProofs.add(session.id);
      session.persisted = true;
    } finally {
      if (session.persisted) await this.confirmParents([session.id], store);
    }
  }

  private save(session: ChatSession): void {
    if (!session.stored) return;
    void this.enqueue(async (store) => {
      // Saved as it is when the write runs; a conversation deleted meanwhile stays deleted.
      if (this.sessions.get(session.id) !== session) return;
      await this.saveRecord(store, session);
    }).then((ok) => this.saved(session.id, ok));
  }

  /** Writes back every stored conversation; after the database was deleted while Obsidian ran. */
  restore(): void {
    for (const session of this.sessions.values()) {
      session.persisted = false;
      this.save(session);
    }
  }

  /** Stored conversations, in no particular order. */
  list(): ChatSession[] { return [...this.sessions.values()].filter((session) => session.stored); }

  searchQuestions() { return this.deps.searchQuestions?.(this.list().map(session => session.id)); }

  async refreshHistory() {
    await this.load();
    if (this.clearing || (!this.deps.retryChats && this.problem !== 'load')) return;
    const known = new Set(this.sessions.keys());
    await this.enqueue(async store => {
      let saved = this.problem === 'load' ? await this.completeHistory(store, known) : undefined;
      if (saved) this.notify();
      const retries = await this.deps.retryChats?.();
      if (!retries || (!retries.length && !this.parentProofs.size)) { this.warnedAboutRetries = false; return; }
      saved ??= await this.completeHistory(store, known);
      await this.reconcileHistory(store, known, saved, retries);
      this.notify();
    }, 'load');
  }

  private async completeHistory(store: ChatStore, ids: Set<string>) {
    const { sessions, skipped } = await this.readSessions(store);
    if (skipped) throw new Error('The saved conversation list is incomplete.');
    return this.savedHistory(sessions, ids);
  }

  private savedHistory(sessions: ChatSession[], ids: Set<string>) {
    this.mergeHistory(sessions, ids);
    if (this.problem === 'load') this.problem = this.unsaved.size ? 'save' : null;
    return new Set(sessions.map(session => session.id));
  }

  private async reconcileHistory(store: ChatStore, ids: Set<string>, saved: Set<string>, retries: RetryChat[]) {
    let recovered = false;
    const persisted = new Set(this.parentProofs);
    for (const { id, at, title } of retries) {
      if (saved.has(id) || persisted.has(id)) {
        persisted.add(id);
        continue;
      }
      if (ids.has(id) || this.sessions.has(id)) continue;
      const session = new ChatSession(id, at);
      session.runLabels = this.deps.runLabels ?? null;
      session.title = title;
      session.stored = true;
      ownerBot: session.pendingParent = true;
      this.sessions.set(id, session);
      ids.add(id);
      recovered = true;
    }
    return { recovered, cleaned: await this.confirmParents(persisted, store) };
  }

  get(id: string): ChatSession | undefined { return this.sessions.get(id); }

  /** A new, empty conversation, optionally about these sources; the first one is its anchor. Stored once asked. */
  create(sources: readonly ChatSource[] = []): ChatSession {
    const session = new ChatSession(this.deps.id?.() ?? globalThis.crypto.randomUUID(), this.now());
    session.runLabels = this.deps.runLabels ?? null;
    for (const source of sources) session.addSource(source);
    const first = sources[0];
    if (first) session.anchor = anchorFor(first, this.deps.kind(first.path));
    this.sessions.set(session.id, session);
    return session;
  }

  /** A panel shows this conversation (or none, when it unmounts); showing it clears its unread mark. */
  view(viewer: object, session: ChatSession | null): void {
    if (session) this.viewers.set(viewer, session.id); else this.viewers.delete(viewer);
    if (session?.unread) {
      session.unread = false;
      this.save(session);
      this.notify();
    }
  }

  /** Forgets an empty conversation a panel moved away from; a stored one stays (the panel keeps task-only ones). */
  discard(session: ChatSession): void {
    if (!session.stored && !session.turns.length && !session.runs.length) this.sessions.delete(session.id);
  }

  private shown(session: ChatSession): boolean { return [...this.viewers.values()].includes(session.id); }

  /**
   * A note sent in an earlier turn is excluded from AI now (docs/AI-WORKSPACE.md 4.4). Judged from the notes' current
   * state every time, never from a saved flag, so it also holds after a restart.
   */
  locked(session: ChatSession): boolean {
    const paths = session.sentPaths();
    if (!paths.length) return false;
    const allowed = this.deps.allowed();
    return paths.some((path) => !allowed(path));
  }

  anchorMissing(session: ChatSession): boolean { return !!session.anchor && !this.deps.exists(session.anchor.path); }

  /** Sources were added or removed: saved with the conversation, so reopening it keeps them. */
  changed(session: ChatSession): void {
    this.save(session);
    this.notify();
  }

  /**
   * The user picked a model or thinking level for this conversation: it keeps it, saved with the conversation, and
   * new conversations start with it. A different connection or model shows the full send preview on the next turn,
   * because the approval names the connection and model (src/main.ts askChat).
   */
  choose(session: ChatSession, choice: ModelChoice): void {
    session.connection = choice.connection;
    session.model = choice.model;
    session.effort = choice.effort;
    this.lastChoice = { ...choice };
    this.lastChoiceAt = Number.POSITIVE_INFINITY;
    this.save(session);
    this.notify();
  }

  /** Activity now in a conversation (a task run started in it). */
  touch(session: ChatSession): void { session.updated = this.now(); }

  /** The user's title; from now on Tangrow leaves it alone. A blank title is ignored. */
  rename(session: ChatSession, title: string): void {
    const next = title.replace(/\s+/gu, ' ').trim();
    if (!next || next === session.title) return;
    session.title = next;
    session.titleEdited = true;
    this.save(session);
    this.notify();
  }

  nameFirstQuestion(session: ChatSession, question: string): void {
    const first = session.sources[0];
    if (!session.anchor && first) session.anchor = anchorFor(first, this.deps.kind(first.path));
    if (session.title === null && !session.titleEdited) session.title = provisionalTitle(session.anchor ? noteName(session.anchor.path) : null, question);
  }

  /**
   * Asks in a conversation. Only one request runs in the foreground: while another conversation is generating, the
   * caller offers to wait or to stop it. Resolves with the turn once it is settled (answered, stopped, failed).
   */
  async ask(session: ChatSession, question: string, settled?: (turn: ChatTurn) => void): Promise<ChatTurn | null> {
    if (this.busy || this.disposed) return null;
    const now = this.now();
    const turn: ChatTurn = { id: (session.turns.at(-1)?.id ?? 0) + 1, question, state: 'preparing', started: now, controller: new AbortController() };
    const history = session.history();
    const moves = session.moveCount;
    if (!session.turns.length) this.nameFirstQuestion(session, question);
    session.turns.push(turn);
    session.updated = now;
    session.stored = true;
    this.sessions.set(session.id, session);
    this.inFlight = { session, turn, ...(settled ? { settled } : {}) };
    this.save(session);
    this.notify();
    try {
      if (session.sources.some((source) => source.excerpt && source.focus === undefined)) {
        await this.resolvePassages(session);
        if (turn.controller.signal.aborted) return turn;
      }
      const sources = [...session.sources];
      const outcome = await this.deps.askChat({
        question, sources, history, firstTurn: !history.length, choice: session.choice(),
        approval: session.approval, earlierPaths: session.sentPaths(), currentEarlierPaths: () => session.sentPaths(), currentSources: () => session.sources,
        signal: turn.controller.signal,
        onGenerating: () => {
          if (turn.controller.signal.aborted) return;
          turn.state = 'generating';
          turn.generating = this.now();
          // Once the request is out, a crash must reopen as stopped, not as never sent.
          this.save(session);
          this.notify();
        }
      });
      // A stopped turn was settled by `stop`; a reply that arrives later is dropped.
      if (turn.controller.signal.aborted) return turn;
      turn.ended = this.now();
      if (outcome.state === 'cancelled') turn.state = 'cancelled';
      else if (outcome.state === 'locked') {
        turn.state = 'error';
        turn.error = this.deps.t('A source is now excluded from AI. Start a new conversation to keep asking.');
      } else {
        turn.state = 'answered';
        turn.answer = outcome.answer;
        turn.sent = outcome.sent;
        const passages = sources.flatMap((source) => source.focus !== undefined && outcome.sent.some((sent) => sent.path === source.path && sent.passage)
          ? [{ path: source.path, focus: source.focus, ...(source.section ? { section: source.section } : {}) }] : []);
        if (passages.length) turn.passages = passages;
        if (outcome.usage) turn.usage = outcome.usage;
        // Notes moved while the reply was generating are followed, as for earlier turns.
        session.catchUp(turn, moves);
        session.approval = outcome.approval;
        session.sourceTokens = outcome.sourceTokens;
        if (outcome.answer.title && !session.titleEdited) session.title = outcome.answer.title;
      }
    } catch (error) {
      if (turn.controller.signal.aborted) return turn;
      turn.ended = this.now();
      turn.state = 'error';
      turn.error = this.deps.describeError(error);
    } finally {
      if (this.inFlight?.turn === turn) this.settle(session, turn);
    }
    return turn;
  }

  /** Finds stored passages in their notes again; a passage that changed stops the turn instead of the whole note going. */
  private async resolvePassages(session: ChatSession): Promise<void> {
    const unresolved = () => session.sources.filter((source) => source.excerpt && source.focus === undefined);
    // A note renamed while it is read is read again at its new path, a few times at most.
    for (let attempt = 0; attempt < 3 && unresolved().length; attempt++) {
      for (const source of unresolved()) {
        const content = await this.deps.read(source.path);
        const focus = content === null ? null : resolveExcerpt(content, source.excerpt!, source.section);
        if (focus === null) throw new Error('The selected passage is no longer in this note. Remove it or add the whole note.');
        const { excerpt: _excerpt, ...rest } = source;
        const index = session.sources.findIndex((entry) => entry.path === source.path);
        if (index >= 0 && session.sources[index]?.excerpt) session.sources[index] = { ...rest, focus };
      }
    }
    // A passage that could not be placed is never sent as the whole note.
    if (unresolved().length) throw new Error('The selected passage is no longer in this note. Remove it or add the whole note.');
  }

  /** Stops the foreground turn at once: a late reply is dropped, its usage is still recorded by the engine. */
  stop(turn: ChatTurn): void {
    if (this.inFlight?.turn !== turn) return;
    turn.controller.abort();
    turn.ended = this.now();
    // Before the request went out (the preview was open), nothing was sent.
    turn.state = turn.generating === undefined ? 'cancelled' : 'stopped';
    this.settle(this.inFlight.session, turn);
  }

  private settle(session: ChatSession, turn: ChatTurn): void {
    const settled = this.inFlight?.settled;
    this.inFlight = null;
    if (turn.state === 'answered') {
      session.updated = turn.ended ?? this.now();
      if (!this.shown(session)) session.unread = true;
    }
    this.save(session);
    try { settled?.(turn); } catch (error) { console.error('Tangrow could not finish a conversation turn', error); }
    this.notify();
  }

  /**
   * Runs an organizing task in a conversation (docs/AI-WORKSPACE.md 3.6): the run block joins the conversation and
   * is saved with it, progress, proposal and read-only result included. A conversation that starts with a run is
   * named "Task · object" and anchored on the object. Shares the one foreground request with turns.
   */
  async runTask(session: ChatSession, spec: RunSpec, settled?: (run: ChatRun) => void): Promise<ChatRun | null> {
    const organize = this.deps.organize;
    // A conversation deleted meanwhile (while its capture was saved, say) does not come back.
    if (this.busy || this.disposed || !organize || this.sessions.get(session.id) !== session) return null;
    if (this.deps.canOrganize?.() === false) return null;
    const now = this.now();
    const run: ChatRun = {
      id: (session.runs.at(-1)?.id ?? 0) + 1, task: spec.task, path: spec.path, name: spec.name, state: 'context', started: now, controller: new AbortController(),
      ...(spec.focus ? { focus: spec.focus } : {}), ...(spec.focus?.focus !== undefined ? { passage: true as const } : {}), ...(spec.capture ? { capture: spec.capture } : {}), ...(spec.followUpOf ? { followUpOf: spec.followUpOf } : {}),
      ...(spec.fromTurn !== undefined ? { fromTurn: spec.fromTurn } : {}), ...(spec.scope ? { scope: [...spec.scope] } : {}), ...(spec.excluded?.length ? { excluded: spec.excluded.map((entry) => ({ ...entry })) } : {})
    };
    const named = !session.turns.length && !session.runs.length && session.title === null && !session.titleEdited;
    if (named) {
      session.title = spec.title;
      if (!session.anchor && spec.anchor) session.anchor = spec.anchor;
    }
    session.runs.push(run);
    session.updated = now;
    session.stored = true;
    this.sessions.set(session.id, session);
    this.running = { session, run };
    this.save(session);
    this.notify();
    let moves = session.moveCount;
    try {
      // Nothing goes out until the user agrees to the wider scope; declining leaves the conversation as it was.
      const agreed = spec.consent ? await spec.consent(run.controller.signal) : true;
      // A note or folder renamed while the question was open: the run followed it (`Conversation.rename`), so the
      // action goes to the notes the user chose where they are now, and later moves count from here.
      moves = session.moveCount;
      const outcome = !agreed || run.controller.signal.aborted ? { state: 'cancelled' as const, proposalId: null } : await organize(spec.task, run.path, {
        ...spec.focus,
        // The answer may carry text of any note this conversation sent; each is checked again before the hint goes out.
        ...(spec.hint ? { hint: spec.hint, hintPaths: () => session.sentPaths() } : {}), ...(run.scope ? { scope: run.scope } : {}),
        signal: run.controller.signal,
        onStep: (step) => {
          if (step.step === 'context') {
            run.notes = step.notes;
            run.tokens = step.tokens;
            // Only the title Tangrow gave it, never one the user typed or a later answer's.
            if (named && step.items !== undefined && spec.countedTitle && session.title === spec.title && !session.titleEdited) session.title = spec.countedTitle(step.items);
          } else if (step.step === 'waiting') {
            if (run.generating !== undefined) run.spent = (run.spent ?? 0) + this.now() - run.generating;
            delete run.generating;
            run.state = 'waiting';
          } else {
            run.state = 'generating';
            run.service = step.service;
            run.generating = this.now();
            // Once the request is out, a crash must reopen as stopped, not as never sent.
            this.save(session);
          }
          this.notify();
        }
      });
      run.ended = this.now();
      if (!run.controller.signal.aborted && 'deferred' in outcome && outcome.deferred) run.deferred = outcome.deferred;
      if (run.controller.signal.aborted) run.state = 'stopped';
      else if (outcome.state === 'proposal' && outcome.proposalId) {
        run.state = 'proposal';
        run.proposalId = outcome.proposalId;
        const read = this.deps.runResult?.(outcome.proposalId);
        if (read) {
          run.result = read.result;
          // The records name the notes as they were sent; any moved since (into an excluded folder, say) follow.
          run.sent = session.movedSince(read.sent, moves);
          for (const change of read.result.changes) change.target = session.movedSince([change.target], moves)[0]!;
          for (const section of read.result.report?.sections ?? []) for (const item of section.items) item.notes = session.movedSince(item.notes, moves);
          // The result is history from now on and may draw on notes this conversation never previewed for its own
          // connection: the next turn shows the send preview again (docs/AI-WORKSPACE.md 4.4).
          session.approval = null;
        }
        this.syncRun(run);
      } else run.state = outcome.state === 'proposal' ? 'empty' : outcome.state;
      // Only a run that finished uses up the suggestion; a stopped or cancelled one leaves it to try again.
      if (spec.followUpOf && spec.path && (run.state === 'proposal' || run.state === 'empty')) await this.deps.takeFollowUp?.(spec.followUpOf, spec.path)?.catch(() => null);
    } catch (error) {
      run.ended = this.now();
      run.state = run.controller.signal.aborted ? 'stopped' : 'error';
      run.error = this.deps.describeError(error);
    } finally {
      if (this.running?.run === run) this.running = null;
      session.updated = run.ended ?? this.now();
      if (run.state !== 'cancelled' && !this.shown(session)) session.unread = true;
      this.save(session);
      try { settled?.(run); } catch (error) { console.error('Tangrow could not finish an organizing run', error); }
      this.notify();
    }
    return run;
  }

  /** Stops the foreground run: its request is aborted and nothing it would have proposed is kept. */
  stopRun(run: ChatRun): void {
    if (this.running?.run === run) run.controller.abort();
  }

  /** Reads the proposal's fate from the run records into the block; true when it changed. */
  private syncRun(run: ChatRun): boolean {
    if (!run.proposalId || run.state !== 'proposal') return false;
    const view = this.deps.runRecord?.(run.proposalId);
    if (!view) return false;
    // Items edited in the full review read as edited here, wherever they were applied (docs/AI-WORKSPACE.md 4.5).
    const edited = run.result ? withEdits(run.result, view.edited) : null;
    if (edited) run.result = edited;
    const next = nextOutcome(run.outcome, view, this.now());
    if (sameOutcome(run.outcome, next)) return !!edited;
    run.outcome = next;
    return true;
  }

  /**
   * The run records changed (a proposal applied, dismissed, undone or expired, here, in the review or in another
   * window): every run block follows them, and conversations whose blocks changed are saved.
   */
  syncRuns(): void {
    let changed = false;
    for (const session of this.sessions.values()) {
      let any = false;
      for (const run of session.runs) if (this.syncRun(run)) any = true;
      if (!any) continue;
      changed = true;
      this.save(session);
    }
    if (changed) this.notify();
  }

  private async deleteRecord(session: ChatSession): Promise<boolean> {
    const { id } = session;
    let deleted = false;
    const remove = async (store: ChatStore | null, coordinated = false) => {
      await store?.delete(id, coordinated);
      if (coordinated) this.parentProofs.delete(id);
      session.persisted = false;
      if (this.deps.forget && this.disposed) return false;
      await this.deps.forget?.(id, coordinated);
      return true;
    };
    let saved = true;
    if (session.stored && this.openStore() !== null) {
      saved = await this.enqueue(async store => {
        const preparation = this.deps.prepareDelete?.(id, async () => {
          // Keep an interrupted prepare distinguishable from a committed delete.
          if (await store.protectParent?.(id)) this.parentProofs.add(id);
        });
        await preparation;
        deleted = await remove(store, !!preparation).catch(() => false);
        if (!deleted) {
          ownerBot: if (preparation) session.pendingParent = true;
          await this.saveRecord(store, session);
        }
      });
    } else deleted = await remove(null).catch(() => false);
    if (!deleted && !this.sessions.has(id)) this.sessions.set(id, session);
    this.saved(id, saved);
    return deleted;
  }

  /** Deletes a conversation: its record leaves the store. Notes, proposals, change sets and receipts are untouched. */
  /**
   * Throws when the record could not be removed: the conversation comes back to the list so deleting can be tried
   * again, instead of seeming gone and reappearing after a restart. Without any store it only lived in memory.
   */
  async remove(session: ChatSession): Promise<void> {
    if (this.sessions.get(session.id) !== session) return;
    if (this.inFlight?.session === session) this.stop(this.inFlight.turn);
    if (this.running?.session === session) this.stopRun(this.running.run);
    this.sessions.delete(session.id);
    this.notify();
    if (await this.deleteRecord(session)) return;
    this.notify();
    throw new Error('The conversation could not be deleted on this device. Try again.');
  }

  /** Deletes every conversation of this vault on this device; on a storage failure they all come back, as above. */
  clear(confirmed?: ReadonlySet<string>): Promise<'deleted' | 'changed'> {
    if (this.clearing) return confirmed ? this.clearing.then(() => 'changed' as const) : this.clearing;
    this.clearing = this.clearStored(confirmed && new Set(confirmed)).finally(() => { this.clearing = undefined; });
    return this.clearing;
  }

  private async clearStored(confirmed?: ReadonlySet<string>): Promise<'deleted' | 'changed'> {
    // Saved conversations still loading would otherwise come back after the store is cleared.
    const loading = this.load();
    const targets = new Set(this.list().map(session => session.id));
    let recovered = false;
    let cleaned = true;
    let unreadable: string[] = [];
    const complete = await this.enqueue(async store => {
      const history = await this.readSessions(store);
      // Without names there is nothing to confirm, and without a confirmation nothing unseen is deleted.
      if (history.skipped > history.unreadable.size || (history.skipped && !confirmed)) throw new Error('The saved conversation list is incomplete.');
      unreadable = [...history.unreadable].filter(id => !this.sessions.has(id));
      const saved = this.savedHistory(history.sessions, targets);
      // Their parent record exists: a pending lookup must not bring them back as a new conversation.
      for (const id of history.unreadable) saved.add(id);
      const retries = await this.deps.retryChats?.() ?? [];
      ({ recovered, cleaned } = await this.reconcileHistory(store, targets, saved, retries));
    }, 'load', true);
    await loading;
    const all = new Set([...targets, ...unreadable]);
    const changed = confirmed && (confirmed.size !== all.size || [...all].some(id => !confirmed.has(id)));
    if (complete && (recovered || changed)) {
      this.notify();
      return 'changed';
    }
    if (!complete || !cleaned) throw new Error('The conversations could not be deleted on this device. Try again.');
    if (this.inFlight && targets.has(this.inFlight.session.id)) this.stop(this.inFlight.turn);
    if (this.running && targets.has(this.running.session.id)) this.stopRun(this.running.run);
    const removed = this.list().filter(session => targets.has(session.id));
    for (const session of removed) this.sessions.delete(session.id);
    this.notify();
    if (this.deps.forget) {
      const deleted = await Promise.all(removed.map(session => this.deleteRecord(session)));
      const hidden = await this.enqueue(async store => {
        for (const id of unreadable) {
          // We cannot reconstruct an unreadable parent. Keep its ID available
          // for another confirmed clear if deleting the linked lookup fails.
          await this.deps.forget!(id, false);
          await store.delete(id, true);
        }
      }, 'save', true);
      if (hidden) this.unreadable = new Set();
      if (hidden && deleted.every(Boolean)) return 'deleted';
    } else {
      if (await this.enqueue(store => store.clear(all), 'save', true)) {
        this.unreadable = new Set();
        for (const session of removed) this.saved(session.id, true);
        return 'deleted';
      }
      for (const session of removed) if (!this.sessions.has(session.id)) this.sessions.set(session.id, session);
    }
    this.notify();
    throw new Error('The conversations could not be deleted on this device. Try again.');
  }

  /** A note or folder moved: anchors, sources, sent notes and evidence follow it. */
  renamed(oldPath: string, newPath: string): void {
    let changed = false;
    for (const session of this.sessions.values()) {
      const before = JSON.stringify(toRecord(session));
      session.rename(oldPath, newPath);
      if (session.anchor) session.anchor = { ...session.anchor, path: movePath(session.anchor.path, oldPath, newPath) };
      if (JSON.stringify(toRecord(session)) === before) continue;
      changed = true;
      this.save(session);
    }
    if (changed) this.notify();
  }

  /** A note was deleted: a conversation anchored on it now says so. */
  deleted(path: string): void {
    if ([...this.sessions.values()].some((session) => session.anchor && (session.anchor.path === path || session.anchor.path.startsWith(`${path}/`)))) this.notify();
  }

  /** Waits for writes queued so far (tests, unload). */
  flush(): Promise<void> { return this.queue; }

  dispose(): void {
    if (this.inFlight) this.stop(this.inFlight.turn);
    if (this.running) this.stopRun(this.running.run);
    // Writes already queued (the stopped turn included) still go out before the connection closes.
    void this.queue.then(() => this.store?.close());
    this.disposed = true;
    this.listeners.clear();
  }
}
