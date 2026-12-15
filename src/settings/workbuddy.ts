import type { App } from 'obsidian';
import type { WorkBuddyRoute } from '../engine/providers/agent-ids';
import { WORKBUDDY_CLI_MIN_VERSION, type LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';
import type { ConnectionParts } from './connections';

const INSTALL = 'npm install -g @tencent-ai/codebuddy-code';
const ROUTE_KEY = 'tangrow:workbuddy-route:v1';

type SetupStatus = Extract<LocalAgentStatus, { state: 'missing' | 'installed' }>;
export const WORKBUDDY_COMMANDS = { install: INSTALL, signIn: 'codebuddy' } as const;

/** Keep the choice local to this device and vault. An existing connection always starts on the desktop profile. */
export function workBuddyRoute(app: App): WorkBuddyRoute {
  return app.loadLocalStorage(ROUTE_KEY) === 'cli' ? 'cli' : 'desktop';
}

/** The step a WorkBuddy installation needs, in one sentence. */
export function workBuddyGuidance(plugin: TangrowPlugin, status: SetupStatus, route: WorkBuddyRoute): string {
  const t = plugin.t.bind(plugin);
  if (status.state === 'missing') {
    return t('Run {command} in a terminal, then run codebuddy and sign in via Chinese Site. You can also install WorkBuddy (China edition).', { command: INSTALL });
  }
  if (status.source === 'desktop') {
    if (status.outdated) return t('Update WorkBuddy (China edition) or install its standalone CLI with {command}. Then check again.', { command: INSTALL });
    if (route === 'cli') return t('The selected CLI is unavailable. Update codebuddy or switch to the desktop app here.');
    if (status.unavailable === 'cli') {
      return t('Using the desktop app. For automatic replies, check that codebuddy {version} or later can start, then check again.', { version: WORKBUDDY_CLI_MIN_VERSION });
    }
    return t('Sign in to WorkBuddy (China edition) and test the connection. If its built-in CLI cannot sign in, set up the standalone CLI with {command}.', { command: INSTALL });
  }
  if (status.outdated) return t('Update codebuddy to version {version} or later using the installation guide. Then check again.', { version: WORKBUDDY_CLI_MIN_VERSION });
  if (status.unavailable === 'desktop' && route === 'desktop') {
    return t('The selected desktop app is unavailable. Update WorkBuddy or run codebuddy in a terminal, sign in via Chinese Site and enable the CLI here.');
  }
  if (route === 'cli') {
    return t('Using the standalone CLI. For first sign-in, run codebuddy in a terminal, choose “Log in via Chinese Site” and use your WorkBuddy account. Then test the connection.');
  }
  return t(status.source === 'both'
    ? 'Currently using the desktop app. For automatic replies, run codebuddy in a terminal, sign in via Chinese Site and enable the CLI here. It uses a separate sign-in.'
    : 'Run codebuddy in a terminal, choose “Log in via Chinese Site” and enable the CLI here. It uses its own sign-in.');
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
