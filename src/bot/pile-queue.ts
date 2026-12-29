import { dayKey, previousDayKey } from '../model';
import { allowedSource } from './access';
import type { BotHost, BotIndex } from './host';
import { load, type Authorization } from './store';
import { withStore } from './storage/database';

interface Pending { path: string; modified: number; card: boolean; filing: boolean }
export interface Queue {
  scope: string;
  from: string;
  through: string;
  items: Pending[];
  continued?: string;
}
export const queueKey = ['organizing-queue'];

/** This device stores only eligible paths and the remaining kinds of work.
 * Never scan earlier than the first yesterday covered by the current grant. */
export async function discover(host: BotHost, auth: Authorization, scope: string, index: BotIndex, inbox: string) {
  let read!: IDBRequest<Queue | undefined>;
  await withStore(host, 'readonly', store => { read = store.get(queueKey); });
  const old = read.result;
  const previous = old?.scope === scope ? old : undefined;
  const yesterday = previousDayKey(host.today());
  const first = previous?.from ?? (old && !previous ? yesterday : auth.pileFrom ?? yesterday);
  const prior = new Map(previous?.items.map(item => [item.path, item]));
  const items: Pending[] = [];
  for (const { path, modified, fields } of index.notes) {
    if (!Number.isFinite(modified)) continue;
    const date = dayKey(modified);
    if (date > yesterday || date < first || fields?.tangrow_processed_at || fields?.tangrow_capture_processing != null
      || !allowedSource(path, fields, index.exclusions, { folders: auth.folders, channel: 'main', memory: false, log: false })) continue;
    const known = prior.get(path);
    if (previous && date <= previous.through && !known) continue;
    const kind = fields?.tangrow_kind;
    const same = known?.modified === modified;
    const card = (!same || known.card) && (kind === 'capture' || kind === 'literature');
    const filing = (!same || known.filing) && (kind === 'capture' || ((!kind || kind === 'note') && path.startsWith(inbox + '/')));
    if (card || filing) items.push({ path, modified, card, filing });
  }
  const queue: Queue = { scope, from: first, through: yesterday,
    items: items.sort((a, b) => a.modified - b.modified), continued: previous?.continued };
  return { queue, original: JSON.stringify(previous) };
}

export function consume(queue: Queue, task: 'distill-cards' | 'para-file', paths: string[]) {
  const done = new Set(paths);
  for (const item of queue.items) if (done.has(item.path)) item[task === 'distill-cards' ? 'card' : 'filing'] = false;
  queue.items = queue.items.filter(item => item.card || item.filing);
}

export interface Waiting { id: string; created: number; count: number }
export function pressure(pending: Waiting[], now: number) {
  const unique = [...new Map(pending.filter(row => row.count > 0).map(row => [row.id, row])).values()];
  const oldest = unique.sort((a, b) => a.created - b.created)[0];
  const count = unique.reduce((sum, row) => sum + row.count, 0);
  if (oldest && (count > 10 || now - oldest.created > 3 * 86400000)) return { count, oldest: oldest.id };
}

/** Called under the same producer lock as discovery. A rename can arrive before
 * the metadata cache settles, so only update the queue, never open a note here.
 * Discovery and LookupAccess must still approve the destination before use. */
export async function renameQueued(host: BotHost, consent: string, from: string, to: string) {
  await withStore(host, 'readwrite', store => {
    const request: IDBRequest<Queue | undefined> = store.get(queueKey);
    request.onsuccess = () => {
      const queue = request.result;
      const auth = load(host);
      if (!queue || !auth || auth === 'removing' || auth.briefConsent !== consent || !auth.automaticPile) return;
      const matches = (path: string) => path === from || path.startsWith(from + '/');
      if (!queue.items.some(item => matches(item.path))) return;
      const exclusions = host.pile!.exclusions();
      queue.items = queue.items.filter(item => {
        if (!matches(item.path)) return true;
        item.path = to + item.path.slice(from.length);
        return allowedSource(item.path, host.note(item.path)?.fields, exclusions,
          { folders: auth.pileFolders ?? auth.folders, channel: 'main', memory: false, log: false });
      });
      store.put(queue, queueKey);
    };
  }, 'strict');
}
