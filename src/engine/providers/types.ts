// Model provider contract for the organizing engine (docs/AI-ENGINE.md section 10).
// The engine core depends only on this file; concrete adapters live next to it.

import type { AgentId } from './agent-ids';

/** Local agents are available only in desktop owner builds (docs/AI-ENGINE.md 16.2, 16.6). */
export type ProviderId = 'anthropic' | 'openai-compatible' | AgentId;

/** JSON Schema object passed to the model for structured output. */
export type JsonSchema = Record<string, unknown>;

export interface EngineMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ProviderUsage {
  input: number;
  output: number;
  /** A zero in the corresponding count is a placeholder when its flag is false. */
  inputReported?: false;
  outputReported?: false;
  /** USD cost reported by the agent, if available. */
  costUsd?: number;
}

export interface GenerateRequest {
  system: string;
  messages: readonly EngineMessage[];
  schema: JsonSchema;
  maxTokens: number;
  signal: AbortSignal;
  /** How long an online service may take. Unset: the adapter's own limit. Local agents always use their own. */
  timeoutMs?: number;
  onProgress?(chars: number): void;
  /** Once on a completed reply, even if its output is unusable or the caller stopped waiting. */
  onUsage?(usage: ProviderUsage): void;
}

export interface GenerateResult {
  /** Parsed JSON value returned by the model; validated by the engine, not by the provider. */
  json: unknown;
  usage: ProviderUsage;
}

export interface Provider {
  readonly id: ProviderId;
  generate(req: GenerateRequest): Promise<GenerateResult>;
}

export const MODEL_TIMEOUT_MESSAGE = 'The model request timed out. The service may still charge for it. Check your usage before trying again.';

// Positive evidence of a transient local failure before any CLI process
// started. Generic provider codes (including agent-missing) cannot imply it.
export class AgentSetupBlocked extends Error {}

export type ProviderErrorCode =
  | 'missing-key'
  /** A local agent CLI is not installed or cannot be started. */
  | 'agent-missing'
  | 'auth'
  | 'rate-limit'
  | 'network'
  | 'timeout'
  | 'invalid-endpoint'
  | 'invalid-output'
  | 'unsupported-model'
  | 'aborted';

/** Errors every adapter maps to, so the engine can show actionable messages without provider knowledge. */
export class ProviderError extends Error {
  // The shared network code also covers HTTP responses and failed local processes.
  readonly networkSource?: 'transport' | 'http' | 'agent' | 'unknown';

  constructor(readonly code: ProviderErrorCode, message: string, readonly retryable = false,
    source: ProviderError['networkSource'] = 'transport') {
    super(message);
    this.name = 'ProviderError';
    if (code === 'network') this.networkSource = source;
  }
}
