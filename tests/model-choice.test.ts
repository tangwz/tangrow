// The conversation's model, thinking level, context ring and output length (docs/AI-WORKSPACE.md 4.6).
import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeCodeProvider, type AgentHost, type AgentRun } from '../src/engine/providers/agents';
import { agentModelLimits } from '../src/engine/providers/agent-ids';
import { AnthropicProvider } from '../src/engine/providers/anthropic';
import { createProvider } from '../src/engine/providers/factory';
import {
  CHAT_FALLBACK_MAX_TOKENS, CONTEXT_WARN_RATIO, chatOutputTokens, contextUsage, effortChoices, effortToSend, inputLimit, isEffortLevel, sameChoice, EFFORT_LEVELS
} from '../src/engine/providers/models';
import type { HttpRequest, HttpResponse } from '../src/engine/providers/openai-compatible';
import { MODEL_LIMITS_CHECKED, PROVIDER_PRESET_IDS, PROVIDER_PRESETS } from '../src/engine/providers/presets';
import type { GenerateRequest } from '../src/engine/providers/types';
import { CHAT_MAX_TOKENS, estimateChatTokens, estimateChatTurn, buildChatPrompt } from '../src/engine/chat';
import { ChatSessions, fromRecord, toRecord, type ChatSessionsDeps } from '../src/chat-sessions';
import { memoryChatStore, readChatRecord, type ChatStore } from '../src/chat-store';
import type { ChatTurnRequest } from '../src/engine/chat';
import { translate } from '../src/i18n';
import { readSettings } from '../src/model';

const schema = { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string' } } };
function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'S', messages: [{ role: 'user', content: 'Q' }], schema, maxTokens: 500, signal: new AbortController().signal, ...overrides };
}

test('every preset model lists only levels it accepts, a default among them, and an output within its window', () => {
  assert.match(MODEL_LIMITS_CHECKED, /^\d{4}-\d{2}-\d{2}$/u);
  for (const id of PROVIDER_PRESET_IDS) {
    const preset = PROVIDER_PRESETS[id];
    for (const [model, limits] of Object.entries(preset.limits)) {
      assert.ok(preset.models.includes(model), `${id}/${model} is a preset model`);
      if (limits.efforts) {
        assert.ok(limits.efforts.length > 1, `${id}/${model}`);
        assert.ok(limits.efforts.every(isEffortLevel));
        // Lowest first, as the slider shows them.
        assert.deepEqual([...limits.efforts], [...limits.efforts].sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b)));
        if (limits.defaultEffort) assert.ok(limits.efforts.includes(limits.defaultEffort), `${id}/${model} default`);
      }
      if (limits.context && limits.maxOutput) assert.ok(limits.maxOutput < limits.context, `${id}/${model}`);
      if (limits.maxInput) assert.ok(limits.context && limits.maxInput < limits.context);
    }
  }
  // The documented values the composer measures against.
  assert.deepEqual(PROVIDER_PRESETS.anthropic.limits['claude-opus-5-5'], { context: 1_000_000, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' });
  assert.equal(PROVIDER_PRESETS.anthropic.limits['claude-sonnet-5-5']!.defaultEffort, 'high');
  assert.equal(PROVIDER_PRESETS.openai.limits['gpt-5.4-mini']!.maxInput, 272_000);
  assert.deepEqual(PROVIDER_PRESETS.deepseek.limits['deepseek-v4-pro']!.efforts, ['low', 'high', 'max']);
  assert.deepEqual(PROVIDER_PRESETS.siliconflow.limits, {}, 'nothing undocumented is guessed');
  assert.deepEqual(PROVIDER_PRESETS.custom.limits, {});
});

