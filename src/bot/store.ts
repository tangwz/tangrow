import { previousDayKey } from '../model';
import type { BotHost, Connection } from './host';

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
  memory: boolean;
  log: boolean;
  journal?: boolean;
  autoMemory?: boolean;
}

interface LegacySettings {
  writing?: unknown;
  briefing?: unknown;
}

function validLegacyWriting(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const { id, memory, log, first } = value as Record<string, unknown>;
  return typeof id === 'string' && /^[\w-]{1,64}$/u.test(id) && typeof memory === 'boolean'
    && typeof log === 'boolean' && (first === undefined || first === true);
}

export interface Authorization extends Grants {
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
  pileFolders?: string[];
  followUps?: true;
  trialConsent?: string;
  memoryGrant?: string;
  factConsent?: string;
  journalGrant?: string;
  scopeChange?: string;
  recipient: string;
  model: string;
}

export function validFolder(path: unknown): path is string {
  return typeof path === 'string' && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\'));
}

export function load(host: BotHost, strict = false): Authorization | 'removing' | null {
  try {
    const value = host.loadLocal(KEY) as (Partial<Authorization> & LegacySettings & { removing?: boolean }) | null;
    if (value?.version === 1 && value.removing === true) return 'removing';
    if (value?.version !== 1 || typeof value.connection !== 'string' || !value.connection
      || typeof value.recipient !== 'string' || !value.recipient || typeof value.model !== 'string'
      || !Array.isArray(value.folders) || !value.folders.every(validFolder)
      || (value.pileFolders !== undefined && (!Array.isArray(value.pileFolders) || !value.pileFolders.every(validFolder)
        || !value.pileFolders.every(folder => value.folders!.includes(folder))))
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
        host.saveLocal(KEY, manual);
      }
      return manual as Authorization;
    }
    return value as Authorization;
  } catch (error) { if (strict) throw error; return null; }
}

export function save(host: BotHost, connection: Connection, choice: Grants, reviewed: boolean, scopeChange?: string, automatic = false, followUps = false, pile = false, work: { proactive?: boolean; autoTag?: boolean } = {}): Authorization {
  const previous = load(host, true);
  const briefConsent = !reviewed && (!previous || previous === 'removing' || !previous.briefConsent)
    ? undefined : crypto.randomUUID();
  const prior = previous && previous !== 'removing' && previous.connection === connection.id
    && previous.recipient === connection.recipient && previous.model === connection.model ? previous : null;
  // Extending lookup access is neither revocation nor consent to organize
  // additional folders. Keep the reviewed queue and its original boundary.
  const original = prior?.pileFolders ?? prior?.folders;
  const retain = !reviewed && prior?.automaticPile === true && prior.briefConsent
    && original?.length && original.every(folder => choice.folders.includes(folder));
  const data: Authorization = {
    briefConsent,
    ...(previous && previous !== 'removing' && previous.legacySettings ? { legacySettings: previous.legacySettings } : {}),
    ...(host.ownerTrial && briefConsent && (reviewed || prior?.trialConsent) ? { trialConsent: trialProof(briefConsent) } : {}),
    ...(host.automatic && host.pile && host.assignment ? {
      ...(choice.folders.length && (reviewed ? work.proactive === true : !host.ownerTrial && prior?.proactive === true) ? { proactive: true as const } : {}),
      ...((reviewed ? work.autoTag === true : !host.ownerTrial && prior?.autoTag === true) ? { autoTag: true as const } : {})
    } : {}),
    ...(host.pile && host.automatic && choice.folders.length && reviewed && pile
      ? { automaticPile: true as const, pileFrom: previousDayKey(host.today()) }
      : retain ? { automaticPile: true as const, pileFrom: prior.pileFrom, pileFolders: original,
        pileConsent: prior.pileConsent ?? prior.briefConsent } : {}),
    ...(host.automatic && (reviewed ? followUps : !host.ownerTrial && previous && previous !== 'removing' && previous.followUps === true)
      ? { followUps: true as const } : {}),
    ...(host.automatic && (reviewed ? automatic : !host.ownerTrial && previous && previous !== 'removing' && previous.automaticBrief === true)
      ? { automaticBrief: true as const } : {}),
    ...(host.ownerTrial && host.memory && briefConsent && choice.memory && choice.log && choice.journal === true
      && (reviewed ? choice.autoMemory === true : prior?.autoMemory === true)
      ? { autoMemory: true, factConsent: 'facts-v2:' + briefConsent } : {}),
    ...(host.memory && choice.memory && (reviewed || prior?.memoryGrant) ? { memoryGrant: prior?.memoryGrant ?? crypto.randomUUID() } : {}),
    ...(host.memory && choice.journal === true && (reviewed || prior?.journalGrant)
      ? { journal: true, journalGrant: prior?.journalGrant ?? crypto.randomUUID() } : {}),
    version: 1, questions: true, ...(scopeChange ? { scopeChange } : {}), connection: connection.id, recipient: connection.recipient, model: connection.model,
    folders: [...new Set(choice.folders)], memory: choice.memory, log: choice.log
  };
  host.saveLocal(KEY, data);
  return data;
}

export async function clear(host: BotHost, blocked: () => void): Promise<void> {
  const vault = host.vaultId();
  host.saveLocal(KEY, { version: 1, removing: true });
  // Leave the removal marker durable until both stores have been cleared.
  await host.ui?.tasks?.discardPending();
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
  host.saveLocal(SCHEDULE_KEY, null);
  host.saveLocal(KEY, null);
}
