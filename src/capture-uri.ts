/** External capture through `obsidian://tangrow-capture`. See docs/CAPTURE-URI.md. */

export const CAPTURE_URI_ACTION = 'tangrow-capture';
/** Characters (Unicode code points) after trimming. */
export const CAPTURE_URI_TEXT_LIMIT = 20_000;
export const CAPTURE_URI_RATE_LIMIT = 10;
export const CAPTURE_URI_RATE_WINDOW_MS = 60_000;
export const CAPTURE_URI_DEDUPE_MS = 7 * 24 * 60 * 60 * 1000;
/** Caps the stored request IDs; the rate limit keeps real use far below this. */
export const CAPTURE_URI_ID_LIMIT = 1000;
const ID_MAX_LENGTH = 200;
const SOURCE_MAX_LENGTH = 2048;

export interface CaptureUriRequest {
  text: string;
  source?: string;
  id?: string;
  open: boolean;
}

export type CaptureUriParse =
  | { ok: true; request: CaptureUriRequest; sourceIgnored: boolean }
  | { ok: false; reason: 'empty' | 'too-long' };

export interface CaptureUriId { id: string; at: number }

const controlCharacters = /[\u0000-\u001f\u007f]/;

/** Accepts only an absolute http(s) address, normalized by the URL parser. */
export function captureSourceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > SOURCE_MAX_LENGTH || controlCharacters.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // Percent-encoding can lengthen the address, so the limit also applies to the stored form.
    if (!url.hostname || url.username || url.password || url.href.length > SOURCE_MAX_LENGTH) return null;
    return url.href;
  } catch { return null; }
}

function requestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  return id && id.length <= ID_MAX_LENGTH && !controlCharacters.test(id) ? id : undefined;
}

/** Reads the already-decoded protocol parameters. Unsupported parameters are ignored. */
export function parseCaptureUri(params: Readonly<Record<string, unknown>>): CaptureUriParse {
  const raw = typeof params.text === 'string' ? params.text : '';
  const text = raw.trim();
  if (!text) return { ok: false, reason: 'empty' };
  let length = 0;
  for (const _ of text) if (++length > CAPTURE_URI_TEXT_LIMIT) return { ok: false, reason: 'too-long' };
  const source = captureSourceUrl(params.source);
  const id = requestId(params.id);
  const request: CaptureUriRequest = { text, open: params.open === 'true' };
  if (source) request.source = source;
  if (id) request.id = id;
  return { ok: true, request, sourceIgnored: params.source !== undefined && !source };
}

/** Per-session limit: at most 10 accepted requests in any 60 seconds; one warning per overflow burst. */
export class CaptureRateLimiter {
  private accepted: number[] = [];
  private warned = false;

  constructor(private readonly limit = CAPTURE_URI_RATE_LIMIT, private readonly windowMs = CAPTURE_URI_RATE_WINDOW_MS) {}

  /** Returns 'accept', 'warn' for the first dropped request of a burst, or 'drop'. */
  take(now: number): 'accept' | 'warn' | 'drop' {
    this.accepted = this.accepted.filter(at => at > now - this.windowMs && at <= now);
    if (this.accepted.length < this.limit) {
      this.accepted.push(now);
      this.warned = false;
      return 'accept';
    }
    if (this.warned) return 'drop';
    this.warned = true;
    return 'warn';
  }
}

/** Keeps only valid, recent entries, newest last, without request text. */
export function readCaptureUriIds(value: unknown, now: number): CaptureUriId[] {
  if (!Array.isArray(value)) return [];
  const latest = new Map<string, number>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, at } = entry as Partial<CaptureUriId>;
    if (requestId(id) !== id || typeof id !== 'string' || typeof at !== 'number' || !Number.isFinite(at)) continue;
    if (at <= now - CAPTURE_URI_DEDUPE_MS || at > now + CAPTURE_URI_DEDUPE_MS) continue;
    latest.set(id, Math.max(latest.get(id) ?? at, at));
  }
  return [...latest].map(([id, at]) => ({ id, at })).sort((a, b) => a.at - b.at).slice(-CAPTURE_URI_ID_LIMIT);
}

export function seenCaptureUriId(entries: readonly CaptureUriId[], id: string, now: number): boolean {
  return entries.some(entry => entry.id === id && entry.at > now - CAPTURE_URI_DEDUPE_MS);
}

export function recordCaptureUriId(entries: readonly CaptureUriId[], id: string, now: number): CaptureUriId[] {
  return readCaptureUriIds([...entries.filter(entry => entry.id !== id), { id, at: now }], now);
}