test('the ring turns to a warning above 80% and to an error above the window; an unknown window shows tokens only', () => {
  const limits = { context: 200_000 };
  assert.equal(CONTEXT_WARN_RATIO, 0.8);
  assert.deepEqual(contextUsage(18_000, limits), { tokens: 18_000, limit: 200_000, ratio: 0.09, level: 'ok' });
  assert.equal(contextUsage(160_000, limits).level, 'ok');
  assert.equal(contextUsage(160_001, limits).level, 'warn');
  assert.equal(contextUsage(200_000, limits).level, 'warn');
  assert.equal(contextUsage(200_001, limits).level, 'over');
  assert.deepEqual(contextUsage(5_000, {}), { tokens: 5_000, limit: null, ratio: null, level: 'ok' });
  // A documented input cap below the window is what the composer may fill.
  assert.equal(inputLimit({ context: 400_000, maxInput: 272_000 }), 272_000);
  assert.equal(contextUsage(272_001, { context: 400_000, maxInput: 272_000 }).level, 'over');
});

test('a turn asks for the model\'s maximum output, kept inside what the window leaves; unknown keeps the engine default', () => {
  assert.equal(CHAT_MAX_TOKENS, CHAT_FALLBACK_MAX_TOKENS);
  assert.equal(chatOutputTokens({}, 10), CHAT_FALLBACK_MAX_TOKENS);
  assert.equal(chatOutputTokens({ context: 200_000 }, 10), CHAT_FALLBACK_MAX_TOKENS);
  // Only the window known (typed in AI settings): the default allowance is kept inside what the window leaves.
  assert.equal(chatOutputTokens({ context: 4096 }, 1000), 3096);
  assert.equal(chatOutputTokens({ context: 1_000_000, maxOutput: 128_000 }, 10_000), 128_000);
  assert.equal(chatOutputTokens({ context: 1_000_000, maxOutput: 128_000 }, 950_000), 50_000);
  // Input plus output never asks for more than the window, even when little is left; a turn already over the window
  // is refused before sending.
  assert.equal(chatOutputTokens({ context: 1_000_000, maxOutput: 128_000 }, 999_900), 100);
  assert.equal(chatOutputTokens({ context: 4096 }, 4096), 1);
  assert.equal(chatOutputTokens({ maxOutput: 64_000 }, 999_999), 64_000);
});

test('thinking levels: shown only for more than one level, and sent only when the model accepts the chosen one', () => {
  assert.deepEqual(effortChoices({}), []);
  assert.deepEqual(effortChoices({ efforts: ['high'] }), []);
  assert.deepEqual(effortChoices({ efforts: ['low', 'high'] }), ['low', 'high']);
  assert.equal(effortToSend({ efforts: ['low', 'high', 'max'] }, 'max'), 'max');
  assert.equal(effortToSend({ efforts: ['low', 'high', 'max'] }, 'medium'), null, 'a level the new model lacks falls back to its default');
  assert.equal(effortToSend({ efforts: ['low', 'high', 'max'] }, null), null);
  assert.equal(effortToSend({}, 'high'), null);
  assert.ok(sameChoice({ connection: 'a', model: 'm', effort: null }, { connection: 'a', model: 'm', effort: null }));
  assert.ok(!sameChoice({ connection: 'a', model: 'm', effort: null }, { connection: 'a', model: 'm', effort: 'low' }));
  assert.ok(!sameChoice(null, null));
});

