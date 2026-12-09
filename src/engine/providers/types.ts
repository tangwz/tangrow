// Model provider contract for the organizing engine (docs/AI-ENGINE.md section 10).
// The engine core depends only on this file; concrete adapters live next to it.

/** `claude-code` and `codex` are local agent CLIs, desktop and owner build only (docs/AI-ENGINE.md 16.2, 16.6). */
export type ProviderId = 'anthropic' | 'openai-compatible' | 'claude-code' | 'codex';

/** JSON Schema object passed to the model for structured output. */
export type JsonSchema = Record<string, unknown>;

export interface EngineMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ProviderUsage {
  input: number;
  output: number;
}

export interface GenerateRequest {
  system: string;
  messages: readonly EngineMessage[];
  schema: JsonSchema;
  maxTokens: number;
  signal: AbortSignal;
  onProgress?(chars: number): void;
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

export type ProviderErrorCode =
  | 'missing-key'
  /** A local agent CLI is not installed or cannot be started. */
  | 'agent-missing'
  | 'auth'
  | 'rate-limit'
  | 'network'
  | 'invalid-endpoint'
  | 'invalid-output'
  | 'unsupported-model'
  | 'aborted';

/** Errors every adapter maps to, so the engine can show actionable messages without provider knowledge. */
export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode, message: string, readonly retryable = false) {
    super(message);
    this.name = 'ProviderError';
  }
}
