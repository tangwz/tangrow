import { viewDraft, type DraftView } from './storage/drafts';
import type { BotHost } from './host';
import { readTrial, recordTrial } from './storage/trial-counts';

type ViewEvent = { kind: 'openBrief'; day: string } | { kind: 'show'; id: string } | DraftView;

/** Views can only mark existing deliveries, never generate them. */
export function trialCounts(host: BotHost, current: () => boolean) {
  if (!host.ownerTrial) return;
  const changes = new EventTarget();
  return {
    changes,
    read: () => readTrial(host, current),
    seen(event: ViewEvent) {
      if (!current()) return;
      const work = event.kind === 'openDraft' || event.kind === 'showRelay' ? viewDraft(host, current, event) : recordTrial(host, current, [event]);
      void work.then(() => changes.dispatchEvent(new Event('change'))).catch(() => {});
    }
  };
}

export type Trial = ReturnType<typeof trialCounts>;
