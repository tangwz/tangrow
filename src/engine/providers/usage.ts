import type { ProviderUsage } from './types';

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function providerUsage(input: unknown, output: unknown, costUsd?: unknown): ProviderUsage {
  const inputCount = tokenCount(input);
  const outputCount = tokenCount(output);
  return {
    input: inputCount ?? 0,
    output: outputCount ?? 0,
    ...(inputCount === undefined ? { inputReported: false } : {}),
    ...(outputCount === undefined ? { outputReported: false } : {}),
    ...(typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {})
  };
}

export interface AnthropicTokenCounts {
  input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  output_tokens?: unknown;
}

/** Anthropic reports uncached input and cache reads and writes as separate counts. */
export function anthropicUsage(counts: AnthropicTokenCounts | null | undefined, costUsd?: unknown): ProviderUsage {
  const uncached = tokenCount(counts?.input_tokens);
  const cacheWrites = tokenCount(counts?.cache_creation_input_tokens ?? 0);
  const cacheReads = tokenCount(counts?.cache_read_input_tokens ?? 0);
  const input = uncached === undefined || cacheWrites === undefined || cacheReads === undefined
    ? undefined : uncached + cacheWrites + cacheReads;
  return providerUsage(input, counts?.output_tokens, costUsd);
}
