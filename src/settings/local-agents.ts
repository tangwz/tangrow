// An expanded local tool in the connection list of AI settings (docs/AI-WORKSPACE.md 4.7): the step the user must
// take, if any, with its command to copy; the models for organizing; WorkBuddy's run mode when both installations are
// present; a folded note with the details; the test and "Set as default". Owner build only (docs/AI-ENGINE.md 16.6).
import type { AgentId } from '../engine/providers/agent-ids';
import type { LocalAgentStatus } from '../engine/providers/agents';
import type TangrowPlugin from '../main';
import type { ConnectionEntry } from '../types';
import type { ConnectionParts } from './connections';
import { renderWorkBuddyMode, workBuddyGuidance, WORKBUDDY_COMMANDS } from './workbuddy';

/** The command that signs a tool in, run in a terminal. */
const SIGN_IN: Readonly<Record<AgentId, string>> = { 'claude-code': 'claude', codex: 'codex login', workbuddy: 'codebuddy', 'doubao-cli': 'doubao login' };

/** What the user must do before the tool can be used; null when nothing. */
function step(plugin: TangrowPlugin, id: AgentId, status: LocalAgentStatus | undefined, entry: ConnectionEntry): { text: string; command?: string } | null {
  const t = plugin.t.bind(plugin);
  const name = t(plugin.agentKit!.presets[id].label);
  if (id === 'workbuddy' && status && (status.state === 'installed' || status.state === 'missing')) {
    if ((entry.state ?? 'ready') === 'ready') return null;
    return { text: workBuddyGuidance(plugin, status, plugin.workBuddyRoute()), command: status.state === 'installed' && status.source !== 'desktop' ? WORKBUDDY_COMMANDS.signIn : WORKBUDDY_COMMANDS.install };
  }
  if (!status) return entry.state === 'unknown' ? { text: t('{name} is not found on this device. Install it, then check again.', { name }) } : null;
  if (id === 'doubao-cli') {
    switch (status.state) {
      case 'missing': return { text: t('Doubao CLI is not installed. After installing it, sign in with doubao login and check again.') };
      case 'outdated': return { text: t('Update the official Doubao CLI to version 2.40.2 or later, then check again.') };
      case 'unavailable': return { text: t('Could not check the Doubao CLI sign-in. Run doubao auth status in a terminal, then check again.'), command: 'doubao auth status' };
      case 'signed-out': return { text: t('Sign in with doubao login in a terminal, then test the connection again.'), command: SIGN_IN[id] };
      default: return null;
    }
  }
  switch (status.state) {
    case 'missing': return { text: t('{name} is not found on this device. Install it, then check again.', { name }) };
    case 'outdated': return { text: t('Update {name} to version {version} or later, then check again.', { name, version: plugin.agentKit!.presets[id].minVersion }) };
    case 'unavailable': return { text: t('Could not check {name}. Run it once in a terminal, then check again.', { name }), command: SIGN_IN[id] };
    case 'signed-out': return { text: t('Sign in: run {command} in a terminal, then check again.', { command: SIGN_IN[id] }), command: SIGN_IN[id] };
    case 'ready': return status.outdated ? { text: t('Update {name} to version {version} or later, then check again.', { name, version: plugin.agentKit!.presets[id].minVersion }) } : null;
    default: return null;
  }
}

/** Version details for the folded note. */
function versions(plugin: TangrowPlugin, status: LocalAgentStatus | undefined): string {
  const t = plugin.t.bind(plugin);
  if (!status || status.state === 'missing' || !status.version) return '';
  if (status.state === 'installed') {
    return status.source === 'both' ? t('Desktop app and CLI {version}', { version: status.version }) : status.source === 'cli' ? t('CLI {version}', { version: status.version }) : t('Desktop app');
  }
  return t('Version {version}', { version: status.version });
}

export function renderAgentDetail(plugin: TangrowPlugin, parent: HTMLElement, entry: ConnectionEntry, parts: ConnectionParts): void {
  const t = plugin.t.bind(plugin);
  const id = entry.id as AgentId;
  const preset = plugin.agentKit!.presets[id];
  const status = plugin.agentDetails(id);
  const todo = step(plugin, id, status, entry);
  if (todo) {
    const callout = parent.createDiv({ cls: 'tangrow-ai-conn-callout', attr: { role: 'status' } });
    callout.createSpan({ text: todo.text });
    if (todo.command) parts.copy(callout, todo.command);
    parts.button(callout, 'Check again', async () => parts.recheck(), 'tangrow-ai-conn-link');
  }
  if (id === 'workbuddy' && status?.state === 'installed' && (status.source === 'both' || plugin.workBuddyRouteProblem())) renderWorkBuddyMode(plugin, parts.field(parent, 'Run mode'), parts);
  parts.tiers(parent, id);
  parts.windows(parent, id);
  const note = parent.createEl('details', { cls: 'tangrow-ai-conn-note' });
  note.createEl('summary', { text: t('About this tool') });
  const lines = [
    preset.hint ? t(preset.hint) : '',
    t(id === 'doubao-cli' ? 'Doubao CLI returns results here automatically. Tangrow cannot enforce an output token limit. Doubao may retain task history.'
      : 'Runs in the background with your own sign-in; no API key is needed here. It may use online models, and tests and tasks may use its quota.'),
    versions(plugin, status)
  ].filter(Boolean);
  for (const line of lines) note.createEl('p', { text: line });
  parts.actions(parent, entry);
}
