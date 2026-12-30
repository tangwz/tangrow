import type { BotHost } from './host';
import type { Retry } from './storage/budget';

// Only the desktop tools available to Bot can report a pre-launch file failure.
export function localBriefTool(connection?: string) {
  return connection === 'codex' || connection === 'claude-code' || connection === 'workbuddy';
}

// A network error alone is not proof of recovery. An unchanged online flag
// must not spend the retry on the next timer, focus event or window startup.
export function retryDue(clock: Pick<NonNullable<BotHost['automatic']>, 'online' | 'reconnectedAt'>, retry?: Retry) {
  if (retry?.reason !== 'network') return retry?.due;
  if (clock.online?.() !== true) return;
  const restored = clock.reconnectedAt?.();
  if (restored && restored > retry.due) return restored;
  if (retry.offline === true) return retry.due;
}
