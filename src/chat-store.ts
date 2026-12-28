// Where AI panel conversations live (docs/AI-WORKSPACE.md 4.4): this device's IndexedDB, one database per vault,
// never `data.json`, so they are not synced. A record holds the title, anchor, source paths and selected passages,
// questions, answers, evidence (quotes of at most 80 characters), usage, the model and effort chosen for the
// conversation, and the organizing runs started in it; never the full text of a source note. Obsidian-free.

import type { ChatApproval, ChatSource, Evidence, SentSummary, ValidatedAnswer } from './engine/chat';
import { readStoredRun, type StoredRun } from './chat-runs';

export const CHAT_RECORD_VERSION = 1;
const STORE = 'sessions';

/** What a conversation started from (docs/AI-WORKSPACE.md 3.2 item 2); a conversation without sources has none. */
export interface ChatAnchor {
  path: string;
  /** A note, a passage selected in it, a Wiki topic page, or a card. */
  kind: 'note' | 'selection' | 'topic' | 'card';
}

/** As saved; a turn saved while waiting ('preparing', 'generating') reads back as stopped or cancelled. */
export type StoredTurnState = 'answered' | 'stopped' | 'cancelled' | 'error' | 'preparing' | 'generating';

export interface StoredTurn {
  id: number;
  question: string;
  state: StoredTurnState;
  started: number;
  generating?: number;
  ended?: number;
  answer?: ValidatedAnswer;
  sent?: SentSummary[];
  error?: string;
  usage?: { input: number; output: number };
}

export interface ChatRecord {
  v: typeof CHAT_RECORD_VERSION;
  id: string;
  title: string | null;
  /** The user renamed the conversation; Tangrow no longer changes the title. */
  titleEdited: boolean;
  anchor: ChatAnchor | null;
  created: number;
  /** Last activity: the newest question or answer. */
  updated: number;
  /** An answer arrived while the conversation was not open anywhere. */
  unread: boolean;
  sources: ChatSource[];
  approval: ChatApproval | null;
  sourceTokens: number;
  /**
   * The conversation's model (docs/AI-WORKSPACE.md 4.6): connection (service preset or local agent ID), model ID and
   * thinking level. A null connection follows the composer's default; a null effort is the model's default.
   */
  connection?: string | null;
  model: string | null;
  effort: string | null;
  turns: StoredTurn[];
  /**
   * Organizing runs started in the conversation (docs/AI-WORKSPACE.md 3.6): their proposal IDs and what it takes to
   * show their results again, never the text of the notes they sent. Missing in records written before runs were kept.
   */
  runs?: StoredRun[];
}

export interface ChatStore {
  /**
   * Every record of this vault; records that cannot be read are counted, not returned (and left in place).
   * `unreadable` names them, so they can be deleted once the user agrees to that.
   */
  load(): Promise<{ records: ChatRecord[]; skipped: number; unreadable?: string[]; savedParents?: string[] }>;
  put(record: ChatRecord, rememberParent?: boolean): Promise<void>;
  protectParent?(id: string): Promise<boolean>;
  forgetParent?(id: string): Promise<void>;
  delete(id: string, coordinated?: boolean): Promise<void>;
  clear(ids: ReadonlySet<string>): Promise<void>;
  close(): void;
}

// Reading records -----------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const optional = <T>(value: unknown, check: (value: unknown) => value is T): boolean => value === undefined || check(value);

