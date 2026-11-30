import Anthropic from '@anthropic-ai/sdk';
import { AI_MODEL_PRESETS, type AiPrompt } from './ai';

export interface AiConfig { apiKey: string; model: string }

// Server-side refusal fallback is offered on these model families only.
const FALLBACK_MODELS = /^claude-(opus-5|fable-5|sonnet-5-5)/;

const MODEL_ERROR_MESSAGES = {
  structuredOutputUnsupported: 'This model does not support structured outputs. Choose a model that supports structured outputs in Tangrow settings.',
  structuredOutputUnverified: 'Could not verify that this model supports structured outputs. Try again or choose a preset in Tangrow settings.',
  modelParameterUnsupported: 'This model does not support a request parameter. Check the model in Tangrow settings.'
} as const;

export class AiModelError extends Error {
  constructor(readonly code: keyof typeof MODEL_ERROR_MESSAGES) {
    super(MODEL_ERROR_MESSAGES[code]);
    this.name = 'AiModelError';
  }
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
interface RequestCapabilities {
  adaptiveThinking: boolean;
  effort: readonly (typeof EFFORT_LEVELS)[number][];
  structuredOutputs?: boolean;
}

const presetCapabilities: RequestCapabilities = { adaptiveThinking: true, effort: ['low', 'medium'], structuredOutputs: true };
const unknownCapabilities: RequestCapabilities = { adaptiveThinking: false, effort: [] };
const haikuAndSonnet45: RequestCapabilities = { adaptiveThinking: false, effort: [], structuredOutputs: true };
const opus45: RequestCapabilities = { ...haikuAndSonnet45, effort: ['low', 'medium', 'high'] };
// Anthropic documents JSON outputs for these 4.5 models, including their dated IDs.
const staticCapabilities = new Map<string, RequestCapabilities>([
  ['claude-haiku-4-5', haikuAndSonnet45],
  ['claude-haiku-4-5-20251001', haikuAndSonnet45],
  ['claude-sonnet-4-5', haikuAndSonnet45],
  ['claude-sonnet-4-5-20250929', haikuAndSonnet45],
  ['claude-opus-4-5', opus45],
  ['claude-opus-4-5-20251101', opus45]
]);
const modelCapabilitiesCache = new Map<string, RequestCapabilities>();

async function resolveModelCapabilities(client: Anthropic, model: string, signal?: AbortSignal): Promise<RequestCapabilities> {
  if (AI_MODEL_PRESETS.includes(model)) return presetCapabilities;
  const cached = modelCapabilitiesCache.get(model);
  if (cached) return cached;

  const fallback = staticCapabilities.get(model) ?? unknownCapabilities;
  try {
    const { id, capabilities } = await client.models.retrieve(model, {}, { signal, maxRetries: 0, timeout: 5_000 });
    const documented = staticCapabilities.get(id) ?? fallback;
    if (!capabilities) return documented;

    const structuredOutputs = capabilities.structured_outputs?.supported;
    const hasStructuredOutputCapability = typeof structuredOutputs === 'boolean';
    const result: RequestCapabilities = {
      adaptiveThinking: capabilities.thinking?.types?.adaptive?.supported === true,
      effort: EFFORT_LEVELS.filter((level) => capabilities.effort?.[level]?.supported === true),
      structuredOutputs: hasStructuredOutputCapability ? structuredOutputs : documented.structuredOutputs
    };
    if (hasStructuredOutputCapability) modelCapabilitiesCache.set(model, result);
    return result;
  } catch (error) {
    if (error instanceof Anthropic.APIUserAbortError || error instanceof Anthropic.AuthenticationError) throw error;
    // Retry the capability lookup on a later click after transient failures.
    return fallback;
  }
}

function isUnsupportedParameter(message: string): boolean {
  // Claude's unsupported-option 400s may provide only a message.
  const namesOption = /\b(?:thinking|adaptive|effort|output_config|structured[ _-]outputs?|json_schema|fallbacks?)\b/i.test(message);
  const rejectsOption = /\b(?:not supported|unsupported|does not support|doesn't support|only supports|not allowed|not permitted|not available|not compatible|expected tags|extra inputs)\b/i.test(message);
  return (namesOption && rejectsOption) || /\b(?:unsupported|unknown|unrecognized) (?:request )?(?:parameter|field)\b/i.test(message);
}

/**
 * Sends one prompt to the Claude API with the user's own key and streams the reply.
 * The key stays on this device; the request goes straight to the API from Obsidian.
 */
export async function runPrompt(config: AiConfig, prompt: AiPrompt, onText?: (text: string) => void, signal?: AbortSignal): Promise<string> {
  const client = new Anthropic({ apiKey: config.apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 });
  const fallback = FALLBACK_MODELS.test(config.model);
  try {
    const capabilities = await resolveModelCapabilities(client, config.model, signal);
    if (signal?.aborted) throw new Anthropic.APIUserAbortError();
    if (prompt.schema && !capabilities.structuredOutputs) {
      throw new AiModelError(capabilities.structuredOutputs === false ? 'structuredOutputUnsupported' : 'structuredOutputUnverified');
    }
    const outputConfig = {
      ...(capabilities.effort.includes(prompt.effort) ? { effort: prompt.effort } : {}),
      ...(prompt.schema ? { format: { type: 'json_schema' as const, schema: prompt.schema } } : {})
    };
    const stream = client.beta.messages.stream({
      model: config.model,
      max_tokens: prompt.maxTokens,
      ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      ...(capabilities.adaptiveThinking ? { thinking: { type: 'adaptive' as const } } : {}),
      ...(outputConfig.effort || outputConfig.format ? { output_config: outputConfig } : {}),
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }]
    }, { signal });
    if (onText) stream.on('text', (_delta, snapshot) => onText(snapshot));
    const message = await stream.finalMessage();
    if (message.stop_reason === 'refusal') throw new Error('The assistant declined this request.');
    const text = message.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('').trim();
    if (message.stop_reason === 'max_tokens') throw new Error('The reply was cut off because it was too long. Try a shorter passage.');
    if (!text) throw new Error('The assistant returned an empty reply. Try again.');
    return text;
  } catch (error) {
    if (error instanceof Anthropic.APIUserAbortError) throw new Error('Request stopped.');
    if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) throw new Error('The API key was rejected. Check it in Tangrow settings.');
    if (error instanceof Anthropic.NotFoundError) throw new Error('The model was not found. Check the model name in Tangrow settings.');
    if (error instanceof Anthropic.RateLimitError) throw new Error('The API rate limit was reached. Wait a moment and try again.');
    if (error instanceof Anthropic.APIConnectionError) throw new Error('Could not reach the Claude API. Check your connection and try again.');
    if (error instanceof Anthropic.APIError && error.status === 400 && isUnsupportedParameter(error.apiMessage ?? error.message)) {
      throw new AiModelError('modelParameterUnsupported');
    }
    if (error instanceof Anthropic.APIError) throw new Error(`Claude API error ${error.status ?? ''}: ${error.message}`.trim());
    throw error;
  }
}
