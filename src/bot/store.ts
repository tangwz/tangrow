import type { BotHost, Connection } from './host';
import { revise, validSchedule, type Preference, type Schedule } from './scheduler';

const KEY = 'tangrow-bot-v1';

export interface Grants {
  connection: string;
  folders: string[];
  memory: boolean;
  log: boolean;
}

export interface Authorization extends Grants {
  version: 1;
  questions?: true;
  briefing?: Schedule;
  writing?: Writing;
  scopeChange?: string;
  recipient: string;
  model: string;
}

export function firstFocusKey({ writing, connection, recipient, model }: Authorization) {
  return 'first-focus/' + JSON.stringify([writing?.id, connection, recipient, model]);
}

export interface Writing {
  id: string;
  log: boolean;
  memory: boolean;
  first?: true;
}

export function validWriting(value?: Writing): value is Writing {
  return !!value && typeof value.id === 'string' && /^[\w-]{1,64}$/u.test(value.id)
    && typeof value.memory === 'boolean' && typeof value.log === 'boolean' && (value.first === undefined || value.first === true);
}

export function validFolder(path: unknown): path is string {
  return typeof path === 'string' && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\'));
}

export function load(host: BotHost, strict = false): Authorization | 'removing' | null {
  try {
    const value = host.loadLocal(KEY) as (Partial<Authorization> & { removing?: boolean }) | null;
    if (value?.version === 1 && value.removing === true) return 'removing';
    if (value?.version !== 1 || typeof value.connection !== 'string' || !value.connection
      || typeof value.recipient !== 'string' || !value.recipient || typeof value.model !== 'string'
      || !Array.isArray(value.folders) || !value.folders.every(validFolder)
      || typeof value.memory !== 'boolean' || typeof value.log !== 'boolean') return null;
    if (value.writing !== undefined && !validWriting(value.writing)) return null;
    return value as Authorization;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

export function save(host: BotHost, connection: Connection, choice: Grants, scopeChange?: string, briefing?: Schedule, writing?: Writing): Authorization {
  const data: Authorization = {
    version: 1, questions: true, ...(scopeChange ? { scopeChange } : {}), connection: connection.id, recipient: connection.recipient, model: connection.model,
    folders: [...new Set(choice.folders)], memory: choice.memory, log: choice.log,
    ...(validSchedule(briefing) ? { briefing } : {}), ...(validWriting(writing) ? { writing } : {})
  };
  host.saveLocal(KEY, data);
  return data;
}

export function setWriting(host: BotHost, access: Authorization, update: Partial<Omit<Writing, 'id'>>) {
  if (!validWriting(access.writing) || JSON.stringify(load(host)) !== JSON.stringify(access)) throw Error('Access changed');
  const writing = { ...access.writing, ...update };
  if (!validWriting(writing)) throw Error('Invalid setting');
  host.saveLocal(KEY, { ...access, writing });
  access.writing = writing;
}

export function configure(host: BotHost, access: Authorization, patch: Preference, now: number) {
  if (!validSchedule(access.briefing) || JSON.stringify(load(host)) !== JSON.stringify(access)) throw new Error('Access changed');
  const briefing = revise(access.briefing, patch, now);
  host.saveLocal(KEY, { ...access, briefing });
  access.briefing = briefing;
}

export async function clear(host: BotHost, blocked: () => void): Promise<void> {
  const vault = host.vaultId();
  host.saveLocal(KEY, { version: 1, removing: true });
  const factory = host.databases();
  if (!factory) throw new Error('IndexedDB unavailable');
  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase('tangrow:bot:v1:' + vault);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = blocked;
  });
  if (vault === host.vaultId()) host.saveLocal(KEY, null);
}