function isSource(value: unknown): value is ChatSource {
  return isRecord(value) && isString(value.path) && isString(value.name) && optional(value.focus, isString) && optional(value.section, isString)
    && (value.excerpt === undefined || (isRecord(value.excerpt) && isString(value.excerpt.head) && isString(value.excerpt.tail) && isTime(value.excerpt.length) && isString(value.excerpt.digest)));
}
function isSent(value: unknown): value is SentSummary {
  return isRecord(value) && isString(value.letter) && isString(value.path) && isString(value.title) && typeof value.passage === 'boolean';
}
function isEvidence(value: unknown): value is Evidence {
  return isRecord(value) && isString(value.source) && isString(value.letter) && isString(value.path) && isString(value.title) && isString(value.quote)
    && (value.section === null || isString(value.section));
}
function isAnswer(value: unknown): value is ValidatedAnswer {
  return isRecord(value) && (value.title === null || isString(value.title)) && typeof value.dropped === 'number' && Array.isArray(value.blocks)
    && value.blocks.every((block) => isRecord(block) && isString(block.text) && Array.isArray(block.evidence) && block.evidence.every(isEvidence));
}
function isApproval(value: unknown): value is ChatApproval {
  return isRecord(value) && isString(value.scope) && isString(value.connection) && isString(value.service) && Array.isArray(value.suspicious) && value.suspicious.every(isString);
}
const TURN_STATES = new Set<string>(['answered', 'stopped', 'cancelled', 'error', 'preparing', 'generating']);
function isTurn(value: unknown): value is StoredTurn {
  return isRecord(value) && Number.isInteger(value.id) && isString(value.question) && isString(value.state) && TURN_STATES.has(value.state) && isTime(value.started)
    && optional(value.generating, isTime) && optional(value.ended, isTime) && optional(value.answer, isAnswer) && optional(value.error, isString)
    && (value.sent === undefined || (Array.isArray(value.sent) && value.sent.every(isSent)))
    && (value.usage === undefined || (isRecord(value.usage) && isTime(value.usage.input) && isTime(value.usage.output)));
}
const ANCHOR_KINDS = new Set<string>(['note', 'selection', 'topic', 'card']);

/**
 * A stored record as this version reads it, or null when it is not one (another version, or damaged). A turn that
 * was still waiting when Obsidian closed is shown as stopped, or as cancelled if its request had not gone out.
 */
export function readChatRecord(value: unknown): ChatRecord | null {
  if (!isRecord(value) || value.v !== CHAT_RECORD_VERSION || !isString(value.id) || !value.id) return null;
  if (!(value.title === null || isString(value.title)) || typeof value.titleEdited !== 'boolean' || typeof value.unread !== 'boolean') return null;
  if (!(value.anchor === null || (isRecord(value.anchor) && isString(value.anchor.path) && isString(value.anchor.kind) && ANCHOR_KINDS.has(value.anchor.kind)))) return null;
  if (!isTime(value.created) || !isTime(value.updated) || !isTime(value.sourceTokens)) return null;
  if (!Array.isArray(value.sources) || !value.sources.every(isSource) || !(value.approval === null || isApproval(value.approval))) return null;
  if (!(value.model === null || isString(value.model)) || !(value.effort === null || isString(value.effort))) return null;
  if (!(value.connection === undefined || value.connection === null || isString(value.connection))) return null;
  if (!Array.isArray(value.turns) || !value.turns.every(isTurn)) return null;
  if (value.runs !== undefined && !Array.isArray(value.runs)) return null;
  const runs: StoredRun[] = [];
  for (const entry of (value.runs as unknown[] | undefined) ?? []) {
    const run = readStoredRun(entry);
    if (!run) return null;
    runs.push(run);
  }
  const turns = (value.turns as StoredTurn[]).map((turn): StoredTurn => {
    if (turn.state !== 'preparing' && turn.state !== 'generating') return turn;
    return { ...turn, state: turn.generating === undefined ? 'cancelled' : 'stopped', ended: turn.ended ?? turn.generating ?? turn.started };
  });
  return { ...(value as unknown as ChatRecord), connection: (value.connection as string | null | undefined) ?? null, turns, runs };
}

// IndexedDB ------------------------------------------------------------------------------------------------------

function request<T>(target: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    target.onsuccess = () => resolve(target.result);
    target.onerror = () => reject(target.error ?? new Error('IndexedDB request failed'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction was aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });
}

export interface IndexedDbChatStoreOptions {
  /**
   * The database had to be created again while Obsidian was running (it was deleted): the caller writes back the
   * conversations it holds, so nothing open is lost.
   */
  onRecreated?(): void;
}

/** The database name for a vault; `vault` is a fingerprint, never a path. */
export function chatDatabaseName(vault: string): string { return `tangrow:chat:v1:${vault}`; }

/**
 * Conversations of one vault in this device's IndexedDB. The connection is opened on first use and opened again
 * after it closes (another window upgrading or deleting the database); a database newer than this version is
 * left alone and reported as an error.
 */
