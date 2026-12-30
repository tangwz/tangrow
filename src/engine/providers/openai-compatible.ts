// OpenAI-compatible adapter: one non-streaming POST to `<base>/chat/completions` through the host's request function.
import { parseJsonReply } from './json';
import type { EffortLevel } from './models';
import { MODEL_TIMEOUT_MESSAGE, ProviderError, type GenerateRequest, type GenerateResult, type JsonSchema, type Provider } from './types';
import { providerUsage } from './usage';

export interface HttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}
export interface HttpResponse {
  status: number;
  text: string;
  /** Final URL after redirects, when the transport can report it. */
  url?: string;
}
/** Sends one request without throwing on HTTP error statuses. Obsidian's `requestUrl` in the plugin, a stub in tests. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export type StructuredOutputMode = 'json_schema' | 'json_object' | 'json_prompt';

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  transport: HttpTransport;
  /** Use `json_prompt` for services where the schema must be sent as instructions without `response_format`. */
  structuredOutput?: StructuredOutputMode;
  /** OpenAI's current models take `max_completion_tokens`; most compatible services take `max_tokens`. */
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /**
   * Thinking models count their reasoning against the output limit, so the request adds `reserve` tokens on top of
   * the task's own budget (a cap, not a charge). `effort` is sent as `reasoning_effort` where the service documents it.
   */
  reasoning?: { reserve: number; effort?: EffortLevel };
  /** The model's documented maximum output: the request never asks for more, reserve included. */
  maxOutput?: number;
}

const INVALID_ENDPOINT = 'Use the https:// address of a hosted model service. Models on this device or the local network are not supported.';

/** Hosts on this device or a private network: AI features only call hosted services (docs/AI-ENGINE.md section 10). */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return true;
  if (!host.includes('.') && !host.includes(':')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (host.includes(':')) {
    return host === '::' || host === '::1' || /^f[cd][0-9a-f]{2}:/u.test(host) || /^fe[89ab][0-9a-f]:/u.test(host) || host.startsWith('::ffff:');
  }
  return false;
}

/**
 * Checks a base URL against the endpoint rules: https only, a hosted (non-local) host, and no credentials,
 * query or fragment in the URL. Returns the normalized base URL.
 */
export function validateEndpoint(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl.trim()); }
  catch { throw new ProviderError('invalid-endpoint', INVALID_ENDPOINT); }
  if (url.protocol !== 'https:' || !url.hostname || isLocalHost(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new ProviderError('invalid-endpoint', INVALID_ENDPOINT);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function jsonObjectInstructions(schema: JsonSchema): string {
  return `Reply with exactly one JSON object and nothing else: no Markdown fences, no commentary. The object must match this JSON Schema:\n${JSON.stringify(schema)}`;
}

interface ChatCompletion {
  choices?: { message?: { content?: unknown; refusal?: unknown; reasoning_content?: unknown }; finish_reason?: unknown }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; completion_tokens_details?: { reasoning_tokens?: unknown } };
}

const CUT_OFF = 'The reply was cut off because it was too long. Try a shorter passage.';
const REASONING_CUT_OFF = 'The model used up its output limit while reasoning, before it answered. Try again, or choose the fast model in Tangrow settings.';

/** A reply cut off at the limit mostly while thinking: no answer text yet, or reasoning took at least half of the output. */
function reasoningUsedLimit(completion: ChatCompletion | null, content: string): boolean {
  const message = completion?.choices?.[0]?.message;
  const reasoning = completion?.usage?.completion_tokens_details?.reasoning_tokens;
  const output = completion?.usage?.completion_tokens;
  if (typeof reasoning === 'number' && typeof output === 'number' && output > 0 && reasoning * 2 >= output) return true;
  return !content.trim() && typeof message?.reasoning_content === 'string' && message.reasoning_content.trim() !== '';
}

function errorMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const value = typeof body.error === 'string' ? body.error : body.error?.message ?? body.message;
    if (typeof value === 'string') return value;
  } catch { /* Plain-text error body. */ }
  return text;
}

/** True when a 400/422 says the service or model does not accept `response_format: json_schema`. */
export function rejectsJsonSchema(status: number, message: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /response_format|json_schema|structured[ _-]?outputs?/i.test(message)
    && /not supported|unsupported|does not support|doesn't support|not available|invalid|unknown|unrecognized|must be|only supports|not allowed/i.test(message);
}

function timedOut() {
  return new ProviderError('timeout', MODEL_TIMEOUT_MESSAGE, true);
}

function statusError(status: number, message: string): ProviderError {
  if (status === 408 || status === 504) return timedOut();
  if (status >= 300 && status < 400) return new ProviderError('invalid-endpoint', 'The service redirected the request. Tangrow does not follow redirects; check the address in Tangrow settings.');
  if (status === 401 || status === 403) return new ProviderError('auth', 'The API key was rejected. Check it in Tangrow settings.');
  if (status === 402) return new ProviderError('auth', 'The service refused this account. Check your balance and API key.');
  if (status === 404) return new ProviderError('unsupported-model', 'The model or address was not found. Check the model name and address in Tangrow settings.');
  if (status === 429) return new ProviderError('rate-limit', 'The API rate limit was reached. Wait a moment and try again.', true);
  const detail = message.replace(/\s+/g, ' ').trim().slice(0, 300);
  return new ProviderError('network', `Model service error ${status}${detail ? `: ${detail}` : ''}`, status >= 500, 'http');
}

