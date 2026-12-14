/**
 * flomo → Obsidian sync through flomo's official MCP service (docs/FLOMO.md).
 * No Obsidian imports: the plugin supplies HTTP and vault access, so the sync rules are testable on their own.
 * Only the read tools `memo_search` and `memo_batch_get` are ever called; the token can also write, so no other
 * tool name appears in this module.
 */

import { hash } from 'fast-sha256';

export const FLOMO_MCP_ENDPOINT = 'https://flomoapp.com/mcp';
export const FLOMO_SECRET_ID = 'tangrow-flomo-token';
/** `memo_search` returns at most this many memos and has no paging. */
export const FLOMO_SEARCH_LIMIT = 50;
/** `memo_batch_get` accepts at most this many ids. */
export const FLOMO_BATCH_LIMIT = 10;
/** Each incremental sync looks back this many days for edits. */
export const FLOMO_RECENT_DAYS = 7;
/** A memo whose attachments keep failing is written without them on this attempt. */
export const FLOMO_ATTACHMENT_ATTEMPTS = 3;
export const FLOMO_AUTO_SYNC_MS = 30 * 60 * 1000;
const PROTOCOL_VERSION = '2025-03-26';
const READ_TOOLS = ['memo_search', 'memo_batch_get'] as const;
type ReadTool = typeof READ_TOOLS[number];

export interface FlomoFile { type: string; url: string }
export interface FlomoMemo {
  id: string;
  /** flomo's own link to the memo; kept only when it points at flomo. */
  url: string | null;
  content: string;
  truncated: boolean;
  createdAt: string;
  updatedAt: string;
  files: FlomoFile[];
}

export interface HttpResponse { status: number; headers: Record<string, string>; text: string }
export interface FlomoBatch {
  memos: FlomoMemo[];
  /** Not returned by a reply Tangrow could read: the memo is gone. */
  missing: string[];
  /** Left out for length, or in a reply Tangrow could not read: whether the memo exists is unknown. */
  omitted?: string[];
}
/** One page of a day-range search; `full` counts every row flomo sent, readable or not. */
export interface FlomoPage { memos: FlomoMemo[]; full: boolean }
export type HttpPost = (url: string, headers: Record<string, string>, body: string) => Promise<HttpResponse>;

/** Messages are English source strings, translated where they are shown. */
export class FlomoError extends Error {
  constructor(message: string, readonly kind: 'auth' | 'rate' | 'server' | 'protocol') { super(message); }
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function wait(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function validTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function httpsUrl(value: unknown, hosts?: readonly string[]): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (hosts && !hosts.includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

/** Accepts one memo object from either read tool; anything malformed is dropped rather than half-written. */
export function readFlomoMemo(value: unknown): FlomoMemo | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !ID.test(raw.id) || typeof raw.content !== 'string') return null;
  if (!validTime(raw.created_at) || !validTime(raw.updated_at)) return null;
  const files: FlomoFile[] = [];
  if (Array.isArray(raw.files)) {
    for (const file of raw.files) {
      if (!file || typeof file !== 'object') continue;
      const url = httpsUrl((file as Record<string, unknown>).url);
      const type = (file as Record<string, unknown>).type;
      if (url) files.push({ type: typeof type === 'string' ? type : 'file', url });
    }
  }
  return {
    id: raw.id,
    url: httpsUrl(raw.url, ['flomoapp.com', 'v.flomoapp.com']),
    content: raw.content,
    truncated: raw.content_truncated === true,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    files
  };
}

/** The JSON-RPC message with the given id, from a JSON body or a Server-Sent Events stream. */
export function readRpcResponse(text: string, id: number): Record<string, unknown> {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) candidates.push(trimmed);
  else {
    let data: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (!line.trim() && data.length) { candidates.push(data.join('\n')); data = []; }
    }
    if (data.length) candidates.push(data.join('\n'));
  }
  for (const candidate of candidates) {
    try {
      const message = JSON.parse(candidate) as Record<string, unknown>;
      if (message && message.jsonrpc === '2.0' && message.id === id) return message;
    } catch { /* not this event */ }
  }
  throw new FlomoError('flomo returned a response Tangrow could not read.', 'protocol');
}

