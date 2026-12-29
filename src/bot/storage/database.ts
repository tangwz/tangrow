import { AccessChanged } from '../access';
import type { BotHost } from '../host';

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
