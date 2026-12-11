// Creates the Provider for the service chosen in settings.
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

export interface ProviderDependencies {
  /** Host request function for OpenAI-compatible services. */
  transport: HttpTransport;
}

export function missingKeyMessage(preset: ProviderPresetId): string {
  return preset === 'anthropic' ? 'Add your Anthropic API key in Tangrow settings first.' : 'Add the API key for this model service in Tangrow settings first.';
}

export function createProvider(config: ProviderConfig, deps: ProviderDependencies): Provider {
  const preset = PROVIDER_PRESETS[config.preset];
  const baseUrl = config.preset === 'custom' ? config.baseUrl : preset.baseUrl;
  if (!config.model.trim()) throw new ProviderError('unsupported-model', 'Choose a model in Tangrow settings first.');
  if (!config.apiKey) throw new ProviderError('missing-key', missingKeyMessage(config.preset));
  if (preset.adapter === 'anthropic') {
    return new AnthropicProvider({ apiKey: config.apiKey, model: config.model, ...(config.effort ? { effort: config.effort } : {}) });
  }
  return new OpenAiCompatibleProvider({
    baseUrl: validateEndpoint(baseUrl), apiKey: config.apiKey, model: config.model, transport: deps.transport,
    structuredOutput: preset.structuredOutput, maxTokensField: preset.maxTokensField
  });
}
