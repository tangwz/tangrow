// Live smoke test for the model service adapters: one small structured request per service whose key is set.
//
//   TANGROW_SMOKE_DEEPSEEK_KEY=... npx tsx scripts/provider-smoke.ts
//
// Keys are read from environment variables only (TANGROW_SMOKE_<SERVICE>_KEY, optional TANGROW_SMOKE_<SERVICE>_MODEL;
// for the custom service also TANGROW_SMOKE_CUSTOM_URL). Keys are never printed. Each request may incur API charges.
import { createProvider } from '../src/engine/providers/factory';
import type { HttpTransport } from '../src/engine/providers/openai-compatible';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS } from '../src/engine/providers/presets';
import { ProviderError } from '../src/engine/providers/types';

const transport: HttpTransport = async ({ url, method, headers, body }) => {
  const response = await fetch(url, { method, headers, body, redirect: 'manual' });
  return { status: response.status, text: await response.text(), url: response.url || url };
};

const schema = {
  type: 'object',
  properties: { title: { type: 'string' }, kind: { type: 'string', enum: ['note', 'task'] } },
  required: ['title', 'kind'],
  additionalProperties: false
};

const only = new Set(process.argv.slice(2));
let ran = 0;
let failed = 0;
for (const id of PROVIDER_PRESET_IDS) {
  if (only.size && !only.has(id)) continue;
  const env = `TANGROW_SMOKE_${id.toUpperCase()}`;
  const apiKey = process.env[`${env}_KEY`]?.trim();
  if (!apiKey) continue;
  ran++;
  const preset = PROVIDER_PRESETS[id];
  const model = process.env[`${env}_MODEL`]?.trim() || preset.defaultModel;
  const baseUrl = id === 'custom' ? process.env[`${env}_URL`]?.trim() ?? '' : preset.baseUrl;
  const started = Date.now();
  try {
    const provider = createProvider({ preset: id, baseUrl, model, apiKey, ...(id === 'anthropic' ? { effort: 'low' as const } : {}) }, { transport });
    const result = await provider.generate({
      system: 'You sort quick notes. Reply with JSON only.',
      messages: [{ role: 'user', content: '把明天下午三点给设计组回邮件这件事记下来。' }],
      schema, maxTokens: 400, signal: new AbortController().signal
    });
    const json = result.json as { title?: unknown; kind?: unknown };
    const shaped = typeof json?.title === 'string' && (json.kind === 'note' || json.kind === 'task');
    if (!shaped) failed++;
    console.log(`${shaped ? 'ok  ' : 'BAD '} ${id.padEnd(12)} ${model}  ${Date.now() - started}ms  in=${result.usage.input} out=${result.usage.output}  ${JSON.stringify(json)}`);
  } catch (error) {
    failed++;
    const code = error instanceof ProviderError ? error.code : 'unexpected';
    const message = error instanceof Error ? error.message : String(error);
    console.log(`FAIL ${id.padEnd(12)} ${model}  ${code}: ${message.replaceAll(apiKey, '[key]').slice(0, 300)}`);
  }
}
if (!ran) {
  console.log(`No keys set. Set TANGROW_SMOKE_<SERVICE>_KEY for any of: ${PROVIDER_PRESET_IDS.join(', ')}`);
  process.exitCode = 2;
} else if (failed) process.exitCode = 1;
