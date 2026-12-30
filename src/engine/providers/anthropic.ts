// Anthropic adapter: reuses the official SDK call and model capability checks in src/ai-client.ts.
import { AiModelError, Anthropic, ClaudeReplyError, isUnsupportedParameterError, sendClaudeRequest, type ClaudeReply, type ClaudeRequest } from '../../ai-client';
import { parseJsonReply } from './json';
import type { EffortLevel } from './models';
import { MODEL_TIMEOUT_MESSAGE, ProviderError, type GenerateRequest, type GenerateResult, type Provider } from './types';

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  /**
   * Reasoning effort, sent only to models that support it. Unset: organizing tasks' `medium`. Null: nothing is sent,
   * so the model uses its own default (a conversation the user left at the default).
   */
  effort?: EffortLevel | null;
  /** Test seam; defaults to the SDK call in src/ai-client.ts. */
  send?: (config: { apiKey: string; model: string }, request: ClaudeRequest, onText?: (text: string) => void, signal?: AbortSignal) => Promise<ClaudeReply>;
}

export function anthropicError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof ClaudeReplyError) return new ProviderError('invalid-output', error.message);
  if (error instanceof AiModelError) return new ProviderError('unsupported-model', error.message);
  if (error instanceof Anthropic.APIUserAbortError) return new ProviderError('aborted', 'Request stopped.');
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError('auth', 'The API key was rejected. Check it in Tangrow settings.');
  }
  if (error instanceof Anthropic.NotFoundError) return new ProviderError('unsupported-model', 'The model was not found. Check the model name in Tangrow settings.');
  if (error instanceof Anthropic.RateLimitError) return new ProviderError('rate-limit', 'The API rate limit was reached. Wait a moment and try again.', true);
  if (error instanceof Anthropic.APIConnectionTimeoutError || (error instanceof Anthropic.APIError && (error.status === 408 || error.status === 504))) {
    return new ProviderError('timeout', MODEL_TIMEOUT_MESSAGE, true);
  }
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError('network', 'Could not reach the Claude API. Check your connection and try again.', true);
  if (isUnsupportedParameterError(error)) return new ProviderError('unsupported-model', new AiModelError('modelParameterUnsupported').message);
  if (error instanceof Anthropic.APIError) {
    const status = typeof error.status === 'number' ? error.status : 0;
    return new ProviderError('network', `Claude API error ${status || ''}: ${error.message}`.replace(/ +:/, ':'), status >= 500, 'http');
  }
  return new ProviderError('network', error instanceof Error ? error.message : String(error), false, 'unknown');
}

export class AnthropicProvider implements Provider {
  readonly id = 'anthropic' as const;
  constructor(private readonly options: AnthropicProviderOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    if (!this.options.apiKey) throw new ProviderError('missing-key', 'Add your Anthropic API key in Tangrow settings first.');
    if (req.signal.aborted) throw new ProviderError('aborted', 'Request stopped.');
    const send = this.options.send ?? sendClaudeRequest;
    let reply: ClaudeReply;
    try {
      reply = await send(
        { apiKey: this.options.apiKey, model: this.options.model },
        { system: req.system, messages: req.messages, maxTokens: req.maxTokens, ...(this.options.effort === null ? {} : { effort: this.options.effort ?? 'medium' }), schema: req.schema },
        req.onProgress ? (text) => req.onProgress?.(text.length) : undefined,
        req.signal
      );
    } catch (error) {
      if (error instanceof ClaudeReplyError && error.usage) req.onUsage?.(error.usage);
      throw anthropicError(error);
    }
    req.onUsage?.(reply.usage);
    if (req.signal.aborted) throw new ProviderError('aborted', 'Request stopped.');
    return { json: parseJsonReply(reply.text), usage: reply.usage };
  }
}
