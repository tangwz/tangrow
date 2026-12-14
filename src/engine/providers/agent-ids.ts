// Local agent IDs only. Everything else about local agents lives in local-agents.ts, which only the owner build
// bundles (docs/AI-ENGINE.md 16.6); settings keep the IDs so data.json reads the same in every build.

export const AGENT_IDS = ['claude-code', 'codex', 'workbuddy', 'doubao-work'] as const;
export type AgentId = (typeof AGENT_IDS)[number];
export type WorkBuddyRoute = 'desktop' | 'cli';

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value);
}

/** The empty model lets the CLI or desktop app choose. */
export interface AgentConfig {
  agent: AgentId;
  model: string;
  workBuddyRoute?: WorkBuddyRoute;
}
