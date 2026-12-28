import type { BotHost } from './host';
import { AccessChanged } from './access';
import type { DispatchHistory, LoopOutcome, StepRecord } from './loop';
import type { Authorization } from './store';

export type PersistedAccess = (expected?: Authorization) => Authorization | null | undefined;
// An unread entry stands in for a record that could not be read. Its first
// successful read adds the stored thread before anything is written.
interface Entry { thread: Thread; baseline?: string; unread?: boolean }
type PendingWrite = { access: Authorization; state: 'queued' | 'deferred' | 'expired' | 'conflict' | 'failed' };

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
  thread.draft = turn.question;
  thread.selected = turn.selected.slice();
  thread.edited = true;
}

export function withStore(host: BotHost, mode: IDBTransactionMode, run: (store: IDBObjectStore) => void,
  durability: IDBTransactionDurability = 'default', current?: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const vault = host.vaultId();
    const factory = host.databases();
    if (current && !current()) throw new AccessChanged();
    if (!factory) { reject(); return; }
    const request = factory.open('tangrow:bot:v1:' + vault, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      if (current && !current()) request.transaction?.abort();
      else request.result.createObjectStore('threads');
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('threads', mode, { durability });
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve();
        try {
          if (current && !current()) throw new AccessChanged();
          run(tx.objectStore('threads'));
        }
        catch (error) { tx.abort(); throw error; }
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

const retryPrefix = 'retry/';
const chatRetryPrefix = retryPrefix + 'chat/';

function dispatched(turn: Turn) {
  const count = turn?.progress?.step ?? turn?.outcome?.requests ?? 0;
  return Number.isSafeInteger(count) && count > 0;
}

function dispatchedQuestions(thread?: Thread) {
  return thread?.turns.filter(dispatched).map(turn => turn.question).join('\n') ?? '';
}

function lastDispatch(thread?: Thread) {
  if (!Array.isArray(thread?.turns)) return;
  for (let i = thread.turns.length - 1; i >= 0; i--) {
    const turn = thread.turns[i]!;
    if (dispatched(turn) && Number.isFinite(turn.at)) return turn.at;
  }
}

function writeRetry(store: IDBObjectStore, key: string, thread?: Thread) {
  const at = lastDispatch(thread);
  if (at !== undefined) store.put(at, retryPrefix + key);
  return at !== undefined;
}

function recoverInterrupted(thread: Thread) {
  for (const turn of thread.turns) {
    if (!turn.outcome) {
      const last = turn.progress;
      const history = turn.history ?? {
        steps: last ? [last] : [],
        read: last?.sent.filter(part => part.how !== 'title') ?? [],
        listed: last?.sent.filter(part => part.how === 'title') ?? []
      };
      turn.outcome = { state: 'stopped', blocks: [], missing: '', ...history,
        requests: last?.step ?? 0, usage: { input: 0, output: 0 }, dropped: 0 };
      delete turn.history;
      delete turn.progress;
      restoreDraft(thread, turn);
    }
  }
}

function readThread(stored?: Thread) {
  const baseline = JSON.stringify(stored);
  const thread: Thread = stored || { draft: '', selected: [], turns: [] };
  thread.edited ??= !!thread.draft || thread.selected.length > 0;
  recoverInterrupted(thread);
  return { thread, baseline };
}

function adopt(entry: Entry, stored?: Thread) {
  const { thread: previous, baseline } = readThread(stored);
  const { thread } = entry;
  entry.unread = false;
  entry.baseline = baseline;
  // Composers hold this object. Text entered since the failed read is newer.
  thread.turns.unshift(...previous.turns);
  if (thread.edited || thread.draft || thread.selected.length) return;
  thread.draft = previous.draft;
  thread.selected = previous.selected;
  thread.edited = previous.edited;
}

export class Threads {
  private data = new Map<string, Entry>();
  private questions = new Map<string, string>();
  private loading = new Map<string, Promise<Thread>>();
  private retrying = new Set<string>();
  private retriesLoaded = false;
  private writes = Promise.resolve();
  private dirty = new Map<string, PendingWrite>();
  private announced = new Set<string>();
  private closed = false;

  constructor(private host: BotHost, private persisted: PersistedAccess, private changed?: () => void,
    private readonly vault = host.vaultId()) {}

  get failed() {
    return [...this.data.values()].some(value => value.unread) || [...this.dirty.values()].some(write => write.state !== 'queued');
  }

  failedFor(key: string) {
    const pending = this.dirty.get(key);
    return !!this.data.get(key)?.unread || !!pending && pending.state !== 'queued';
  }

  private access(expected?: Authorization) {
    if (this.closed) return null;
    if (this.vault !== this.host.vaultId()) return undefined;
    return this.persisted(expected);
  }

  private current() { return !!this.access(); }

  private async store(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void, current = () => this.current()) {
    if (!current()) throw new AccessChanged();
    await withStore(this.host, mode, run, undefined, current);
  }

  async prepareDelete(id: string, protect: () => Promise<void>) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    if (!this.current() || lastDispatch(await this.read(key)) === undefined) return;
    await protect();
    let marked = false;
    await this.store('readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => { if (this.current()) marked = writeRetry(store, key, read.result); };
    });
    if (marked) this.retrying.add(key);
  }

  async parentSaved(id: string) {
    const key = 'chat/' + id;
    if (!this.retriesLoaded && !this.retrying.has(key)) await this.retryChats();
    if (!this.retrying.delete(key)) return;
    const clear = () => this.store('readwrite', store => { store.delete(retryPrefix + key); });
    try {
      await this.flush();
      await clear().catch(clear);
    } catch (error) {
      this.retrying.add(key);
      throw error;
    }
  }

  async retryChats() {
    const retries: { id: string; at: number }[] = [];
    await this.store('readonly', store => {
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const key of keys.result) {
          if (typeof key !== 'string' || !key.startsWith(chatRetryPrefix)) continue;
          const id = key.slice(chatRetryPrefix.length);
          if (!id || id.includes('/')) continue;
          const retry = store.get(key);
          const read = store.get('chat/' + id);
          read.onsuccess = () => {
            const at = lastDispatch(read.result);
            if (at !== undefined && retry.result === at) retries.push({ id, at });
          };
        }
      };
    });
    if (!this.current()) return [];
    this.retriesLoaded = true;
    for (const { id } of retries) this.retrying.add('chat/' + id);
    return retries;
  }

  async searchQuestions(ids: string[]) {
    const index = this.questions;
    const missing: string[] = [];
    for (const id of ids) {
      const current = this.data.get('chat/' + id);
      if (current && !current.unread) index.set(id, dispatchedQuestions(current.thread));
      else if (current || !index.has(id)) missing.push(id);
    }
    if (missing.length) {
      try {
        await this.store('readonly', store => {
          for (const id of missing) {
            const read = store.get('chat/' + id);
            read.onsuccess = () => {
              const current = this.data.get('chat/' + id);
              index.set(id, dispatchedQuestions(current && !current.unread ? current.thread : read.result));
            };
          }
        });
      } catch { return this.current() ? this.questions : new Map<string, string>(); }
    }
    return this.current() ? this.questions : new Map<string, string>();
  }

  private async read(key: string) {
    let request: IDBRequest<Thread | undefined> | undefined;
    await this.store('readonly', store => { request = store.get(key); });
    return request?.result;
  }

  load(key: string) {
    const existing = this.data.get(key);
    if (existing) {
      const state = this.dirty.get(key)?.state;
      if (state === 'deferred' || state === 'failed') this.save(key);
      if (this.dirty.has(key)) return this.writes.then(() => existing.thread);
      if (existing.unread) return this.reread(key, existing);
      return Promise.resolve(existing.thread);
    }
    const pending = this.loading.get(key);
    if (pending) return pending;
    const read = this.read(key).then(stored => ({ stored, unread: false }), () => ({ stored: undefined, unread: true })).then(({ stored, unread }) => {
      const entry: Entry = { ...readThread(stored), unread };
      if (this.current() && this.loading.get(key) === read) {
        this.data.set(key, entry);
        if (unread) this.announced.add(key);
      }
      return entry.thread;
    }).finally(() => {
      if (this.loading.get(key) === read) this.loading.delete(key);
    });
    this.loading.set(key, read);
    return read;
  }

  private async reread(key: string, entry: Entry) {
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

  save(key: string, needsRetry = false, renewed?: Authorization) {
    const pending = this.dirty.get(key);
    if (this.closed || pending?.state === 'conflict' || pending?.state === 'expired' && !renewed) return;
    const access = renewed ?? pending?.access ?? this.access();
    if (!access) return;
    if (needsRetry) this.retrying.add(key);
    const ticket: PendingWrite = { access, state: 'queued' };
    this.dirty.set(key, ticket);
    this.writes = this.writes.then(async () => {
      const value = this.data.get(key);
      if (this.closed || !value || this.dirty.get(key) !== ticket) return;
      let written: string | undefined;
      let committed = false;
      const { unread } = value;
      const current = () => {
        const grant = this.access(access);
        if (!grant) ticket.state = grant === undefined ? 'deferred' : 'expired';
        return !!grant;
      };
      try {
        await this.store('readwrite', store => {
          const read = store.get(key);
          read.onsuccess = () => {
            if (!current()) { store.transaction.abort(); return; }
            if (value.unread) adopt(value, read.result);
            else if (JSON.stringify(read.result) !== value.baseline) return;
            written = JSON.stringify(value.thread);
            store.put(value.thread, key);
            if (this.retrying.has(key)) writeRetry(store, key, value.thread);
          };
        }, current);
        if (written === undefined) {
          this.dirty.set(key, { access, state: 'conflict' });
        } else {
          committed = true;
          value.baseline = written;
          if (this.dirty.get(key) === ticket) this.dirty.delete(key);
        }
      } catch {
        if (this.closed || this.dirty.get(key) !== ticket) return;
        if (ticket.state === 'queued') ticket.state = 'failed';
      }
      this.announce(key, pending?.state === 'deferred' || !!renewed || unread !== value.unread);
      // "written" is set before the commit, which can still fail. Retrying then would never end.
      if (committed) this.retryFailed();
    });
  }

  // Storage works again, so other threads need not wait for their next edit.
  private retryFailed() {
    for (const [key, { state }] of this.dirty) if (state === 'failed') this.save(key);
  }

  draft(key: string, text: string, selected?: string[]) {
    const thread = this.data.get(key)?.thread;
    if (!thread) return;
    const pending = this.dirty.get(key);
    const renewed = pending && pending.state !== 'conflict' && (pending.state === 'expired' || this.access(pending.access) === null)
      ? this.access() ?? undefined : undefined;
    thread.edited = true;
    thread.draft = text;
    if (selected || renewed) thread.selected = selected?.slice() ?? [];
    this.save(key, false, renewed);
  }

  async forget(id: string) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    // A coordinated caller has already removed the parent. Reject a skipped
    // delete so it can restore the parent before reporting the failure.
    if (!this.current()) throw new AccessChanged();
    const thread = this.data.get(key);
    this.data.delete(key);
    try {
      await this.store('readwrite', store => {
        store.delete(key);
        store.delete(retryPrefix + key);
      });
    } catch (error) {
      if (thread && this.current()) this.data.set(key, thread);
      throw error;
    }
    this.dirty.delete(key);
    this.announced.delete(key);
    this.retrying.delete(key);
    this.questions.delete(id);
  }

  flush() {
    for (const [key, pending] of this.dirty) {
      if ((pending.state === 'deferred' || pending.state === 'failed') && this.access(pending.access)) this.save(key);
    }
    return this.writes;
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
