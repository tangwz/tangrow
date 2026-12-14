import { Notice, type App, type Setting } from 'obsidian';
import type { WorkBuddyRoute } from '../engine/providers/agent-ids';
import { WORKBUDDY_CLI_MIN_VERSION, type LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';

const INSTALL = 'npm install -g @tencent-ai/codebuddy-code';
const GUIDE = 'https://www.workbuddy.cn/docs/cli/quickstart';
const ROUTE_KEY = 'tangrow:workbuddy-route:v1';

type SetupStatus = Extract<LocalAgentStatus, { state: 'missing' | 'installed' }>;
export type AddButton = (row: Setting, label: string, save: () => Promise<void>) => void;

/** Keep the choice local to this device and vault. An existing connection always starts on the desktop profile. */
export function workBuddyRoute(app: App): WorkBuddyRoute {
  return app.loadLocalStorage(ROUTE_KEY) === 'cli' ? 'cli' : 'desktop';
}

function guidance(plugin: TangrowPlugin, status: SetupStatus, route: WorkBuddyRoute): string {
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
    return t('Sign in to WorkBuddy (China edition). If direct access fails, you can copy a request to the desktop app and paste the reply here. For automatic replies, install the CLI with {command}.', { command: INSTALL });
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

/** Render one WorkBuddy card. Detection alone cannot change the account that will receive a request. */
export function renderWorkBuddySetup(
  plugin: TangrowPlugin, status: SetupStatus, row: Setting | null, button: AddButton, refresh: () => void
): string {
  const t = plugin.t.bind(plugin);
  const installed = status.state === 'installed';
  const cli = installed && status.source !== 'desktop';
  const desktop = installed && status.source !== 'cli' && !status.outdated;
  const canUseCli = cli && !status.outdated;
  if (row) {
    const route = workBuddyRoute(plugin.app);
    row.setDesc(guidance(plugin, status, route));
    row.infoEl.createEl('a', {
      cls: 'tangrow-ai-key-link', text: t('Installation and sign-in guide ↗'), href: GUIDE,
      attr: { target: '_blank', rel: 'noopener noreferrer' }
    });
    if (!cli || canUseCli) {
      button(row, cli ? 'Copy sign-in command' : 'Copy install command', async () => {
        try {
          const clipboard = row.settingEl.ownerDocument.defaultView?.navigator.clipboard;
          if (!clipboard) throw new Error();
          await clipboard.writeText(cli ? 'codebuddy' : INSTALL);
          new Notice(t('Command copied. Run it in a terminal outside your vault.'));
        } catch { new Notice(t('Copy the command from the setup instructions.')); }
      });
    }
    if (route === 'cli' || canUseCli) {
      const fallback = desktop ? 'Use desktop app' : 'Stop using the CLI';
      button(row, route === 'desktop' ? 'Use CLI for automatic replies' : fallback, async () => {
        plugin.app.saveLocalStorage(ROUTE_KEY, route === 'desktop' ? 'cli' : 'desktop');
        refresh();
      });
    }
    if (!canUseCli || status.unavailable) button(row, 'Check again', async () => refresh());
  }

  if (!installed) return t('Not detected');
  if (!cli) return t(status.outdated ? 'Update the desktop app' : 'Desktop app detected');
  if (status.outdated) return t('Update the CLI');
  if (status.unavailable === 'desktop') return t('CLI v{version} · Update desktop app', { version: status.version });
  return t(desktop ? 'CLI v{version} + desktop' : 'CLI detected · v{version}', { version: status.version });
}
