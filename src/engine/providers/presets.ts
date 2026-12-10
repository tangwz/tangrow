// Service presets for the settings and the provider factory (docs/AI-ENGINE.md section 10).
// Base URLs follow each service's public documentation as checked on 2026-12-09; tests pin them.
// Only hosted services are offered: AI features do not run against models on this device or the local network.
import { AI_MODEL_PRESETS, DEFAULT_AI_MODEL } from '../../ai';
import type { StructuredOutputMode } from './openai-compatible';
import type { ProviderId } from './types';

export const PROVIDER_PRESET_IDS = ['anthropic', 'openai', 'gemini', 'deepseek', 'qwen', 'kimi', 'glm', 'siliconflow', 'custom'] as const;
export type ProviderPresetId = (typeof PROVIDER_PRESET_IDS)[number];

export interface ProviderPreset {
  id: ProviderPresetId;
  /** English label; translated at render time. */
  label: string;
  adapter: ProviderId;
  /** Fixed base URL. Empty for the custom preset, whose address the user enters. */
  baseUrl: string;
  /** Model IDs offered in the dropdown; any other ID can be entered as a custom model. */
  models: readonly string[];
  defaultModel: string;
  structuredOutput: StructuredOutputMode;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** Shown in the model field when the preset lists no models. */
  modelExample: string;
  /** Recommended model for the fast tier (docs/AI-ENGINE.md 16.3); empty when the strong model is used for both. */
  fastModel: string;
  /** One short English line under the service name in the connection picker; translated at render time. */
  hint: string;
  /** Official page where the user creates an API key, as linked from the service's own docs (checked 2026-12-09). */
  keyUrl: string;
  /**
   * Thinking models: output tokens reserved for reasoning on top of each task's budget, for the models in `models`
   * only, and those that accept `reasoning_effort: "low"` (docs checked 2026-12-10). Typed-in model IDs get neither.
   */
  reasoning?: { reserve: number; lowEffortModels: readonly string[] };
}

const openAi = { adapter: 'openai-compatible', structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: '' } as const;

/**
 * Reasoning counts against the output limit (DeepSeek and GLM report it inside `completion_tokens`; Kimi documents
 * it and suggests at least 16000), so a task's budget alone can be spent before the answer starts.
 */
export const REASONING_RESERVE = 16000;

export type ModelTier = 'fast' | 'strong';

export const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, ProviderPreset>> = {
  anthropic: {
    id: 'anthropic', label: 'Anthropic (Claude)', adapter: 'anthropic', baseUrl: 'https://api.anthropic.com',
    models: AI_MODEL_PRESETS, defaultModel: DEFAULT_AI_MODEL, structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: DEFAULT_AI_MODEL,
    fastModel: 'claude-haiku-5-5', hint: 'Claude models', keyUrl: 'https://platform.claude.com/keys/api-keys'
  },
  openai: { ...openAi, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.5', 'gpt-5.4-mini'], defaultModel: 'gpt-5.5', maxTokensField: 'max_completion_tokens', fastModel: 'gpt-5.4-mini', hint: 'GPT models', keyUrl: 'https://platform.openai.com/api-keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: [] } },
  gemini: { ...openAi, id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.8-flash'], defaultModel: 'gemini-3.8-flash', fastModel: 'gemini-3.8-flash', hint: 'Google AI Studio', keyUrl: 'https://aistudio.google.com/apikey', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: [] } },
  // DeepSeek, Kimi and GLM document only JSON mode (`json_object`), so they skip the json_schema attempt. Their
  // listed models think by default; Kimi K3 and GLM 5.3+ cannot turn it off, so effort is lowered instead.
  deepseek: { ...openAi, id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-v4-pro', 'deepseek-flash'], defaultModel: 'deepseek-v4-pro', structuredOutput: 'json_object', fastModel: 'deepseek-flash', hint: 'Available in mainland China', keyUrl: 'https://platform.deepseek.com/api_keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['deepseek-v4-pro', 'deepseek-flash'] } },
  kimi: { ...openAi, id: 'kimi', label: 'Kimi (Moonshot AI)', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'], defaultModel: 'kimi-k3.1-pro', structuredOutput: 'json_object', maxTokensField: 'max_completion_tokens', fastModel: 'kimi-k3.1-pro-highspeed', hint: 'Available in mainland China', keyUrl: 'https://platform.kimi.com/console/api-keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'] } },
  qwen: { ...openAi, id: 'qwen', label: 'Qwen (Alibaba Cloud Model Studio)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen4-max'], defaultModel: 'qwen4-max', fastModel: '', hint: 'Alibaba Cloud Model Studio', keyUrl: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key' },
  glm: { ...openAi, id: 'glm', label: 'GLM (Zhipu AI)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.4', 'glm-5.3-flash'], defaultModel: 'glm-5.4', structuredOutput: 'json_object', fastModel: 'glm-5.3-flash', hint: 'Available in mainland China', keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['glm-5.4', 'glm-5.3-flash'] } },
  // SiliconFlow hosts open-weight models (DeepSeek, Qwen, Kimi, GLM) under organization-prefixed IDs.
  siliconflow: { ...openAi, id: 'siliconflow', label: 'SiliconFlow (open models)', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'Pro/zai-org/GLM-5.2'], defaultModel: 'deepseek-ai/DeepSeek-V4-Flash', fastModel: 'deepseek-ai/DeepSeek-V4-Flash', hint: 'Hosted open models', keyUrl: 'https://cloud.siliconflow.cn/account/ak' },
  custom: { ...openAi, id: 'custom', label: 'Custom (OpenAI compatible)', baseUrl: '', models: [], defaultModel: '', modelExample: 'model-id', fastModel: '', hint: 'Any hosted OpenAI-compatible address', keyUrl: '' }
};

export function isProviderPresetId(value: unknown): value is ProviderPresetId {
  return typeof value === 'string' && (PROVIDER_PRESET_IDS as readonly string[]).includes(value);
}

/** Secret storage ID for a preset's key. Anthropic keeps the original ID so existing keys keep working. */
export function providerSecretId(id: ProviderPresetId, legacyAnthropicId: string): string {
  return id === 'anthropic' ? legacyAnthropicId : `tangrow-provider-${id}-api-key`;
}

/** Model IDs for OpenAI-compatible services, which may contain `/`, `:` or `@` (for example `deepseek-ai/DeepSeek-V4-Flash`). */
export function readProviderModel(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value.trim()) ? value.trim() : '';
}
