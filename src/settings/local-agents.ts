import type { Setting } from 'obsidian';
import type { AgentId } from '../engine/providers/agent-ids';
import type { LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';
import { renderWorkBuddySetup, type AddButton } from './workbuddy';

const SIGN_IN_METHODS: Readonly<Record<string, string>> = {
  'claude.ai': 'Claude subscription', oauth_token: 'Claude subscription', console: 'Anthropic Console',
  apiKey: 'API key', 'api-key': 'API key', chatgpt: 'ChatGPT sign-in'
};

/** Keep the current connection visible even if it has been uninstalled since selection. */
export function renderLocalAgents(
  plugin: TangrowPlugin, row: Setting, button: AddButton, refresh: () => void, choose: (id: AgentId) => Promise<void>
): { choices: HTMLButtonElement[]; dispose: () => void } {
  const t = plugin.t.bind(plugin);
  const kit = plugin.agentKit!;
  const current = plugin.aiAgent();
  const title = row.settingEl.createDiv({ cls: 'tangrow-ai-services-title', text: t('Local agents') });
  const cards = row.settingEl.createDiv({ cls: 'tangrow-ai-services', attr: { role: 'group', 'aria-label': t('Local agents') } });
  const more = row.settingEl.createEl('details', { cls: 'tangrow-ai-other-agents' });
  const summary = more.createEl('summary');
  const list = more.createDiv({ cls: 'tangrow-ai-agent-list' });
  const entries = plugin.localAgentIds.map((id) => {
    const selected = id === current;
    const parent = selected || plugin.hasLocalAgent(id) ? cards : list;
    const choice = parent.createEl('button', { cls: 'tangrow-ai-service', attr: { type: 'button', 'aria-pressed': String(selected), 'data-agent': id } });
    choice.createEl('strong', { text: t(kit.presets[id].label) });
    const label = choice.createSpan();
    choice.onclick = () => selected ? undefined : choose(id);
    return { id, choice, label, selected };
  });

  function updateGroups(): void {
    const count = list.children.length;
    title.hidden = cards.hidden = !cards.children.length;
    more.hidden = !count;
    if (!count) return;
    if (!cards.hidden) summary.textContent = t('Other local agents ({count})', { count });
    else if (entries.some(({ label }) => label.dataset.state === 'checking')) summary.textContent = t('Checking local agents…');
    else if (entries.every(({ label }) => label.dataset.state === 'missing')) summary.textContent = t('No local agents detected · {count} options', { count });
    else summary.textContent = t('Local agents ({count})', { count });
  }

  let controller: AbortController;
  const recheck = button(row, 'Check again', async () => scan());
  function scan(): void {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    // Only rebuild setup actions. Keep unsaved API keys and custom model IDs in their inputs.
    for (const control of Array.from(row.controlEl.children)) if (control !== recheck) control.remove();
    row.infoEl.querySelector('a')?.remove();
    const hint = current && kit.presets[current].hint;
    row.setDesc(t(hint || 'Local agents need no API key here. Both connection types may use online models.'));
    entries.forEach(({ id, choice, label, selected }, index) => {
      label.textContent = t('Checking…');
      label.dataset.state = 'checking';
      void plugin.detectAgent(id, signal).then((status) => {
        if (signal.aborted) return;
        label.dataset.state = status?.state ?? 'unknown';
        label.textContent = status ? renderAgentSetup(plugin, id, status, selected ? row : null, button, refresh) : t('Could not check');
        if (!status && selected) row.setDesc(t('Could not check the selected CLI. Check again to retry.'));
        const parent = selected || (status && status.state !== 'missing') ? cards : list;
        if (choice.parentElement !== parent) {
          // Probes finish out of order. Move just this button, keeping both groups in preset order.
          const next = entries.slice(index + 1).find((entry) => entry.choice.parentElement === parent);
          const focused = choice.ownerDocument.activeElement;
          parent.insertBefore(choice, next?.choice ?? null);
          updateGroups();
          if (focused === choice || (focused === summary && more.hidden)) {
            (parent === list && !more.open ? summary : choice).focus({ preventScroll: true });
          }
        } else updateGroups();
      });
    });
    updateGroups();
  }
  scan();
  return { choices: entries.map(({ choice }) => choice), dispose: () => controller.abort() };
}

/** Label every option, but only add controls to the currently selected connection. */
function renderAgentSetup(
  plugin: TangrowPlugin, id: AgentId, status: LocalAgentStatus, row: Setting | null, button: AddButton, refresh: () => void
): string {
  const t = plugin.t.bind(plugin);
  if (status.state === 'installed' || (id === 'workbuddy' && status.state === 'missing')) {
    return renderWorkBuddySetup(plugin, status, row, button, refresh);
  }
  if (id === 'doubao-cli') {
    if (row) {
      if (status.state === 'missing') {
        row.setDesc(t('Doubao CLI is not installed. After installing it, sign in with doubao login and check again.'));
      } else if (status.state === 'outdated') {
        row.setDesc(t('Update the official Doubao CLI to version 2.40.2 or later, then check again.'));
      } else if (status.state === 'unavailable') {
        row.setDesc(t('Could not check the Doubao CLI sign-in. Run doubao auth status in a terminal, then check again.'));
      } else if (status.state === 'signed-out') {
        row.setDesc(t('Sign in with doubao login in a terminal, then test the connection again.'));
      } else {
        row.setDesc(t('Doubao CLI returns results here automatically. Tangrow cannot enforce an output token limit. Doubao may retain task history.'));
      }
    }
    if (status.state === 'signed-out') return t('Not signed in');
  }
  if (status.state === 'unavailable') return t('Could not check');
  if (status.state === 'outdated') return t('Update required');
  if (status.state === 'missing') return t('Not installed');
  if (status.state === 'signed-out') return t('Not signed in · run it in a terminal to sign in');
  const method = status.method ? t(SIGN_IN_METHODS[status.method] ?? status.method) : '';
  return [t('Available'), method, status.outdated ? t('update recommended') : `v${status.version}`].filter(Boolean).join(' · ');
}
