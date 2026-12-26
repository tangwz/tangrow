import type { BotHost } from './host';
import { withStore } from './threads';
import type { JournalEvent } from '../engine/journal';

const prefix = 'journal/';
export function journal(host: BotHost, grant: () => string | undefined) {
  let tail = Promise.resolve();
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
        try { await host.memory.log(row); }
        catch { continue; }
        await withStore(host, 'readwrite', store => { store.delete(key); });
      }
    };
    tail = tail.then(write, write);
    return tail;
  }

  async function record(event: JournalEvent['event']) {
    const token = grant();
    if (!token || !host.memory) return;
    const day = host.today();
    const now = new Date();
    const time = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const path = host.memory.path(day);
    const row: JournalEvent = { id: crypto.randomUUID().slice(0, 8), path, grant: token, event, day, time };
    await withStore(host, 'readwrite', store => {
      if (grant() === token) store.put(row, prefix + day + '/' + time + '/' + row.id);
    });
    await flush();
  }
  function capture() {
    const token = grant();
    if (!token) return;
    return async (event: JournalEvent['event']) => {
      if (token === grant()) await record(event);
    };
  }
  return { record, flush, capture };
}
