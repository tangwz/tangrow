// Creates the Provider for the service chosen in settings.
import type { AgentConfig } from './agent-ids';
import { AnthropicProvider } from './anthropic';
import { OpenAiCompatibleProvider, validateEndpoint, type HttpTransport } from './openai-compatible';
import { PROVIDER_PRESETS, type ProviderPresetId } from './presets';
import { ProviderError, type Provider } from './types';

export interface ProviderConfig {
  preset: ProviderPresetId;
  /** Base URL; ignored for Anthropic, fixed for every preset except custom. */
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Anthropic reasoning effort. */
  effort?: 'low' | 'medium';
}

export type ConnectionConfig = ProviderConfig | AgentConfig;

export function isAgentConfig(config: ConnectionConfig): config is AgentConfig { return 'agent' in config; }

export interface ProviderDependencies {
  /** Host request function for OpenAI-compatible services. */
  transport: HttpTransport;
  /** Creates local agent providers; absent on mobile and in builds without local agents (docs/AI-ENGINE.md 16.6). */
  agentProvider?: ((config: AgentConfig) => Provider) | null;
}

export function missingKeyMessage(preset: ProviderPresetId): string {
  return preset === 'anthropic' ? 'Add your Anthropic API key in Tangrow settings first.' : 'Add the API key for this model service in Tangrow settings first.';
}

export function createProvider(config: ConnectionConfig, deps: ProviderDependencies): Provider {
  if (isAgentConfig(config)) {
    if (!deps.agentProvider) throw new ProviderError('agent-missing', 'Local agents are only available in the desktop app.');
    return deps.agentProvider(config);
  }
  const preset = PROVIDER_PRESETS[config.preset];
  const baseUrl = config.preset === 'custom' ? config.baseUrl : preset.baseUrl;
  if (!config.model.trim()) throw new ProviderError('unsupported-model', 'Choose a model in Tangrow settings first.');
  if (!config.apiKey) throw new ProviderError('missing-key', missingKeyMessage(config.preset));
  if (preset.adapter === 'anthropic') {
    return new AnthropicProvider({ apiKey: config.apiKey, model: config.model, ...(config.effort ? { effort: config.effort } : {}) });
  }
  return new OpenAiCompatibleProvider({
    baseUrl: validateEndpoint(baseUrl), apiKey: config.apiKey, model: config.model, transport: deps.transport,
    structuredOutput: preset.structuredOutput, maxTokensField: preset.maxTokensField,
    // Only listed models are known to think and to allow the larger limit; a typed-in model ID (for example an
    // older model with a 16K output cap) keeps the plain task budget.
    ...(preset.reasoning && preset.models.includes(config.model.trim()) ? { reasoning: {
      reserve: preset.reasoning.reserve, ...(preset.reasoning.lowEffortModels.includes(config.model.trim()) ? { effort: 'low' as const } : {})
    } } : {})
  });
}
