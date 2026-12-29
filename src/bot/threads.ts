import { AccessChanged } from './access';
import { withStore } from './storage/database';
import { joinThreads } from './thread-merge';
import { PAGE_SIZE, ThreadSession, type Entry, type Snapshot, type Thread, type Turn } from './thread-session';

export { restoreDraft, type PersistedAccess, type Thread, type Turn } from './thread-session';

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

// Keep the existing database/version and string keys for ordinary lookups.
// A single transaction migrates legacy 'main' into a small header and immutable
// positions. The header's random revision guards drafts, streaming and clears.
const head = ['main-thread', 'draft'];
const keyAt = (position: number) => ['main-thread', position];
type Header = Omit<Thread, 'turns'> & { revision: string; count: number };
function header(thread: Thread, count: number): Header {
  return { draft: thread.draft, selected: thread.selected, edited: thread.edited, count, revision: crypto.randomUUID() };
}

function validDraft(draft: Header | Thread | undefined) {
  return typeof draft?.draft === 'string' && Array.isArray(draft.selected);
}

function validHeader(meta: Header | undefined) {
  return !!meta && validDraft(meta) && Number.isSafeInteger(meta.count) && meta.count >= 0
    && typeof meta.revision === 'string' && meta.revision.length > 0;
}

const isRecord = (value: unknown): boolean => !!value && typeof value === 'object';

function validLegacy(thread: Thread | undefined) {
  return validDraft(thread) && Array.isArray(thread!.turns) && thread!.turns.every(isRecord);
}

// Both formats exist after an older build ran on migrated data. Only opening
// the thread joins them. Anything else stops and leaves both as they are.
function withMain(store: IDBObjectStore, current: () => boolean, next: (meta?: Header, legacy?: Thread) => void,
  join = false, damaged = () => store.transaction.abort()) {
  const old = store.get('main');
  const read = store.get(head);
  read.onsuccess = () => {
    const meta = read.result as Header | undefined;
    const legacy = old.result as Thread | undefined;
    if (!current() || (meta !== undefined && legacy !== undefined && !join)) {
      store.transaction.abort();
      return;
    }
    if ((meta !== undefined && !validHeader(meta)) || (legacy !== undefined && !validLegacy(legacy))) {
      damaged();
      return;
    }
    next(meta, legacy);
  };
}

function readPage(store: IDBObjectStore, before: number, from = Math.max(0, before - PAGE_SIZE),
  damaged = () => store.transaction.abort()): Turn[] {
  const turns: Turn[] = [];
  for (let index = from; index < before; index++) {
    const read = store.get(keyAt(index));
    read.onsuccess = () => {
      if (!isRecord(read.result)) damaged();
      else turns.push(read.result);
    };
  }
  return turns;
}

// Some IndexedDB hosts omit the global range API.
function mainKeys(from: IDBValidKey, to: IDBValidKey) {
  return typeof IDBKeyRange === 'undefined' ? undefined : IDBKeyRange.bound(from, to, false, true);
}

// The header and its turns are always written together. A turn at or after the
// header's count means that the header was lost: a new answer could not be saved.
function findStray(store: IDBObjectStore, count: number, damaged: () => void) {
  const range = mainKeys(keyAt(count), [head[0]!, '']);
  const keys = range ? store.getAllKeys(range, 1) : store.getAllKeys();
  keys.onsuccess = () => {
    if (keys.result.some(key => Array.isArray(key) && key[0] === head[0] && Number(key[1]) >= count)) damaged();
  };
}

export class Threads extends ThreadSession {
  private retriesLoaded = false;
  private damaged = false;

  /** The stored main conversation was found damaged. It stays as it is until the user clears it. */
  get mainDamaged() { return this.damaged && !!this.data.get('main')?.unread; }

  /** Text entered since then exists only in memory, so a clear must not discard it. */
  get unsavedDamage() { return this.mainDamaged && this.unsavedMain(); }

  private unsavedMain() {
    const thread = this.data.get('main')?.thread;
    return !!thread && (!!thread.edited || thread.turns.length > 0);
  }

  private async store(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void, current = () => this.current()) {
    if (!current()) throw new AccessChanged();
    await withStore(this.host, mode, run, undefined, current);
  }