function toolPayload(result: unknown): Record<string, unknown> {
  const value = (result ?? {}) as Record<string, unknown>;
  const content = Array.isArray(value.content) ? value.content as Array<Record<string, unknown>> : [];
  if (value.isError === true) {
    const text = content.find((part) => typeof part.text === 'string')?.text;
    console.warn('flomo tool error', typeof text === 'string' ? text.slice(0, 300) : '');
    throw new FlomoError('flomo could not read your memos. Try again later.', 'server');
  }
  if (value.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent as Record<string, unknown>;
  for (const part of content) {
    if (typeof part.text !== 'string') continue;
    try { return JSON.parse(part.text) as Record<string, unknown>; } catch { /* plain text part */ }
  }
  throw new FlomoError('flomo returned a response Tangrow could not read.', 'protocol');
}

function memoList(payload: Record<string, unknown>): unknown[] {
  if (Array.isArray(payload.memos)) return payload.memos;
  // Another key may hold the memos, but never a list of ids such as `omitted_ids`.
  const list = Object.values(payload).find((value): value is unknown[] => Array.isArray(value) && value.some((item) => item !== null && typeof item === 'object'));
  return list ?? [];
}

export class FlomoClient {
  private session: string | null = null;
  private nextId = 0;
  private connected = false;

  constructor(private readonly token: string, private readonly post: HttpPost,
    private readonly pause: (ms: number) => Promise<void> = wait) {}

  private async send(message: Record<string, unknown>): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream'
    };
    if (this.session) headers['Mcp-Session-Id'] = this.session;
    if (message.method !== 'initialize') headers['Mcp-Protocol-Version'] = PROTOCOL_VERSION;
    const body = JSON.stringify(message);
    for (let attempt = 0; ; attempt++) {
      const response = await this.post(FLOMO_MCP_ENDPOINT, headers, body);
      if (response.status === 401 || response.status === 403) {
        throw new FlomoError('flomo did not accept the token. Create a new one in flomo (Settings → MCP / API → MCP → Token connection) and save it again. A flomo PRO or MAX membership is required.', 'auth');
      }
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < 3) { await this.pause(1000 * 2 ** attempt); continue; }
      if (response.status === 429) throw new FlomoError('flomo is limiting requests. Tangrow will try again at the next sync.', 'rate');
      if (response.status < 200 || response.status >= 300) throw new FlomoError('flomo could not read your memos. Try again later.', 'server');
      return response;
    }
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = ++this.nextId;
    const response = await this.send({ jsonrpc: '2.0', id, method, params });
    const session = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'mcp-session-id')?.[1];
    if (session) this.session = session;
    const message = readRpcResponse(response.text, id);
    if (message.error) {
      console.warn('flomo MCP error', JSON.stringify(message.error).slice(0, 300));
      throw new FlomoError('flomo could not read your memos. Try again later.', 'server');
    }
    return message.result;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await this.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'tangrow', version: '1' } });
    // The notification has no response body worth reading.
    await this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.connected = true;
  }

  /** Checks the token and that the read tools this sync needs are offered. */
  async check(): Promise<void> {
    await this.connect();
    const result = await this.rpc('tools/list', {}) as { tools?: Array<{ name?: unknown }> } | undefined;
    const names = new Set((result?.tools ?? []).map((tool) => tool.name));
    if (!READ_TOOLS.every((name) => names.has(name))) throw new FlomoError('This flomo connection does not offer the tools Tangrow needs.', 'protocol');
  }

  private async call(name: ReadTool, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.connect();
    return toolPayload(await this.rpc('tools/call', { name, arguments: args }));
  }

  /**
   * Memos created on the given days, inclusive. Day precision only: flomo ignores any time of day. A page is full by
   * its rows, so one unreadable row never makes a crowded range look complete.
   */
  async search(start: string, end: string): Promise<FlomoPage> {
    const payload = await this.call('memo_search', { start_date: start, end_date: end, limit: FLOMO_SEARCH_LIMIT });
    const rows = memoList(payload);
    return { memos: rows.flatMap((memo) => readFlomoMemo(memo) ?? []), full: rows.length >= FLOMO_SEARCH_LIMIT };
  }

  /**
   * Full memos by id. Ids flomo no longer returns are `missing`; ids it left out only for length, even when asked
   * for alone, are `omitted`: they exist, so they are never taken for deleted.
   */
  async batchGet(ids: readonly string[]): Promise<FlomoBatch> {
    const unique = [...new Set(ids)];
    const memos = new Map<string, FlomoMemo>();
    const unreadable = new Set<string>();
    const fetch = async (chunk: string[]): Promise<string[]> => {
      const payload = await this.call('memo_batch_get', { ids: chunk });
      const rows = memoList(payload);
      // Only a reply with a list of rows shows which memos are gone. A row Tangrow cannot read leaves its own memo
      // undecided; one without even an id leaves every memo of the chunk undecided.
      let readable = Object.entries(payload).some(([key, value]) => key !== 'omitted_ids' && Array.isArray(value));
      for (const row of rows) {
        const memo = readFlomoMemo(row);
        if (memo) { if (chunk.includes(memo.id)) memos.set(memo.id, memo); continue; }
        const id = row !== null && typeof row === 'object' ? (row as { id?: unknown }).id : undefined;
        if (typeof id === 'string' && chunk.includes(id)) unreadable.add(id);
        else readable = false;
      }
      if (!readable) for (const id of chunk) if (!memos.has(id)) unreadable.add(id);
      const omitted = Array.isArray(payload.omitted_ids) ? payload.omitted_ids.filter((id): id is string => typeof id === 'string') : [];
      return omitted.filter((id) => chunk.includes(id) && !memos.has(id));
    };
    const cut: string[] = [];
    for (let index = 0; index < unique.length; index += FLOMO_BATCH_LIMIT) cut.push(...await fetch(unique.slice(index, index + FLOMO_BATCH_LIMIT)));
    // Ids left out because the batch hit its length cap are asked for one at a time, so they cannot crowd each other out.
    const omitted: string[] = [];
    for (const id of cut) omitted.push(...await fetch([id]));
    for (const id of unreadable) if (!memos.has(id) && !omitted.includes(id)) omitted.push(id);
    return { memos: [...memos.values()], missing: unique.filter((id) => !memos.has(id) && !omitted.includes(id)), omitted };
  }
}

