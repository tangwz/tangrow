import type { Setting } from 'obsidian';
import type { AgentId } from '../engine/providers/agent-ids';
import type { LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';
import { renderWorkBuddySetup, type AddButton } from './workbuddy';

const SIGN_IN_METHODS: Readonly<Record<string, string>> = {
  'claude.ai': 'Claude subscription', oauth_token: 'Claude subscription', console: 'Anthropic Console',
  apiKey: 'API key', 'api-key': 'API key', chatgpt: 'ChatGPT sign-in'
};

/** Label every card, but only add controls to the currently selected connection. */
export function renderAgentSetup(
  plugin: TangrowPlugin, id: AgentId, status: LocalAgentStatus, row: Setting | null, button: AddButton, refresh: () => void
): string {
  const t = plugin.t.bind(plugin);
  if (status.state === 'installed' || (id === 'workbuddy' && status.state === 'missing')) {
    return renderWorkBuddySetup(plugin, status, row, button, refresh);
  }
  if (status.state === 'desktop') {
    if (row) {
      button(row, 'Open desktop app', async () => {
        if (await status.open().catch(() => false)) return;
        refresh();
        throw new Error('Could not open the desktop app. Open it manually.');
      });
    }
    return t('Desktop app detected');
  }
  if (status.state === 'missing' && id === 'doubao-work') {
    if (row) {
      row.setDesc(t('The standalone app was not detected. You can still copy requests, open Doubao Work yourself and paste the JSON reply here. You can also use Work mode in Doubao for desktop.'));
      row.infoEl.createEl('a', {
        cls: 'tangrow-ai-key-link', text: t('Desktop app website ↗'), href: 'https://www.doubao.com/work',
        attr: { target: '_blank', rel: 'noopener noreferrer' }
      });
      button(row, 'Check again', async () => refresh());
    }
    return t('Not detected');
  }
  if (status.state === 'missing') return t('Not installed');
  if (status.state === 'signed-out') return t('Not signed in · run it in a terminal to sign in');
  const method = status.method ? t(SIGN_IN_METHODS[status.method] ?? status.method) : '';
  return [t('Available'), method, status.outdated ? t('update recommended') : `v${status.version}`].filter(Boolean).join(' · ');
}
