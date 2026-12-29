import type { BotHost } from './host';
import type { DispatchHistory, LoopOutcome, StepRecord } from './loop';
import type { Authorization } from './store';

export type PersistedAccess = (expected?: Authorization) => Authorization | null | undefined;
// An unread entry stands in for a record that could not be read. Its first
// successful read adds the stored thread before anything is written.
export interface Entry {
  thread: Thread;
  baseline?: string;
  unread?: boolean;
  first: number;
  // Only a turn append, progress or completion dirties rows. An ordinary
  // draft save never inspects previous text or serialized answers.
  changed?: { from: number };
  expanded?: boolean;
}
export const PAGE_SIZE = 20;
export type Snapshot = { stored?: Thread; baseline?: string; first: number };
type PendingWrite = { access: Authorization; state: 'queued' | 'retrying' | 'deferred' | 'expired' | 'conflict' | 'failed' };

export interface Turn {
  question: string;
  at: number;
  connection: string;
  selected: string[];
  folders?: string[];
  change?: string;
  progress?: StepRecord;
  history?: DispatchHistory;
  outcome?: LoopOutcome;
}

export interface Thread {
  draft: string;
  selected: string[];
  edited?: boolean;
  turns: Turn[];
}

export function restoreDraft(thread: Thread, turn: Turn) {
  if (thread.edited || thread.draft || thread.selected.length || thread.turns.at(-1) !== turn) return;
  thread.draft = turn.question ?? '';
  thread.selected = turn.selected.slice();
  thread.edited = true;
}

// Ordinary conversations save the entire array. If a recovered turn cannot
// be displayed, keep its original for saving and retry the same view on redraw.
export const recoveries = new WeakMap<Turn, { original: Turn; recovered: Turn }>();

function recoverInterrupted(thread: Thread) {
  for (const [index, turn] of thread.turns.entries()) {
    if (turn?.outcome) continue;
    try {
      const { progress: last, history, ...question } = turn;
      const dispatch = history ?? {
        steps: last ? [last] : [],
        read: last?.sent.filter(part => part.how !== 'title') ?? [],
        listed: last?.sent.filter(part => part.how === 'title') ?? []
      };
      const recovered: Turn = { ...question, selected: question.selected.slice(), outcome: { state: 'stopped', blocks: [], missing: '', ...dispatch,
        requests: last?.step ?? 0, usage: { input: 0, output: 0 }, dropped: 0 } };
      restoreDraft(thread, turn);
      const pair = { original: turn, recovered };
      recoveries.set(turn, pair).set(recovered, pair);
      thread.turns[index] = recovered;
    } catch { /* Leave unreadable progress intact for the view. */ }
  }
}

function readThread({ stored, baseline, first }: Snapshot) {
  const thread: Thread = stored || { draft: '', selected: [], turns: [] };
  thread.edited ??= !!thread.draft || thread.selected.length > 0;
  recoverInterrupted(thread);
  return { thread, baseline, first };
}

function adopt(entry: Entry, stored: Snapshot) {
  const { thread: previous, baseline, first } = readThread(stored);
  entry.first = first;
  if (entry.changed) entry.changed.from += first + previous.turns.length;
  const { thread } = entry;
  entry.unread = false;
  entry.baseline = baseline;
  // Composers hold this object. Text entered since the failed read is newer.
  // A pending draft can save the adopted turns before their first render.
  thread.turns.unshift(...previous.turns.map(turn => recoveries.get(turn)?.original ?? turn));
  if (thread.edited || thread.draft || thread.selected.length) return;
  thread.draft = previous.draft;
  thread.selected = previous.selected;
  thread.edited = previous.edited;
}

export abstract class ThreadSession {
  protected abstract read(key: string, current?: () => boolean): Promise<Snapshot>;
  protected abstract write(key: string, entry: Entry, current: () => boolean): Promise<string | undefined>;
  protected abstract page(before: number, revision: string, current: () => boolean): Promise<Turn[]>;

  protected data = new Map<string, Entry>();
  protected questions = new Map<string, string>();
  protected loading = new Map<string, Promise<Thread>>();
  protected retrying = new Set<string>();
  protected writes = Promise.resolve();
  protected mainEdits = 0;
  protected dirty = new Map<string, PendingWrite>();
  protected announced = new Set<string>();
  private closed = false;
  private recheckMain = false;

