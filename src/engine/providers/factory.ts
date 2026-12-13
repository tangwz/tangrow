// Creates the Provider for the service chosen in settings.
import type { AgentConfig } from './agent-ids';
import { AnthropicProvider } from './anthropic';
import { OpenAiCompatibleProvider, validateEndpoint, type HttpTransport, type OpenAiCompatibleOptions } from './openai-compatible';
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
  const endpoint = validateEndpoint(baseUrl);
  const model = config.model.trim();
  const miniMax = config.preset === 'custom' && (endpoint === 'https://api.minimax.cn/v1' || endpoint === 'https://api.minimax.io/v1');
  let reasoning: OpenAiCompatibleOptions['reasoning'];
  if (miniMax && (model === 'MiniMax-M3.1-Flash' || model === 'MiniMax-M4')) {
    reasoning = { reserve: 0, effort: 'low' };
  } else if (preset.reasoning && preset.models.includes(model)) {
    // Presets reserve extra tokens only for listed models with a known output limit.
    reasoning = { reserve: preset.reasoning.reserve, effort: preset.reasoning.lowEffortModels.includes(model) ? 'low' : undefined };
  }
  return new OpenAiCompatibleProvider({
    baseUrl: endpoint, apiKey: config.apiKey, model: config.model, transport: deps.transport,
    // MiniMax can return HTTP 200 while ignoring response_format. Include the schema in the prompt.
    structuredOutput: miniMax ? 'json_prompt' : preset.structuredOutput,
    maxTokensField: preset.maxTokensField, reasoning
  });
}
