import { matchesRoute } from './connections';
import { previousDayKey } from '../model';
import type { BotHost, Connection } from './host';
import { DamagedAccess, supersededAccess } from './storage/access';

export const SCHEDULE_KEY = 'tangrow-bot-schedule-v1';
const KEY = 'tangrow-bot-v1';
export function removalPending(read: (key: string) => unknown): boolean {
  const marker = read(KEY) as { version?: unknown; removing?: unknown } | null;
  return marker?.version === 1 && marker.removing === true;
}
export function localMemoryGrant(host: Partial<Pick<BotHost, 'loadLocal'>>) {
  const grant = (host.loadLocal?.(KEY) as Partial<Authorization> | null)?.memoryGrant;
  return typeof grant === 'string' ? grant : undefined;
}
// A brief-only approval from an earlier trial cannot authorize later workers.
const trialProof = (consent: string) => 'owner-v2:' + consent;

export interface Grants {
  connection: string;
  folders: string[];
  /** Review form only: omitted when both scopes coincide. */
  backgroundFolders?: string[];
  organizingFolders?: string[];
  memory: boolean;
  log: boolean;
  journal?: boolean;
  autoMemory?: boolean;
}

interface LegacySettings {
  writing?: unknown;
  briefing?: unknown;
}

export function validLegacyWriting(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const { id, memory, log, first } = value as Record<string, unknown>;
  return typeof id === 'string' && /^[\w-]{1,64}$/u.test(id) && typeof memory === 'boolean'
    && typeof log === 'boolean' && (first === undefined || first === true);
}

interface FolderScope {
  // Keep folders as the background boundary even for builds predating split scope.
  folders: string[];
  lookupFolders?: string[];
  pileFolders?: string[];
}

export interface Authorization extends Omit<Grants, 'folders' | 'backgroundFolders' | 'organizingFolders'>, FolderScope {
  version: 1;
  legacySettings?: LegacySettings;
  questions?: true;
  briefConsent?: string;
  automaticBrief?: true;
  automaticPile?: true;
  proactive?: true;
  autoTag?: true;
  pileFrom?: string;
  pileConsent?: string;
  followUps?: true;
  trialConsent?: string;
  memoryGrant?: string;
  factConsent?: string;
  journalGrant?: string;
  scopeChange?: string;
  scopeBefore?: FolderScope;
  recipient: string;
  model: string;
}

export function validFolder(path: unknown): path is string {
  return typeof path === 'string' && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\'));
}

export function lookupFolders(scope: FolderScope) {
  return scope.lookupFolders ?? scope.folders;
}

export function covers(roots: string[], path: string) {
  return roots.some(parent => path === parent || path.startsWith(parent + '/'));
}

export function distinctFolders(folders: string[]): string[] {
  return [...new Set(folders)].filter(path => !folders.some(parent => path.startsWith(parent + '/')));
}

function subset(paths: unknown, roots: string[]): paths is string[] {
  return Array.isArray(paths) && paths.every(path => validFolder(path) && covers(roots, path));
}

export function validScope<T extends Partial<FolderScope>>(value: T): value is T & FolderScope {
  return Array.isArray(value.folders) && value.folders.every(validFolder)
    && (value.lookupFolders === undefined || (Array.isArray(value.lookupFolders)
      && value.lookupFolders.every(validFolder) && subset(value.folders, value.lookupFolders)))
    && (value.pileFolders === undefined || subset(value.pileFolders, value.folders));
}

/** While the access record is damaged nothing may use the stored permission, so nothing gets to see it. */
export const rawGrant = (host: BotHost) => host.accessHold?.held ? null : host.loadLocal(KEY);

/** Every review replaces the whole permission. Only an added folder leaves the one before it valid, for undo. */
function store(host: BotHost, next: unknown, tighter = true) {
  const before = host.accessRecord && rawGrant(host);
  host.saveLocal(KEY, next);
  host.accessRecord?.keep(KEY, before, next, tighter);
}
export function storeSchedule(host: BotHost, next: unknown, tighter: boolean) {
  const before = host.accessRecord && host.loadLocal(SCHEDULE_KEY);
  host.saveLocal(SCHEDULE_KEY, next);
  host.accessRecord?.keep(SCHEDULE_KEY, before, next, tighter);
}

/** Without a database nobody can tell whether the stored permission still holds. It is kept, but not used. */
export const verifiable = (host: BotHost) => !host.accessRecord || !!host.databases();

/**
 * Corrects a permission or pause that the app was killed too early to write out. Runs before anything reads them.
 * Never restores access that is absent or being removed. When it cannot tell whether access still holds it rejects,
 * or resolves to true if only a removal can put the record right.
 */
