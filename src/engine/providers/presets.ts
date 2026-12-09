// Service presets for the settings and the provider factory (docs/AI-ENGINE.md section 10).
// Base URLs follow each service's public documentation as checked on 2026-12-09; tests pin them.
import { AI_MODEL_PRESETS, DEFAULT_AI_MODEL } from '../../ai';
import type { StructuredOutputMode } from './openai-compatible';
import type { ProviderId } from './types';

export const PROVIDER_PRESET_IDS = ['anthropic', 'openai', 'gemini', 'deepseek', 'qwen', 'kimi', 'glm', 'siliconflow', 'ollama', 'lmstudio', 'custom'] as const;
export type ProviderPresetId = (typeof PROVIDER_PRESET_IDS)[number];

export interface ProviderPreset {
  id: ProviderPresetId;
  /** English label; translated at render time. */
  label: string;
  adapter: ProviderId;
  /** Fixed base URL. Empty for the custom preset, whose address the user enters. */
  baseUrl: string;
  needsKey: boolean;
  /** Model IDs offered in the dropdown; any other ID can be entered as a custom model. */
  models: readonly string[];
  defaultModel: string;
  structuredOutput: StructuredOutputMode;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** Shown in the model field when the preset lists no models. */
  modelExample: string;
}

const openAi = { adapter: 'openai-compatible', needsKey: true, structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: '' } as const;

export const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, ProviderPreset>> = {
  anthropic: {
    id: 'anthropic', label: 'Anthropic (Claude)', adapter: 'anthropic', baseUrl: 'https://api.anthropic.com', needsKey: true,
    models: AI_MODEL_PRESETS, defaultModel: DEFAULT_AI_MODEL, structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: DEFAULT_AI_MODEL
  },
  openai: { ...openAi, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.5', 'gpt-5.4-mini'], defaultModel: 'gpt-5.5', maxTokensField: 'max_completion_tokens' },
  gemini: { ...openAi, id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.8-flash'], defaultModel: 'gemini-3.8-flash' },
  // DeepSeek, Kimi and GLM document only JSON mode (`json_object`), so they skip the json_schema attempt.
  deepseek: { ...openAi, id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-v4-pro', 'deepseek-flash'], defaultModel: 'deepseek-v4-pro', structuredOutput: 'json_object' },
  kimi: { ...openAi, id: 'kimi', label: 'Kimi (Moonshot AI)', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'], defaultModel: 'kimi-k3.1-pro', structuredOutput: 'json_object' },
  qwen: { ...openAi, id: 'qwen', label: 'Qwen (Alibaba Cloud Model Studio)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen4-max'], defaultModel: 'qwen4-max' },
  glm: { ...openAi, id: 'glm', label: 'GLM (Zhipu AI)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.4', 'glm-5.3-flash'], defaultModel: 'glm-5.4', structuredOutput: 'json_object' },
  // SiliconFlow hosts open-weight models (DeepSeek, Qwen, Kimi, GLM) under organization-prefixed IDs.
  siliconflow: { ...openAi, id: 'siliconflow', label: 'SiliconFlow (open models)', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'Pro/zai-org/GLM-5.2'], defaultModel: 'deepseek-ai/DeepSeek-V4-Flash' },
  ollama: { ...openAi, id: 'ollama', label: 'Ollama (this device)', baseUrl: 'http://localhost:11434/v1', needsKey: false, models: [], defaultModel: '', modelExample: 'qwen3:8b' },
  lmstudio: { ...openAi, id: 'lmstudio', label: 'LM Studio (this device)', baseUrl: 'http://localhost:1234/v1', needsKey: false, models: [], defaultModel: '', modelExample: 'qwen/qwen3-8b' },
  custom: { ...openAi, id: 'custom', label: 'Custom (OpenAI compatible)', baseUrl: '', models: [], defaultModel: '', modelExample: 'model-id' }
};

export function isProviderPresetId(value: unknown): value is ProviderPresetId {
  return typeof value === 'string' && (PROVIDER_PRESET_IDS as readonly string[]).includes(value);
}

/** Secret storage ID for a preset's key. Anthropic keeps the original ID so existing keys keep working. */
export function providerSecretId(id: ProviderPresetId, legacyAnthropicId: string): string {
  return id === 'anthropic' ? legacyAnthropicId : `tangrow-provider-${id}-api-key`;
}

/** Model IDs for OpenAI-compatible services, which may contain `/`, `:` or `@` (for example `qwen3:8b`). */
export function readProviderModel(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(value.trim()) ? value.trim() : '';
}
