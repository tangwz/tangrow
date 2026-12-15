// Service presets for the settings and the provider factory (docs/AI-ENGINE.md section 10).
// Base URLs follow each service's public documentation as checked on 2026-12-09; tests pin them.
// Only hosted services are offered: AI features do not run against models on this device or the local network.
import { AI_MODEL_PRESETS, DEFAULT_AI_MODEL } from '../../ai';
import type { EffortLevel, ModelLimits } from './models';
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
  /** Window, maximum output and thinking levels of the listed models, for conversations (see MODEL_LIMITS). */
  limits: Readonly<Record<string, ModelLimits>>;
}

const openAi = { adapter: 'openai-compatible', structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: '' } as const;

/**
 * Reasoning counts against the output limit (DeepSeek and GLM report it inside `completion_tokens`; Kimi documents
 * it and suggests at least 16000), so a task's budget alone can be spent before the answer starts.
 */
export const REASONING_RESERVE = 16000;

export type ModelTier = 'fast' | 'strong';

/** When the limits below were last checked against each service's own documentation. */
export const MODEL_LIMITS_CHECKED = '2026-12-15';

const ANTHROPIC_EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const LOW_HIGH_MAX: readonly EffortLevel[] = ['low', 'high', 'max'];

/**
 * Model limits for conversations (docs/AI-WORKSPACE.md 4.6), from each service's documentation as checked on
 * MODEL_LIMITS_CHECKED. A model missing here, or a field missing on it, was not documented clearly enough to rely on:
 * the composer then shows a token estimate without a share, or no thinking control.
 * - Anthropic: model overview and effort docs (all three 1M window, 128K output; Opus and Haiku default to medium,
 *   Sonnet to high).
 * - OpenAI: model pages (gpt-5.5 1,050,000 window and 128,000 output, reasoning.effort none…xhigh, default
 *   medium; gpt-5.4-mini 400,000 window with 272,000 input and 128,000 output, default none).
 * - Gemini: model page for gemini-3.8-flash (1,048,576 input, 65,536 output, thinking low/medium/high, default
 *   medium) and the OpenAI compatibility guide (reasoning_effort maps to the thinking level).
 * - DeepSeek: pricing page (1M window, 384K maximum output) and thinking mode guide (reasoning_effort low/high/max,
 *   default high).
 * - Kimi: K3.1 Pro quickstart (1,048,576 window for the K3 series, max_completion_tokens default 131,072 — its
 *   ceiling is the whole window, so the default is used — and reasoning_effort low/high/max, default max).
 * - Qwen: qwen4-max page (1,000,000 window, 983,616 input in thinking mode, 131,072 output without thinking, which
 *   max_tokens bounds; reasoning_effort low/high/xhigh, default high).
 * - GLM: glm-5.4 and glm-5.3-flash pages (1M window, 128K output; reasoning_effort as GLM-5.3: low/high/max,
 *   default max).
 * - SiliconFlow: no limits are documented for the hosted IDs, so none are listed.
 */