// Match the five-minute generation limit for local agents unless the request
// sets its own. A schema fallback uses the same deadline. Obsidian's
// requestUrl has no cancellation signal.
const REQUEST_TIMEOUT_MS = 5 * 60_000;

function waitForReply<T>(signal: AbortSignal, timeoutMs: number, run: (check: () => void) => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: () => void;
  return new Promise<T>((resolve, reject) => {
    let expired = false;
    const late = () => expired || Date.now() >= deadline;
    onAbort = () => reject(new ProviderError('aborted', 'Request stopped.'));
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      expired = true;
      reject(timedOut());
    }, timeoutMs);
    run(() => {
      if (signal.aborted) throw new ProviderError('aborted', 'Request stopped.');
      // When waking from sleep the response may run before the timer.
      if (late()) throw timedOut();
    }).then(resolve, error => {
      // A malformed reply can reject before check(). After wake, it must not
      // look like invalid output and cause the caller to request a correction.
      reject(late() ? timedOut() : error);
    });
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  });
}

// Base URL and model pairs known to reject json_schema, so later requests go straight to JSON mode.
const jsonSchemaUnsupported = new Set<string>();

export class OpenAiCompatibleProvider implements Provider {
  readonly id = 'openai-compatible' as const;
  private readonly baseUrl: string;
  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.baseUrl = options.baseUrl;
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const baseUrl = validateEndpoint(this.baseUrl);
    if (!this.options.model.trim()) throw new ProviderError('unsupported-model', 'Choose a model in Tangrow settings first.');
    if (req.signal.aborted) throw new ProviderError('aborted', 'Request stopped.');
    return waitForReply(req.signal, req.timeoutMs ?? REQUEST_TIMEOUT_MS, check => this.complete(baseUrl, req, check));
  }

  private async complete(baseUrl: string, req: GenerateRequest, check: () => void): Promise<GenerateResult> {
    const cacheKey = `${baseUrl}\n${this.options.model}`;
    const preferredMode = this.options.structuredOutput ?? 'json_schema';
    const mode = preferredMode === 'json_schema' && jsonSchemaUnsupported.has(cacheKey) ? 'json_object' : preferredMode;
    let response = await this.send(baseUrl, req, mode);
    if (mode === 'json_schema' && rejectsJsonSchema(response.status, errorMessage(response.text))) {
      check();
      jsonSchemaUnsupported.add(cacheKey);
      response = await this.send(baseUrl, req, 'json_object');
    }
    if (response.status < 200 || response.status >= 300) throw statusError(response.status, errorMessage(response.text));
    let completion: ChatCompletion | null;
    try { completion = JSON.parse(response.text) as ChatCompletion | null; }
    catch { throw new ProviderError('invalid-output', 'The assistant reply could not be read. Try again.'); }
    const choice = completion?.choices?.[0];
    const counts = completion?.usage;
    const usage = providerUsage(counts?.prompt_tokens, counts?.completion_tokens);
    // A late reply may still report a charge, but never progress or an answer.
    if (choice || counts) req.onUsage?.(usage);
    check();
    if (typeof choice?.message?.refusal === 'string' && choice.message.refusal) throw new ProviderError('invalid-output', 'The assistant declined this request.');
    // Reasoning (`reasoning_content`) is never part of the answer; only `content` is parsed.
    const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
    if (choice?.finish_reason === 'length') throw new ProviderError('invalid-output', reasoningUsedLimit(completion, content) ? REASONING_CUT_OFF : CUT_OFF);
    req.onProgress?.(content.length);
    return { json: parseJsonReply(content), usage };
  }

  private async send(baseUrl: string, req: GenerateRequest, mode: StructuredOutputMode): Promise<HttpResponse> {
    const system = mode === 'json_schema' ? req.system : `${req.system}\n\n${jsonObjectInstructions(req.schema)}`;
    const responseFormat = mode === 'json_schema'
      ? { type: 'json_schema', json_schema: { name: 'tangrow_output', strict: true, schema: req.schema } }
      : { type: 'json_object' };
    const body = {
      model: this.options.model,
      messages: [{ role: 'system', content: system }, ...req.messages.map(({ role, content }) => ({ role, content }))],
      [this.options.maxTokensField ?? 'max_tokens']: Math.min(req.maxTokens + (this.options.reasoning?.reserve ?? 0), this.options.maxOutput ?? Number.POSITIVE_INFINITY),
      ...(this.options.reasoning?.effort ? { reasoning_effort: this.options.reasoning.effort } : {}),
      stream: false,
      ...(mode === 'json_prompt' ? {} : { response_format: responseFormat })
    };
    const url = `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`;
    let response: HttpResponse;
    try {
      response = await this.options.transport({ url, method: 'POST', headers, body: JSON.stringify(body) });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (error instanceof Error && (error.name === 'TimeoutError' || /\bERR_(?:CONNECTION_)?TIMED_OUT\b/u.test(error.message))) throw timedOut();
      throw new ProviderError('network', 'Could not reach the model service. Check the address and your connection, then try again.', true);
    }
    if (response.url && response.url !== url) {
      let sameHost = false;
      try { sameHost = new URL(response.url).host === new URL(url).host; } catch { /* Treated as another host. */ }
      if (!sameHost) throw new ProviderError('invalid-endpoint', 'The service redirected the request. Tangrow does not follow redirects; check the address in Tangrow settings.');
    }
    return response;
  }
}
