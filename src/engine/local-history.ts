// An old reader reconstructs engine records without their source. Even an
// in-flight card can then run on startup. Never give it a second copy.
import { revisionOfParts } from './revision';
import { emptyRuns, ENGINE_RUNS_VERSION, readStoredChangeSet, readStoredProposal, type StoredRuns } from './runs';

type PrivateRuns = Pick<StoredRuns, 'proposals' | 'changeSets' | 'assignmentReceipts' | 'pendingLog' | 'legacyBotRecoveryOnly'>;
interface Snapshot { engine?: StoredRuns; isolatedHistory?: string }
interface Checkpoint {
  version: 1;
  revision: string;
  device: string;
  history: PrivateRuns;
  // Only present between the durable copy and verified removal from plugin data.
  migrating?: string;
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const proposal = (v: unknown) => record(v) && record(v.proposal) && v.proposal.source === 'bot';
const change = (v: unknown) => record(v) && v.source === 'bot';
const nonempty = (r: PrivateRuns) => !!(r.proposals.length || r.changeSets.length || r.assignmentReceipts?.length || r.pendingLog?.length);

function split(runs: StoredRuns) {
  const { assignmentReceipts, pendingLog, legacyBotRecoveryOnly, ...shared } = runs;
  const history: PrivateRuns = {
    proposals: shared.proposals.filter(proposal), changeSets: shared.changeSets.filter(change),
    ...(assignmentReceipts?.length ? { assignmentReceipts } : {}),
    ...(pendingLog?.length ? { pendingLog } : {}),
    ...(legacyBotRecoveryOnly ? { legacyBotRecoveryOnly } : {})
  };
  shared.proposals = shared.proposals.filter(p => !proposal(p));
  shared.changeSets = shared.changeSets.filter(c => !change(c));
  return { shared, history };
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Organizing history changed or could not be verified. Reload Tangrow.');
}

const runLists = (r: Record<string, unknown>) => Array.isArray(r.proposals) && Array.isArray(r.changeSets);
export const readableRuns = (r: unknown) => record(r) && r.version === ENGINE_RUNS_VERSION && runLists(r);

// Only decoding failures need protection. Valid entries may disappear from the
// runtime through expiry, deduplication or dismissal and must not come back.
function inspectEntries(runs: StoredRuns) {
  const rejected = { proposals: new Map<number, unknown>(), changeSets: new Map<number, unknown>() };
  function inspect(key: keyof typeof rejected, readable: (entry: unknown) => boolean) {
    return runs[key].filter((entry, index) => {
      if (readable(entry)) return true;
      rejected[key].set(index, entry);
      return false;
    });
  }
  const legacy = !Object.hasOwn(runs, 'usageLedger');
  const proposals = inspect('proposals', entry => proposal(entry) || !!readStoredProposal(entry, legacy));
  const changeSets = inspect('changeSets', entry => change(entry) || !!readStoredChangeSet(entry));
  return { rejected, accepted: [proposals, changeSets] };
}

/** Public saves keep unrecognized rows on disk only, outside the executable snapshot. */
export function protectUnreadableEntries(initial: StoredRuns, read: () => Promise<unknown>) {
  const entries = inspectEntries(initial);
  let last = entries.rejected;
  if (!last.proposals.size && !last.changeSets.size) return;
  let expected = JSON.stringify(entries.accepted);
  let conflict: UnreadableHistory | undefined;
  return async <T extends Snapshot>(snapshot: T, engineWrite: boolean, write: (result: T) => Promise<void>) => {
    const runs = snapshot.engine;
    check(runs);
    const disk = !conflict && await read() as Snapshot | null;
    if (disk) {
      const current = disk.engine && readableRuns(disk.engine) && inspectEntries(disk.engine);
      if (current && JSON.stringify(current.accepted) === expected) last = current.rejected;
      else conflict = new UnreadableHistory(disk, read);
    }
    // A repair belongs to a fresh load. Drafts can still save around it,
    // but an engine write must not proceed without its own durable record.
    if (conflict) {
      check(!engineWrite);
      return conflict.save(snapshot, undefined, write);
    }
    const clean = { ...runs };
    for (const key of ['proposals', 'changeSets'] as const) {
      clean[key] = runs[key].slice();
      for (const [index, entry] of last[key]) clean[key].splice(index, 0, entry);
    }
    await write({ ...snapshot, engine: clean });
    expected = JSON.stringify([runs.proposals, runs.changeSets]);
  };
}

function checkPrivateLists(r: PrivateRuns) {
  check((r.pendingLog === undefined || Array.isArray(r.pendingLog))
    && (r.assignmentReceipts === undefined || Array.isArray(r.assignmentReceipts)));
}

export class UnreadableHistory {
  readonly verified = false;
  readonly readable = false;
  constructor(private last: Snapshot | null, private readonly read: () => Promise<unknown>) {}
  requireReadable() { check(this.readable); }

