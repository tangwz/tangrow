import { connections, matchesRoute, matchesSelection } from './connections';
import type { Schedule } from './scheduler';
import type { BotHost } from './host';
import { folderOptions, ordinaryNotes } from './setup';
import { covers, distinctFolders, load, lookupFolders, rawGrant, validFolder, validLegacyWriting, validScope, type Authorization } from './store';

interface Session {
  readonly vault: string;
  readonly saved: Authorization | null;
  readonly removing: boolean;
  readonly stopped: boolean;
}

// Snapshots include unknown v1 fields and their order. An empty store is a
// valid starting point for review, but never an authorization for work.
export const grantVersion = (value: ReturnType<typeof load>) => JSON.stringify(value);
export const storedVersion = (host: BotHost, strict = false) => grantVersion(load(host, strict));
export const sameGrant = (host: BotHost, expected: Authorization) => storedVersion(host) === grantVersion(expected);

export function readGrant(host: BotHost) {
  const value = load(host);
  return value === 'removing' ? null : value;
}

export function assignmentGrant(host: BotHost, grants: Authorization | null) {
  return grants?.questions && sameGrant(host, grants) ? grants : null;
}

export function route(host: BotHost, grants: Authorization) {
  return connections(host).find(c => matchesSelection(c, grants));
}

const isText = (value: unknown) => typeof value === 'string' && value.length > 0;
const isFlag = (value: unknown) => typeof value === 'boolean';
const enabled = (value: unknown) => value === true;
const only = (value: object, keys: string[]) => Object.keys(value).every(key => keys.includes(key));

function knownLegacy(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !only(value, ['writing', 'briefing'])) return false;
  const { writing, briefing } = value as Record<string, unknown>;
  if (writing !== undefined && (!validLegacyWriting(writing) || !only(writing as object, ['id', 'memory', 'log', 'first']))) return false;
  if (briefing === undefined) return writing !== undefined;
  if (!briefing || typeof briefing !== 'object' || !only(briefing, ['id', 'proactive', 'daily', 'limit', 'time'])) return false;
  const { id, proactive, daily, limit, time } = briefing as Record<string, unknown>;
  return typeof id === 'string' && /^[\w-]{1,64}$/u.test(id) && isFlag(proactive) && isFlag(daily)
    && [20, 40, 60].includes(limit as number) && typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
}

function knownPrior(value: unknown) {
  return !!value && typeof value === 'object' && only(value, ['folders', 'lookupFolders', 'pileFolders']) && validScope(value);
}

// The v1 reader deliberately tolerates extensions. Continuing an old request
// across a write requires understanding every field in both records.
const fields = {
  version: value => value === 1, connection: isText, recipient: isText, model: value => typeof value === 'string', questions: enabled,
  folders: Array.isArray, lookupFolders: Array.isArray, pileFolders: Array.isArray, memory: isFlag, log: isFlag, journal: isFlag, autoMemory: enabled,
  automaticBrief: enabled, automaticPile: enabled, proactive: enabled, autoTag: enabled, followUps: enabled,
  pileFrom: value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value),
  briefConsent: isText, trialConsent: isText, pileConsent: isText, memoryGrant: isText, journalGrant: isText, factConsent: isText,
  legacySettings: knownLegacy, scopeChange: isText, scopeBefore: knownPrior
} satisfies Record<keyof Authorization, (value: unknown) => boolean>;

function knownGrant(value: Authorization) {
  return validScope(value) && Object.entries(value).every(([key, item]) =>
    Object.hasOwn(fields, key) && fields[key as keyof Authorization](item));
}

export function lookupAddition(before: Authorization, after: Authorization, added: readonly string[],
  change: string | undefined, background: boolean): boolean {
  if (background !== false || !change || change === before.scopeChange || change !== after.scopeChange
    || !knownGrant(before) || !knownGrant(after) || !!before.scopeChange !== !!before.scopeBefore) return false;
  const { folders, lookupFolders: lookup, pileFolders } = before;
  const roots = lookupFolders(before);
  if (!added.every(validFolder) || !added.some(path => !covers(roots, path))) return false;
  const expected = distinctFolders([...roots, ...added]);
  if (JSON.stringify(after.lookupFolders) !== JSON.stringify(expected)
    || JSON.stringify(after.scopeBefore) !== JSON.stringify({ folders, lookupFolders: lookup, pileFolders })) return false;
  return (Object.keys(fields) as (keyof Authorization)[]).every(key =>
    key === 'lookupFolders' || key === 'scopeChange' || key === 'scopeBefore'
    || JSON.stringify(before[key]) === JSON.stringify(after[key]));
}

