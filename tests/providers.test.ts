import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Anthropic } from '../src/ai-client';
import { describeError } from '../src/i18n';
import test, { type TestContext } from 'node:test';
import { anthropicError, AnthropicProvider } from '../src/engine/providers/anthropic';
import { createProvider, type ProviderConfig } from '../src/engine/providers/factory';
import { OpenAiCompatibleProvider, rejectsJsonSchema, validateEndpoint, type HttpRequest, type HttpResponse, type OpenAiCompatibleOptions } from '../src/engine/providers/openai-compatible';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS, providerSecretId, readProviderModel } from '../src/engine/providers/presets';
import { ProviderError, type GenerateRequest, type ProviderErrorCode, type ProviderUsage } from '../src/engine/providers/types';

const schema = {
  type: 'object', additionalProperties: false, required: ['title', 'tags'],
  properties: { title: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }
};
const answer = { title: 'Call Ana', tags: ['phone'] };

function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'Sort the capture.', messages: [{ role: 'user', content: 'Call Ana on Friday' }], schema, maxTokens: 500, signal: new AbortController().signal, ...overrides };
}

function completion(content: string, extra: object = {}, usage: unknown = { prompt_tokens: 12, completion_tokens: 7 }): HttpResponse {
  return { status: 200, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', ...extra }], usage }) };
}

function stubTransport(...responses: (HttpResponse | Error | ((request: HttpRequest) => HttpResponse | Promise<HttpResponse>))[]) {
  const sent: HttpRequest[] = [];
  const transport = async (req: HttpRequest): Promise<HttpResponse> => {
    sent.push(req);
    const next = responses.length > 1 ? responses.shift()! : responses[0]!;
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(req) : next;
  };
  return { sent, transport, body: (index: number) => JSON.parse(sent[index]!.body) as Record<string, unknown> };
}

function openAi(options: Partial<OpenAiCompatibleOptions> & Pick<OpenAiCompatibleOptions, 'transport'>): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', model: `model-${Math.random()}`, ...options });
}

async function rejectsWith(promise: Promise<unknown>, code: ProviderErrorCode, retryable?: boolean): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ProviderError, String(error));
    assert.equal(error.code, code, error.message);
    if (retryable !== undefined) assert.equal(error.retryable, retryable);
    return true;
  });
}

test('both adapters return the same result shape for the same stand-in reply', async () => {
  const text = JSON.stringify(answer);
  const anthropic = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-5', send: async () => ({ text, usage: { input: 12, output: 7 } }) });
  const { transport } = stubTransport(completion(text));
  const compatible = openAi({ transport });
  const expected = { json: answer, usage: { input: 12, output: 7 } };
  assert.deepEqual(await anthropic.generate(request()), expected);
  assert.deepEqual(await compatible.generate(request()), expected);
  assert.equal(anthropic.id, 'anthropic');
  assert.equal(compatible.id, 'openai-compatible');
});

test('OpenAI-compatible usage distinguishes omitted and invalid counts from a reported zero', async () => {
  const text = JSON.stringify(answer);
  const cases = [
    [null, { input: 0, output: 0, inputReported: false, outputReported: false }],
    [{ prompt_tokens: 0 }, { input: 0, output: 0, outputReported: false }],
    [{ prompt_tokens: -1, completion_tokens: 3.5 }, { input: 0, output: 0, inputReported: false, outputReported: false }],
  ] as const;
  for (const [rawUsage, usage] of cases) {
    const { transport } = stubTransport(completion(text, {}, rawUsage));
    assert.deepEqual((await openAi({ transport }).generate(request())).usage, usage);
  }
});