  async save<T extends Snapshot>(snapshot: T, target: 'bot' | 'both' | undefined, write: (s: T) => Promise<void>) {
    check(snapshot.engine && target === undefined);
    // Sync may temporarily remove the file. Never put back an older copy over a newer one.
    this.last = (await this.read() as Snapshot | null) ?? this.last;
    // Even a readable replacement belongs to the next load, not this empty runtime.
    const clean = { ...snapshot };
    if (this.last && Object.hasOwn(this.last, 'engine')) clean.engine = this.last.engine;
    else delete clean.engine;
    await write(clean);
  }
}

function join(shared: StoredRuns, history: PrivateRuns): StoredRuns {
  // Don't let engine deduplication silently choose a source, or let a local
  // receipt settle an unrelated ordinary proposal with the same id.
  const ids = (runs: PrivateRuns) => [
    ...runs.proposals.map(e => record(e) && record(e.proposal) ? e.proposal.id : undefined),
    ...runs.changeSets.flatMap(e => record(e) && record(e.record) ? [e.record.id, e.proposalId] : [])
  ].filter(x => typeof x === 'string');
  const ordinary = new Set(ids(shared));
  check(!ids(history).some(id => ordinary.has(id)));
  return combine(shared, history);
}

function combine(shared: StoredRuns, history: PrivateRuns): StoredRuns {
  // Both lists are oldest first. Preserve the order of each list, even
  // across equal timestamps or a clock adjustment on one device.
  function merge(left: unknown[], right: unknown[], field: 'record' | 'proposal') {
    const at = (item: unknown) => {
      const value = record(item) && item[field];
      return record(value) ? Date.parse(String(field === 'record' ? value.appliedAt : value.createdAt)) : NaN;
    };
    const result: unknown[] = [];
    let i = 0;
    for (const entry of right) {
      while (i < left.length && at(left[i]) <= at(entry)) result.push(left[i++]);
      result.push(entry);
    }
    return result.concat(left.slice(i));
  }
  return { ...shared, ...history, proposals: merge(shared.proposals, history.proposals, 'proposal'),
    changeSets: merge(shared.changeSets, history.changeSets, 'record') };
}

function digest(value: unknown) { return revisionOfParts(null, '', JSON.stringify(value)); }

const HISTORY = 'tangrow:history:v1:';

export class LocalHistory {
  private current?: Checkpoint;
  private readonly name: string;
  private readonly verifyOnly = new Set<string>();
  private fallback?: { read: () => Promise<unknown>; readable: true } | UnreadableHistory;
  constructor(private readonly factory: IDBFactory | undefined, vault: string, readonly active: () => boolean, private readonly device: () => string) {
    this.name = HISTORY + vault;
  }

  // Use the commit event, not request success. An accepted put can still
  // abort (e.g. quota). Check the revision in the very same transaction.
  private async transaction(next?: Checkpoint): Promise<Checkpoint | undefined> {
    const factory = this.factory;
    check(factory);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(this.name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('local');
      request.onerror = () => reject(request.error);
      request.onblocked = () => { request.onsuccess = () => request.result.close(); reject(Error('Storage blocked')); };
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise<Checkpoint | undefined>((resolve, reject) => {
        const tx = db.transaction('local', next ? 'readwrite' : 'readonly', { durability: 'strict' });
        const store = tx.objectStore('local');
        const get = store.get('current');
        tx.onabort = () => reject(tx.error ?? Error('Organizing history changed or could not be verified. Reload Tangrow.'));
        tx.oncomplete = () => resolve(next ?? get.result);
        get.onsuccess = () => {
          if (!next) return;
          if (!this.active() || (get.result === undefined) !== (this.current === undefined)
            || get.result?.revision !== this.current?.revision) { tx.abort(); return; }
          try { store.put(next, 'current'); }
          catch { tx.abort(); }
        };
      });
    } finally { db.close(); }
  }

  private async commit(history: PrivateRuns, migrating?: string) {
    const device = this.device();
    check(device && device !== 'local' && (!this.current || this.current.device === device));
    this.current = await this.transaction({ version: 1, revision: crypto.randomUUID(), device, history, ...(migrating ? { migrating } : {}) });
  }

  /** The device that made the local copy, without judging the copy itself. */
  async recordedDevice() {
    const device = (await this.transaction())?.device;
    return typeof device === 'string' && device !== 'local' ? device : undefined;
  }

