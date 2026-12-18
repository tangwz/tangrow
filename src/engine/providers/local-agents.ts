// The owner-build bundle of local agent support (docs/AI-ENGINE.md 16.2, 16.6). main.ts references this module only
// behind a direct __TANGROW_OWNER_BUILD__ check, so release builds drop it with its strings and process code.
import translations from '../../locales/local-agents.zh-CN.json';
import { AGENT_IDS, type AgentConfig, type AgentId } from './agent-ids';
import { AGENT_PRESETS, ClaudeCodeProvider, CodexProvider, DoubaoCliProvider, WorkBuddyProvider, detectAgent, type AgentHost, type AgentPreset, type LocalAgentStatus } from './agents';
import { nodeAgentHost } from './node-agent-host';
import type { Provider } from './types';

export interface LocalAgentKit {
  ids(windows: boolean): readonly AgentId[];
  presets: Readonly<Record<AgentId, AgentPreset>>;
  /** Simplified Chinese strings for local agents, added to the interface dictionary when the kit is present. */
  translations: Readonly<Record<string, string>>;
  host(shutdown?: AbortSignal): AgentHost | null;
  detect(agent: AgentId, host: AgentHost, signal?: AbortSignal): Promise<LocalAgentStatus>;
  provider(config: AgentConfig, host: AgentHost): Provider;
}

export const localAgentKit: LocalAgentKit = {
  // These Windows clients have native executables or a known Node entry, without shell shims.
  ids: (windows) => windows ? ['workbuddy', 'doubao-cli'] : AGENT_IDS,
  presets: AGENT_PRESETS,
  translations,
  host: nodeAgentHost,
  detect: detectAgent,
  provider({ agent, model, workBuddyRoute, effort }, host) {
    if (agent === 'workbuddy') return new WorkBuddyProvider({ host, model, route: workBuddyRoute });
    const Adapter = { 'claude-code': ClaudeCodeProvider, codex: CodexProvider, 'doubao-cli': DoubaoCliProvider }[agent];
    return agent === 'claude-code' && effort ? new ClaudeCodeProvider({ host, model, effort }) : new Adapter({ host, model });
  }
};