// ── Dates ────────────────────────────────────────────────────────────

export function isFlomoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addDays(day: string, count: number): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! + count)).toISOString().slice(0, 10);
}

function dayCount(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
}

/** The calendar day of an ISO time in its own offset, which is how flomo's date filter counts days. */
export function flomoDayOf(time: string): string { return time.slice(0, 10); }

export interface FlomoRange { start: string; end: string; memos: FlomoMemo[]; complete: boolean }

/**
 * Every memo created between two days, oldest range first. A query that returns a full page is split in half until
 * each part is under the page size; a single day that still fills the page is returned as incomplete. `each` sees
 * every range as soon as it is known, so a long scan can save its progress before it ends.
 */
export async function collectRange(
  search: (start: string, end: string) => Promise<FlomoPage>, start: string, end: string,
  each: (range: FlomoRange) => Promise<void> = async () => {}
): Promise<FlomoRange[]> {
  if (start > end) return [];
  const { memos, full } = await search(start, end);
  const days = dayCount(start, end);
  if (!full || days <= 1) {
    const range = { start, end, memos, complete: !full };
    await each(range);
    return [range];
  }
  const middle = addDays(start, Math.floor(days / 2) - 1);
  return [...await collectRange(search, start, middle, each), ...await collectRange(search, addDays(middle, 1), end, each)];
}

// ── Note content ─────────────────────────────────────────────────────

const EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'avif', 'mp3', 'm4a', 'aac', 'wav', 'amr', 'ogg', 'mp4', 'mov', 'pdf'];
const CONTENT_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/avif': 'avif',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/amr': 'amr', 'audio/ogg': 'ogg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'application/pdf': 'pdf'
};