export interface BriefScope {
  grants: Authorization;
  current(): boolean;
}

export function briefAccess(host: BotHost, scope?: BriefScope) {
  if (scope && !scope.current()) return;
  const grants = scope?.grants ?? readGrant(host);
  if (!grants?.briefConsent) return;
  const connection = route(host, grants);
  if (connection) return { grants, connection };
}

// Delivery waits for a missing id, but a changed first match expires the result.
export function waitingRoute(host: BotHost, grants: Authorization) {
  const first = connections(host).find(c => c.id === grants.connection);
  return first && (first.model !== grants.model || first.recipient !== grants.recipient) ? 'changed' : first;
}

export function approved(host: BotHost, consent: () => string | undefined) {
  if (!consent()) return false;
  const id = readGrant(host)?.briefConsent;
  return !!id && id === consent();
}

export function sameFollowUp(host: BotHost, start: Authorization | null) {
  const current = readGrant(host);
  return !!start?.briefConsent && start.followUps === true && current?.followUps === true
    && current.briefConsent === start.briefConsent;
}

export function automaticChoice(host: BotHost, key: 'automaticBrief' | 'followUps') {
  if (host.automatic) return readGrant(host)?.[key] === true;
}

export function preparationChoices(host: BotHost) {
  if (!host.automatic || !host.pile || !host.assignment) return;
  const saved = readGrant(host);
  return { proactive: saved?.proactive === true, autoTag: saved?.autoTag === true };
}

// Polling reads each switch live. Waiting receipts use one schedule snapshot.
export function running(current: () => Schedule, start: Pick<Schedule, 'epoch' | 'briefEpoch' | 'questions' | 'questionEpoch'>) {
  return {
    get active() { return current().active && current().epoch === start.epoch; },
    get ask() { return start.questions !== false && current().questionEpoch === start.questionEpoch; },
    get brief() {
      return current().active && current().brief && current().epoch === start.epoch && current().briefEpoch === start.briefEpoch;
    }
  };
}

