import { AccessChanged } from '../access';
import type { BotHost } from '../host';

// Only owner transactions can stage local usage. The association dies with the transaction.
const owner = new WeakSet<object>();
export function isOwnerTransaction(shared: SharedTransaction) { return owner.has(shared.transaction); }

/** Runs one transaction on this vault's Bot database. Resolves once it is committed. */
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
          if (host.ownerTrial) owner.add(tx);
          run(tx.objectStore('threads'));
        }
        catch (error) { tx.abort(); throw error; }
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

/**
 * A running transaction that a module outside storage may pass on, so that several records are committed together.
 * It gives no access to the records. Modules that still open their own transaction can pass their store as it is.
 */
export interface SharedTransaction { readonly transaction: object }

/** Only for code in this folder. */
export function storeOf(shared: SharedTransaction) {
  return shared as IDBObjectStore;
}

/**
 * Single-key, optional local statistics. Keep standalone failures visible to
 * the settings screen. When joined to a delivery, only the extra requests may
 * fail independently. A transaction abort still rolls everything back.
 */
export function localRecord(key: string[]) {
  type Edit = (value: unknown, save: (next: unknown) => void) => void;
  function run(shared: SharedTransaction, edit: Edit, optional: boolean) {
    const store = storeOf(shared);
    function request(operation: () => IDBRequest) {
      if (!optional) return operation();
      try {
        const result = operation();
        result.onerror = event => event.preventDefault();
        return result;
      } catch { return; }
    }
    const read = request(() => store.get(key));
    if (!read) return;
    read.onsuccess = () => {
      try {
        edit(read.result, next => request(() => next === undefined ? store.delete(key) : store.put(next, key)));
      } catch (error) { if (!optional) throw error; }
    };
  }
  return {
    stage(shared: SharedTransaction, edit: Edit) { run(shared, edit, true); },
    update(host: BotHost, current: () => boolean, edit: Edit) {
      return withStore(host, 'readwrite', store => run(store, (value, save) => {
        if (current()) edit(value, save);
        else store.transaction.abort();
      }, false), 'default', current);
    }
  };
}