/** A known file extension from the address or the response type; images fall back to jpg. */
export function flomoFileExtension(file: FlomoFile, contentType?: string): string | null {
  const fromPath = /\.([A-Za-z0-9]{1,5})$/.exec(new URL(file.url).pathname)?.[1]?.toLowerCase();
  if (fromPath && EXTENSIONS.includes(fromPath)) return fromPath === 'jpeg' ? 'jpg' : fromPath;
  const fromType = contentType ? CONTENT_TYPES[contentType.split(';')[0]!.trim().toLowerCase()] : undefined;
  if (fromType) return fromType;
  return contentType === undefined ? null : file.type === 'image' ? 'jpg' : 'bin';
}

/**
 * The vault file name of one attachment. It carries a digest of the file's address without the signature, so a later
 * sync reuses the same file, while an attachment that was replaced, removed or moved never takes another one's file.
 */
export function flomoFileName(memo: FlomoMemo, index: number, extension: string, file: FlomoFile): string {
  const url = new URL(file.url);
  const key = Array.from(hash(new TextEncoder().encode(`${url.host}${url.pathname}`)), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 8);
  return `flomo-${memo.id}-${index}-${key}.${extension}`;
}

/** flomo Markdown with its highlight tag turned into Obsidian's; underline HTML renders as is. */
export function flomoMarkdown(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(/<mark>([\s\S]*?)<\/mark>/g, '==$1==').trim();
}

export interface FlomoLabels { open: string; missingAttachments: string; truncated: string }

export function flomoNoteBody(memo: FlomoMemo, attachments: readonly string[], labels: FlomoLabels, missingAttachments: boolean): string {
  const parts = [flomoMarkdown(memo.content)];
  if (memo.truncated) parts.push(`> ${labels.truncated}`);
  if (attachments.length) parts.push(attachments.map((path) => `![[${path}]]`).join('\n'));
  if (missingAttachments) parts.push(`> ${labels.missingAttachments}`);
  if (memo.url) parts.push(`[${labels.open}](${memo.url})`);
  return parts.filter(Boolean).join('\n\n');
}

/** Splits a note into its frontmatter block (with delimiters) and everything after it. */
export function splitFrontmatter(content: string): { head: string; tail: string } {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content);
  return match ? { head: match[0], tail: content.slice(match[0].length) } : { head: '', tail: content };
}