  constructor(protected host: BotHost, private persisted: PersistedAccess, protected changed?: () => void,
    private readonly vault = host.vaultId()) {}

  get mainConflict() { return this.dirty.get('main')?.state === 'conflict'; }

  get failed() {
    return [...this.data.values()].some(value => value.unread) || [...this.dirty.values()].some(write => write.state !== 'queued');
  }

  failedFor(key: string) {
    const pending = this.dirty.get(key);
    return !!this.data.get(key)?.unread || !!pending && pending.state !== 'queued';
  }

  protected access(expected?: Authorization) {
    if (this.closed) return null;
    if (this.vault !== this.host.vaultId()) return undefined;
    return this.persisted(expected);
  }

  protected current() { return !!this.access(); }

  load(key: string) {
    const existing = this.data.get(key);
    const refresh = key === 'main' && this.recheckMain && !this.dirty.has(key);
    if (key === 'main') this.recheckMain = false;
    if (existing && !refresh) {
      const state = this.dirty.get(key)?.state;
      if (state === 'deferred' || state === 'failed') this.queue(key);
      if (this.dirty.has(key)) return this.writes.then(() => existing.thread);
      if (existing.unread) return this.reread(key, existing);
      return Promise.resolve(existing.thread);
    }
    if (refresh) this.data.delete(key);
    const pending = this.loading.get(key);
    if (pending) return pending;
    const read = this.read(key).catch(() => undefined).then(snapshot => {
      const unread = !snapshot;
      const entry: Entry = { ...readThread(snapshot ?? { first: 0 }), unread };
      if (this.current() && this.loading.get(key) === read) {
        // Keep the original composer object across a clean remount (including
        // IME blur) only when the persisted version is still the same.
        if (refresh && existing && snapshot && existing.baseline === snapshot.baseline) {
          entry.thread = Object.assign(existing.thread, entry.thread);
        }
        this.data.set(key, entry);
        if (unread) this.announced.add(key);
        else this.announced.delete(key);
      }
      return entry.thread;
    }).finally(() => {
      if (this.loading.get(key) === read) this.loading.delete(key);
    });
    this.loading.set(key, read);
    return read;
  }

  protected async reread(key: string, entry: Entry) {
    const stored = await this.read(key).then(value => ({ value }), () => undefined);
    if (stored && entry.unread && this.current() && this.data.get(key) === entry) {
      adopt(entry, stored.value);
      this.announce(key);
    }
    return entry.thread;
  }

  // Repeated failures while typing must not redraw the feed for every key.
  private announce(key: string, always = false) {
    const failed = this.failedFor(key);
    if (failed === this.announced.has(key) && !always) return;
    if (failed) this.announced.add(key);
    else this.announced.delete(key);
    if (this.current()) this.changed?.();
  }

  save(key: string, needsRetry = false) {
    if (needsRetry) this.retrying.add(key);
    const entry = this.data.get(key);
    if (key === 'main' && entry && entry.thread.turns.length) {
      this.mainEdits++;
      entry.changed = { from: entry.changed?.from ?? entry.first + entry.thread.turns.length - 1 };
    }
    this.queue(key);
  }

