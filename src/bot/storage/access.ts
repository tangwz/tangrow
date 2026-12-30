import { revisionOfParts } from '../../engine/revision';
import type { AccessRecord } from '../host';

// The browser writes localStorage out seconds after a change. If the app is killed in between, the next start
// would read a permission the user has just taken back. This record is committed at once and says which earlier
// states no longer hold. It has its own database because removing Candy deletes the other one.
interface Entry {
  /** Digests of states that must never apply again. */
  gone: string[];
  /** Digests of earlier states that nothing has been taken away from yet. */
  past: string[];
  /** The last state the user chose. */
  now: unknown;
}
interface Change { key: string; before: string; after: string; now: unknown; tighter: boolean }

const digest = (value: unknown) => revisionOfParts(null, '', JSON.stringify(value ?? null));
const digests = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
// Far more changes than anyone makes before the browser writes localStorage out.
const KEPT = 200;

/** The database opens, but a row is not one this release wrote. Later formats need a new database version. */
export class DamagedAccess extends Error {}

function read(value: unknown): Entry | undefined {
  if (value === undefined) return;
  const entry = value as Entry | null;
  if (!entry || !digests(entry.gone) || !digests(entry.past)) throw new DamagedAccess();
  return entry;
}

async function transact(factory: IDBFactory | undefined, vault: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
  if (!factory) throw new Error('IndexedDB unavailable');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('tangrow:bot-access:v1:' + vault, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('local');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('local', mode, { durability: 'strict' });
      tx.onabort = () => reject(tx.error ?? new DamagedAccess('Access record could not be read'));
      tx.oncomplete = () => resolve();
      run(tx.objectStore('local'));
    });
  } finally { db.close(); }
}

/** Starts over from everything known to be outdated: what is left of the row, and what this session has replaced. */
function salvage(value: unknown, seen: readonly string[]): Entry {
  const { gone, past } = (value ?? {}) as Partial<Record<'gone' | 'past', unknown>>;
  return { gone: [gone, past, seen].flat().filter(item => typeof item === 'string').slice(-KEPT), past: [], now: null };
}

/**
 * Several quick changes may share a transaction. They are applied in order, on what other windows recorded.
 * Only a removal passes what this session has seen, and may replace a row that cannot be read.
 */
function edit(store: IDBObjectStore, key: string, changes: Change[], seen?: readonly string[]) {
  const request = store.get(key);
  request.onsuccess = () => {
    try {
      let entry: Entry;
      try { entry = read(request.result) ?? { gone: [], past: [], now: null }; }
      catch (error) {
        if (!seen) throw error;
        entry = salvage(request.result, seen);
      }
      for (const { before, after, now, tighter } of changes) {
        const past = [...entry.past, before];
        // An undone extension returns to a state that was there before.
        const other = (item: string) => item !== after;
        entry.gone = (tighter ? [...entry.gone, ...past] : entry.gone).filter(other).slice(-KEPT);
        entry.past = (tighter ? [] : past).filter(other).slice(-KEPT);
        entry.now = now;
      }
      store.put(entry, key);
    } catch { store.transaction.abort(); }
  };
}

/** Changes are applied to localStorage first and take effect at once. Nothing waits for this record, except a removal. */
export function accessRecord(databases: () => IDBFactory | undefined, vault: () => string): AccessRecord {
  let waiting: (Change & { vault: string })[] = [];
  let tail = Promise.resolve();
  const seen: typeof waiting = [];
  const flush = async (replace: readonly string[] = []) => {
    while (waiting[0] || replace.length) {
      const target = waiting[0]?.vault ?? vault();
      const changes = waiting.filter(change => change.vault === target);
      const replaced = target === vault() ? replace : [];
      await transact(databases(), target, 'readwrite', store => {
        for (const key of new Set([...replaced, ...changes.map(change => change.key)])) {
          const own = (item: Change & { vault: string }) => item.vault === target && item.key === key;
          edit(store, key, changes.filter(own), replaced.includes(key) ? seen.filter(own).map(item => item.before) : undefined);
        }
      });
      if (replaced.length) replace = [];
      waiting = waiting.filter(change => !changes.includes(change));
    }
  };
  const next = (replace?: readonly string[]) => tail = tail.catch(() => {}).then(() => flush(replace));
  return {
    keep(key, before, now, tighter) {
      const change = { vault: vault(), key, before: digest(before), after: digest(now), now: now ?? null, tighter };
      if (change.before === change.after) return;
      waiting.push(change);
      seen.push(change);
      // A failed change stays in line for the next one. Until then localStorage alone decides, as before.
      next().catch(error => console.error('Tangrow could not record a Bot access change', error));
    },
    kept: replace => waiting.length || replace ? next(replace) : tail
  };
}

/** The states to use instead of outdated ones. Rejects when a record exists and cannot be read. */
export async function supersededAccess(factory: IDBFactory, vault: string, states: () => Record<string, unknown>) {
  const result = new Map<string, unknown>();
  // Without a record, as before Candy is set up or its access first changes, there is nothing to look at or create.
  if (factory.databases && !(await factory.databases()).some(db => db.name === 'tangrow:bot-access:v1:' + vault)) return result;
  await transact(factory, vault, 'readonly', store => {
    for (const [key, state] of Object.entries(states())) {
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          const entry = read(request.result);
          // A state this record has never seen is newer, for example from an older release. It stands.
          if (entry?.gone.includes(digest(state))) result.set(key, entry.now);
        } catch { store.transaction.abort(); }
      };
    }
  });
  return result;
}