export function indexedDbChatStore(factory: IDBFactory, vault: string, options: IndexedDbChatStoreOptions = {}): ChatStore {
  const name = chatDatabaseName(vault);
  let connection: Promise<IDBDatabase> | null = null;
  let opened = false;

  const open = (): Promise<IDBDatabase> => {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      let created = false;
      let open: IDBOpenDBRequest;
      try { open = factory.open(name, 1); } catch (error) { reject(error); return; }
      open.onupgradeneeded = () => {
        created = true;
        open.result.createObjectStore(STORE, { keyPath: 'id' });
      };
      open.onerror = () => reject(open.error ?? new Error('IndexedDB could not be opened'));
      open.onblocked = () => reject(new Error('IndexedDB is blocked by another window'));
      open.onsuccess = () => {
        const db = open.result;
        // Let another window delete or upgrade the database; the next call opens it again.
        db.onversionchange = () => { db.close(); connection = null; };
        db.onclose = () => { connection = null; };
        const recreated = created && opened;
        opened = true;
        resolve(db);
        if (recreated) options.onRecreated?.();
      };
    });
    const pending = connection;
    pending.catch(() => { if (connection === pending) connection = null; });
    return pending;
  };

  /** Runs one transaction; a connection that closed underneath is opened once more. */
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T> | T): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const db = await open();
      let tx: IDBTransaction;
      try { tx = db.transaction(STORE, mode); } catch (error) {
        connection = null;
        if (attempt === 0) continue;
        throw error;
      }
      const finished = done(tx);
      finished.catch(() => undefined);
      try {
        const result = await work(tx.objectStore(STORE));
        await finished;
        return result;
      } catch (error) {
        // A synchronous error scheduling the second request must not
        // commit the first half of a paired write.
        try { tx.abort(); } catch { /* Already aborted or finished. */ }
        throw error;
      }
    }
  };

  // Array keys are disjoint from string session ids. A parent write and its
  // temporary proof must commit together, even if the second database fails.
  const proof = (id: string) => ['saved-parent', id];
  const result: ChatStore = {
    async load() {
      const values = await run('readonly', (store) => request(store.getAll()));
      const records: ChatRecord[] = [];
      const savedParents: string[] = [];
      const unreadable: string[] = [];
      let skipped = 0;
      for (const value of values) {
        if (Array.isArray(value?.id) && value.id.length === 2 && value.id[0] === 'saved-parent' && typeof value.id[1] === 'string') {
          savedParents.push(value.id[1]);
          continue;
        }
        const record = readChatRecord(value);
        if (record) records.push(record);
        else {
          skipped++;
          if (typeof value?.id === 'string') unreadable.push(value.id);
        }
      }
      return { records, skipped, ...(unreadable.length ? { unreadable } : {}), ...(savedParents.length ? { savedParents } : {}) };
    },
    put: (record, rememberParent) => run('readwrite', store => {
      store.put(record);
      ownerBot: if (rememberParent) store.put({ id: proof(record.id) });
    }),
    delete: (id, coordinated) => run('readwrite', store => {
      store.delete(id);
      // A coordinated deletion must remain recoverable if its second
      // transaction and the subsequent parent repair both abort.
      ownerBot: if (coordinated) store.delete(proof(id));
    }),
    clear: ids => run('readwrite', store => { for (const id of ids) store.delete(id); }),
    close() {
      const current = connection;
      connection = null;
      void current?.then((db) => db.close(), () => undefined);
    }
  };
  ownerBot: result.protectParent = id => run('readwrite', async store => {
    if (await request(store.getKey(id)) === undefined) return false;
    store.put({ id: proof(id) });
    return true;
  });
  ownerBot: result.forgetParent = id => run('readwrite', store => { store.delete(proof(id)); });
  return result;
}

/** A store that keeps nothing beyond memory; for tests and as the fallback when IndexedDB is missing. */
export function memoryChatStore(): ChatStore & { records: Map<string, ChatRecord> } {
  const records = new Map<string, ChatRecord>();
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  return {
    records,
    load: async () => ({ records: [...records.values()].map(copy), skipped: 0 }),
    put: async (record) => { records.set(record.id, copy(record)); },
    delete: async (id) => { records.delete(id); },
    clear: async ids => { for (const id of ids) records.delete(id); },
    close: () => undefined
  };
}
