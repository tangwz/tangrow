import type { BotHost } from './host';
import { withStore } from './threads';
import type { JournalEvent } from '../engine/journal';

const prefix = 'journal/';
export function journal(host: BotHost, grant: () => string | undefined) {
  let tail = Promise.resolve();
  // Resolve the companion root at delivery, even for pre-migration engine receipts.
  // Keep the original localized filename so an existing receipt stays idempotent.
  function relocate(row: JournalEvent) {
    const suffix = /\/Bot (?:log|日志)\/\d{4}-\d\d-\d\d\.md$/u;
    const current = host.memory?.path(row.day);
    const name = row.path.match(suffix)?.[0];
    return name && current && suffix.test(current) ? { ...row, path: current.replace(suffix, name) } : row;
  }
  function flush() {
    const write = async () => {
      const token = grant();
      if (!token || !host.memory) return;
      let keys!: IDBRequest<IDBValidKey[]>;
      await withStore(host, 'readonly', store => {
        keys = store.getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
      });
      for (const key of keys.result) {
        if (grant() !== token) return;
        let get!: IDBRequest<JournalEvent | undefined>;
        await withStore(host, 'readonly', store => { get = store.get(key); });
        const row = get.result;
        if (!row || row.grant !== token || grant() !== token) continue;
        try { await host.memory.log(relocate(row)); }
        catch { continue; }
        await withStore(host, 'readwrite', store => { store.delete(key); });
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
    await withStore(host, 'readwrite', store => {
      if (grant() === row.grant) store.put(relocate(row), prefix + row.day + '/' + row.time + '/' + row.id);
    }, 'strict');
    await flush();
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
    }, { token, make, send, flush,
      retry(store: IDBObjectStore, row: JournalEvent) {
        if (token === grant() && row.grant === token) store.put(row, prefix + row.day + '/' + row.time + '/' + row.id);
      },
      stage(store: IDBObjectStore, event: JournalEvent['event']) {
        if (grant() !== token) return;
        const row = make(event);
        if (row?.grant === token) store.put(relocate(row), prefix + row.day + '/' + row.time + '/' + row.id);
      }
    });
  }
  return { record, flush, capture };
}

export type JournalCapture = ReturnType<ReturnType<typeof journal>['capture']>;
