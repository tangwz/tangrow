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
  if (id === 'doubao-cli') {
    if (row) {
      if (status.state === 'missing') {
        row.setDesc(t('The selected Doubao CLI is unavailable. Check the installation or choose another service in AI settings.'));
      } else if (status.state === 'outdated') {
        row.setDesc(t('Update the official Doubao CLI to version 2.40.2 or later, then check again.'));
      } else if (status.state === 'unavailable') {
        row.setDesc(t('Could not check the Doubao CLI sign-in. Run doubao auth status in a terminal, then check again.'));
      } else if (status.state === 'signed-out') {
        row.setDesc(t('Sign in with doubao login in a terminal, then test the connection again.'));
      } else {
        row.setDesc(t('Doubao CLI returns results here automatically. Tangrow cannot enforce an output token limit. Doubao may retain task history.'));
      }
      button(row, 'Check again', async () => refresh());
    }
    if (status.state === 'signed-out') return t('Not signed in');
    if (status.state === 'missing') return t('CLI not detected');
  }
  if (status.state === 'unavailable') return t('Could not check');
  if (status.state === 'outdated') return t('Update required');
  if (status.state === 'missing') return t('Not installed');
  if (status.state === 'signed-out') return t('Not signed in · run it in a terminal to sign in');
  const method = status.method ? t(SIGN_IN_METHODS[status.method] ?? status.method) : '';
  return [t('Available'), method, status.outdated ? t('update recommended') : `v${status.version}`].filter(Boolean).join(' · ');
}
