import type { Connection } from './host';

export const passed: readonly Pick<Connection, 'id' | 'model'>[] = [];

export function untested(connection: Connection) {
  return !passed.some(c => c.id === connection.id && c.model === connection.model);
}
