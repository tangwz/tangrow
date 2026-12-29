import { connections, matchesRoute, matchesSelection } from './connections';
import type { Schedule } from './scheduler';
import type { BotHost } from './host';
import { load, lookupFolders, type Authorization } from './store';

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

export function briefAccess(host: BotHost) {
  const grants = readGrant(host);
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
  const unchanged = (strict = false) => storedVersion(host, strict) === grantVersion(session.saved);
  const persisted = (expected?: Authorization) => {
    if (!session.saved || session.removing || session.vault !== host.vaultId() || expected && expected !== session.saved) return null;
    try { return unchanged(true) ? session.saved : null; }
    catch { return undefined; }
  };
  const active = () => session.stopped ? null : persisted() ?? null;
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
  const undoChange = () => {
    const grants = active();
    if (!grants?.scopeBefore || !grants.scopeChange || !question(grants)) return;
    return { change: grants.scopeChange, previous: lookupFolders(grants.scopeBefore).slice(),
      background: grants.scopeBefore.folders.slice(), organizing: grants.scopeBefore.pileFolders?.slice() };
  };
  return { persisted, unchanged, active, project, connected, plan, recheck, connectedGrant, question, currentQuestion,
    task, delegate, questionGrant, readLog, writeGrant, factConsent, renameGrant, latestChange, undoChange };
}
