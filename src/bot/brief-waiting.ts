import { exclusionReason } from '../engine/context';
import { AccessChanged, LookupAccess } from './access';
import { briefPage, type Brief } from './brief';
import type { Delivery } from './budget';
import type { BotHost } from './host';
import { schedule } from './scheduler';
import { briefFields, connections, preview } from './setup';
import { load } from './store';

/** What an automatic brief was prepared from, kept with it until it can be shown. */
export interface Receipt {
  epoch?: string;
  briefEpoch?: string;
  /** Notes whose tasks, projects, links or statements were sent. */
  sources: string[];
  /** Memory, log and Journal pages, with a fingerprint of the text that was sent. */
  pages: { path: string; fingerprint?: string }[];
}

/** A finished automatic brief the user has not seen yet. */
export interface Waiting extends Receipt { id: string; brief: Brief }

/** Consent, pause, brief time and day are all unchanged. Each reviewed or background access change renews the consent. */
export function holds(host: BotHost, { brief, epoch, briefEpoch }: Waiting) {
  const grants = load(host);
  const settings = schedule(host);
  return !!grants && grants !== 'removing' && grants.automaticBrief === true && !!brief.consent && grants.briefConsent === brief.consent
    && brief.day === host.today() && settings.active && settings.brief && settings.epoch === epoch && settings.briefEpoch === briefEpoch;
}

/**
 * Checks a waiting brief again right before it is shown, also after a restart. Edited tasks and project notes are
 * fine: the page matches its rows with the live tasks. Throws when the brief may no longer be shown or none of its
 * tasks are left. False means not now: the connection or the vault index is not available yet.
 */
async function recheck(host: BotHost, waiting: Waiting) {
  const check = () => {
    const grants = load(host);
    if (!grants || grants === 'removing' || !holds(host, waiting)) throw new AccessChanged();
    const connection = connections(host).find(item => item.id === grants.connection);
    if (connection && (connection.model !== grants.model || connection.recipient !== grants.recipient)) throw new AccessChanged();
    return { grants, available: !!connection && host.index().ready };
  };
  const { grants, available } = check();
  if (!available) return false;
  for (const path of waiting.sources) {
    // The tasks of a deleted or moved note drop out of the page by themselves.
    if (!host.note(path)) continue;
    // An unreadable note cannot prove it is still allowed.
    const current = await briefFields(host, path);
    if (!current || exclusionReason(path, current.fields, host.index().exclusions)) throw new AccessChanged();
  }
  if (waiting.pages.length) {
    const scope = { ...grants, channel: 'main' as const, selected: waiting.pages.map(page => page.path) };
    const access = new LookupAccess(host, () => holds(host, waiting) ? scope : null, new AbortController().signal);
    for (const { path, fingerprint } of waiting.pages) {
      await access.require(path);
      if (access.fingerprint(path) !== fingerprint) throw new AccessChanged();
    }
  }
  if (!check().available || preview(host).loading) return false;
  if (!briefPage(waiting.brief, host)) throw new AccessChanged();
  return true;
}

/** Resolves on a clock signal once the user is idle, or when the wait no longer applies. */
export async function untilIdle(host: BotHost, valid: () => boolean, onWake: (wake?: () => void) => void) {
  while (valid() && host.automatic?.quiet()) {
    await new Promise<void>(resolve => { onWake(() => { onWake(); resolve(); }); });
  }
}

/** Waits for the user to be idle, checks the brief again and hands it over once. 'wait' leaves it for a later tick. */
export async function deliverWaiting(host: BotHost, waiting: Waiting, valid: () => boolean, idle: () => Promise<void>,
  deliver: (ready: () => boolean) => Promise<Delivery>): Promise<Delivery> {
  for (;;) {
    await idle();
    if (!valid() || !await recheck(host, waiting)) return 'wait';
    const outcome = await deliver(() => valid() && !host.automatic?.quiet());
    if (outcome !== 'wait') return outcome;
  }
}