  private queue(key: string, renewed?: Authorization) {
    const pending = this.dirty.get(key);
    if (this.closed || pending?.state === 'conflict' || pending?.state === 'expired' && !renewed) return;
    const access = renewed ?? pending?.access ?? this.access();
    if (!access) return;
    // A redraw must still show the failed save until the latest write commits.
    const retry = (pending?.state === 'failed' || pending?.state === 'retrying') && !renewed && !this.data.get(key)?.unread;
    const ticket: PendingWrite = { access, state: retry ? 'retrying' : 'queued' };
    this.dirty.set(key, ticket);
    this.writes = this.writes.then(async () => {
      const value = this.data.get(key);
      if (this.closed || !value || this.dirty.get(key) !== ticket) return;
      let committed = false;
      const { unread } = value;
      const current = () => {
        const grant = this.access(access);
        if (!grant) ticket.state = grant === undefined ? 'deferred' : 'expired';
        return !!grant;
      };
      try {
        if (value.unread) {
          const prior = await this.read(key, current);
          if (!current() || this.data.get(key) !== value) throw new Error('Access changed');
          if (value.unread) adopt(value, prior);
        }
        const changed = value.changed;
        const written = await this.write(key, value, current);
        if (written === undefined) {
          this.dirty.set(key, { access, state: 'conflict' });
        } else {
          committed = true;
          value.baseline = written;
          if (value.changed === changed) {
            value.changed = undefined;
            if (key === 'main' && !value.expanded && value.thread.turns.length > PAGE_SIZE) {
              const excess = value.thread.turns.length - PAGE_SIZE;
              value.thread.turns.splice(0, excess);
              value.first += excess;
            }
          }
          if (this.dirty.get(key) === ticket) this.dirty.delete(key);
        }
      } catch {
        if (this.closed || this.dirty.get(key) !== ticket) return;
        if (ticket.state === 'queued' || ticket.state === 'retrying') ticket.state = 'failed';
      }
      this.announce(key, pending?.state === 'deferred' || !!renewed || unread !== value.unread);
      // A put can succeed but its commit fail. Retry only after an actual commit.
      if (committed) this.retryFailed();
    });
  }

  // Storage works again, so other threads need not wait for their next edit.
  private retryFailed() {
    for (const [key, { state }] of this.dirty) if (state === 'failed') this.queue(key);
  }

  draft(key: string, text: string, selected?: string[]) {
    const thread = this.data.get(key)?.thread;
    if (!thread) return;
    if (key === 'main') this.mainEdits++;
    const pending = this.dirty.get(key);
    const renewed = pending && pending.state !== 'conflict' && (pending.state === 'expired' || this.access(pending.access) === null)
      ? this.access() ?? undefined : undefined;
    thread.edited = true;
    thread.draft = text;
    if (selected || renewed) thread.selected = selected?.slice() ?? [];
    this.queue(key, renewed);
  }

  hasEarlier(thread: Thread) {
    const entry = this.data.get('main');
    return this.current() && entry?.thread === thread && entry.first > 0;
  }

  async earlier(thread: Thread, matches?: (turn: Turn) => boolean) {
    await this.flush();
    const entry = this.data.get('main');
    const access = this.access();
    if (!entry || entry.thread !== thread || !entry.first || !entry.baseline || !access) return false;
    const { first, baseline } = entry;
    const current = () => !!this.access(access) && this.data.get('main') === entry && entry.first === first
      && entry.baseline === baseline && !this.dirty.has('main');
    for (let end = first; end > 0; end -= PAGE_SIZE) {
      const turns = await this.page(end, baseline, current);
      if (!current()) throw new Error('Conversation changed');
      if (matches) {
        if (turns.some(matches)) return true;
      } else {
        recoverInterrupted({ draft: '', selected: [], edited: true, turns });
        entry.first -= turns.length;
        entry.expanded = true;
        thread.turns.unshift(...turns);
        return true;
      }
    }
    return false;
  }

  flush() {
    for (const [key, pending] of this.dirty) {
      if ((pending.state === 'deferred' || pending.state === 'failed') && this.access(pending.access)) this.queue(key);
    }
    return this.writes;
  }

  releaseMain() {
    this.recheckMain = true;
    this.loading.delete('main');
  }

  owns(key: string, thread: Thread) {
    return this.current() && this.data.get(key)?.thread === thread;
  }

  refresh(mounted: ReadonlySet<string>) {
    // Mounted composers hold the Thread itself. Keep their object and its
    // baseline together, including a read still pending at authorization time.
    for (const [key, { thread }] of this.data) {
      if (!mounted.has(key) && !this.dirty.has(key)) { this.data.delete(key); continue; }
      // Detach the cancelled request before restoring its draft. A late
      // provider response must not mutate the mounted thread after renewal.
      const last = thread.turns.at(-1);
      if (last && !last.outcome) {
        thread.turns[thread.turns.length - 1] = { ...last };
        recoverInterrupted(thread);
      }
    }
    this.questions = new Map();
    for (const key of this.loading.keys()) if (!mounted.has(key)) this.loading.delete(key);
  }

  close() { this.closed = true; }
}
