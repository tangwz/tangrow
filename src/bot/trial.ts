import { viewDraft, type DraftView } from './storage/drafts';
import type { BotHost } from './host';
import { readTrial, recordTrial } from './storage/trial-counts';

type ViewEvent = { kind: 'openBrief'; day: string } | { kind: 'show' | 'showQuestion'; id: string } | DraftView;

/** Views can only mark existing deliveries, never generate them. */
export function trialCounts(host: BotHost, current: () => boolean) {
  if (!host.ownerTrial) return;
  const changes = new EventTarget();
  return {
    changes,
    async taskSaved(id: string, proposalId: string | undefined, undone: boolean) {
      const receipts = proposalId ? [id, proposalId] : [id];
      await recordTrial(host, current, receipts.map(receipt => ({ kind: undone ? 'undoAccept' : 'added', receipt })));
      changes.dispatchEvent(new Event('change'));
    },
    link(id: string, receipt: string) {
      void recordTrial(host, current, [{ kind: 'linkAnswer', id, receipt }])
        .then(() => changes.dispatchEvent(new Event('change'))).catch(() => {});
    },
    read: () => readTrial(host, current),
    seen(event: ViewEvent) {
      if (!current()) return;
      const work = event.kind === 'openDraft' || event.kind === 'showRelay' ? viewDraft(host, current, event) : recordTrial(host, current, [event]);
      void work.then(() => changes.dispatchEvent(new Event('change'))).catch(() => {});
    }
  };
}

export type Trial = ReturnType<typeof trialCounts>;