const LIMITS = {
  anthropic: Object.fromEntries(AI_MODEL_PRESETS.map((model) => [model, {
    context: 1_000_000, maxOutput: 128_000, efforts: ANTHROPIC_EFFORTS, defaultEffort: model.startsWith('claude-sonnet') ? 'high' : 'medium'
  } satisfies ModelLimits])),
  openai: {
    'gpt-5.5': { context: 1_050_000, maxOutput: 128_000, efforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
    'gpt-5.4-mini': { context: 400_000, maxInput: 272_000, maxOutput: 128_000, efforts: ['none', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'none' }
  },
  gemini: { 'gemini-3.8-flash': { context: 1_048_576, maxOutput: 65_536, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' } },
  deepseek: {
    'deepseek-v4-pro': { context: 1_000_000, maxOutput: 393_216, efforts: LOW_HIGH_MAX, defaultEffort: 'high' },
    'deepseek-flash': { context: 1_000_000, maxOutput: 393_216, efforts: LOW_HIGH_MAX, defaultEffort: 'high' }
  },
  kimi: {
    'kimi-k3.1-pro': { context: 1_048_576, maxOutput: 131_072, efforts: LOW_HIGH_MAX, defaultEffort: 'max' },
    'kimi-k3.1-pro-highspeed': { context: 1_048_576, maxOutput: 131_072, efforts: LOW_HIGH_MAX, defaultEffort: 'max' }
  },
  qwen: { 'qwen4-max': { context: 1_000_000, maxInput: 983_616, maxOutput: 131_072, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' } },
  glm: {
    'glm-5.4': { context: 1_000_000, maxOutput: 131_072, efforts: LOW_HIGH_MAX, defaultEffort: 'max' },
    'glm-5.3-flash': { context: 1_000_000, maxOutput: 131_072, efforts: LOW_HIGH_MAX, defaultEffort: 'max' }
  },
  siliconflow: {},
  custom: {}
} satisfies Record<ProviderPresetId, Record<string, ModelLimits>>;

export const PROVIDER_PRESETS: Readonly<Record<ProviderPresetId, ProviderPreset>> = {
  anthropic: {
    id: 'anthropic', label: 'Anthropic (Claude)', adapter: 'anthropic', baseUrl: 'https://api.anthropic.com',
    models: AI_MODEL_PRESETS, defaultModel: DEFAULT_AI_MODEL, structuredOutput: 'json_schema', maxTokensField: 'max_tokens', modelExample: DEFAULT_AI_MODEL,
    fastModel: 'claude-haiku-5-5', hint: 'Claude models', keyUrl: 'https://platform.claude.com/keys/api-keys', limits: LIMITS.anthropic
  },
  openai: { ...openAi, id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-5.5', 'gpt-5.4-mini'], defaultModel: 'gpt-5.5', maxTokensField: 'max_completion_tokens', fastModel: 'gpt-5.4-mini', hint: 'GPT models', keyUrl: 'https://platform.openai.com/api-keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: [] }, limits: LIMITS.openai },
  gemini: { ...openAi, id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.8-flash'], defaultModel: 'gemini-3.8-flash', fastModel: 'gemini-3.8-flash', hint: 'Google AI Studio', keyUrl: 'https://aistudio.google.com/apikey', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: [] }, limits: LIMITS.gemini },
  // DeepSeek, Kimi and GLM document only JSON mode (`json_object`), so they skip the json_schema attempt. Their
  // listed models think by default; Kimi K3 and GLM 5.3+ cannot turn it off, so effort is lowered instead.
  deepseek: { ...openAi, id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-v4-pro', 'deepseek-flash'], defaultModel: 'deepseek-v4-pro', structuredOutput: 'json_object', fastModel: 'deepseek-flash', hint: 'Available in mainland China', keyUrl: 'https://platform.deepseek.com/api_keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['deepseek-v4-pro', 'deepseek-flash'] }, limits: LIMITS.deepseek },
  kimi: { ...openAi, id: 'kimi', label: 'Kimi (Moonshot AI)', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'], defaultModel: 'kimi-k3.1-pro', structuredOutput: 'json_object', maxTokensField: 'max_completion_tokens', fastModel: 'kimi-k3.1-pro-highspeed', hint: 'Available in mainland China', keyUrl: 'https://platform.kimi.com/console/api-keys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'] }, limits: LIMITS.kimi },
  qwen: { ...openAi, id: 'qwen', label: 'Qwen (Alibaba Cloud Model Studio)', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen4-max'], defaultModel: 'qwen4-max', fastModel: '', hint: 'Alibaba Cloud Model Studio', keyUrl: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key', limits: LIMITS.qwen },
  glm: { ...openAi, id: 'glm', label: 'GLM (Zhipu AI)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-5.4', 'glm-5.3-flash'], defaultModel: 'glm-5.4', structuredOutput: 'json_object', fastModel: 'glm-5.3-flash', hint: 'Available in mainland China', keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', reasoning: { reserve: REASONING_RESERVE, lowEffortModels: ['glm-5.4', 'glm-5.3-flash'] }, limits: LIMITS.glm },
  // SiliconFlow hosts open-weight models (DeepSeek, Qwen, Kimi, GLM) under organization-prefixed IDs.
  siliconflow: { ...openAi, id: 'siliconflow', label: 'SiliconFlow (open models)', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V4-Flash', 'Pro/zai-org/GLM-5.2'], defaultModel: 'deepseek-ai/DeepSeek-V4-Flash', fastModel: 'deepseek-ai/DeepSeek-V4-Flash', hint: 'Hosted open models', keyUrl: 'https://cloud.siliconflow.cn/account/ak', limits: LIMITS.siliconflow },
  custom: { ...openAi, id: 'custom', label: 'Custom (OpenAI compatible)', baseUrl: '', models: [], defaultModel: '', modelExample: 'model-id', fastModel: '', hint: 'Any hosted OpenAI-compatible address', keyUrl: '', limits: LIMITS.custom }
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
