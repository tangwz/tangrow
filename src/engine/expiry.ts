import { TASK_EDIT_ID } from './task-changes';
import { MEMORY_TASK } from '../memory-format';
import type { ChangeSetRecord } from './types';

export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RETRY_EXPIRED = 'The retry period has expired. Review and confirm a new proposal.';
export const TASK_EXPIRED = 'Task confirmation expired. Review and confirm a new proposal.';

export function changeExpiry(record: ChangeSetRecord): number {
  if (record.state !== 'applied' && !(record.state === 'applying' && (record.taskId === TASK_EDIT_ID || record.taskId === MEMORY_TASK || record.retrying))) return Infinity;
  const applied = Date.parse(record.appliedAt);
  return Number.isFinite(applied) ? applied + UNDO_WINDOW_MS + 1 : 0;
}

export function retryExpired(record: ChangeSetRecord, now: number) {
  return now >= changeExpiry(record) && Object.values(record.items).some(item => item.status === 'paused' && item.pause === 'error');
}

export function refreshAtExpiry(root: HTMLElement, expiry: number, refresh: () => void) {
  if (!Number.isFinite(expiry)) return;
  let clear: (() => void) | undefined;
  const schedule = (win: Window) => {
    clear?.();
    const id = win.setTimeout(refresh, Math.max(0, expiry - Date.now()));
    clear = () => win.clearTimeout(id);
  };
  const win = root.ownerDocument?.defaultView;
  if (win) schedule(win);
  const off = root.onWindowMigrated?.(schedule);
  return () => { off?.(); clear?.(); };
}