/** Replaces the body under the note's level-one heading, keeping the heading Tangrow wrote. */
export function replaceTail(tail: string, body: string): string {
  const heading = /^\s*(# [^\n]*)\n/.exec(tail)?.[1];
  return heading ? `\n${heading}\n\n${body.trim()}\n` : `\n${body.trim()}\n`;
}

export function tailDigest(tail: string): string {
  const normalized = tail.replace(/\r\n?/g, '\n').trim();
  return Array.from(hash(new TextEncoder().encode(normalized)), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// ── Sync state ───────────────────────────────────────────────────────

export interface FlomoReport {
  at: number;
  mode: 'incremental' | 'full';
  created: number;
  updated: number;
  /** Edited in flomo while the note was changed or processed in the vault, so it was only marked. */
  changed: number;
  deleted: number;
  /** Memos left for the next sync, such as failed attachment downloads. */
  pending: number;
  /** Days with more memos than one query returns. */
  overflowDays: string[];
  error?: string;
}

export interface FlomoState {
  /** The last day an incremental sync covered. */
  cursor: string | null;
  /** Digest of the note body last written, per memo id. A synced id without a note was removed by the user. */
  synced: Record<string, string>;
  /**
   * The same, for memos synced under an earlier token that may belong to another flomo account. Such a memo is never
   * judged deleted; it moves back to `synced` once the current token lists it.
   */
  retired: Record<string, string>;
  /** A short fingerprint of the token these records were synced with; data.json reaches every device, the token does not. */
  token: string | null;
  /**
   * Digest of the body a note held before an update that is saved in `synced` but may not have reached the note yet
   * (Obsidian closed in between). A note still holding that body was written by Tangrow, not edited by the user.
   */
  previous: Record<string, string>;
  /** Failed attempts per memo id still to be written. */
  retry: Record<string, number>;
  /** Creation day of each memo waiting on a retry, so the next scan reaches it even outside the look-back. */
  retryDays: Record<string, string>;
  last: FlomoReport | null;
}

export function emptyFlomoState(): FlomoState { return { cursor: null, synced: {}, retired: {}, token: null, previous: {}, retry: {}, retryDays: {}, last: null }; }

/** An 8-digit FNV-1a fingerprint: enough to tell two tokens apart, too short to say anything about either. */
export function flomoFingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (const char of value) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

function count(value: unknown): number { return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0; }

export function readFlomoState(value: unknown): FlomoState {
  const state = emptyFlomoState();
  if (!value || typeof value !== 'object') return state;
  const raw = value as Record<string, unknown>;
  if (isFlomoDay(raw.cursor)) state.cursor = raw.cursor;
  if (raw.synced && typeof raw.synced === 'object') {
    for (const [id, digest] of Object.entries(raw.synced)) if (ID.test(id) && typeof digest === 'string' && /^[\da-f]{32}$/.test(digest)) state.synced[id] = digest;
  }
  if (typeof raw.token === 'string' && /^[\da-f]{8}$/.test(raw.token)) state.token = raw.token;
  if (raw.retired && typeof raw.retired === 'object') {
    for (const [id, digest] of Object.entries(raw.retired)) if (ID.test(id) && state.synced[id] === undefined && typeof digest === 'string' && /^[\da-f]{32}$/.test(digest)) state.retired[id] = digest;
  }
  if (raw.previous && typeof raw.previous === 'object') {
    for (const [id, digest] of Object.entries(raw.previous)) if (ID.test(id) && typeof digest === 'string' && /^[\da-f]{32}$/.test(digest)) state.previous[id] = digest;
  }
  if (raw.retry && typeof raw.retry === 'object') {
    for (const [id, attempts] of Object.entries(raw.retry)) if (ID.test(id) && count(attempts) > 0) state.retry[id] = count(attempts);
  }
  if (raw.retryDays && typeof raw.retryDays === 'object') {
    for (const [id, day] of Object.entries(raw.retryDays)) if (state.retry[id] !== undefined && isFlomoDay(day)) state.retryDays[id] = day;
  }
  const last = raw.last as Record<string, unknown> | null | undefined;
  if (last && typeof last === 'object' && typeof last.at === 'number' && (last.mode === 'incremental' || last.mode === 'full')) {
    state.last = {
      at: last.at, mode: last.mode, created: count(last.created), updated: count(last.updated), changed: count(last.changed),
      deleted: count(last.deleted), pending: count(last.pending),
      overflowDays: Array.isArray(last.overflowDays) ? last.overflowDays.filter(isFlomoDay).slice(0, 50) : []
    };
    if (typeof last.error === 'string') state.last.error = last.error.slice(0, 500);
  }
  return state;
}

// ── Sync ─────────────────────────────────────────────────────────────

export interface FlomoVaultNote { path: string; fields: Record<string, unknown> }

export interface FlomoSyncHost {
  /** Notes carrying `tangrow_flomo_id`, by memo id. */
  notes(): Map<string, FlomoVaultNote[]>;
  read(path: string): Promise<string>;
  /** Writes a new capture for the memo; returns its path and the exact text written after the frontmatter. */
  create(memo: FlomoMemo, body: string): Promise<{ path: string; tail: string }>;
  /**
   * Replaces everything after the frontmatter and records the memo's update time, checked at the moment of writing:
   * returns false and writes nothing when the body no longer equals `expected` or the capture was processed meanwhile.
   */
  rewrite(path: string, expected: string, next: string, updatedAt: string): Promise<boolean>;
  /** Sets `tangrow_` properties without touching the body. */
  mark(path: string, fields: Record<string, string>): Promise<void>;
  /**
   * Whether a write failure must stop the whole pass, such as access ending or the plugin unloading, rather than
   * only hold up that one note.
   */
  fatal?(error: unknown): boolean;
  /** Saves one attachment into the vault and returns its vault path; reuses a file saved earlier. */
  download(memo: FlomoMemo, file: FlomoFile, index: number): Promise<string>;
  save(state: FlomoState): Promise<void>;
}

export interface FlomoSyncOptions {
  mode: 'incremental' | 'full';
  /** Memos created before this day are not synced. */
  startDate: string;
  /** The last day to scan, normally tomorrow so a time zone ahead of flomo's is still covered. */
  endDate: string;
  labels: FlomoLabels;
  now: () => number;
}

interface Reader {
  search(start: string, end: string): Promise<FlomoPage>;
  batchGet(ids: readonly string[]): Promise<FlomoBatch>;
}

function newer(a: string, b: unknown): boolean {
  return !validTime(b) || Date.parse(a) > Date.parse(b);
}

function processed(fields: Record<string, unknown>): boolean {
  return validTime(fields.tangrow_processed_at);
}

/**
 * One sync pass. New memos become captures; a memo edited in flomo replaces the note body only while the note is
 * exactly as Tangrow last wrote it and unprocessed; otherwise the note is only marked. Nothing is ever deleted.
 */
export async function runFlomoSync(reader: Reader, host: FlomoSyncHost, state: FlomoState, options: FlomoSyncOptions): Promise<FlomoReport> {
  const report: FlomoReport = { at: options.now(), mode: options.mode, created: 0, updated: 0, changed: 0, deleted: 0, pending: 0, overflowDays: [] };
  const index = host.notes();
  // A memo retried at the start can show up again in a range; one attempt per pass.
  const handled = new Set<string>();
  // Retried memos flomo could not return by id; the range scan below reaches their creation day.
  const undecided = new Set<string>();
  const settle = (id: string): void => { delete state.retry[id]; delete state.retryDays[id]; };
  const later = (memo: FlomoMemo): void => {
    state.retry[memo.id] = (state.retry[memo.id] ?? 0) + 1;
    state.retryDays[memo.id] = flomoDayOf(memo.createdAt);
  };

  /**
   * A fetch by id that flomo answers with a server or format error leaves those memos undecided instead of stopping
   * every later sync; a rejected token or a rate limit still stops the pass.
   */
  const fetchOrDefer = async (ids: readonly string[]): Promise<FlomoBatch> => {
    try { return await reader.batchGet(ids); }
    catch (error) {
      if (!(error instanceof FlomoError) || error.kind === 'auth' || error.kind === 'rate') throw error;
      console.warn('flomo could not return some memos by id', error);
      for (const id of ids) outage.add(id);
      return { memos: [], missing: [], omitted: [...ids] };
    }
  };
  // Memos flomo failed to return because of an error on its side: waiting for them costs no attempt.
  const outage = new Set<string>();

  /** A memo the user deleted from the vault, a current one, or one already marked at this version is left alone. */
  const needsWriting = (memo: FlomoMemo): boolean => {
    const note = index.get(memo.id)?.[0];
    if (!note) return state.synced[memo.id] === undefined && state.retired[memo.id] === undefined;
    return newer(memo.updatedAt, note.fields.tangrow_flomo_updated) && note.fields.tangrow_flomo_changed !== memo.updatedAt;
  };

  const markChanged = async (note: FlomoVaultNote, memo: FlomoMemo): Promise<void> => {
    await host.mark(note.path, { tangrow_flomo_changed: memo.updatedAt });
    note.fields = { ...note.fields, tangrow_flomo_changed: memo.updatedAt };
    delete state.previous[memo.id];
    settle(memo.id);
    report.changed++;
  };

  /** `incomplete`: flomo cut this memo short in a list and did not return its full text this time. */
  const write = async (memo: FlomoMemo, incomplete: boolean): Promise<void> => {
    if (handled.has(memo.id)) return;
    handled.add(memo.id);
    // A memo that will not be written after all (its note was deleted, is current, or is only marked) stops retrying.
    if (!needsWriting(memo)) { settle(memo.id); return; }
    const note = index.get(memo.id)?.[0];
    const lastTry = (state.retry[memo.id] ?? 0) + 1 >= FLOMO_ATTACHMENT_ATTEMPTS;
    let tail: string | null = null;
    if (note) {
      tail = splitFrontmatter(await host.read(note.path)).tail;
      // Unedited: the body last written, or the one before an update Obsidian closed before writing.
      const digest = tailDigest(tail);
      const unedited = state.synced[memo.id] === digest || state.previous[memo.id] === digest;
      // A body flomo could only return in part never replaces a complete note.
      if (!unedited || processed(note.fields) || (memo.truncated && (!incomplete || (lastTry && !outage.has(memo.id))))) {
        await markChanged(note, memo);
        return;
      }
    }
    // Writing a shortened body would keep it shortened, since later syncs see the memo as up to date.
    if (incomplete && outage.has(memo.id)) {
      state.retry[memo.id] = Math.max(state.retry[memo.id] ?? 0, 1);
      state.retryDays[memo.id] = flomoDayOf(memo.createdAt);
      return;
    }
    if (incomplete && !lastTry) { later(memo); return; }
    const attachments: string[] = [];
    let failed = false;
    for (const [position, file] of memo.files.entries()) {
      try { attachments.push(await host.download(memo, file, position + 1)); }
      catch (error) { console.warn('flomo attachment download failed', error); failed = true; }
    }
    if (failed && !lastTry) { later(memo); return; }
    // The retry entry is cleared only once the note is written: a failed write leaves it for the next sync.
    const body = flomoNoteBody(memo, attachments, options.labels, failed);
    if (note && tail !== null) {
      const next = replaceTail(tail, body);
      // Saved before writing: the body and the properties are two writes, and if only the body arrives, the next sync
      // sees the body it expects and finishes the update instead of taking the note for one the user edited.
      // The note holds the body read above, so that is the digest to fall back to; it is also kept as `previous` in
      // case Obsidian closes after the save below but before the note is written.
      const before = tailDigest(tail);
      const restore = () => { state.synced[memo.id] = before; delete state.previous[memo.id]; };
      state.synced[memo.id] = tailDigest(next);
      state.previous[memo.id] = before;
      let written: boolean;
      try {
        await host.save(state);
        written = await host.rewrite(note.path, tail, next, memo.updatedAt);
      } catch (error) {
        // Unless the new body did reach the note, the note still holds the body last written. The read may throw
        // before returning a promise (a note moved meanwhile), which counts as not reached.
        const now = await (async () => splitFrontmatter(await host.read(note.path)).tail)().catch(() => null);
        if (now !== next) restore();
        throw error;
      }
      if (!written) {
        // Edited or processed while this sync was running: marked like any other edited note.
        restore();
        await markChanged(note, memo);
        return;
      }
      settle(memo.id);
      delete state.previous[memo.id];
      note.fields = { ...note.fields, tangrow_flomo_updated: memo.updatedAt };
      delete note.fields.tangrow_flomo_changed;
      report.updated++;
    } else {
      // The baseline is what was written, not a later read that may already include someone's edit.
      const { path, tail: written } = await host.create(memo, body);
      settle(memo.id);
      index.set(memo.id, [{ path, fields: { tangrow_flomo_id: memo.id, tangrow_flomo_updated: memo.updatedAt } }]);
      state.synced[memo.id] = tailDigest(written);
      report.created++;
    }
  };

  const writeAll = async (memos: readonly FlomoMemo[]): Promise<void> => {
    // Listed by the current token: the memo belongs to this account after all.
    for (const memo of memos) {
      const digest = state.retired[memo.id];
      if (digest !== undefined) { state.synced[memo.id] = digest; delete state.retired[memo.id]; }
    }
    for (const memo of memos) if (!handled.has(memo.id) && !needsWriting(memo)) settle(memo.id);
    // Only memos that will be written need their full text; search results cut long bodies short.
    const pending = memos.filter((memo) => !handled.has(memo.id) && needsWriting(memo));
    const short = pending.filter((memo) => memo.truncated).map((memo) => memo.id);
    const fetched = short.length ? await fetchOrDefer(short) : null;
    const full = new Map((fetched?.memos ?? []).map((memo) => [memo.id, memo]));
    for (const memo of [...pending].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
      // Listed but not returned by id (gone meanwhile, or omitted): waits like any memo without its full text.
      const whole = full.get(memo.id);
      try { await write(whole ?? memo, memo.truncated && !whole); }
      catch (error) {
        // A note moved or edited during the sync holds up only itself; a failure to create a note stops the pass.
        if (!index.has(memo.id) || error instanceof FlomoError || host.fatal?.(error)) throw error;
        console.warn('flomo sync left a note for later', error);
        // The edit was not applied: it keeps waiting however often this failed, since the cursor may already be past
        // its day and the retry list is then the only way back to it.
        later(memo);
      }
    }
  };

  try {
    const retry = Object.keys(state.retry);
    if (retry.length) {
      const { memos, missing, omitted = [] } = await fetchOrDefer(retry);
      for (const id of missing) settle(id);
      // Written from the list when its day is scanned; the full text is asked for again there.
      for (const id of omitted) undecided.add(id);
      await writeAll(memos);
      await host.save(state);
    }

    const recent = addDays(options.endDate, -(FLOMO_RECENT_DAYS + 1));
    let begin = options.startDate;
    if (options.mode === 'incremental') {
      // The first sync covers everything from the start day; later ones resume at the cursor or look back a week.
      const from = state.cursor === null ? begin : state.cursor < recent ? state.cursor : recent;
      if (from > begin) begin = from;
    }
    const seen = new Set<string>();
    const search = (start: string, end: string) => reader.search(start, end);
    // Retried memos flomo would not return by id are written from the list of their own day, outside the main scan.
    const days = new Set([...undecided].flatMap((id) => { const day = state.retryDays[id]; return day && day >= options.startDate && day < begin ? [day] : []; }));
    for (const day of [...days].sort()) {
      await collectRange(search, day, day, async (range) => {
        if (!range.complete) report.overflowDays.push(range.start);
        await writeAll(range.memos);
        await host.save(state);
      });
    }
    // Each range is written and saved as soon as it is found, so a failed backfill resumes after it.
    const ranges = await collectRange(search, begin, options.endDate, async (range) => {
      if (!range.complete) report.overflowDays.push(range.start);
      for (const memo of range.memos) seen.add(memo.id);
      await writeAll(range.memos);
      if (options.mode === 'incremental' && range.complete && (!state.cursor || range.end > state.cursor)) state.cursor = range.end;
      await host.save(state);
    });

    if (options.mode === 'full') {
      // A note missing from a complete range may only have moved a day under a different time zone: ask by id.
      // Days of a full page are never judged, even next to a complete range.
      const overflow = (day: string) => ranges.some((range) => !range.complete && day >= range.start && day <= range.end);
      const covered = (day: string) => !overflow(day) && ranges.some((range) => range.complete && day >= addDays(range.start, -1) && day <= addDays(range.end, 1));
      const candidates: FlomoVaultNote[] = [];
      for (const [id, notes] of index) {
        const note = notes[0]!;
        // Never a memo synced under an earlier token: it may belong to another account.
        if (seen.has(id) || state.retired[id] !== undefined || validTime(note.fields.tangrow_flomo_deleted)) continue;
        const created = note.fields.created;
        if (typeof created === 'string' && isFlomoDay(created.slice(0, 10)) && covered(created.slice(0, 10))) candidates.push(note);
      }
      if (candidates.length) {
        const ids = candidates.map((note) => String(note.fields.tangrow_flomo_id));
        const { missing } = await reader.batchGet(ids);
        const stamp = new Date(options.now()).toISOString();
        for (const note of candidates) {
          if (!missing.includes(String(note.fields.tangrow_flomo_id))) continue;
          await host.mark(note.path, { tangrow_flomo_deleted: stamp });
          report.deleted++;
        }
      }
      if (ranges.every((range) => range.complete)) state.cursor = options.endDate;
    }
    // Neither fetched by id nor seen in a list: one more attempt, so nothing waits forever.
    for (const id of undecided) {
      if (handled.has(id) || outage.has(id) || state.retry[id] === undefined) continue;
      if (++state.retry[id]! >= FLOMO_ATTACHMENT_ATTEMPTS) settle(id);
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.pending = Object.keys(state.retry).length;
    state.last = report;
    // The sync failure is what the user needs to see, even if recording it fails too.
    try { await host.save(state); } catch (saveError) { console.warn('flomo sync state could not be saved', saveError); }
    throw error;
  }
  report.pending = Object.keys(state.retry).length;
  state.last = report;
  await host.save(state);
  return report;
}
