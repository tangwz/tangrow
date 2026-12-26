import type { BotHost } from './host';

export interface Bot {
  readonly established: boolean;
  stop(): void;
}

export function createBot(host: BotHost): Bot | null {
  // A missing or inaccessible local marker must never affect ordinary conversations.
  let established = false;
  try { established = host.loadLocal('tangrow-bot-v1') === true; }
  catch { /* Local storage unavailable. Stay dormant. */ }
  return {
    get established() { return established; },
    stop() { established = false; }
  };
}
