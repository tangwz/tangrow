import type { BotHost } from './host';
import { withStore } from './storage/database';
import type { JournalEvent } from '../engine/journal';

const prefix = 'journal/';
const keyOf = (row: JournalEvent) => prefix + row.day + '/' + row.time + '/' + row.id;

export function journal(host: BotHost, authorization: () => string | undefined) {
  const vault = host.vaultId();
  const grant = () => host.vaultId() === vault ? authorization() : undefined;
  const changes = new EventTarget();
  const unsaved = new Map<string, JournalEvent>();
  let failure: { token: string; reason: 'storage' | 'write' } | undefined;
  let tail = Promise.resolve();

  function currentFailure() {
    return failure && grant() === failure.token ? failure.reason : undefined;
  }

  function report(token: string, reason?: 'storage' | 'write') {
    if (grant() !== token || reason === currentFailure()) return;
    failure = reason ? { token, reason } : undefined;
    changes.dispatchEvent(new Event('change'));
  }

  function accessChanged() {
    const token = grant();
    for (const [key, row] of unsaved) if (row.grant !== token) unsaved.delete(key);
    if (failure && token !== failure.token) {
      failure = undefined;
      changes.dispatchEvent(new Event('change'));
    }
  }

  function subscribe(listener: () => void) {
    changes.addEventListener('change', listener);
    return () => changes.removeEventListener('change', listener);
  }

  // Resolve the companion root at delivery, even for pre-migration engine receipts.
  // Keep the original localized filename so an existing receipt stays idempotent.
  function relocate(row: JournalEvent) {
    const suffix = /\/Bot (?:log|日志)\/\d{4}-\d\d-\d\d\.md$/u;
    const current = host.memory?.path(row.day);
    const name = row.path.match(suffix)?.[0];
    return name && current && suffix.test(current) ? { ...row, path: current.replace(suffix, name) } : row;
  }
  function flush(token: string | undefined) {
    const current = () => !!token && grant() === token;
    const write = async () => {
      if (!token || !current() || !host.memory) return;
      try {
        const pending = [...unsaved.values()].filter(row => row.grant === token);
        if (pending.length) {
          await withStore(host, 'readwrite', store => {
            for (const row of pending) store.put(relocate(row), keyOf(row));
          }, 'strict', current);
          for (const row of pending) unsaved.delete(keyOf(row));
        }
        let keys!: IDBRequest<IDBValidKey[]>;
        await withStore(host, 'readonly', store => {
          keys = store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
        }, undefined, current);
        let failed = false;
        for (const key of keys.result) {
          if (!current()) return;
          let get!: IDBRequest<JournalEvent | undefined>;
          await withStore(host, 'readonly', store => { get = store.get(key); }, undefined, current);
          const row = get.result;
          if (!row || row.grant !== token || !current()) continue;
          try { await host.memory.log(relocate(row)); }
          catch { failed = true; continue; }
          if (!current()) return;
          await withStore(host, 'readwrite', store => { store.delete(key); }, 'strict', current);
        }
        report(token, [...unsaved.values()].some(row => row.grant === token) ? 'storage' : failed ? 'write' : undefined);
      } catch (error) {
        if (!current()) return;
        report(token, 'storage');
        throw error;
      }
    };
    tail = tail.then(write, write);
    return tail;
  }

  function make(event: JournalEvent['event'], source?: { day: string; id: string }) {
    const token = grant();
    if (!token || !host.memory) return;
    const day = source?.day ?? host.today();
    const now = new Date();
    const time = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const path = host.memory.path(day);
    const row: JournalEvent = { id: source?.id ?? crypto.randomUUID().slice(0, 8), path, grant: token, event, day, time };
    return row;
  }
  async function send(row: JournalEvent) {
    const current = () => !!row.grant && grant() === row.grant;
    try {
      await withStore(host, 'readwrite', store => {
        store.put(relocate(row), keyOf(row));
      }, 'strict', current);
      unsaved.delete(keyOf(row));
    } catch (error) {
      if (current()) {
        unsaved.set(keyOf(row), row);
        report(row.grant, 'storage');
      }
      throw error;
    }
    await flush(row.grant);
  }
  async function record(event: JournalEvent['event']) {
    const row = make(event);
    if (row) await send(row);
  }
  function capture() {
    const token = grant();
    if (!token) return;
    return Object.assign(async (event: JournalEvent['event']) => {
      if (token === grant()) await record(event);
    }, { token, flush: () => flush(token),
      make(event: JournalEvent['event'], source?: { day: string; id: string }) {
        return grant() === token ? make(event, source) : undefined;
      },
      async send(row: JournalEvent) {
        // A deferred write must never borrow a newer consent. Rejecting here
        // also keeps the engine's recovery copy until a durable queue commit.
        if (row.grant !== token || grant() !== token) throw new Error('Log access changed');
        await send(structuredClone(row));
      },
      retry(store: IDBObjectStore, row: JournalEvent) {
        if (token === grant() && row.grant === token) store.put(row, keyOf(row));
      },
      stage(store: IDBObjectStore, event: JournalEvent['event']) {
        if (grant() !== token) return;
        const row = make(event);
        if (row?.grant === token) store.put(relocate(row), keyOf(row));
      }
    });
  }
  return {
    record, flush: () => flush(grant()), capture, subscribe, accessChanged,
    get failure() { return currentFailure(); }
  };
}

export type JournalCapture = ReturnType<ReturnType<typeof journal>['capture']>;
