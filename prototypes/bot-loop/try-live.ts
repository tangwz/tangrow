// Runs the loop once over a real connection, with the synthetic fixture vault only. Uses the CLI's own sign-in and
// the user's quota; asks for no key.
//
//   npx tsx prototypes/bot-loop/try-live.ts codex
//   npx tsx prototypes/bot-loop/try-live.ts claude-code sonnet ask
//
// Arguments: connection (codex, claude-code, workbuddy, doubao-cli, or a model service such as deepseek with
// TANGROW_SMOKE_<SERVICE>_KEY set), model ('' for the default), and "delegate" (default) or "ask".
import { createRequire } from 'node:module';
import { createProvider } from '../../src/engine/providers/factory';
import { AGENT_IDS, type AgentId } from '../../src/engine/providers/agent-ids';
import { localAgentKit } from '../../src/engine/providers/local-agents';
import { PROVIDER_PRESETS, PROVIDER_PRESET_IDS } from '../../src/engine/providers/presets';
import type { Provider } from '../../src/engine/providers/types';
import { FixtureVault, SCOPE, SECRETS } from './fixture-vault';
import { runLoop } from './loop';

// The desktop host loads Node modules through Obsidian's global `require`.
(globalThis as { require?: unknown }).require ??= createRequire(import.meta.url);

const [connection = 'codex', model = '', mode = 'delegate'] = process.argv.slice(2);
const GOALS = {
  delegate: '汇总重试预算的材料，并给第二章列一个提纲。',
  ask: '这周我答应了谁什么？'
};

function connect(): Provider {
  if ((AGENT_IDS as readonly string[]).includes(connection)) {
    const host = localAgentKit.host();
    if (!host) throw new Error('No desktop host.');
    return localAgentKit.provider({ agent: connection as AgentId, model } as Parameters<typeof localAgentKit.provider>[0], host);
  }
  const id = PROVIDER_PRESET_IDS.find((preset) => preset === connection);
  if (!id) throw new Error(`Unknown connection: ${connection}`);
  const apiKey = process.env[`TANGROW_SMOKE_${id.toUpperCase()}_KEY`]?.trim();
  if (!apiKey) throw new Error(`Set TANGROW_SMOKE_${id.toUpperCase()}_KEY.`);
  const preset = PROVIDER_PRESETS[id];
  const baseUrl = id === 'custom' ? process.env.TANGROW_SMOKE_CUSTOM_URL?.trim() ?? '' : preset.baseUrl;
  return createProvider({ preset: id, baseUrl, model: model || preset.defaultModel, apiKey }, {
    transport: async ({ url, method, headers, body }) => {
      const response = await fetch(url, { method, headers, body, redirect: 'manual' });
      return { status: response.status, text: await response.text(), url: response.url || url };
    }
  });
}

const provider = connect();
let leaked = false;
const watched: Provider = {
  id: provider.id,
  generate(req) {
    const sent = req.system + req.messages.map((message) => message.content).join('\n');
    leaked ||= SECRETS.some((secret) => sent.includes(secret));
    return provider.generate(req);
  }
};
const started = Date.now();
let last = started;
const outcome = await runLoop({
  provider: watched, vault: new FixtureVault(), scope: () => SCOPE, goal: mode === 'ask' ? GOALS.ask : GOALS.delegate, today: '2026-12-24', locale: 'zh-CN',
  signal: new AbortController().signal,
  onStep: ({ step, calls }) => { console.log(`${step}. ${((Date.now() - last) / 1000).toFixed(1)}s  ${calls.join('; ')}`); last = Date.now(); }
});
console.log(JSON.stringify({ ...outcome, error: outcome.error && { code: outcome.error.code, message: outcome.error.message } }, null, 2));
console.log(`total ${((Date.now() - started) / 1000).toFixed(1)}s, note outside the scope sent: ${leaked}`);
if (outcome.state !== 'done' || leaked) process.exitCode = 1;
