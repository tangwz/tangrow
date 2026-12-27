import type { BotHost } from './host';
import { AccessChanged } from './access';
import type { DispatchHistory, LoopOutcome, StepRecord } from './loop';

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
  existingVault?: string, current?: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const vault = existingVault ?? host.vaultId();
    const factory = host.databases();
    if (current && !current()) throw new AccessChanged();
    if (!factory) { reject(); return; }
    const request = factory.open('tangrow:bot:v1:' + vault, 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      if (existingVault !== undefined || current && !current()) request.transaction?.abort();
      else request.result.createObjectStore('threads');
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('threads', mode);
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

export class Threads {
  private data = new Map<string, Thread>();
  private questions = new Map<string, string>();
  private loading = new Map<string, Promise<Thread>>();
  private retrying = new Set<string>();
  private retriesLoaded = false;
  private writes = Promise.resolve();
  private dirty = new Map<string, symbol>();
  private deferred = new Set<string>();
  private closed = false;
  failed = false;

  constructor(private host: BotHost, private persisted: () => boolean, private readonly vault = host.vaultId()) {}

  private current() { return !this.closed && this.vault === this.host.vaultId() && this.persisted(); }

  private async store(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
    if (!this.current()) throw new AccessChanged();
    await withStore(this.host, mode, run, undefined, () => this.current());
  }

  async prepareDelete(id: string) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    if (!this.current()) return;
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
      if (current) index.set(id, dispatchedQuestions(current));
      else if (!index.has(id)) missing.push(id);
    }
    if (missing.length) {
      try {
        await this.store('readonly', store => {
          for (const id of missing) {
            const read = store.get('chat/' + id);
            read.onsuccess = () => index.set(id, dispatchedQuestions(this.data.get('chat/' + id) ?? read.result));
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
      if (this.current() && this.deferred.delete(key)) this.save(key);
      return Promise.resolve(existing);
    }
    const pending = this.loading.get(key);
    if (pending) return pending;
    const read = this.read(key).catch(() => {
      if (this.current() && this.loading.get(key) === read) this.failed = true;
    }).then(stored => {
      const thread: Thread = stored || { draft: '', selected: [], turns: [] };
      thread.edited ??= !!thread.draft || thread.selected.length > 0;
      let interrupted = false;
      for (const turn of thread.turns) {
        if (!turn.outcome) {
          interrupted = true;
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
      if (this.current() && this.loading.get(key) === read) {
        this.data.set(key, thread);
        if (interrupted) this.save(key);
      }
      return thread;
    }).finally(() => {
      if (this.loading.get(key) === read) this.loading.delete(key);
    });
    this.loading.set(key, read);
    return read;
  }

  save(key: string, needsRetry = false) {
    this.deferred.delete(key);
    if (needsRetry) this.retrying.add(key);
    const ticket = Symbol();
    this.dirty.set(key, ticket);
    this.writes = this.writes.then(async () => {
      const value = this.data.get(key);
      if (this.closed || !value || this.failed) return;
      try {
        await this.store('readwrite', store => {
          store.put(value, key);
          if (this.retrying.has(key)) writeRetry(store, key, value);
        });
        if (this.dirty.get(key) === ticket) this.dirty.delete(key);
      } catch {
        if (this.current()) this.failed = true;
        else if (!this.closed && this.vault !== this.host.vaultId() && this.dirty.get(key) === ticket) this.deferred.add(key);
      }
    });
  }

  draft(key: string, text: string, selected?: string[]) {
    const thread = this.data.get(key);
    if (!thread) return;
    thread.edited = true;
    thread.draft = text;
    if (selected) thread.selected = [...selected];
    this.save(key);
  }

  async forget(id: string) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    if (!this.current()) return;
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
    this.retrying.delete(key);
    this.questions.delete(id);
  }

  flush() {
    if (this.deferred.size && this.current()) for (const key of this.deferred) this.save(key);
    return this.writes;
  }

  owns(key: string, thread: Thread) {
    return this.current() && this.data.get(key) === thread;
  }

  refresh() {
    for (const key of this.data.keys()) {
      if (!this.dirty.has(key)) this.data.delete(key);
    }
    this.questions = new Map();
    this.loading.clear();
  }

  close() { this.closed = true; }
}
