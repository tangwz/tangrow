import type { BotHost, ViewHost } from '../../src/bot/host';

/** The core reads these four from the host itself and the view reads them from `ui`. The plugin gives both the same objects. */
export function app(ui: Partial<Omit<ViewHost, 'tasks'>> & { tasks?: object } | undefined): Pick<BotHost, 'ui' | 'tasks' | 'language' | 'refresh' | 'revealSource'> {
  return { ui: ui as BotHost['ui'], tasks: ui?.tasks as BotHost['tasks'], language: ui?.language, refresh: ui?.refresh, revealSource: ui?.revealSource };
}
