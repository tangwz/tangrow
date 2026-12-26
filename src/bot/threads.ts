import type { BotHost } from './host';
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

export function withStore(host: BotHost, mode: IDBTransactionMode, run: (store: IDBObjectStore) => void, durability: IDBTransactionDurability = 'default') {
  return new Promise<void>((resolve, reject) => {
    const factory = host.databases();
    if (!factory) { reject(); return; }
    const request = factory.open('tangrow:bot:v1:' + host.vaultId(), 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore('threads');
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('threads', mode, { durability });
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve();
        try { run(tx.objectStore('threads')); }
        catch (error) { tx.abort(); throw error; }
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

const retryPrefix = 'retry/';
const chatRetryPrefix = retryPrefix + 'chat/';

async function transaction(host: BotHost, key: string, value?: Thread, needsRetry = false) {
  let read: IDBRequest<Thread | undefined> | undefined;
  await withStore(host, value === undefined ? 'readonly' : 'readwrite', store => {
    if (value) {
      store.put(value, key);
      if (needsRetry) writeRetry(store, key, value);
    } else read = store.get(key);
  });
  return read?.result;
}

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
  private generation = 0;
  failed = false;

  constructor(private host: BotHost) {}

  async prepareDelete(id: string, protect: () => Promise<void>) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    // The parent can still be deleted in another build after this step.
    // Never mark a retry until its existing ordinary parent is accounted for.
    if (lastDispatch(await transaction(this.host, key)) === undefined) return;
    await protect();
    let marked = false;
    await withStore(this.host, 'readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => { marked = writeRetry(store, key, read.result); };
    });
    if (marked) this.retrying.add(key);
  }

  async parentSaved(id: string) {
    const key = 'chat/' + id;
    if (!this.retriesLoaded && !this.retrying.has(key)) await this.retryChats();
    if (!this.retrying.delete(key)) return;
    const clear = () => withStore(this.host, 'readwrite', store => { store.delete(retryPrefix + key); });
    try {
      await this.flush();
      await clear().catch(clear);
    } catch (error) {
      this.retrying.add(key);
      throw error;
    }
  }

  async retryChats() {
    const ticket = this.generation;
    const retries: { id: string; at: number }[] = [];
    await withStore(this.host, 'readonly', store => {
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
    if (ticket !== this.generation) return [];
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
        await withStore(this.host, 'readonly', store => {
          for (const id of missing) {
            const read = store.get('chat/' + id);
            read.onsuccess = () => index.set(id, dispatchedQuestions(this.data.get('chat/' + id) ?? read.result));
          }
        });
      } catch { return this.questions; }
    }
    return this.questions;
  }

  load(key: string) {
    const existing = this.data.get(key);
    if (existing) return Promise.resolve(existing);
    const pending = this.loading.get(key);
    if (pending) return pending;
    const ticket = this.generation;
    const read = transaction(this.host, key).catch(() => {
      if (this.generation === ticket) this.failed = true;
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
      if (this.generation === ticket) {
        this.loading.delete(key);
        this.data.set(key, thread);
        if (interrupted) this.save(key);
      }
      return thread;
    });
    this.loading.set(key, read);
    return read;
  }

  save(key: string, needsRetry = false) {
    if (needsRetry) this.retrying.add(key);
    const ticket = this.generation;
    this.writes = this.writes.then(async () => {
      const value = this.data.get(key);
      if (ticket === this.generation && value && !this.failed) await transaction(this.host, key, value, this.retrying.has(key));
    }).catch(() => { if (ticket === this.generation) this.failed = true; });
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
    const thread = this.data.get(key);
    const ticket = this.generation;
    this.data.delete(key);
    try {
      await withStore(this.host, 'readwrite', store => {
        store.delete(key);
        store.delete(retryPrefix + key);
      });
    } catch (error) {
      if (thread && ticket === this.generation) this.data.set(key, thread);
      throw error;
    }
    this.retrying.delete(key);
    this.questions.delete(id);
  }

  flush() { return this.writes; }

  clear() {
    this.generation++;
    this.data.clear();
    this.questions = new Map();
    this.loading.clear();
    this.retrying.clear();
    this.retriesLoaded = false;
    this.failed = false;
  }
}