  async prepareDelete(id: string, protect: () => Promise<void>) {
    const key = 'chat/' + id;
    await this.loading.get(key);
    await this.flush();
    if (!this.current() || lastDispatch((await this.read(key)).stored) === undefined) return;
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
      const keys = store.getAllKeys(typeof IDBKeyRange === 'undefined' ? undefined :
        IDBKeyRange.bound(chatRetryPrefix, chatRetryPrefix + '\uffff'));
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

  protected async read(key: string, current = () => this.current()): Promise<Snapshot> {
    if (key !== 'main') {
      let request!: IDBRequest<Thread | undefined>;
      await this.store('readonly', store => { request = store.get(key); }, current);
      return { stored: request.result, baseline: JSON.stringify(request.result), first: 0 };
    }
    let snapshot: Snapshot = { first: 0 };
    await this.store('readwrite', store => {
      const damaged = () => {
        this.damaged = true;
        store.transaction.abort();
      };
      withMain(store, current, (meta, legacy) => {
        findStray(store, meta?.count ?? 0, damaged);
        const show = ({ revision, count, ...draft }: Header, turns: Turn[]) => {
          snapshot = { first: Math.max(0, count - PAGE_SIZE), baseline: revision, stored: { ...draft, turns } };
        };
        if (!legacy) {
          if (meta) show(meta, readPage(store, meta.count, undefined, damaged));
          return;
        }
        const saved = meta ? readPage(store, meta.count, 0, damaged) : [];
        // Runs after the reads above, in the transaction that also removes the old record.
        store.get(head).onsuccess = () => {
          if (!current()) { store.transaction.abort(); return; }
          const thread = meta ? joinThreads({ ...meta, turns: saved }, legacy) : legacy;
          const next = header(thread, thread.turns.length);
          store.put(next, head);
          thread.turns.forEach((turn, index) => {
            if (index >= saved.length) store.add(turn, keyAt(index));
            else if (turn !== saved[index]) store.put(turn, keyAt(index));
          });
          store.delete('main');
          show(next, thread.turns.slice(-PAGE_SIZE));
        };
      }, true, damaged);
    }, current);
    this.damaged = false;
    return snapshot;
  }

  protected async page(before: number, revision: string, current: () => boolean) {
    let turns: Turn[] = [];
    await this.store('readonly', store => withMain(store, current, meta => {
      if (!meta || meta.revision !== revision || before > meta.count) store.transaction.abort();
      else turns = readPage(store, before);
    }), current);
    return turns;
  }

  protected async write(key: string, entry: Entry, current: () => boolean) {
    let written: string | undefined;
    await this.store('readwrite', store => {
      if (key === 'main') return withMain(store, current, (meta, legacy) => {
        if (legacy || meta?.revision !== entry.baseline) return;
        const { thread, first, changed } = entry;
        const count = first + thread.turns.length;
        const old = meta?.count ?? 0;
        if (count < old || (changed?.from ?? count) > old) return;
        const draft = header(thread, count);
        store.put(draft, head);
        for (let i = changed?.from ?? count; i < count; i++) {
          const turn = thread.turns[i - first]!;
          if (i < old) store.put(turn, keyAt(i));
          else store.add(turn, keyAt(i));
        }
        written = draft.revision;
      });
      const read = store.get(key);
      read.onsuccess = () => {
        if (!current()) { store.transaction.abort(); return; }
        if (JSON.stringify(read.result) !== entry.baseline) return;
        written = JSON.stringify(entry.thread);
        store.put(entry.thread, key);
        if (this.retrying.has(key)) writeRetry(store, key, entry.thread);
      };
    }, current);
    return written;
  }

  // Another running instance may clear the thread after the provider is
  // selected but before the actual dispatch. Check the committed revision
  // for every step without fetching any turn or retrying a failed write.
  async sameMain(thread: Thread) {
    await this.writes;
    const current = () => this.owns('main', thread) && !this.mainConflict;
    const entry = this.data.get('main');
    if (!entry || !current() || entry.unread) return false;
    let match = false;
    await this.store('readonly', store => withMain(store, current, (meta, legacy) => {
      match = !legacy && meta?.revision === entry.baseline;
    }), current);
    return match && current();
  }

  // Only an explicit, device-local "clear all" confirmation covers the main
  // thread. Never clear the rest of the shared store, including assignment and
  // retry records. An older build may have left its own 'main' after migration.
  reviewClear(idle: () => boolean) {
    const access = this.access();
    const edits = this.mainEdits;
    const current = () => !!access && !!this.access(access) && edits === this.mainEdits && idle();
    const inspect = async (expected?: string, remove = false) => {
      let stamp: string | undefined;
      if (!current() || this.dirty.has('main') || this.loading.has('main')) return;
      await this.store(remove ? 'readwrite' : 'readonly', store => {
        const legacy = store.get('main');
        const draft = store.get(head);
        // This range covers only the header and its numbered positions.
        const range = remove ? mainKeys([head[0]!], [head[0]!, []]) : undefined;
        const keys = remove && !range ? store.getAllKeys() : undefined;
        (keys ?? draft).onsuccess = () => {
          const entry = this.data.get('main');
          if (!current() || this.dirty.has('main') || this.loading.has('main')) return;
          if (entry?.unread) {
            // The thread could not be opened, so the two formats were not
            // joined. Explicit deletion is possible if the record is damaged
            // or we can now identify both, and there are no unsaved local edits.
            if (this.unsavedMain() || !this.mainDamaged && (!validHeader(draft.result) || !validDraft(legacy.result)
              || !Array.isArray(legacy.result.turns))) return;
          } else if (entry && entry.baseline !== draft.result?.revision) return;
          const now = JSON.stringify([draft.result?.revision, legacy.result]);
          if (expected !== undefined && now !== expected) return;
          stamp = now;
          if (!remove) return;
          store.delete('main');
          if (range) store.delete(range);
          else for (const key of keys!.result) if (Array.isArray(key) && key[0] === head[0]) store.delete(key);
        };
      }, current);
      return stamp;
    };
    const snapshot = (async () => {
      await this.loading.get('main');
      await this.flush();
      // Another window may have cleared the damage and started again.
      const entry = this.data.get('main');
      if (entry && this.mainDamaged) await this.reread('main', entry);
      return inspect();
    })().catch(() => undefined);
    return async (remove: boolean) => {
      const expected = await snapshot;
      if (!expected || !current()) return false;
      if (!remove) return (await inspect(expected)) === expected && current();
      let deleted = false;
      this.writes = this.writes.then(async () => {
        if (await inspect(expected, true) !== expected) return;
        deleted = true;
        this.damaged = false;
        const entry = this.data.get('main');
        if (!entry) return;
        // A composer can still receive a new keystroke during commit. Keep
        // that draft and serialize its queued write after this transaction.
        const { thread } = entry;
        if (this.mainEdits === edits) Object.assign(thread, { draft: '', selected: [], edited: false });
        thread.turns = [];
        this.data.set('main', { thread, first: 0 });
        this.announced.delete('main');
      }).catch(() => {});
      await this.writes;
      return deleted;
    };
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

}