  /** Called before the engine, autosaves, recovery or any unload flush can run. */
  async restore<T extends Snapshot>(saved: T | null, read: () => Promise<unknown>, write: (s: T) => Promise<void>,
    removing: () => boolean): Promise<StoredRuns | undefined> {
    const raw = saved?.engine;
    // Do not create a database on first run in an unconfigured vault.
    const exists = this.factory && (!this.factory.databases
      || (await this.factory.databases()).some(db => db.name === this.name));
    if (!exists && raw == null) return;
    const { shared, history } = this.separate(raw ?? emptyRuns());
    const migrating = nonempty(history);
    if (!exists && !migrating) return raw;
    if (migrating) {
      // A synced data.json may be the only copy on a different device.
      // Never strand those credentials in this device's private storage.
      const device = this.device();
      check(device !== 'local' && [...history.changeSets, ...history.assignmentReceipts ?? [], ...history.pendingLog ?? []]
        .every(e => record(e) && e.device === device));
      join(shared, history); // Refuse ambiguous IDs before changing either store.
    }
    this.current = await this.transaction();
    if (this.current !== undefined) {
      check(this.current?.version === 1 && typeof this.current.revision === 'string'
        && this.current.device === this.device() && this.current.device !== 'local');
      const local = this.current.history;
      check(record(local) && runLists(local));
      checkPrivateLists(local);
      check(local.proposals.every(proposal) && local.changeSets.every(change));
      check(Object.keys(local).every(key => ['proposals', 'changeSets', 'assignmentReceipts', 'pendingLog', 'legacyBotRecoveryOnly'].includes(key)));
    }
    if (migrating) {
      check(saved);
      const clean = { ...saved, engine: shared };
      // Stage once. A restored old snapshot must never replace newer local
      // history, including the empty generation left after explicit removal.
      if (!this.current) await this.commit(history, digest(clean));
      check(this.current?.migrating === digest(clean) && digest(this.current.history) === digest(history));
      check(digest(await read()) === digest(saved) && this.active());
      await write(clean);
      check(digest(await read()) === digest(clean));
    }
    if (!this.current) return raw;
    const local = this.current.history;
    const result = join(shared, local);
    const interrupted = !!this.current.migrating;
    if (interrupted) {
      // An older client may have saved new ordinary work after cleanup and
      // before the completion checkpoint. Don't overwrite it with our copy.
      check(saved?.engine && digest(await read()) === digest(migrating ? { ...saved, engine: shared } : saved));
      await this.commit(local);
    }
    // The durable removal marker precedes the cleanup transaction. Do not
    // expose, undo, deliver logs from, or resume the records while retrying it.
    if (nonempty(local) && removing()) return shared;
    // A previous release drops the non-executable flag on save. Reconcile
    // existing material only. Keep the hold through another early unload.
    if (interrupted || saved?.isolatedHistory !== this.current.revision) for (const entry of local.changeSets) {
      if (record(entry) && record(entry.record) && typeof entry.record.id === 'string'
        && ['applying', 'undoing'].includes(String(entry.record.state))) this.verifyOnly.add(entry.record.id);
    }
    return result;
  }

  get verified() { return !this.fallback; }
  get readable() { return this.fallback?.readable ?? true; }
  requireReadable() { check(this.readable); }

  /** Only expose ordinary records if we can safely separate them from Bot's. */
  setAside(saved: Snapshot | null, read: () => Promise<unknown>): StoredRuns | undefined {
    try {
      const ordinary = saved?.engine == null ? undefined : this.separate(saved.engine).shared;
      this.fallback = { read: async () => await read() ?? saved, readable: true };
      return ordinary;
    } catch {
      this.fallback = new UnreadableHistory(saved, read);
      return undefined;
    }
  }

  private separate(runs: StoredRuns) {
    check(readableRuns(runs));
    checkPrivateLists(runs);
    return split(runs);
  }

  private async saveAround<T extends Snapshot>(snapshot: T, engine: StoredRuns, write: (s: T) => Promise<void>, read: () => Promise<unknown>) {
    // Read again: the owning device may have moved its records out, or synced new ones in.
    const disk = await read() as Snapshot | null;
    let history = disk?.engine && this.separate(disk.engine).history;
    // This device already made its durable copy and was interrupted before cleaning up. Finish the
    // cleanup, or changed plugin data would no longer match that copy on the next load.
    const staged = this.current;
    if (history && staged?.migrating && staged.device === this.device() && digest(staged.history) === digest(history)) history = undefined;
    const { shared } = split(engine);
    // No revision is saved, so the next verified load only checks unfinished Bot changes. It never replays them.
    await write({ ...snapshot, engine: history ? combine(shared, history) : shared });
  }

  held(id: string) { return this.verifyOnly.has(id); }

