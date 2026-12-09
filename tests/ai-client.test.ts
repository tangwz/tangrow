import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { buildSuggestionPrompt, DEFAULT_AI_MODEL } from '../src/ai';
import { runPrompt, sendClaudeRequest } from '../src/ai-client';
import { AnthropicProvider } from '../src/engine/providers/anthropic';
import type { ProviderUsage } from '../src/engine/providers/types';

const prompt = buildSuggestionPrompt('Call Ana on Friday', [], 'en', '2026-11-30');
const format = { type: 'json_schema', schema: prompt.schema };
const reply = JSON.stringify({ kind: 'task', title: 'Call Ana', due: '2026-12-04', project: null, reason: 'Has a due date.' });
const fixtureKey = 'test-key';

interface RecordedRequest {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal;
}

function intercept(t: TestContext, respond: (request: RecordedRequest) => Response | Promise<Response>): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const received: RecordedRequest = {
      method: request.method,
      path: new URL(request.url).pathname,
      headers: request.headers,
      body: request.body ? await request.json() : null,
      signal: request.signal
    };
    requests.push(received);
    return respond(received);
  });
  return requests;
}

function requestsSent(requests: RecordedRequest[]): string[] {
  return requests.map(({ method, path }) => `${method} ${path}`);
}

function modelResponse(model: string, capabilities: object): Response {
  return Response.json({ id: model, type: 'model', capabilities });
}

function apiError(status: number, type: string, message: string): Response {
  return Response.json({ type: 'error', error: { type, message }, request_id: 'req_test' }, { status });
}