// Keep the controller's live state, never the result of a check. A queued
// draft can still save after stop, and a failed read can be retried.
export function accessNow(host: BotHost, session: Session) {
  // Only a proven lookup write can advance an in-flight brief. Neither undo
  // nor restoring identical bytes after an observed revocation revives it.
  let chain: { saved: Authorization; raw: string } | undefined;
  const unchanged = (strict = false) => storedVersion(host, strict) === grantVersion(session.saved);
  const persisted = (expected?: Authorization) => {
    if (!session.saved || session.removing || session.vault !== host.vaultId()) { chain = undefined; return null; }
    if (expected && expected !== session.saved) return null;
    try { if (unchanged(true)) return session.saved; }
    catch { chain = undefined; return undefined; }
    chain = undefined;
    return null;
  };
  const active = () => session.stopped ? null : persisted() ?? null;
  const rawVersion = () => {
    try { return JSON.stringify(rawGrant(host)); }
    catch { return undefined; }
  };
  const beginBrief = (schedule: () => Schedule): BriefScope => {
    const original = active();
    const raw = rawVersion();
    if (!original || !raw) throw new Error('Access changed');
    // An older record can decode to fewer permissions. It can still run
    // unchanged, but cannot prove a lookup-only transition.
    const start = chain = { saved: original, raw };
    const connection = JSON.stringify(route(host, original));
    const initial = schedule();
    let revision = host.indexRevision?.();
    const exclusions = JSON.stringify(host.index().exclusions);
    const sameExclusions = () => {
      const latest = host.indexRevision?.();
      if (latest !== undefined && latest === revision) return true;
      revision = latest;
      return JSON.stringify(host.index().exclusions) === exclusions;
    };
    const version = grantVersion(original);
    const current = () => {
      // With nothing added there is nothing to excuse. The saved record decides, as for any other job.
      if (original === start.saved) return storedVersion(host) === version;
      if (chain !== start) return false;
      if (rawVersion() === start.raw && active() === start.saved && sameExclusions()
        && connection && JSON.stringify(route(host, original)) === connection
        && schedule().briefEpoch === initial.briefEpoch) return true;
      chain = undefined;
      return false;
    };
    return { grants: structuredClone(original), current };
  };
  const trackLookup = (prior: Authorization, added: string[], change: string | undefined, background: boolean, main: boolean) => {
    const start = chain;
    chain = undefined;
    if (!main) return () => false;
    const before = structuredClone(prior);
    const index = host.index();
    const offered = folderOptions(ordinaryNotes(index));
    const raw = rawVersion();
    if (!index.ready || !added.every(path => offered.some(item => item.path === path))
      || raw !== grantVersion(before) || active() !== prior || !route(host, prior)) return () => false;
    return (next: Authorization) => {
      if (!lookupAddition(before, next, added, change, background) || rawVersion() !== grantVersion(next)) return false;
      if (start?.saved === prior && start.raw === raw) {
        start.saved = next;
        start.raw = grantVersion(next);
        chain = start;
      }
      return true;
    };
  };
  const project = () => session.saved && !session.removing && !session.stopped && session.vault === host.vaultId() ? session.saved : null;
  const connected = () => !!active() && connections(host).some(c => matchesRoute(c, session.saved));
  const plan = (consent: string) => session.saved?.briefConsent === consent && connected();
  const recheck = (expected: Authorization) => connected() && sameGrant(host, expected);
  const connectedGrant = () => connected() && unchanged() ? session.saved : null;

  const question = (grants = active()) => {
    if (grants?.questions !== true || grants !== active() || !host.request) return;
    return route(host, grants);
  };
  const currentQuestion = (grants: Authorization) => !!question(grants) && sameGrant(host, grants);
  const task = (consent?: string) => (!consent || session.saved?.briefConsent === consent)
    && !!question() && unchanged();
  const delegate = () => connected() && question() ? session.saved : null;
  const questionGrant = () => delegate() && unchanged() ? session.saved : null;

  const manualOnly = () => {
    const saved = active();
    return !saved || !(saved.automaticBrief || saved.followUps || saved.automaticPile || saved.autoTag || saved.proactive || saved.autoMemory);
  };
  const pileChoice = () => host.pile ? active()?.automaticPile === true : undefined;
  const readLog = () => !!session.saved?.log && !!connectedGrant();
  const writeGrant = (log: boolean) => {
    if (!session.saved) return;
    const grants = questionGrant();
    if (!grants) return;
    if (log) return grants.journal === true ? grants.journalGrant : undefined;
    return grants.memory ? grants.memoryGrant : undefined;
  };
  const factConsent = () => session.saved?.autoMemory && writeGrant(false) && writeGrant(true) ? session.saved.briefConsent : undefined;
  const renameGrant = (expected: Authorization) =>
    session.saved === expected && session.saved.autoMemory && writeGrant(true) ? writeGrant(false) : undefined;

  // History can show the last receipt even when its connection is unavailable.
  const latestChange = (change?: string) => !!change && active()?.scopeChange === change;
  // Older turns can undo the last choice even without a stored prior scope.
  const canUndoChange = (change?: string) => latestChange(change) && !!question();
  const undoChange = () => {
    const grants = active();
    if (!grants?.scopeBefore || !grants.scopeChange || !question(grants)) return;
    return { change: grants.scopeChange, previous: lookupFolders(grants.scopeBefore).slice(),
      background: grants.scopeBefore.folders.slice(), organizing: grants.scopeBefore.pileFolders?.slice() };
  };
  return { beginBrief, trackLookup, persisted, unchanged, active, project, connected, plan, recheck, connectedGrant, question, currentQuestion,
    task, delegate, questionGrant, manualOnly, pileChoice, readLog, writeGrant, factConsent, renameGrant, latestChange, canUndoChange, undoChange };
}