test('the Anthropic adapter passes the conversation, schema and effort to the SDK call and reports progress', async () => {
  const seen: unknown[] = [];
  const progress: number[] = [];
  const provider = new AnthropicProvider({
    apiKey: 'test-key', model: 'claude-sonnet-5-5', effort: 'low',
    send: async (config, req, onText) => { seen.push(config, req); onText?.('{"ti'); return { text: '```json\n{"title":"x","tags":[]}\n```', usage: { input: 1, output: 2 } }; }
  });
  const result = await provider.generate(request({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }], onProgress: (chars) => progress.push(chars) }));
  assert.deepEqual(result.json, { title: 'x', tags: [] });
  assert.deepEqual(seen[0], { apiKey: 'test-key', model: 'claude-sonnet-5-5' });
  assert.deepEqual(seen[1], { system: 'Sort the capture.', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }], maxTokens: 500, effort: 'low', schema });
  assert.deepEqual(progress, [4]);
});

test('an OpenAI-compatible request posts one chat completion with the schema and bearer key', async () => {
  const { sent, transport, body } = stubTransport(completion(JSON.stringify(answer)));
  const provider = openAi({ baseUrl: 'https://api.example.com/v1', model: 'demo-model', transport });
  await provider.generate(request());
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(sent[0]!.method, 'POST');
  assert.equal(sent[0]!.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(body(0), {
    model: 'demo-model',
    messages: [{ role: 'system', content: 'Sort the capture.' }, { role: 'user', content: 'Call Ana on Friday' }],
    max_tokens: 500,
    stream: false,
    response_format: { type: 'json_schema', json_schema: { name: 'tangrow_output', strict: true, schema } }
  });
});

test('OpenAI uses max_completion_tokens', async () => {
  const openai = stubTransport(completion(JSON.stringify(answer)));
  await createProvider({ preset: 'openai', baseUrl: '', model: 'gpt-5.5', apiKey: 'test-key' }, { transport: openai.transport }).generate(request());
  assert.equal(openai.body(0).max_completion_tokens, 500 + 16000, 'reasoning counts against the limit, so room is reserved for it');
  assert.equal('max_tokens' in openai.body(0), false);
  assert.equal('reasoning_effort' in openai.body(0), false);
});

test('thinking models get room for reasoning on top of the task budget, and low effort where the service documents it', async () => {
  const cases: Array<[ProviderConfig, string, number, string | undefined]> = [
    [{ preset: 'deepseek', baseUrl: '', model: 'deepseek-v4-pro', apiKey: 'k' }, 'max_tokens', 16500, 'low'],
    [{ preset: 'deepseek', baseUrl: '', model: 'deepseek-flash', apiKey: 'k' }, 'max_tokens', 16500, 'low'],
    // A model ID the preset does not list may have a small output cap and may reject the effort parameter: neither is sent.
    [{ preset: 'deepseek', baseUrl: '', model: 'deepseek-v5-preview', apiKey: 'k' }, 'max_tokens', 500, undefined],
    [{ preset: 'openai', baseUrl: '', model: 'gpt-4o-mini', apiKey: 'k' }, 'max_completion_tokens', 500, undefined],
    [{ preset: 'kimi', baseUrl: '', model: 'kimi-k3.1-pro', apiKey: 'k' }, 'max_completion_tokens', 16500, 'low'],
    [{ preset: 'glm', baseUrl: '', model: 'glm-5.3-flash', apiKey: 'k' }, 'max_tokens', 16500, 'low'],
    [{ preset: 'glm', baseUrl: '', model: 'glm-5.4', apiKey: 'k' }, 'max_tokens', 16500, 'low'],
    [{ preset: 'glm', baseUrl: '', model: 'glm-4.5-air', apiKey: 'k' }, 'max_tokens', 500, undefined],
    [{ preset: 'qwen', baseUrl: '', model: 'qwen4-max', apiKey: 'k' }, 'max_tokens', 500, undefined],
    [{ preset: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k' }, 'max_tokens', 500, undefined]
  ];
  for (const [config, field, limit, effort] of cases) {
    const stub = stubTransport(completion(JSON.stringify(answer)));
    await createProvider(config, { transport: stub.transport }).generate(request());
    const body = stub.body(0);
    assert.equal(body[field], limit, `${config.preset}/${config.model}`);
    assert.equal(body.reasoning_effort, effort, `${config.preset}/${config.model}`);
  }
});

test('official MiniMax endpoints pass the schema in the prompt and use low effort within the task budget', async () => {
  const cases = [
    { baseUrl: 'https://API.minimax.cn/v1/', endpoint: 'https://api.minimax.cn/v1', model: 'MiniMax-M3.1-Flash', effort: 'low' },
    { baseUrl: 'https://api.minimax.io/v1', endpoint: 'https://api.minimax.io/v1', model: 'MiniMax-M4', effort: 'low' },
    { baseUrl: 'https://api.minimax.cn/v1', endpoint: 'https://api.minimax.cn/v1', model: 'MiniMax-M3', effort: undefined }
  ];
  for (const { baseUrl, endpoint, model, effort } of cases) {
    const stub = stubTransport(completion(JSON.stringify(answer)));
    const usage: ProviderUsage[] = [];
    const provider = createProvider({ preset: 'custom', baseUrl, model, apiKey: 'test-key' }, { transport: stub.transport });
    const result = await provider.generate(request({ maxTokens: 3500, onUsage: (value) => usage.push(value) }));

    assert.deepEqual(result.json, answer);
    assert.deepEqual(usage, [{ input: 12, output: 7 }]);
    assert.deepEqual(stub.sent.map((req) => req.url), [`${endpoint}/chat/completions`]);
    const body = stub.body(0);
    assert.equal(body.max_tokens, 3500);
    assert.equal(body.reasoning_effort, effort);
    assert.equal('response_format' in body, false);
    const [system, user] = body.messages as GenerateRequest['messages'];
    assert.equal(system?.role, 'system');
    assert.match(system?.content ?? '', /^Sort the capture\.\n\nReply with exactly one JSON object/u);
    assert.ok(system?.content.includes(JSON.stringify(schema)));
    assert.deepEqual(user, { role: 'user', content: 'Call Ana on Friday' });
  }
});

test('a MiniMax model on another custom endpoint keeps the standard request format', async () => {
  for (const baseUrl of ['https://api.minimax.cn.example.com/v1', 'https://api.minimax.cn:8443/v1', 'https://api.minimax.cn/proxy/v1']) {
    const { transport, body } = stubTransport(completion(JSON.stringify(answer)));
    const provider = createProvider({ preset: 'custom', baseUrl, model: 'MiniMax-M3.1-Flash', apiKey: 'test-key' }, { transport });
    await provider.generate(request());

    assert.equal(body(0).max_tokens, 500);
    assert.equal('reasoning_effort' in body(0), false);
    assert.deepEqual(body(0).response_format, { type: 'json_schema', json_schema: { name: 'tangrow_output', strict: true, schema } });
  }
});

// Excerpt of a recorded deepseek-v4-pro reply (engine smoke, connect-card): the reasoning used the whole limit.
const REASONING_ONLY = {
  status: 200,
  text: JSON.stringify({
    id: 'x', object: 'chat.completion', model: 'deepseek-v4-pro',
    choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'We need answer JSON only. Need suggest links from source card path…' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 874, completion_tokens: 1200, total_tokens: 2074, completion_tokens_details: { reasoning_tokens: 1200 } }
  })
};

test('a reply cut off while reasoning says so, never suggests a shorter passage, and still reports its usage', async () => {
  const usage: ProviderUsage[] = [];
  const { transport } = stubTransport(REASONING_ONLY);
  await assert.rejects(openAi({ transport }).generate(request({ onUsage: (value) => usage.push(value) })), (error: unknown) => {
    assert.ok(error instanceof ProviderError && error.code === 'invalid-output');
    assert.match(error.message, /used up its output limit while reasoning/u);
    return true;
  });
  assert.deepEqual(usage, [{ input: 874, output: 1200 }]);
  // Partial JSON after a long reasoning pass (deepseek-v4-pro wiki compile: 2870 of 3000 output tokens were reasoning).
  const partial = completion('{"summary":{"text":"可靠写入', { finish_reason: 'length', message: { role: 'assistant', content: '{"summary":{"text":"可靠写入', reasoning_content: '…' } },
    { prompt_tokens: 972, completion_tokens: 3000, completion_tokens_details: { reasoning_tokens: 2870 } });
  await assert.rejects(openAi({ transport: stubTransport(partial).transport }).generate(request()), /used up its output limit while reasoning/u);
  // An answer that really is too long keeps the original advice.
  const long = completion('{"title":"' + 'x'.repeat(50), { finish_reason: 'length' }, { prompt_tokens: 10, completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 0 } });
  await assert.rejects(openAi({ transport: stubTransport(long).transport }).generate(request()), /Try a shorter passage/u);
});

test('reasoning is never read as the answer: reasoning_content is ignored and a leading <think> block is stripped', async () => {
  const withReasoning = completion(JSON.stringify(answer), { message: { role: 'assistant', content: JSON.stringify(answer), reasoning_content: '{"title":"wrong"}' } });
  assert.deepEqual((await openAi({ transport: stubTransport(withReasoning).transport }).generate(request())).json, answer);
  const inline = completion(`<think>Maybe {"title":"wrong"} first.</think>\n${JSON.stringify(answer)}`);
  assert.deepEqual((await openAi({ transport: stubTransport(inline).transport }).generate(request())).json, answer);
});

test('endpoint rules accept only hosted https services and reject unsafe URLs before any request', async () => {
  for (const url of ['http://api.example.com/v1', 'http://192.168.1.20:11434/v1', 'http://localhost.example.com/v1', 'ftp://localhost/v1',
    'http://localhost:11434/v1', 'https://localhost:11434/v1', 'https://127.0.0.1:1234/v1', 'https://[::1]:8080/v1', 'https://10.0.0.5/v1',
    'https://172.20.1.1/v1', 'https://192.168.1.20/v1', 'https://169.254.169.254/v1', 'https://my-box.local/v1', 'https://gpu/v1', 'https://[fd00::1]/v1', 'https://user:pass@api.example.com/v1', 'https://api.example.com/v1?key=1', 'https://api.example.com/v1#x', 'not a url', '']) {
    assert.throws(() => validateEndpoint(url), (error: unknown) => error instanceof ProviderError && error.code === 'invalid-endpoint', url);
    const { sent, transport } = stubTransport(completion('{}'));
    await rejectsWith(openAi({ baseUrl: url, transport }).generate(request()), 'invalid-endpoint');
    assert.equal(sent.length, 0);
    assert.throws(() => createProvider({ preset: 'custom', baseUrl: url, model: 'm', apiKey: 'test-key' }, { transport }), ProviderError);
  }
  assert.equal(validateEndpoint('https://localhost.example.com/v1'), 'https://localhost.example.com/v1');
  assert.equal(validateEndpoint('https://172.32.0.1/v1'), 'https://172.32.0.1/v1');
  assert.equal(validateEndpoint(' https://API.example.com/v1// '), 'https://api.example.com/v1');
});

test('json_schema falls back to json_object with the schema in the prompt and remembers the fallback', async () => {
  const unsupported: HttpResponse = { status: 400, text: JSON.stringify({ error: { message: "Invalid parameter: 'response_format' of type 'json_schema' is not supported with this model." } }) };
  const { sent, transport, body } = stubTransport(unsupported, completion(JSON.stringify(answer)));
  const model = 'fallback-model';
  const first = openAi({ model, transport });
  assert.deepEqual((await first.generate(request())).json, answer);
  assert.equal(sent.length, 2);
  assert.deepEqual((body(0).response_format as { type: string }).type, 'json_schema');
  assert.deepEqual(body(1).response_format, { type: 'json_object' });
  const system = (body(1).messages as { content: string }[])[0]!.content;
  assert.match(system, /^Sort the capture\.\n\n/);
  assert.ok(system.includes(JSON.stringify(schema)));
  assert.match(system, /JSON object/);

  // A later request to the same service and model goes straight to JSON mode.
  await openAi({ model, transport }).generate(request());
  assert.equal(sent.length, 3);
  assert.deepEqual(body(2).response_format, { type: 'json_object' });
});

test('services that document only JSON mode never try json_schema', async () => {
  for (const preset of ['deepseek', 'kimi', 'glm'] as const) {
    const { sent, transport, body } = stubTransport(completion(JSON.stringify(answer)));
    await createProvider({ preset, baseUrl: '', model: PROVIDER_PRESETS[preset].defaultModel, apiKey: 'test-key' }, { transport }).generate(request());
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, `${PROVIDER_PRESETS[preset].baseUrl}/chat/completions`);
    assert.deepEqual(body(0).response_format, { type: 'json_object' });
  }
});

