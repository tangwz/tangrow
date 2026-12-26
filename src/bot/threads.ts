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

function transaction(host: BotHost, key: string, value?: Thread | null) {
  return new Promise<Thread | undefined>((resolve, reject) => {
    const factory = host.databases();
    if (!factory) { reject(); return; }
    const request = factory.open('tangrow:bot:v1:' + host.vaultId(), 1);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => request.result.createObjectStore('threads');
    request.onsuccess = () => {
      const db = request.result;
      try {
        const tx = db.transaction('threads', value !== undefined ? 'readwrite' : 'readonly');
        const store = tx.objectStore('threads');
        const operation = value === null ? store.delete(key) : value ? store.put(value, key) : store.get(key);
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(value ? undefined : operation.result);
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export class Threads {
  private data = new Map<string, Thread>();
  private loading = new Map<string, Promise<Thread>>();
  private writes = Promise.resolve();
  private generation = 0;
  failed = false;

  constructor(private host: BotHost) {}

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

  save(key: string) {
    const ticket = this.generation;
    this.writes = this.writes.then(async () => {
      const value = this.data.get(key);
      if (ticket === this.generation && value && !this.failed) await transaction(this.host, key, value);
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

  async forget(key: string) {
    await this.loading.get(key);
    this.data.delete(key);
    await transaction(this.host, key, null);
  }

  flush() { return this.writes; }

  clear() {
    this.generation++;
    this.data.clear();
    this.loading.clear();
    this.failed = false;
  }
}
