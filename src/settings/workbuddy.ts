import type { App } from 'obsidian';
import type { WorkBuddyRoute } from '../engine/providers/agent-ids';
import { WORKBUDDY_CLI_MIN_VERSION, type LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';
import type { ConnectionParts } from './connections';

const INSTALL = 'npm install -g @tencent-ai/codebuddy-code';
const ROUTE_KEY = 'tangrow:workbuddy-route:v1';

type SetupStatus = Extract<LocalAgentStatus, { state: 'missing' | 'installed' }>;

/** Keep the choice local to this device and vault. An existing connection always starts on the desktop profile. */
export function workBuddyRoute(app: App): WorkBuddyRoute {
  return app.loadLocalStorage(ROUTE_KEY) === 'cli' ? 'cli' : 'desktop';
}

/**
 * The one step WorkBuddy needs before it can run (docs/AI-WORKSPACE.md 4.7), with the command to copy if there is
 * one; null when there is none. `route` is the run mode chosen in settings, which is always the one used.
 */
export function workBuddyStep(plugin: TangrowPlugin, status: SetupStatus, route: WorkBuddyRoute): { text: string; command?: string } | null {
  const t = plugin.t.bind(plugin);
  if (status.state === 'missing') {
    return { text: t('Install WorkBuddy (China edition), or install the standalone CLI with {command}. Then check again.', { command: INSTALL }), command: INSTALL };
  }
  if (status.unavailable === route) {
    return route === 'desktop'
      ? { text: t('The desktop app does not start. Update WorkBuddy, or change the run mode to the standalone CLI.') }
      : { text: t('The standalone CLI does not start. Update it with {command}, or change the run mode to the desktop app.', { command: INSTALL }), command: INSTALL };
  }
  if (status.source !== 'both' && status.source !== route) {
    return route === 'desktop'
      ? { text: t('The desktop app is not installed. Change the run mode to the standalone CLI.') }
      : { text: t('The standalone CLI is not installed. Change the run mode to the desktop app, or install the CLI with {command}.', { command: INSTALL }), command: INSTALL };
  }
  if (status.outdated) {
    return status.source === 'desktop'
      ? { text: t('Update WorkBuddy (China edition), then check again.') }
      : { text: t('Update the standalone CLI to version {version} or later with {command}, then check again.', { version: WORKBUDDY_CLI_MIN_VERSION, command: INSTALL }), command: INSTALL };
  }
  return null;
}

/** Desktop app or standalone CLI, shown only when both are installed (docs/AI-WORKSPACE.md 4.7). Kept per device. */
export function renderWorkBuddyMode(plugin: TangrowPlugin, parent: HTMLElement, parts: ConnectionParts): void {
  const t = plugin.t.bind(plugin);
  const route = workBuddyRoute(plugin.app);
  const group = parent.createDiv({ cls: 'tangrow-ai-conn-segment', attr: { role: 'group', 'aria-label': t('Run mode') } });
  for (const [value, label] of [['desktop', 'Desktop app'], ['cli', 'Standalone CLI']] as const) {
    const option = group.createEl('button', { text: t(label), attr: { type: 'button', 'aria-pressed': String(route === value), 'data-focus': `route:${value}` } });
    option.onclick = () => {
      if (!parts.canEdit() || route === value) return;
      plugin.app.saveLocalStorage(ROUTE_KEY, value);
      // The route lives outside settings, so the list is told to draw again.
      parts.changed('workbuddy');
    };
  }
  parent.createDiv({ cls: 'tangrow-ai-conn-sub', text: t(route === 'desktop' ? 'Uses the signed-in WorkBuddy desktop app.'
    : 'The standalone CLI signs in separately: run codebuddy in a terminal and choose “Log in via Chinese Site”.') });
}