test('only a response_format rejection triggers the JSON mode fallback', () => {
  assert.equal(rejectsJsonSchema(400, 'response_format.type json_schema is unsupported'), true);
  assert.equal(rejectsJsonSchema(422, 'Unknown field: json_schema'), true);
  assert.equal(rejectsJsonSchema(400, 'Model not found'), false);
  assert.equal(rejectsJsonSchema(401, 'response_format not supported'), false);
});

test('OpenAI-compatible errors map to provider error codes', async () => {
  const error = (status: number, message = 'failure'): HttpResponse => ({ status, text: JSON.stringify({ error: { message } }) });
  const cases: [HttpResponse | Error | ((req: HttpRequest) => HttpResponse), ProviderErrorCode, boolean][] = [
    [error(401), 'auth', false],
    [error(403), 'auth', false],
    [error(402, 'Insufficient Balance'), 'auth', false],
    [error(404), 'unsupported-model', false],
    [error(429), 'rate-limit', true],
    [error(500), 'network', true],
    [error(503), 'network', true],
    [error(400, 'messages too long'), 'network', false],
    [{ status: 302, text: '' }, 'invalid-endpoint', false],
    [(req) => ({ ...completion('{}'), url: req.url.replace('api.example.com', 'evil.example.net') }), 'invalid-endpoint', false],
    [new Error('net::ERR_CONNECTION_REFUSED'), 'network', true],
    [{ status: 200, text: '<html>' }, 'invalid-output', false],
    [completion('not json at all'), 'invalid-output', false],
    [completion('   '), 'invalid-output', false],
    [completion('{"title":"cut', { finish_reason: 'length' }), 'invalid-output', false],
    [{ status: 200, text: JSON.stringify({ choices: [{ message: { content: null, refusal: 'I cannot help.' }, finish_reason: 'stop' }] }) }, 'invalid-output', false]
  ];
  for (const [response, code, retryable] of cases) {
    const { transport } = stubTransport(response);
    await rejectsWith(openAi({ transport }).generate(request()), code, retryable);
  }
  const sameHost = stubTransport((req) => ({ ...completion(JSON.stringify(answer)), url: req.url }));
  assert.deepEqual((await openAi({ transport: sameHost.transport }).generate(request())).json, answer);
});