export async function settleAccess(app: { loadLocalStorage(key: string): unknown; saveLocalStorage(key: string, value: unknown): void },
  factory: IDBFactory | undefined, vault: string): Promise<boolean> {
  if (!factory) return false; // See verifiable().
  const live = () => app.loadLocalStorage(KEY) != null && !removalPending(key => app.loadLocalStorage(key));
  try {
    const latest = await supersededAccess(factory, vault, () => ({
      ...(live() && { [KEY]: app.loadLocalStorage(KEY) }), [SCHEDULE_KEY]: app.loadLocalStorage(SCHEDULE_KEY)
    }));
    for (const [key, value] of latest) app.saveLocalStorage(key, value);
  } catch (error) {
    if (!live()) return false;
    if (!(error instanceof DamagedAccess)) throw error;
    console.error('Tangrow cannot tell which Bot access still holds', error);
    return true;
  }
  return false;
}

export function load(host: BotHost, strict = false): Authorization | 'removing' | null {
  try {
    const value = rawGrant(host) as (Partial<Authorization> & LegacySettings & { removing?: boolean }) | null;
    if (value?.version === 1 && value.removing === true) return 'removing';
    if (value?.version !== 1 || typeof value.connection !== 'string' || !value.connection
      || typeof value.recipient !== 'string' || !value.recipient || typeof value.model !== 'string'
      || !validScope(value)
      || (value.scopeChange !== undefined && typeof value.scopeChange !== 'string')
      || (value.scopeBefore !== undefined && (!value.scopeChange || !value.scopeBefore || !validScope(value.scopeBefore)
        || !subset(value.scopeBefore.folders, value.folders)
        || !subset(lookupFolders(value.scopeBefore), lookupFolders(value))
        || !subset(value.scopeBefore.pileFolders ?? value.scopeBefore.folders, value.pileFolders ?? value.folders)))
      || (value.pileConsent !== undefined && typeof value.pileConsent !== 'string')
      || (value.briefConsent !== undefined && typeof value.briefConsent !== 'string')
      || (value.journal !== undefined && typeof value.journal !== 'boolean')
      || [value.memoryGrant, value.journalGrant].some(id => id !== undefined && (typeof id !== 'string' || !/^[a-z0-9-]{36}$/iu.test(id)))
      || typeof value.memory !== 'boolean' || typeof value.log !== 'boolean') return null;
    if (value.writing !== undefined || value.briefing !== undefined) {
      const { connection, recipient, model, folders, memory, log, questions, scopeChange, writing, briefing } = value;
      if (writing !== undefined && !validLegacyWriting(writing)) return null;
      return {
        version: 1, connection, recipient, model, folders, memory, log, legacySettings: { writing, briefing },
        ...(questions === true ? { questions } : {}),
        ...(typeof scopeChange === 'string' ? { scopeChange } : {})
      };
    }
    // v1 covered habits and assignment answers only. A main-thread work
    // decision or lookup count requires a fresh, explicit confirmation.
    if (value.autoMemory !== undefined && (value.autoMemory !== true || !host.ownerTrial || !value.memory || !value.journal || !value.log
      || !value.briefConsent || value.trialConsent !== trialProof(value.briefConsent)
      || value.factConsent !== 'facts-v2:' + value.briefConsent)) {
      delete value.autoMemory;
      delete value.factConsent;
    }
    // A synthetic build or an older installation never starts an owner trial.
    if (host.ownerTrial && (!value.briefConsent || value.trialConsent !== trialProof(value.briefConsent))) {
      const { automaticBrief, trialConsent, proactive, autoTag, automaticPile, followUps,
        pileFrom, pileConsent, pileFolders, ...manual } = value;
      if ([automaticBrief, trialConsent, proactive, autoTag, automaticPile, followUps,
        pileFrom, pileConsent, pileFolders].some(field => field !== undefined)) {
        // Persist the downgrade before any watcher starts. Storage errors fail
        // closed via the outer catch. Never erase manual access or user notes.
        store(host, manual);
      }
      return manual as Authorization;
    }
    return value as Authorization;
  } catch (error) { if (strict) throw error; return null; }
}

