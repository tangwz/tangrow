import { dayKey, previousDayKey } from '../model';
import { allowedSource } from './access';
import { drafts } from './drafts';
import type { BotHost, BotIndex, PendingApproval } from './host';
import { readGrant } from './gate';
import type { Authorization } from './store';
import { changeQueue, readQueue } from './storage/piles';

interface Pending { path: string; modified: number; card: boolean; filing: boolean }
export interface Queue {
  scope: string;
  from: string;
  through: string;
  items: Pending[];
  continued?: string;
  /** Eligible paths dated within the last LATE_DAYS days that a scan has already seen. A note missing here
   * arrived later, for example by sync with its original modified time, and still needs work. */
  seen?: string[];
}

const LATE_DAYS = 14;

/** This device stores only eligible paths and the remaining kinds of work.
 * Never scan earlier than the first yesterday covered by the current grant. */
export async function discover(host: BotHost, auth: Authorization, scope: string, index: BotIndex, inbox: string) {
  const old = await readQueue(host);
  const previous = old?.scope === scope ? old : undefined;
  const yesterday = previousDayKey(host.today());
  const first = previous?.from ?? (old && !previous ? yesterday : auth.pileFrom ?? yesterday);
  const prior = new Map(previous?.items.map(item => [item.path, item]));
  const before = previous?.seen && new Set(previous.seen);
  let horizon = yesterday;
  for (let i = 0; i < LATE_DAYS; i++) horizon = previousDayKey(horizon);
  const seen: string[] = [];
  const items: Pending[] = [];
  for (const { path, modified, fields } of index.notes) {
    if (!Number.isFinite(modified)) continue;
    const date = dayKey(modified);
    if (date > yesterday || date < first || fields?.tangrow_processed_at || fields?.tangrow_capture_processing != null
      || !allowedSource(path, fields, index.exclusions, { folders: auth.folders, channel: 'main', memory: false, log: false })) continue;
    const known = prior.get(path);
    const late = !!before && date >= horizon && !before.has(path);
    if (date >= horizon) seen.push(path);
    if (previous && date <= previous.through && !known && !late) continue;
    const kind = fields?.tangrow_kind;
    const same = known?.modified === modified;
    const card = (!same || known.card) && (kind === 'capture' || kind === 'literature');
    const filing = (!same || known.filing) && (kind === 'capture' || ((!kind || kind === 'note') && path.startsWith(inbox + '/')));
    if (card || filing) items.push({ path, modified, card, filing });
  }
  const queue: Queue = { scope, from: first, through: yesterday,
    items: items.sort((a, b) => a.modified - b.modified), continued: previous?.continued, seen };
  return { queue, original: JSON.stringify(previous && { ...previous, seen: undefined }) };
}

export function consume(queue: Queue, task: 'distill-cards' | 'para-file', paths: string[]) {
  const done = new Set(paths);
  for (const item of queue.items) if (done.has(item.path)) item[task === 'distill-cards' ? 'card' : 'filing'] = false;
  queue.items = queue.items.filter(item => item.card || item.filing);
}

/** Drafts that still need the user count toward the same backlog. */
export async function waitingDrafts(host: BotHost): Promise<PendingApproval[]> {
  if (!host.assignment) return [];
  return (await drafts(host)).items
    .filter(d => !d.dismissed && (d.state === 'decision' || d.state === 'returned' && !d.opened))
    .map(d => ({ id: d.id, created: d.at, count: 1 }));
}

export function pressure(pending: PendingApproval[], now: number) {
  const unique = [...new Map(pending.filter(row => row.count > 0).map(row => [row.id, row])).values()];
  const oldest = unique.sort((a, b) => a.created - b.created)[0];
  const count = unique.reduce((sum, row) => sum + row.count, 0);
  if (oldest && (count > 10 || now - oldest.created > 3 * 86400000)) return { count, oldest: oldest.id };
}

/** Called under the same producer lock as discovery. A rename can arrive before
 * the metadata cache settles, so only update the queue, never open a note here.
 * Discovery and LookupAccess must still approve the destination before use. */
export async function renameQueued(host: BotHost, consent: string, from: string, to: string) {
  await changeQueue(host, queue => {
    const auth = readGrant(host);
    if (!queue || !auth || auth.briefConsent !== consent || !auth.automaticPile) return;
    const matches = (path: string) => path === from || path.startsWith(from + '/');
    const seen = queue.seen?.some(matches);
    if (seen) queue.seen = queue.seen!.map(path => matches(path) ? to + path.slice(from.length) : path);
    if (!queue.items.some(item => matches(item.path))) return seen ? queue : undefined;
    const exclusions = host.pile!.exclusions();
    queue.items = queue.items.filter(item => {
      if (!matches(item.path)) return true;
      item.path = to + item.path.slice(from.length);
      return allowedSource(item.path, host.note(item.path)?.fields, exclusions,
        { folders: auth.pileFolders ?? auth.folders, channel: 'main', memory: false, log: false });
    });
    return queue;
  });
}