test('transport failures are distinct from HTTP responses and unknown errors, even when retryable', async () => {
  for (const response of [new Error('offline'), { status: 400, text: 'too long' }, { status: 503, text: 'unavailable' }]) {
    const { transport } = stubTransport(response);
    await assert.rejects(openAi({ transport }).generate(request()), {
      code: 'network', networkSource: response instanceof Error ? 'transport' : 'http'
    });
  }
  assert.equal(new ProviderError('network', 'offline').networkSource, 'transport');
  assert.equal(anthropicError(new Anthropic.APIConnectionError({})).networkSource, 'transport');
  assert.equal(anthropicError(Anthropic.APIError.generate(529, {}, 'busy', new Headers())).networkSource, 'http');
  assert.equal(anthropicError(new Error('offline')).networkSource, 'unknown');
});

test('Anthropic SDK connection and HTTP timeouts all report a timeout', () => {
  for (const failure of [new Anthropic.APIConnectionTimeoutError(), ...[408, 504].map(status =>
    Anthropic.APIError.generate(status, {}, 'timeout', new Headers()))]) {
    const error = anthropicError(failure);
    assert.deepEqual([error.code, error.retryable, error.networkSource], ['timeout', true, undefined]);
  }
});

test('aborting discards a pending OpenAI-compatible result without waiting for the request', async () => {
  let finish!: (response: HttpResponse) => void;
  const { transport } = stubTransport(() => new Promise<HttpResponse>((resolve) => { finish = resolve; }));
  const controller = new AbortController();
  const recorded: ProviderUsage[] = [];
  const onUsage = (usage: ProviderUsage) => recorded.push(usage);
  const pending = openAi({ transport }).generate(request({ signal: controller.signal, onUsage }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejectsWith(pending, 'aborted');
  assert.deepEqual(recorded, []);
  finish(completion(JSON.stringify(answer)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(recorded, [{ input: 12, output: 7 }]);

  const before = stubTransport(completion('{}'));
  await rejectsWith(openAi({ transport: before.transport }).generate(request({ signal: AbortSignal.abort(), onUsage })), 'aborted');
  assert.equal(before.sent.length, 0);
  assert.equal(recorded.length, 1);
});

const deadlineMs = 5 * 60_000;
const schemaRejected = { status: 400, text: 'response_format json_schema not supported' };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test('online timeout releases the caller at five minutes, ignores late output and retains actual usage once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const held = Promise.withResolvers<HttpResponse>();
  const { transport, sent } = stubTransport(() => held.promise, completion(JSON.stringify(answer)));
  const provider = openAi({ transport });
  const controller = new AbortController();
  const seen: ProviderUsage[] = [];
  const progress: number[] = [];
  const pending = provider.generate(request({ signal: controller.signal, onUsage: u => seen.push(u), onProgress: n => progress.push(n) }));
  const errors: unknown[] = [];
  void pending.catch(reason => errors.push(reason));
  t.mock.timers.tick(deadlineMs - 1);
  await turn();
  assert.equal(errors.length, 0);
  t.mock.timers.tick(1);
  await turn();
  const [error] = errors;
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, 'timeout');
  assert.equal(error.retryable, true);
  assert.match(error.message, /timed out.*charge.*try/i);
  assert.match(describeError('zh-CN', error), /超时.*计费.*重试/);
  assert.equal(controller.signal.aborted, false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(seen, []);
  assert.deepEqual((await provider.generate(request())).json, answer);
  held.resolve(completion('{"late":true}'));
  await turn();
  assert.deepEqual(seen, [{ input: 12, output: 7 }]);
  assert.deepEqual(progress, []);
  assert.equal(sent.length, 2);
});

test('online timeout leaves a late schema rejection unsent and does not change format for a manual retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const suspended of [false, true]) {
    const held = Promise.withResolvers<HttpResponse>();
    const stub = stubTransport(() => held.promise, completion('{}'));
    const provider = openAi(stub);
    const failed = rejectsWith(provider.generate(request()), 'timeout', true);
    // After sleep the network callback can run before a delayed timer.
    if (suspended) t.mock.timers.setTime(Date.now() + deadlineMs + 1);
    else t.mock.timers.tick(deadlineMs);
    held.resolve(schemaRejected);
    await failed;
    await turn();
    assert.equal(stub.sent.length, 1);
    await provider.generate(request());
    assert.equal((stub.body(1).response_format as { type: string }).type, 'json_schema');
  }
});

test('online timeout covers both format attempts while a long answer before the deadline succeeds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const inTime of [true, false]) {
    const first = Promise.withResolvers<HttpResponse>();
    const second = Promise.withResolvers<HttpResponse>();
    const stub = stubTransport(() => first.promise, () => second.promise);
    const result = openAi(stub).generate(request());
    const check = inTime ? result.then(r => assert.deepEqual(r.json, answer)) : rejectsWith(result, 'timeout', true);
    t.mock.timers.tick(deadlineMs - 10);
    first.resolve(schemaRejected);
    await turn();
    assert.equal(stub.sent.length, 2);
    t.mock.timers.tick(inTime ? 9 : 10);
    second.resolve(completion(JSON.stringify(answer)));
    await check;
    assert.equal(stub.sent.length, 2);
  }
});