// A lookup never toggles a worker, grants a new connection, or renews an
// expired permission. Undo stores paths only and can only narrow the live grant.
export function saveLookup(host: BotHost, prior: Authorization, added: string[], change?: string, background = false) {
  const next = { ...prior };
  delete next.scopeChange;
  delete next.scopeBefore;
  const previous = prior.folders;
  if (change) {
    if (!added.length || !added.every(validFolder)) throw new Error('Invalid folders');
    const lookup = distinctFolders([...lookupFolders(prior), ...added]);
    next.scopeChange = change;
    next.scopeBefore = { folders: previous, ...(prior.lookupFolders && { lookupFolders: prior.lookupFolders }),
      ...(prior.pileFolders && { pileFolders: prior.pileFolders }) };
    if (background) {
      next.folders = distinctFolders([...previous, ...added]);
      if (prior.pileFolders) next.pileFolders = distinctFolders([...prior.pileFolders, ...added]);
    }
    if (subset(lookup, next.folders)) delete next.lookupFolders;
    else next.lookupFolders = lookup;
  } else {
    if (!prior.scopeChange) throw new Error('Access changed');
    // Older question receipts could only extend an empty scope.
    const before = prior.scopeBefore ?? { folders: [] };
    next.folders = before.folders;
    delete next.lookupFolders;
    delete next.pileFolders;
    if (before.lookupFolders) next.lookupFolders = before.lookupFolders;
    if (before.pileFolders) next.pileFolders = before.pileFolders;
  }
  if (JSON.stringify(previous) !== JSON.stringify(next.folders) && prior.briefConsent) {
    next.briefConsent = crypto.randomUUID();
    if (prior.trialConsent) next.trialConsent = trialProof(next.briefConsent);
    if (prior.autoMemory) next.factConsent = 'facts-v2:' + next.briefConsent;
    if (prior.pileConsent) next.pileConsent = next.briefConsent;
    if (next.automaticPile && !subset(next.pileFolders ?? next.folders, prior.pileFolders ?? previous)) {
      // There may be no queue yet (e.g. while paused). Do not backfill
      // newly added directories to the beginning of the previous consent.
      next.pileFrom = previousDayKey(host.today());
    }
  }
  store(host, next, !change);
  return next;
}

export function save(host: BotHost, connection: Connection, choice: Grants, reviewed: boolean, scopeChange?: string, automatic = false, followUps = false, pile = false, work: { proactive?: boolean; autoTag?: boolean } = {}): Authorization {
  const previous = load(host, true);
  const prior = previous && previous !== 'removing' && matchesRoute(connection, previous) ? previous : null;
  if (!reviewed) {
    if (!prior) throw new Error('Access changed');
    return saveLookup(host, prior, choice.folders, scopeChange ?? crypto.randomUUID());
  }
  const briefConsent = crypto.randomUUID();
  const folders = distinctFolders(choice.backgroundFolders ?? choice.folders);
  const organizing = distinctFolders(choice.organizingFolders ?? folders);
  if (!subset(folders, choice.folders) || !subset(organizing, folders)) throw new Error('Invalid folders');
  const data: Authorization = {
    briefConsent,
    ...(previous && previous !== 'removing' && previous.legacySettings ? { legacySettings: previous.legacySettings } : {}),
    ...(host.ownerTrial ? { trialConsent: trialProof(briefConsent) } : {}),
    ...(host.automatic && host.pile && host.assignment ? {
      ...(folders.length && work.proactive ? { proactive: true as const } : {}),
      ...(work.autoTag ? { autoTag: true as const } : {})
    } : {}),
    // Turning a worker off must not forget its narrower approved scope.
    ...(!subset(folders, organizing) && { pileFolders: organizing }),
    ...(host.pile && host.automatic && organizing.length && pile
      ? { automaticPile: true as const, pileFrom: previousDayKey(host.today()) } : {}),
    ...(host.automatic && followUps ? { followUps: true as const } : {}),
    ...(host.automatic && automatic ? { automaticBrief: true as const } : {}),
    ...(host.ownerTrial && host.memory && choice.memory && choice.log && choice.journal === true && choice.autoMemory === true
      ? { autoMemory: true, factConsent: 'facts-v2:' + briefConsent } : {}),
    ...(host.memory && choice.memory ? { memoryGrant: prior?.memoryGrant ?? crypto.randomUUID() } : {}),
    ...(host.memory && choice.journal === true
      ? { journal: true, journalGrant: prior?.journalGrant ?? crypto.randomUUID() } : {}),
    version: 1, questions: true, connection: connection.id, recipient: connection.recipient, model: connection.model,
    folders, ...(!subset(choice.folders, folders) ? { lookupFolders: distinctFolders(choice.folders) } : {}),
    memory: choice.memory, log: choice.log
  };
  store(host, data);
  return data;
}

export async function clear(host: BotHost, blocked: () => void): Promise<void> {
  const vault = host.vaultId();
  store(host, { version: 1, removing: true });
  // Leave the removal marker durable until both stores have been cleared.
  await host.tasks?.discardPending();
  if (vault !== host.vaultId()) throw new Error('Vault changed');
  // Without this a kill could bring the permission back after its records are gone.
  if (host.accessRecord) await host.accessRecord.kept([KEY, SCHEDULE_KEY]);
  if (vault !== host.vaultId()) throw new Error('Vault changed');
  const factory = host.databases();
  if (!factory) throw new Error('IndexedDB unavailable');
  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase('tangrow:bot:v1:' + host.vaultId());
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = blocked;
  });
  if (vault !== host.vaultId()) throw new Error('Vault changed');
  host.saveLocal('tangrow-pause-override', null);
  storeSchedule(host, null, false);
  store(host, null);
  // If this fails, the record still says that Candy is being removed.
  if (host.accessRecord) await host.accessRecord.kept().catch(() => {});
}
