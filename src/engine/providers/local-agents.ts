// The owner-build bundle of local agent support (docs/AI-ENGINE.md 16.2, 16.6). main.ts references this module only
// behind a direct __TANGROW_OWNER_BUILD__ check, so release builds drop it with its strings and process code.
import translations from '../../locales/local-agents.zh-CN.json';
import { AGENT_IDS, type AgentConfig, type AgentId } from './agent-ids';
import { AGENT_PRESETS, ClaudeCodeProvider, CodexProvider, WorkBuddyProvider, detectAgent, type AgentHost, type AgentPreset, type LocalAgentStatus, type WorkBuddyReply } from './agents';
import { nodeAgentHost } from './node-agent-host';
import type { Provider } from './types';

export interface LocalAgentKit {
  ids(windows: boolean): readonly AgentId[];
  presets: Readonly<Record<AgentId, AgentPreset>>;
  /** Sign-in methods reported by the status commands, as English labels. */
  methods: Readonly<Record<string, string>>;
  /** Simplified Chinese strings for local agents, added to the interface dictionary when the kit is present. */
  translations: Readonly<Record<string, string>>;
  host(): AgentHost | null;
  detect(agent: AgentId, host: AgentHost, signal?: AbortSignal): Promise<LocalAgentStatus>;
  provider(config: AgentConfig, host: AgentHost, ask?: WorkBuddyReply): Provider;
}

export const localAgentKit: LocalAgentKit = {
  // Only WorkBuddy has a Windows launcher that does not rely on a shell shim.
  ids: (windows) => windows ? ['workbuddy'] : AGENT_IDS,
  presets: AGENT_PRESETS,
  methods: { 'claude.ai': 'Claude subscription', oauth_token: 'Claude subscription', console: 'Anthropic Console', apiKey: 'API key', 'api-key': 'API key', chatgpt: 'ChatGPT sign-in' },
  translations,
  host: nodeAgentHost,
  detect: detectAgent,
  provider({ agent, model, workBuddyRoute }, host, ask) {
    if (agent === 'workbuddy') return new WorkBuddyProvider({ host, model, route: workBuddyRoute }, ask);
    const Adapter = { 'claude-code': ClaudeCodeProvider, codex: CodexProvider }[agent];
    return new Adapter({ host, model });
  }
};