test('a request with a longer limit keeps a slow answer and still times out at that limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const timeoutMs = 60 * 60_000;
  const slow = Promise.withResolvers<HttpResponse>();
  const stuck = Promise.withResolvers<HttpResponse>();
  const provider = openAi(stubTransport(() => slow.promise, () => stuck.promise));
  const answered = provider.generate(request({ timeoutMs }));
  t.mock.timers.tick(timeoutMs - 1);
  slow.resolve(completion(JSON.stringify(answer)));
  assert.deepEqual((await answered).json, answer);

  const seen: ProviderUsage[] = [];
  const failed = rejectsWith(provider.generate(request({ timeoutMs, onUsage: u => seen.push(u) })), 'timeout', true);
  t.mock.timers.tick(timeoutMs);
  await failed;
  stuck.resolve(completion(JSON.stringify(answer)));
  await turn();
  assert.deepEqual(seen, [{ input: 12, output: 7 }]);
});

test('online timeout distinguishes gateway and host timeouts from connection failures and user cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const failure of [{ status: 408, text: '' }, { status: 504, text: '' }, new Error('net::ERR_TIMED_OUT')]) {
    await rejectsWith(openAi(stubTransport(failure)).generate(request()), 'timeout', true);
  }
  const controller = new AbortController();
  const held = Promise.withResolvers<HttpResponse>();
  const stub = stubTransport(() => held.promise);
  const stopped = rejectsWith(openAi(stub).generate(request({ signal: controller.signal })), 'aborted', false);
  controller.abort();
  await stopped;
  t.mock.timers.tick(deadlineMs);
  held.reject(new Error('late network failure'));
  await turn();
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(stub.sent.length, 1);
});

