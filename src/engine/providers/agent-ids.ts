// Local agent IDs only. Everything else about local agents lives in local-agents.ts, which only the owner build
// bundles (docs/AI-ENGINE.md 16.6); settings keep the IDs so data.json reads the same in every build.

import type { EffortLevel, ModelLimits } from './models';

export const AGENT_IDS = ['claude-code', 'codex', 'workbuddy', 'doubao-cli'] as const;
export type AgentId = (typeof AGENT_IDS)[number];
export type WorkBuddyRoute = 'desktop' | 'cli';

export function isAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && (AGENT_IDS as readonly string[]).includes(value);
}

/** The empty model lets the CLI choose. */
export interface AgentConfig {
  agent: AgentId;
  model: string;
  workBuddyRoute?: WorkBuddyRoute;
  /** A conversation's thinking level, passed only to CLIs that document one for the model (agentModelLimits). */
  effort?: EffortLevel;
}

/** Claude Code's model aliases and the Claude models they stand for, for thinking levels only. */
const CLAUDE_CODE_ALIASES: Readonly<Record<string, string>> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };

/**
 * What a local agent documents for a model. Only Claude Code takes a thinking level on the command line for a model
 * Tangrow can name (`--effort low|medium|high|xhigh|max` in `claude --help`, checked 2026-12-15), with the levels of
 * the Claude model behind it. Codex, WorkBuddy and the Doubao CLI choose their model themselves or document levels
 * per account, so no level is shown for them. The window is unknown for every agent: the CLI sets its own.
 */
export function agentModelLimits(agent: AgentId, model: string, anthropic: Readonly<Record<string, ModelLimits>>): ModelLimits {
  if (agent !== 'claude-code') return {};
  const claude = anthropic[CLAUDE_CODE_ALIASES[model] ?? model];
  // Claude Code applies its own default level, which is not the API's, so none is named as the default.
  return claude?.efforts ? { efforts: claude.efforts } : {};
}