function messageResponse(model: string, inputUsage: object = { input_tokens: 8, output_tokens: 0 }, outputUsage: object = { output_tokens: 24 }, stopReason = 'end_turn'): Response {
  const events = [
    { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: inputUsage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: outputUsage },
    { type: 'message_stop' }
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

test('Anthropic streaming replies preserve missing token counts alongside a reported zero', async (t) => {
  intercept(t, () => messageResponse(DEFAULT_AI_MODEL, { cache_read_input_tokens: 10 }, { output_tokens: 0 }));
  const result = await sendClaudeRequest(
    { model: DEFAULT_AI_MODEL, apiKey: fixtureKey },
    { system: prompt.system, messages: [{ role: 'user', content: prompt.user }], maxTokens: prompt.maxTokens, effort: prompt.effort }
  );
  assert.deepEqual(result, { text: reply, usage: { input: 0, output: 0, inputReported: false } });
});

test('Anthropic streaming usage includes cache writes and reads in total input', async (t) => {
  intercept(t, () => messageResponse(DEFAULT_AI_MODEL, {
    input_tokens: 3, cache_creation_input_tokens: 20, cache_read_input_tokens: 2000
  }, { output_tokens: 7 }));
  const result = await sendClaudeRequest(
    { model: DEFAULT_AI_MODEL, apiKey: fixtureKey },
    { system: prompt.system, messages: [{ role: 'user', content: prompt.user }], maxTokens: prompt.maxTokens, effort: prompt.effort }
  );
  assert.deepEqual(result.usage, { input: 2023, output: 7 });
});

test('Anthropic usage from a completed refusal reaches the adapter caller', async (t) => {
  intercept(t, () => messageResponse(DEFAULT_AI_MODEL, { input_tokens: 8 }, { output_tokens: 2 }, 'refusal'));
  const provider = new AnthropicProvider({ model: DEFAULT_AI_MODEL, apiKey: fixtureKey });
  const recorded: ProviderUsage[] = [];
  await assert.rejects(provider.generate({
    system: prompt.system, messages: [{ role: 'user', content: prompt.user }], maxTokens: prompt.maxTokens,
    schema: prompt.schema ?? {}, signal: new AbortController().signal, onUsage: (usage) => recorded.push(usage)
  }), { code: 'invalid-output', message: 'The assistant declined this request.' });
  assert.deepEqual(recorded, [{ input: 8, output: 2 }]);
});

function baseMessage(model: string): object {
  return {
    model,
    max_tokens: prompt.maxTokens,
    system: prompt.system,
    messages: [{ role: 'user', content: prompt.user }],
    stream: true
  };
}

for (const [model, fallback] of [[DEFAULT_AI_MODEL, true], ['claude-sonnet-5-5', true], ['claude-haiku-5-5', false]] as const) {
  test(`${model} preset preserves its serialized thinking, effort, schema, and server fallback`, async (t) => {
    const requests = intercept(t, () => messageResponse(model));

    assert.equal(await runPrompt({ model, apiKey: fixtureKey }, prompt), reply);

    assert.deepEqual(requestsSent(requests), ['POST /v1/messages']);
    const [message] = requests;
    assert.ok(message);
    assert.deepEqual(message.body, {
      ...baseMessage(model),
      ...(fallback ? { fallbacks: 'default' } : {}),
      thinking: { type: 'adaptive' },
      output_config: { effort: prompt.effort, format }
    });
    const betas = message.headers.get('anthropic-beta')?.split(',') ?? [];
    assert.equal(betas.includes('server-side-fallback-2026-07-01'), fallback);
  });
}

test('Haiku 4.5 uses and caches model capabilities and sends only the JSON schema', async (t) => {
  const model = 'claude-haiku-4-5';
  const requests = intercept(t, ({ method }) => method === 'GET' ? modelResponse(model, {
    thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } },
    effort: { supported: false, low: { supported: false } },
    structured_outputs: { supported: true }
  }) : messageResponse(model));

  for (const apiKey of [fixtureKey, 'another-test-key']) {
    assert.equal(await runPrompt({ model, apiKey }, prompt), reply);
  }

  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`, 'POST /v1/messages', 'POST /v1/messages']);
  assert.equal(requests[0]?.body, null);
  assert.deepEqual(requests.slice(1).map(({ body }) => body), [
    { ...baseMessage(model), output_config: { format } },
    { ...baseMessage(model), output_config: { format } }
  ]);
});

test('a custom model uses adaptive thinking and only its supported effort levels', async (t) => {
  const model = 'claude-custom-effort';
  const requests = intercept(t, ({ method }) => method === 'GET' ? modelResponse(model, {
    thinking: { supported: true, types: { adaptive: { supported: true } } },
    effort: { supported: true, low: { supported: false }, medium: { supported: true } },
    structured_outputs: { supported: true }
  }) : messageResponse(model));

  assert.equal(await runPrompt({ model, apiKey: fixtureKey }, prompt), reply);
  assert.equal(await runPrompt({ model, apiKey: fixtureKey }, { ...prompt, effort: 'medium' }), reply);

  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`, 'POST /v1/messages', 'POST /v1/messages']);
  const message = { ...baseMessage(model), thinking: { type: 'adaptive' } };
  assert.deepEqual(requests[1]?.body, { ...message, output_config: { format } });
  assert.deepEqual(requests[2]?.body, { ...message, output_config: { effort: 'medium', format } });
});

test('failed model lookups fall back to known Haiku 4.5 and Opus 4.5 capabilities', async (t) => {
  const haiku = 'claude-haiku-4-5-20251001';
  const opus = 'claude-opus-4-5-20251101';
  const requests = intercept(t, ({ method, path, body }) => {
    if (method === 'POST') return messageResponse((body as { model: string }).model);
    return path.endsWith(haiku)
      ? apiError(404, 'not_found_error', 'Model metadata unavailable')
      : apiError(403, 'permission_error', 'Model metadata unavailable');
  });

  assert.equal(await runPrompt({ model: haiku, apiKey: fixtureKey }, prompt), reply);
  assert.equal(await runPrompt({ model: opus, apiKey: fixtureKey }, prompt), reply);

  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${haiku}`, 'POST /v1/messages', `GET /v1/models/${opus}`, 'POST /v1/messages']);
  assert.deepEqual(requests[1]?.body, { ...baseMessage(haiku), output_config: { format } });
  assert.deepEqual(requests[3]?.body, { ...baseMessage(opus), output_config: { effort: prompt.effort, format } });
});

test('a partial Models response overrides the static rule for optional parameters', async (t) => {
  const model = 'claude-opus-4-5';
  const requests = intercept(t, ({ method }) => method === 'GET'
    ? modelResponse(model, { effort: { low: { supported: false } } })
    : messageResponse(model));

  assert.equal(await runPrompt({ model, apiKey: fixtureKey }, prompt), reply);

  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`, 'POST /v1/messages']);
  assert.deepEqual(requests[1]?.body, { ...baseMessage(model), output_config: { format } });
});