test('completed replies report usage even when the structured output is unusable', async () => {
  const anthropic = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-5', send: async () => ({ text: 'invalid', usage: { input: 20, output: 3 } }) });
  const { transport } = stubTransport(completion('invalid'));
  const recorded: ProviderUsage[] = [];
  for (const provider of [anthropic, openAi({ transport })]) {
    await rejectsWith(provider.generate(request({ onUsage: (usage) => recorded.push(usage) })), 'invalid-output');
  }
  assert.deepEqual(recorded, [{ input: 20, output: 3 }, { input: 12, output: 7 }]);
});

test('a logical abort stops the JSON mode fallback before the second request', async () => {
  let finish!: (response: HttpResponse) => void;
  const { transport, sent } = stubTransport(() => new Promise<HttpResponse>((resolve) => { finish = resolve; }));
  const controller = new AbortController();
  const recorded: ProviderUsage[] = [];
  const pending = openAi({ transport }).generate(request({ signal: controller.signal, onUsage: (usage) => recorded.push(usage) }));
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejectsWith(pending, 'aborted');
  finish({ status: 400, text: 'response_format json_schema not supported' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.deepEqual(recorded, []);
});

function intercept(t: TestContext, respond: () => Response): void {
  t.mock.method(globalThis, 'fetch', async () => respond());
}
// The SDK retries some statuses once; the header keeps these cases to a single request.
const apiError = (status: number, type: string) => Response.json({ type: 'error', error: { type, message: 'failure' } }, { status, headers: { 'x-should-retry': 'false' } });

test('Anthropic SDK errors map to provider error codes', async (t) => {
  const provider = new AnthropicProvider({ apiKey: 'test-key', model: 'claude-opus-5-5' });
  const cases: [Response, ProviderErrorCode, boolean][] = [
    [apiError(401, 'authentication_error'), 'auth', false],
    [apiError(403, 'permission_error'), 'auth', false],
    [apiError(404, 'not_found_error'), 'unsupported-model', false],
    [apiError(429, 'rate_limit_error'), 'rate-limit', true],
    [apiError(529, 'overloaded_error'), 'network', true],
    [Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'output_config.effort is not supported by this model.' } }, { status: 400, headers: { 'x-should-retry': 'false' } }), 'unsupported-model', false]
  ];
  for (const [response, code, retryable] of cases) {
    intercept(t, () => response.clone());
    await rejectsWith(provider.generate(request()), code, retryable);
    t.mock.restoreAll();
  }
  await rejectsWith(provider.generate(request({ signal: AbortSignal.abort() })), 'aborted');
  await rejectsWith(new AnthropicProvider({ apiKey: '', model: 'claude-opus-5-5' }).generate(request()), 'missing-key');
});

