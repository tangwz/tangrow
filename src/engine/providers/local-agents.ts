// The owner-build bundle of local agent support (docs/AI-ENGINE.md 16.2, 16.6). main.ts references this module only
// behind a direct __TANGROW_OWNER_BUILD__ check, so release builds drop it with its strings and process code.
import translations from '../../locales/local-agents.zh-CN.json';
import { AGENT_IDS, type AgentConfig, type AgentId } from './agent-ids';
import { AGENT_PRESETS, ClaudeCodeProvider, CodexProvider, DoubaoWorkProvider, WorkBuddyProvider, detectAgent, type AgentHost, type AgentPreset, type DesktopReply, type LocalAgentStatus } from './agents';
import { nodeAgentHost } from './node-agent-host';
import type { Provider } from './types';

export interface LocalAgentKit {
  ids(platform: { isWin: boolean; isLinux: boolean }): readonly AgentId[];
  presets: Readonly<Record<AgentId, AgentPreset>>;
  /** Simplified Chinese strings for local agents, added to the interface dictionary when the kit is present. */
  translations: Readonly<Record<string, string>>;
  host(): AgentHost | null;
  detect(agent: AgentId, host: AgentHost, signal?: AbortSignal): Promise<LocalAgentStatus>;
  provider(config: AgentConfig, host: AgentHost | null, ask?: DesktopReply): Provider;
}

export const localAgentKit: LocalAgentKit = {
  // Only the two desktop integrations support Windows. Doubao Work has no Linux desktop app.
  ids({ isWin, isLinux }) {
    if (isWin) return ['workbuddy', 'doubao-work'];
    return isLinux ? AGENT_IDS.filter((id) => id !== 'doubao-work') : AGENT_IDS;
  },
  presets: AGENT_PRESETS,
  translations,
  host: nodeAgentHost,
  detect: detectAgent,
  provider({ agent, model, workBuddyRoute }, host, ask) {
    if (agent === 'doubao-work') return new DoubaoWorkProvider(host, ask);
    if (!host) throw new Error('Local agents are only available in the desktop app.');
    if (agent === 'workbuddy') return new WorkBuddyProvider({ host, model, route: workBuddyRoute }, ask);
    const Adapter = { 'claude-code': ClaudeCodeProvider, codex: CodexProvider }[agent];
    return new Adapter({ host, model });
  }
};