test('a model that explicitly rejects structured output never receives the capture text', async (t) => {
  const model = 'claude-custom-no-schema';
  const requests = intercept(t, () => modelResponse(model, { structured_outputs: { supported: false } }));

  await assert.rejects(runPrompt({ model, apiKey: fixtureKey }, prompt), {
    code: 'structuredOutputUnsupported',
    message: 'This model does not support structured outputs. Choose a model that supports structured outputs in Tangrow settings.'
  });

  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`]);
  assert.equal(requests[0]?.body, null);
});

test('a rejected key during model lookup reports authentication and sends no capture text', async (t) => {
  const requests = intercept(t, () => apiError(401, 'authentication_error', 'Invalid key'));
  for (const model of ['claude-custom-unauthorized', 'claude-sonnet-4-5-20250929']) {
    await assert.rejects(runPrompt({ model, apiKey: fixtureKey }, prompt), {
      message: 'The API key was rejected. Check it in Tangrow settings.'
    });
  }
  assert.deepEqual(requestsSent(requests), ['GET /v1/models/claude-custom-unauthorized', 'GET /v1/models/claude-sonnet-4-5-20250929']);
});

test('failed lookups for an unknown model prevent a Messages request and are retried on another click', async (t) => {
  const model = 'claude-custom-unverified';
  let lookupAvailable = false;
  const requests = intercept(t, ({ method }) => {
    if (method === 'POST') return messageResponse(model);
    return lookupAvailable
      ? modelResponse(model, { structured_outputs: { supported: true } })
      : apiError(404, 'not_found_error', 'Model metadata unavailable');
  });

  await assert.rejects(runPrompt({ model, apiKey: fixtureKey }, prompt), { code: 'structuredOutputUnverified' });
  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`]);

  lookupAvailable = true;
  assert.equal(await runPrompt({ model, apiKey: fixtureKey }, prompt), reply);
  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`, `GET /v1/models/${model}`, 'POST /v1/messages']);
  assert.deepEqual(requests[2]?.body, { ...baseMessage(model), output_config: { format } });
});

test('stopping a model lookup aborts the request and a subsequent click can try again', async (t) => {
  const model = 'claude-custom-cancelled';
  const controller = new AbortController();
  const requests = intercept(t, ({ method }) => {
    if (!controller.signal.aborted) {
      controller.abort();
      throw controller.signal.reason;
    }
    return method === 'GET' ? modelResponse(model, { structured_outputs: { supported: true } }) : messageResponse(model);
  });

  await assert.rejects(runPrompt({ model, apiKey: fixtureKey }, prompt, undefined, controller.signal), /Request stopped/);
  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`]);
  assert.equal(requests[0]?.signal.aborted, true);

  assert.equal(await runPrompt({ model, apiKey: fixtureKey }, prompt), reply);
  assert.deepEqual(requestsSent(requests), [`GET /v1/models/${model}`, `GET /v1/models/${model}`, 'POST /v1/messages']);
});

test('an unsupported parameter from Messages returns a model error', async (t) => {
  const requests = intercept(t, () => apiError(400, 'invalid_request_error', 'output_config.effort is not supported by this model.'));

  await assert.rejects(runPrompt({ model: DEFAULT_AI_MODEL, apiKey: fixtureKey }, prompt), {
    code: 'modelParameterUnsupported',
    message: 'This model does not support a request parameter. Check the model in Tangrow settings.'
  });

  assert.deepEqual(requestsSent(requests), ['POST /v1/messages']);
});

test('an unrelated Messages 400 retains the Claude API error', async (t) => {
  intercept(t, () => apiError(400, 'invalid_request_error', 'The provided schema exceeds the supported complexity.'));

  await assert.rejects(runPrompt({ model: DEFAULT_AI_MODEL, apiKey: fixtureKey }, prompt), /Claude API error 400.*schema exceeds the supported complexity/);
});
