// Creates the Provider for the service chosen in settings.
import type { AgentConfig } from './agent-ids';
import { AnthropicProvider } from './anthropic';
import { OpenAiCompatibleProvider, validateEndpoint, type HttpTransport, type OpenAiCompatibleOptions } from './openai-compatible';
import type { EffortLevel } from './models';
import { PROVIDER_PRESETS, type ProviderPresetId } from './presets';
import { ProviderError, type Provider } from './types';

export interface ProviderConfig {
  preset: ProviderPresetId;
  /** Base URL; ignored for Anthropic, fixed for every preset except custom. */
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Anthropic reasoning effort for organizing tasks. */
  effort?: 'low' | 'medium';
  /**
   * A conversation's own choice (docs/AI-WORKSPACE.md 4.6): the thinking level (null: the model's default, nothing
   * sent) and the model's maximum output, which caps the request. Replaces the task defaults above.
   */
  chat?: { effort: EffortLevel | null; maxOutput?: number };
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
    const effort = config.chat ? config.chat.effort : config.effort;
    return new AnthropicProvider({ apiKey: config.apiKey, model: config.model, ...(effort !== undefined ? { effort } : {}) });
  }
  const endpoint = validateEndpoint(baseUrl);
  const model = config.model.trim();
  const miniMax = config.preset === 'custom' && (endpoint === 'https://api.minimax.cn/v1' || endpoint === 'https://api.minimax.io/v1');
  let reasoning: OpenAiCompatibleOptions['reasoning'];
  if (config.chat) {
    // A conversation sends the level the user chose (or none) and asks for the model's maximum, so the task reserve
    // only matters for models whose maximum is unknown; the maximum caps it either way.
    const reserve = preset.reasoning && preset.models.includes(model) && !config.chat.maxOutput ? preset.reasoning.reserve : 0;
    reasoning = { reserve, ...(config.chat.effort ? { effort: config.chat.effort } : {}) };
  } else if (miniMax && (model === 'MiniMax-M3.1-Flash' || model === 'MiniMax-M4')) {
    reasoning = { reserve: 0, effort: 'low' };
  } else if (preset.reasoning && preset.models.includes(model)) {
    // Presets reserve extra tokens only for listed models with a known output limit.
    reasoning = { reserve: preset.reasoning.reserve, effort: preset.reasoning.lowEffortModels.includes(model) ? 'low' : undefined };
  }
  return new OpenAiCompatibleProvider({
    baseUrl: endpoint, apiKey: config.apiKey, model: config.model, transport: deps.transport,
    // MiniMax can return HTTP 200 while ignoring response_format. Include the schema in the prompt.
    structuredOutput: miniMax ? 'json_prompt' : preset.structuredOutput,
    maxTokensField: preset.maxTokensField, reasoning, ...(config.chat?.maxOutput ? { maxOutput: config.chat.maxOutput } : {})
  });
}
