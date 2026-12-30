import type { BotHost } from './host';

export function windowLock(name: string) {
  const locks = globalThis.navigator?.locks;
  if (locks) return <T>(work: (lock: Lock | null) => Promise<T>, options?: LockOptions) =>
    options ? locks.request(name, options, work) : locks.request(name, work);
}

const queues = new WeakMap<IDBFactory, Promise<unknown>>();
export function serializeFacts<T>(host: BotHost, run: () => Promise<T>) {
  const locked = windowLock('tangrow:facts:' + host.vaultId())?.(run);
  if (locked) return locked;
  const db = host.databases();
  if (!db) return Promise.reject(new Error('Storage unavailable'));
  const next = (queues.get(db) ?? Promise.resolve()).then(run, run);
  queues.set(db, next.catch(() => {}));
  return next;
}
