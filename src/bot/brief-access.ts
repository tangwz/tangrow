import type { BotHost } from './host';
import { connections } from './setup';
import { load } from './store';

// Only the desktop tools available to Bot can report a pre-launch file failure.
export function localBriefTool(connection?: string) {
  return connection === 'codex' || connection === 'claude-code' || connection === 'workbuddy';
}

// Resolve both initial preparation and a possible retry against the live connection.
export function briefAccess(host: BotHost) {
  const grants = load(host);
  if (!grants || grants === 'removing' || !grants.briefConsent) return;
  const connection = connections(host).find(c => c.id === grants.connection
    && c.model === grants.model && c.recipient === grants.recipient);
  if (connection) return { grants, connection };
}