test('Claude Code takes the levels of the Claude model behind its alias; other local agents show none', () => {
  const anthropic = PROVIDER_PRESETS.anthropic.limits;
  assert.deepEqual(agentModelLimits('claude-code', 'opus', anthropic), { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.deepEqual(agentModelLimits('claude-code', 'claude-sonnet-5-5', anthropic), { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
  assert.deepEqual(agentModelLimits('claude-code', '', anthropic), {}, 'the CLI default model is unknown');
  for (const agent of ['codex', 'workbuddy', 'doubao-cli'] as const) assert.deepEqual(agentModelLimits(agent, 'opus', anthropic), {});
});

test('Anthropic: a conversation sends its chosen level, or none at the default; organizing tasks keep medium', async () => {
  const sent: Array<Record<string, unknown>> = [];
  const send = async (_config: unknown, req: unknown) => { sent.push(req as Record<string, unknown>); return { text: '{"title":"x"}', usage: { input: 1, output: 1 } }; };
  await new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-5', effort: 'xhigh', send }).generate(request());
  await new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-5', effort: null, send }).generate(request());
  await new AnthropicProvider({ apiKey: 'k', model: 'claude-opus-5-5', send }).generate(request());
  assert.deepEqual(sent.map((req) => req.effort), ['xhigh', undefined, 'medium']);
  assert.equal('effort' in sent[1]!, false);
  // Through the factory: a conversation's choice replaces the task effort.
  const chat = createProvider({ preset: 'anthropic', baseUrl: '', model: 'claude-opus-5-5', apiKey: 'k', effort: 'low', chat: { effort: 'max', maxOutput: 128_000 } }, { transport: async () => ({ status: 500, text: '' }) });
  assert.ok(chat instanceof AnthropicProvider);
});

function stubTransport() {
  const sent: HttpRequest[] = [];
  const transport = async (req: HttpRequest): Promise<HttpResponse> => {
    sent.push(req);
    return { status: 200, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"title":"x"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
  };
  return { transport, body: (index: number) => JSON.parse(sent[index]!.body) as Record<string, unknown> };
}

test('OpenAI-compatible: a conversation sends reasoning_effort as chosen and asks for the model\'s maximum output', async () => {
  const deepseek = stubTransport();
  await createProvider({ preset: 'deepseek', baseUrl: '', model: 'deepseek-v4-pro', apiKey: 'k', chat: { effort: 'max', maxOutput: 393_216 } }, { transport: deepseek.transport })
    .generate(request({ maxTokens: 393_216 }));
  assert.equal(deepseek.body(0).reasoning_effort, 'max');
  assert.equal(deepseek.body(0).max_tokens, 393_216, 'the maximum caps the request; no reserve is added on top');
  const openai = stubTransport();
  await createProvider({ preset: 'openai', baseUrl: '', model: 'gpt-5.5', apiKey: 'k', chat: { effort: null, maxOutput: 128_000 } }, { transport: openai.transport })
    .generate(request({ maxTokens: 128_000 }));
  assert.equal(openai.body(0).max_completion_tokens, 128_000);
  assert.equal('reasoning_effort' in openai.body(0), false, 'the default level sends nothing');
  // A typed-in model without documented limits: the engine default and no level.
  const custom = stubTransport();
  await createProvider({ preset: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k', chat: { effort: null } }, { transport: custom.transport })
    .generate(request({ maxTokens: CHAT_FALLBACK_MAX_TOKENS }));
  assert.equal(custom.body(0).max_tokens, CHAT_FALLBACK_MAX_TOKENS);
  assert.equal('reasoning_effort' in custom.body(0), false);
  // Organizing tasks are unchanged: low effort and the reasoning reserve.
  const task = stubTransport();
  await createProvider({ preset: 'deepseek', baseUrl: '', model: 'deepseek-v4-pro', apiKey: 'k' }, { transport: task.transport }).generate(request());
  assert.equal(task.body(0).reasoning_effort, 'low');
  assert.equal(task.body(0).max_tokens, 16_500);
});

test('Claude Code passes the conversation\'s level as --effort, and nothing without one', async () => {
  const runs: AgentRun[] = [];
  const host: AgentHost = {
    locate: async () => ({ command: '/usr/local/bin/claude' }),
    workspace: async () => ({ path: '/tmp/w', write: async (name) => `/tmp/w/${name}`, dispose: async () => undefined }),
    run: async (run) => { runs.push(run); return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, structured_output: { title: 'x' }, usage: { input_tokens: 1, output_tokens: 1 } }), stderr: '' }; }
  };
  await new ClaudeCodeProvider({ host, model: 'opus', effort: 'xhigh' }).generate(request());
  await new ClaudeCodeProvider({ host, model: 'opus' }).generate(request());
  const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after(runs[0]!.args, '--effort'), 'xhigh');
  assert.equal(runs[1]!.args.includes('--effort'), false);
});

test('the composer estimate is the prompt\'s own estimate plus the sources\' preview estimate', () => {
  const input = { question: '两次实验有什么差别？', history: [{ question: 'q', answer: 'a' }], firstTurn: false, locale: 'zh-CN' as const };
  const base = estimateChatTokens(buildChatPrompt({ ...input, selection: null }));
  assert.equal(estimateChatTurn({ ...input, sourceTokens: 0 }), base);
  assert.equal(estimateChatTurn({ ...input, sourceTokens: 1200 }), base + 1200);
});

type Deps = ChatSessionsDeps;
function sessions(store: () => ChatStore, now: () => number) {
  const asked: ChatTurnRequest[] = [];
  const deps: Deps = {
    store, read: async () => null,
    askChat: async (req) => { asked.push(req); return { state: 'answered', answer: { title: null, blocks: [{ text: 'Ok.', evidence: [] }], dropped: 0 }, sent: [], approval: null, sourceTokens: 0 }; },
    allowed: () => () => true, exists: () => true, kind: () => '',
    t: (source, values) => translate('en', source, values), describeError: (error) => String(error),
    now, id: (() => { let next = 0; return () => `s${++next}`; })()
  };
  return { manager: new ChatSessions(deps), asked };
}

test('a conversation keeps its own model; new ones start with the last choice, also after a restart', async () => {
  const records = memoryChatStore();
  let clock = 1_000;
  const now = () => (clock += 1_000);
  const first = sessions(() => records, now);
  await first.manager.load();
  assert.equal(first.manager.lastChoice, null, 'first use: the AI settings decide (src/main.ts resolveChatChoice)');
  const a = first.manager.create([]);
  first.manager.choose(a, { connection: 'deepseek', model: 'deepseek-v4-pro', effort: 'max' });
  await first.manager.ask(a, 'Hi');
  assert.deepEqual(first.asked[0]!.choice, { connection: 'deepseek', model: 'deepseek-v4-pro', effort: 'max' });
  const b = first.manager.create([]);
  first.manager.choose(b, { connection: 'anthropic', model: 'claude-opus-5-5', effort: null });
  await first.manager.ask(b, 'Hi');
  assert.deepEqual(first.manager.lastChoice, { connection: 'anthropic', model: 'claude-opus-5-5', effort: null });
  assert.deepEqual(a.choice(), { connection: 'deepseek', model: 'deepseek-v4-pro', effort: 'max' }, 'a later choice elsewhere does not move it');
  // Asking again in the older conversation makes it the most recent, but only a pick changes the last choice.
  await first.manager.flush();
  first.manager.dispose();

  const again = sessions(() => records, now);
  await again.manager.load();
  assert.deepEqual(again.manager.lastChoice, { connection: 'anthropic', model: 'claude-opus-5-5', effort: null }, 'the most recently active saved conversation');
  const restored = again.manager.list().find((session) => session.id === a.id)!;
  assert.deepEqual(restored.choice(), { connection: 'deepseek', model: 'deepseek-v4-pro', effort: 'max' });
  again.manager.dispose();
});

test('a stored conversation keeps its connection; an older record without one reads as unchosen', () => {
  const { manager } = sessions(() => memoryChatStore(), () => 1);
  const session = manager.create([]);
  manager.choose(session, { connection: 'claude-code', model: '', effort: 'high' });
  const record = toRecord(session);
  assert.equal(record.connection, 'claude-code');
  assert.deepEqual(fromRecord(readChatRecord(JSON.parse(JSON.stringify(record)))!).choice(), { connection: 'claude-code', model: '', effort: 'high' });
  const { connection: _dropped, ...older } = record;
  assert.equal(fromRecord(readChatRecord(JSON.parse(JSON.stringify(older)))!).choice(), null);
  manager.dispose();
});

test('typed context windows are kept per connection and model, within a sane range', () => {
  const settings = readSettings({ aiModelWindows: { 'custom my-model': 128_000, 'custom tiny': 10, 'custom huge': 1e12, 'custom text': '128k', bad: -1 } });
  assert.deepEqual(settings.aiModelWindows, { 'custom my-model': 128_000 });
  assert.deepEqual(readSettings({}).aiModelWindows, {});
});