test('the factory requires a key for every service', async () => {
  const { transport } = stubTransport(completion('{}'));
  for (const preset of PROVIDER_PRESET_IDS) {
    const baseUrl = preset === 'custom' ? 'https://api.example.com/v1' : '';
    const config = { preset, baseUrl, model: 'some-model', apiKey: '' };
    assert.throws(() => createProvider(config, { transport }), (error: unknown) => error instanceof ProviderError && error.code === 'missing-key', preset);
  }
  assert.throws(() => createProvider({ preset: 'custom', baseUrl: 'https://127.0.0.1:8000/v1', model: 'm', apiKey: 'k' }, { transport }), ProviderError);
  assert.equal(createProvider({ preset: 'anthropic', baseUrl: 'http://ignored', model: 'claude-opus-5-5', apiKey: 'k' }, { transport }).id, 'anthropic');
  assert.throws(() => createProvider({ preset: 'deepseek', baseUrl: '', model: '', apiKey: 'k' }, { transport }), ProviderError);
});

// Base URLs checked against each service's public documentation on 2026-12-09.
test('preset base URLs match the documented OpenAI-compatible endpoints', () => {
  const documented: Record<string, string> = {
    anthropic: 'https://api.anthropic.com',
    openai: 'https://api.openai.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
    deepseek: 'https://api.deepseek.com',
    qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    kimi: 'https://api.moonshot.cn/v1',
    glm: 'https://open.bigmodel.cn/api/paas/v4',
    siliconflow: 'https://api.siliconflow.cn/v1',
    custom: ''
  };
  assert.deepEqual(Object.fromEntries(PROVIDER_PRESET_IDS.map((id) => [id, PROVIDER_PRESETS[id].baseUrl])), documented);
  for (const id of PROVIDER_PRESET_IDS) {
    const preset = PROVIDER_PRESETS[id];
    assert.equal(preset.id, id);
    if (preset.baseUrl) assert.equal(validateEndpoint(preset.baseUrl), preset.baseUrl);
    if (preset.defaultModel) assert.ok(preset.models.includes(preset.defaultModel), id);
    for (const model of preset.models) assert.equal(readProviderModel(model), model);
  }
});

test('each service keeps its own secret ID and Anthropic keeps the original one', () => {
  assert.equal(providerSecretId('anthropic', 'tangrow-anthropic-api-key'), 'tangrow-anthropic-api-key');
  assert.equal(providerSecretId('deepseek', 'tangrow-anthropic-api-key'), 'tangrow-provider-deepseek-api-key');
  assert.equal(new Set(PROVIDER_PRESET_IDS.map((id) => providerSecretId(id, 'legacy'))).size, PROVIDER_PRESET_IDS.length);
  assert.equal(readProviderModel('qwen3:8b'), 'qwen3:8b');
  assert.equal(readProviderModel('Pro/zai-org/GLM-5.2'), 'Pro/zai-org/GLM-5.2');
  assert.equal(readProviderModel('bad model'), '');
});