  /** Executable intent has exactly one commit point. In particular an
   * ordinary approval must never report failure because a second, unrelated
   * database rejected it after data.json already contained the intent. */
  async save<T extends Snapshot>(snapshot: T, target: 'bot' | 'both' | undefined, write: (s: T) => Promise<void>) {
    if (this.fallback) {
      if (!this.fallback.readable) return this.fallback.save(snapshot, target, write);
      check(snapshot.engine && target !== 'bot');
      return this.saveAround(snapshot, snapshot.engine, write, this.fallback.read);
    }
    check(snapshot.engine && !this.current?.migrating);
    const { history, shared } = split(snapshot.engine);
    if (target === 'bot') return this.commit(history);
    // Only metadata updates (file renames and usage resets) can span both.
    if (target === 'both' && (this.current ? digest(this.current.history) !== digest(history) : nonempty(history))) {
      await this.commit(history);
    }
    const held = this.current?.history.changeSets.some(e => record(e) && record(e.record)
      && (e.record.followUp || this.held(String(e.record.id))) && ['applying', 'undoing'].includes(String(e.record.state)));
    const clean = { ...snapshot, engine: shared };
    if (!held && this.current) clean.isolatedHistory = this.current.revision;
    else delete clean.isolatedHistory;
    await write(clean);
  }
}

interface HistoryOwner<T> {
  storage: IDBFactory | undefined;
  instance: symbol;
  alive(): boolean;
  vault(): string;
  device(): string;
  read(): Promise<unknown>;
  write(clean: T): Promise<void>;
  /** Settles anything the last session was killed too early to write out. Rejecting pauses Candy, and so does
   * resolving to true, which leaves the undo history usable for a removal. */
  settle?(): Promise<boolean>;
  removing(): boolean;
  failed(history: LocalHistory): void;
}

/** History is committed strictly, but the browser writes localStorage out seconds later. A kill in
 * between loses the identity this device just made, and a new one would disown its own records.
 * IndexedDB never leaves the device, so its records may say who we are. Plugin data may be synced and
 * may not. An identity that is still there always wins, even over a record that disagrees. */
async function recallDevice(factory: IDBFactory | undefined, vault: string) {
  const key = 'tangrow:engine-device:v1';
  try {
    if (!factory?.databases || window.localStorage.getItem(key)) return;
    const vaults = (await factory.databases()).flatMap(db => db.name?.startsWith(HISTORY) ? [db.name.slice(HISTORY.length)] : []);
    const recorded = (name: string) => new LocalHistory(factory, name, () => false, () => 'local').recordedDevice();
    // The identity is shared by every vault here. Before any other vault makes a new one, use the
    // one they agree on. This vault's own record comes first.
    let device = vaults.includes(vault) ? await recorded(vault) : undefined;
    if (!device) {
      const others = new Set(await Promise.all(vaults.map(recorded)));
      others.delete(undefined); // An empty or damaged copy says nothing.
      if (others.size === 1) [device] = others;
    }
    if (device && !window.localStorage.getItem(key)) window.localStorage.setItem(key, device);
  } catch { /* Verification below decides, as it does for any unknown device. */ }
}

/** Fence startup against both a prior instance's flush and the next owner's
 * load. A failed migration rejects this load but must not poison the queue. */
export async function restoreOwnerHistory<T extends Snapshot>(saved: T | null,
  queue: { owner?: symbol; tail: Promise<void> }, owner: HistoryOwner<T>) {
  const vault = owner.vault();
  const active = () => owner.alive() && queue.owner === owner.instance && vault === owner.vault();
  const history = new LocalHistory(owner.storage, vault, active, owner.device);
  const restoring = recallDevice(owner.storage, vault).then(() => owner.settle?.())
    .then(() => history.restore(saved, owner.read, owner.write, owner.removing));
  queue.tail = restoring.then(() => undefined, () => undefined);
  try {
    const engine = await restoring;
    return { engine, history, active };
  } catch (error) {
    if (active()) owner.failed(history);
    throw error;
  }
}

/** An unreadable history must not prevent unrelated plugin data from loading. */
export async function openOwnerHistory<T extends Snapshot>(saved: T | null, queue: { owner?: symbol; tail: Promise<void> },
  owner: Omit<HistoryOwner<T>, 'failed'> & { failed(readable: boolean): void }) {
  let failed: LocalHistory | undefined;
  let paused = false;
  try {
    const restored = await restoreOwnerHistory(saved, queue, { ...owner, failed: history => { failed = history; },
      settle: async () => paused = !!await owner.settle?.() });
    if (paused && restored.active()) owner.failed(true);
    return restored;
  } catch (error) {
    if (!failed) throw error;
    console.error('Tangrow could not verify local undo history', error);
    const engine = failed.setAside(saved, owner.read);
    owner.failed(failed.readable);
    return { engine, history: failed, active: failed.active };
  }
}
