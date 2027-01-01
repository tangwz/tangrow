import type { BotHost, Connection } from './host';
import type { Authorization } from './store';

export function connections(host: Pick<BotHost, 'connections'>) {
  return host.connections().filter(c => c.id && c.id !== 'doubao-cli' && c.recipient).map(c => ({ ...c }));
}

// Preserve the two short-circuit orders used by the host and by requests.
export function matchesSelection(c: Connection, grants: Authorization) {
  return c.id === grants.connection && c.model === grants.model && c.recipient === grants.recipient;
}

export function matchesRoute(c: Connection, grants: Authorization | null) {
  return c.id === grants?.connection && c.recipient === grants.recipient && c.model === grants.model;
}

export const passed: readonly Pick<Connection, 'id' | 'model'>[] = [{ id: 'claude-code', model: 'opus' }];

export function untested(connection: Connection) {
  return !passed.some(c => c.id === connection.id && c.model === connection.model);
}
