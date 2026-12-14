import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  FLOMO_ATTACHMENT_ATTEMPTS, FLOMO_SEARCH_LIMIT, FlomoClient, FlomoError, addDays, collectRange, emptyFlomoState,
  flomoFileName, flomoMarkdown, flomoNoteBody, readFlomoMemo, readFlomoState, readRpcResponse, runFlomoSync, splitFrontmatter,
  type FlomoMemo, type FlomoState, type FlomoSyncHost, type FlomoVaultNote, type HttpResponse
} from '../src/flomo';

const labels = { open: 'Open in flomo', missingAttachments: 'Attachments missing', truncated: 'Truncated' };

function memo(id: string, created: string, extra: Partial<FlomoMemo> = {}): FlomoMemo {
  return { id, url: `https://v.flomoapp.com/mine/?memo_id=${id}`, content: `memo ${id} #tag`, truncated: false, createdAt: `${created}T10:00:00+08:00`, updatedAt: `${created}T10:00:00+08:00`, files: [], ...extra };
}

/** flomo as seen through the two read tools; search filters by creation day. */
function fakeFlomo(all: FlomoMemo[]) {
  const calls: Array<{ tool: string; args: unknown }> = [];
  /** Ids flomo leaves out of every fetch by id, as if too long or unreadable. */
  const unreadable = new Set<string>();
  return {
    calls,
    memos: all,
    unreadable,
    async search(start: string, end: string) {
      calls.push({ tool: 'search', args: [start, end] });
      const memos = all.filter((entry) => entry.createdAt.slice(0, 10) >= start && entry.createdAt.slice(0, 10) <= end)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, FLOMO_SEARCH_LIMIT)
        .map((entry) => entry.content.length > 20 ? { ...entry, content: entry.content.slice(0, 20), truncated: true } : entry);
      return { memos, full: memos.length >= FLOMO_SEARCH_LIMIT };
    },
    async batchGet(ids: readonly string[]) {
      calls.push({ tool: 'batch', args: ids });
      const memos = all.filter((entry) => ids.includes(entry.id) && !unreadable.has(entry.id));
      return {
        memos,
        missing: ids.filter((id) => !memos.some((entry) => entry.id === id) && !unreadable.has(id)),
        omitted: ids.filter((id) => unreadable.has(id))
      };
    }
  };
}

function fakeVault() {
  const files = new Map<string, string>();
  const fields = new Map<string, Record<string, unknown>>();
  const saved: FlomoState[] = [];
  let failDownloads = false;
  const host: FlomoSyncHost & { files: typeof files; fields: typeof fields; saved: typeof saved; failDownloads(value: boolean): void } = {
    files, fields, saved,
    failDownloads(value) { failDownloads = value; },
    notes() {
      const map = new Map<string, FlomoVaultNote[]>();
      for (const [path, entry] of fields) {
        const id = entry.tangrow_flomo_id;
        if (typeof id === 'string' && files.has(path)) map.set(id, [...map.get(id) ?? [], { path, fields: { ...entry } }]);
      }
      return map;
    },
    async read(path) { return files.get(path)!; },
    async create(entry, body) {
      const path = `00-Inbox/Capture ${entry.id}.md`;
      fields.set(path, { tangrow_kind: 'capture', created: entry.createdAt, tangrow_flomo_id: entry.id, tangrow_flomo_updated: entry.updatedAt });
      files.set(path, `---\ntangrow_kind: capture\n---\n\n# Capture ${entry.id}\n\n${body}\n`);
      return { path, tail: `\n# Capture ${entry.id}\n\n${body}\n` };
    },
    async rewrite(path, expected, next, updatedAt) {
      const { head, tail } = splitFrontmatter(files.get(path)!);
      if (tail !== expected || typeof fields.get(path)?.tangrow_processed_at === 'string') return false;
      files.set(path, head + next);
      const entry: Record<string, unknown> = { ...fields.get(path)!, tangrow_flomo_updated: updatedAt };
      delete entry.tangrow_flomo_changed;
      fields.set(path, entry);
      return true;
    },
    async mark(path, patch) { fields.set(path, { ...fields.get(path)!, ...patch }); },
    async download(entry, _file, index) {
      if (failDownloads) throw new Error('offline');
      return `attachments/flomo-${entry.id}-${index}.jpg`;
    },
    async save(state) { saved.push(structuredClone(state)); }
  };
  return host;
}

const options = (mode: 'incremental' | 'full' = 'incremental', endDate = '2026-12-12') =>
  ({ mode, startDate: '2026-01-01', endDate, labels, now: () => Date.parse('2026-12-11T12:00:00Z') });

test('memo parsing keeps only well-formed memos and flomo links', () => {
  const parsed = readFlomoMemo({ id: 'Ab_1', url: 'https://v.flomoapp.com/mine/?memo_id=Ab_1', content: 'x', content_truncated: true, created_at: '2026-06-29T14:28:53+08:00', updated_at: '2026-06-29T14:28:53+08:00', files: [{ type: 'image', url: 'https://static.flomoapp.com/a.jpg?sig=1' }, { type: 'image', url: 'http://insecure' }] });
  assert.equal(parsed?.truncated, true);
  assert.deepEqual(parsed?.files, [{ type: 'image', url: 'https://static.flomoapp.com/a.jpg?sig=1' }]);
  assert.equal(readFlomoMemo({ id: 'x', url: 'https://evil.example/', content: 'x', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' })?.url, null);
  assert.equal(readFlomoMemo({ id: '../x', content: 'x', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' }), null);
  assert.equal(readFlomoMemo({ id: 'x', content: 'x', created_at: 'soon', updated_at: '2026-06-29T00:00:00Z' }), null);
});

test('JSON-RPC responses are read from JSON bodies and event streams', () => {
  assert.deepEqual(readRpcResponse('{"jsonrpc":"2.0","id":3,"result":{"ok":true}}', 3).result, { ok: true });
  const stream = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"n":2}}\n\n';
  assert.deepEqual(readRpcResponse(stream, 2).result, { n: 2 });
  assert.throws(() => readRpcResponse('<html>', 1), FlomoError);
});

test('note bodies convert highlights and keep tags, attachments and the flomo link', () => {
  assert.equal(flomoMarkdown('a <mark>b</mark>\r\n<u>c</u> #读书/心理学'), 'a ==b==\n<u>c</u> #读书/心理学');
  const body = flomoNoteBody(memo('m1', '2026-06-29', { truncated: true }), ['att/flomo-m1-1.jpg'], labels, true);
  assert.equal(body, 'memo m1 #tag\n\n> Truncated\n\n![[att/flomo-m1-1.jpg]]\n\n> Attachments missing\n\n[Open in flomo](https://v.flomoapp.com/mine/?memo_id=m1)');
});

test('date ranges split in half until each part is under one page', async () => {
  const all = Array.from({ length: 120 }, (_, index) => memo(`m${index}`, addDays('2026-03-01', index % 30)));
  const flomo = fakeFlomo(all);
  const ranges = await collectRange(flomo.search, '2026-03-01', '2026-03-30');
  assert.ok(ranges.every((range) => range.complete));
  assert.equal(new Set(ranges.flatMap((range) => range.memos.map((entry) => entry.id))).size, 120);
  assert.ok(flomo.calls.length < 30, 'splits by halves, not day by day');
  const crowded = fakeFlomo(Array.from({ length: 60 }, (_, index) => memo(`d${index}`, '2026-04-01')));
  const [single] = await collectRange(crowded.search, '2026-04-01', '2026-04-01');
  assert.equal(single?.complete, false);
});

test('the first sync writes every memo since the start day, fetching truncated text in full', async () => {
  const long = memo('long', '2026-02-01', { content: 'a long memo that flomo search would cut short' });
  const flomo = fakeFlomo([memo('a', '2026-01-15'), long, memo('old', '2025-12-31')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.created, 2);
  assert.ok(!vault.notes().has('old'), 'memos before the start day are not synced');
  assert.match(vault.files.get('00-Inbox/Capture long.md')!, /a long memo that flomo search would cut short/);
  assert.deepEqual(flomo.calls.find((call) => call.tool === 'batch')?.args, ['long']);
  assert.equal(state.cursor, '2026-12-12');
  assert.equal(state.last?.created, 2);
});

test('repeating a sync writes nothing twice, and a note the user deleted is not recreated', async () => {
  const flomo = fakeFlomo([memo('a', '2026-12-10'), memo('b', '2026-12-11')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const again = await runFlomoSync(flomo, vault, state, options());
  assert.equal(again.created, 0);
  vault.files.delete('00-Inbox/Capture a.md');
  const after = await runFlomoSync(flomo, vault, state, options());
  assert.equal(after.created, 0);
  assert.ok(!vault.files.has('00-Inbox/Capture a.md'));
});

test('a note found by its flomo id is reused when plugin data was lost', async () => {
  const flomo = fakeFlomo([memo('a', '2026-12-10')]);
  const vault = fakeVault();
  await runFlomoSync(flomo, vault, emptyFlomoState(), options());
  const report = await runFlomoSync(flomo, vault, emptyFlomoState(), options());
  assert.equal(report.created, 0);
  assert.equal(vault.files.size, 1);
});

test('an edit in flomo replaces an untouched note and only marks an edited or processed one', async () => {
  const a = memo('a', '2026-12-09');
  const b = memo('b', '2026-12-09');
  const c = memo('c', '2026-12-09');
  const flomo = fakeFlomo([a, b, c]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const pathB = '00-Inbox/Capture b.md';
  vault.files.set(pathB, `${vault.files.get(pathB)!}\nmy own thought\n`);
  vault.fields.set('00-Inbox/Capture c.md', { ...vault.fields.get('00-Inbox/Capture c.md')!, tangrow_processed_at: '2026-12-10T08:00:00Z' });
  for (const entry of [a, b, c]) { entry.content = `edited ${entry.id}`; entry.updatedAt = '2026-12-10T09:00:00+08:00'; }
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.updated, 1);
  assert.equal(report.changed, 2);
  assert.match(vault.files.get('00-Inbox/Capture a.md')!, /^---\ntangrow_kind: capture\n---\n\n# Capture a\n\nedited a\n/);
  assert.match(vault.files.get(pathB)!, /my own thought/);
  assert.doesNotMatch(vault.files.get(pathB)!, /edited b/);
  assert.equal(vault.fields.get(pathB)?.tangrow_flomo_changed, '2026-12-10T09:00:00+08:00');
  assert.equal(vault.fields.get('00-Inbox/Capture c.md')?.tangrow_flomo_changed, '2026-12-10T09:00:00+08:00');
  const quiet = await runFlomoSync(flomo, vault, state, options());
  // Already marked at this version: neither rewritten nor counted again.
  assert.equal(quiet.updated + quiet.changed, 0);
  assert.match(vault.files.get(pathB)!, /my own thought/);
  assert.match(vault.files.get('00-Inbox/Capture a.md')!, /edited a/);
});

test('an edit flomo returns only in part marks the note instead of shortening it', async () => {
  const entry = memo('big', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const partial = { ...entry, content: 'cut', truncated: true, updatedAt: '2026-12-10T09:00:00+08:00' };
  flomo.memos.splice(0, 1, partial);
  const report = await runFlomoSync({ search: flomo.search, batchGet: async (ids) => ({ memos: ids.includes('big') ? [partial] : [], missing: [] }) }, vault, state, options());
  assert.equal(report.updated, 0);
  assert.equal(report.changed, 1);
  assert.match(vault.files.get('00-Inbox/Capture big.md')!, /memo big #tag/);
});

test('incremental syncs look back a week, so older edits wait for a full check', async () => {
  const old = memo('old', '2026-11-01');
  const flomo = fakeFlomo([old]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  old.content = 'edited later';
  old.updatedAt = '2026-12-10T09:00:00+08:00';
  const quick = await runFlomoSync(flomo, vault, state, options());
  assert.equal(quick.updated, 0);
  assert.ok(String(flomo.calls.filter((call) => call.tool === 'search').at(-1)!.args).startsWith('2026-12-04'));
  const full = await runFlomoSync(flomo, vault, state, options('full'));
  assert.equal(full.updated, 1);
});

test('a full check marks notes deleted in flomo and never deletes files', async () => {
  const flomo = fakeFlomo([memo('keep', '2026-10-01'), memo('gone', '2026-10-02')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  flomo.memos.splice(1, 1);
  const quick = await runFlomoSync(flomo, vault, state, options());
  assert.equal(quick.deleted, 0, 'incremental syncs do not judge deletions');
  const full = await runFlomoSync(flomo, vault, state, options('full'));
  assert.equal(full.deleted, 1);
  assert.equal(vault.files.size, 2);
  assert.equal(vault.fields.get('00-Inbox/Capture gone.md')?.tangrow_flomo_deleted, '2026-12-11T12:00:00.000Z');
  const again = await runFlomoSync(flomo, vault, state, options('full'));
  assert.equal(again.deleted, 0);
});

test('failed attachments are retried, then written without them', async () => {
  const flomo = fakeFlomo([memo('pic', '2026-12-10', { files: [{ type: 'image', url: 'https://static.flomoapp.com/x.jpg' }] })]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  vault.failDownloads(true);
  for (let attempt = 1; attempt < FLOMO_ATTACHMENT_ATTEMPTS; attempt++) {
    const report = await runFlomoSync(flomo, vault, state, options());
    assert.equal(report.created, 0);
    assert.equal(report.pending, 1);
  }
  const last = await runFlomoSync(flomo, vault, state, options());
  assert.equal(last.created, 1);
  assert.match(vault.files.get('00-Inbox/Capture pic.md')!, /> Attachments missing/);
  assert.deepEqual(state.retry, {});

  const ok = fakeVault();
  await runFlomoSync(flomo, ok, emptyFlomoState(), options());
  assert.match(ok.files.get('00-Inbox/Capture pic.md')!, /!\[\[attachments\/flomo-pic-1\.jpg\]\]/);
});

test('a crowded day is reported instead of silently dropping memos', async () => {
  const flomo = fakeFlomo(Array.from({ length: 55 }, (_, index) => memo(`x${index}`, '2026-12-10')));
  const report = await runFlomoSync(flomo, fakeVault(), emptyFlomoState(), options());
  assert.deepEqual(report.overflowDays, ['2026-12-10']);
  assert.equal(report.created, FLOMO_SEARCH_LIMIT);
});

test('saved state is validated on load', () => {
  const state = readFlomoState({ cursor: '2026-02-30', synced: { ok: 'a'.repeat(32), bad: 'x', '../x': 'b'.repeat(32) }, retry: { ok: 2, no: -1 }, last: { at: 1, mode: 'full', created: 2, overflowDays: ['2026-01-01', 'soon'] } });
  assert.equal(state.cursor, null);
  assert.deepEqual(Object.keys(state.synced), ['ok']);
  assert.deepEqual(state.retry, { ok: 2 });
  assert.deepEqual(state.last?.overflowDays, ['2026-01-01']);
});

function rpcHost(handler: (message: { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }) => unknown, status = 200) {
  const requests: Array<{ headers: Record<string, string>; message: { id?: number; method: string; params?: { name?: string } } }> = [];
  const post = async (_url: string, headers: Record<string, string>, body: string): Promise<HttpResponse> => {
    const message = JSON.parse(body) as { id?: number; method: string };
    requests.push({ headers, message });
    if (message.id === undefined) return { status: 202, headers: {}, text: '' };
    const result = handler(message);
    return { status, headers: { 'Mcp-Session-Id': 'S1' }, text: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n` };
  };
  return { post, requests };
}

test('the client sends the bearer token, keeps the session and calls only read tools', async () => {
  const { post, requests } = rpcHost((message) => {
    if (message.method === 'initialize') return { protocolVersion: '2025-03-26' };
    if (message.method === 'tools/list') return { tools: [{ name: 'memo_search' }, { name: 'memo_batch_get' }, { name: 'memo_update' }] };
    if (message.params?.name === 'memo_search') return { structuredContent: { memos: [{ id: 'a', url: '', content: 'x', created_at: '2026-06-29T00:00:00+08:00', updated_at: '2026-06-29T00:00:00+08:00' }] } };
    if (message.params?.name === 'memo_batch_get') {
      const ids = message.params.arguments?.ids as string[];
      // The first batch leaves one id out for length; it is fetched again on its own.
      if (ids.length > 1) return { structuredContent: { memos: [{ id: ids[0], content: 'x', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' }], truncated: true, omitted_ids: ids.slice(1) } };
      const found = ids[0] === 'gone' ? [] : [{ id: ids[0], content: 'y', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' }];
      return { structuredContent: { memos: found, truncated: false, omitted_ids: [] } };
    }
    throw new Error('unexpected');
  });
  const client = new FlomoClient('tok', post, async () => {});
  await client.check();
  assert.equal((await client.search('2026-06-29', '2026-06-29')).memos.length, 1);
  const batch = await client.batchGet(['a', 'b', 'gone']);
  assert.deepEqual(batch.memos.map((entry) => entry.id).sort(), ['a', 'b']);
  assert.deepEqual(batch.missing, ['gone']);
  assert.ok(requests.every((request) => request.headers.Authorization === 'Bearer tok'));
  assert.equal(requests.at(-1)?.headers['Mcp-Session-Id'], 'S1');
  const tools = requests.filter((request) => request.message.method === 'tools/call').map((request) => request.message.params?.name);
  assert.ok(tools.every((name) => name === 'memo_search' || name === 'memo_batch_get'));
});

test('a rejected token and rate limits become readable errors', async () => {
  const denied = new FlomoClient('bad', rpcHost(() => ({}), 401).post, async () => {});
  await assert.rejects(denied.check(), (error: unknown) => error instanceof FlomoError && error.kind === 'auth');
  const waits: number[] = [];
  const limited = new FlomoClient('tok', rpcHost(() => ({}), 429).post, async (ms) => { waits.push(ms); });
  await assert.rejects(limited.check(), (error: unknown) => error instanceof FlomoError && error.kind === 'rate');
  assert.deepEqual(waits, [1000, 2000, 4000]);
});

test('no write tool name appears in the sync module', () => {
  const source = readFileSync(new URL('../src/flomo.ts', import.meta.url), 'utf8');
  for (const tool of ['memo_create', 'memo_update', 'tag_rename']) assert.ok(!source.includes(tool), tool);
});

test('every flomo error message has a Chinese translation', async () => {
  const { translate } = await import('../src/i18n');
  const source = readFileSync(new URL('../src/flomo.ts', import.meta.url), 'utf8');
  const messages = [...source.matchAll(/new FlomoError\('([^']+)'/g)].map((match) => match[1]!);
  assert.ok(messages.length >= 4);
  for (const message of messages) assert.match(translate('zh-CN', message), /\p{Script=Han}/u, message);
});

test('a batch whose memos sit under another key is not read from its list of omitted ids', async () => {
  const { post } = rpcHost((message) => {
    if (message.method === 'initialize') return { protocolVersion: '2025-03-26' };
    if (message.params?.name === 'memo_batch_get') {
      const ids = message.params.arguments?.ids as string[];
      return { structuredContent: { omitted_ids: ids.length > 1 ? ids.slice(1) : [], results: [{ id: ids[0], content: 'x', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' }] } };
    }
    throw new Error('unexpected');
  });
  const batch = await new FlomoClient('tok', post, async () => {}).batchGet(['a', 'b']);
  assert.deepEqual(batch.memos.map((entry) => entry.id).sort(), ['a', 'b']);
  assert.deepEqual(batch.missing, []);
});

test('ids cut from a batch for length are fetched one at a time, and an id cut even alone is not taken for deleted', async () => {
  const asked: string[][] = [];
  const { post } = rpcHost((message) => {
    if (message.method === 'initialize') return { protocolVersion: '2025-03-26' };
    const ids = message.params?.arguments?.ids as string[];
    asked.push(ids);
    // Each long memo fills most of a response: only the first id of any batch fits, and 'huge' never fits.
    const fits = ids[0] === 'huge' ? [] : [ids[0]!];
    return { structuredContent: { memos: fits.map((id) => ({ id, content: 'x', created_at: '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' })), omitted_ids: ids.filter((id) => !fits.includes(id) && id !== 'gone') } };
  });
  const batch = await new FlomoClient('tok', post, async () => {}).batchGet(['a', 'b', 'c', 'd', 'huge', 'gone']);
  assert.deepEqual(batch.memos.map((entry) => entry.id).sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(batch.missing, ['gone']);
  assert.deepEqual(batch.omitted, ['huge']);
  assert.deepEqual(asked, [['a', 'b', 'c', 'd', 'huge', 'gone'], ['b'], ['c'], ['d'], ['huge']]);
});

test('a full check does not mark a memo deleted when flomo only left it out for length', async () => {
  const flomo = fakeFlomo([memo('long', '2026-10-01')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const reader = { search: async () => ({ memos: [], full: false }), batchGet: async () => ({ memos: [], missing: [], omitted: ['long'] }) };
  const full = await runFlomoSync(reader, vault, state, options('full'));
  assert.equal(full.deleted, 0);
  assert.equal(vault.fields.get('00-Inbox/Capture long.md')?.tangrow_flomo_deleted, undefined);
});

test('attachment file names follow the file, not only its position, and ignore the signature', () => {
  const entry = memo('m', '2026-12-10');
  const a = flomoFileName(entry, 1, 'jpg', { type: 'image', url: 'https://static.flomoapp.com/file/A.jpg?sig=1' });
  assert.equal(a, flomoFileName(entry, 1, 'jpg', { type: 'image', url: 'https://static.flomoapp.com/file/A.jpg?sig=2' }));
  assert.notEqual(a, flomoFileName(entry, 1, 'jpg', { type: 'image', url: 'https://static.flomoapp.com/file/B.jpg?sig=1' }));
  assert.match(a, /^flomo-m-1-[\da-f]{8}\.jpg$/);
});

test('a note processed while the sync was running is marked, not rewritten', async () => {
  const a = memo('a', '2026-12-09');
  const flomo = fakeFlomo([a]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const path = '00-Inbox/Capture a.md';
  a.content = 'edited a';
  a.updatedAt = '2026-12-10T09:00:00+08:00';
  // The note looked untouched when the sync read it; it is processed just before the write.
  const read = vault.read.bind(vault);
  vault.read = async (target) => {
    const content = await read(target);
    vault.fields.set(path, { ...vault.fields.get(path)!, tangrow_processed_at: '2026-12-10T10:00:00Z' });
    return content;
  };
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.updated, 0);
  assert.equal(report.changed, 1);
  assert.doesNotMatch(vault.files.get(path)!, /edited a/);
  assert.equal(vault.fields.get(path)?.tangrow_flomo_changed, '2026-12-10T09:00:00+08:00');
});

test('an edit made right after a capture is created is not taken for what the sync wrote', async () => {
  const a = memo('a', '2026-12-09');
  const flomo = fakeFlomo([a]);
  const vault = fakeVault();
  const create = vault.create.bind(vault);
  // Another plugin edits the new note before the sync could read it back.
  vault.create = async (entry, body) => {
    const created = await create(entry, body);
    vault.files.set(created.path, `${vault.files.get(created.path)!}\nadded at once\n`);
    return created;
  };
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  a.content = 'edited a';
  a.updatedAt = '2026-12-10T09:00:00+08:00';
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.updated, 0);
  assert.equal(report.changed, 1);
  assert.match(vault.files.get('00-Inbox/Capture a.md')!, /added at once/);
});

test('a retry stops once the note will only be marked, so it is not reported as waiting forever', async () => {
  const pic = memo('pic', '2026-12-09', { files: [{ type: 'image', url: 'https://static.flomoapp.com/x.jpg' }] });
  const flomo = fakeFlomo([pic]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const path = '00-Inbox/Capture pic.md';
  pic.content = 'edited';
  pic.updatedAt = '2026-12-10T09:00:00+08:00';
  vault.failDownloads(true);
  const failed = await runFlomoSync(flomo, vault, state, options());
  assert.equal(failed.pending, 1);
  vault.files.set(path, `${vault.files.get(path)!}\nmy own thought\n`);
  const marked = await runFlomoSync(flomo, vault, state, options());
  assert.equal(marked.changed, 1);
  assert.equal(marked.pending, 0);
  assert.deepEqual(state.retry, {});
});

test('a memo waiting on attachments keeps its retry when writing the note fails', async () => {
  const pic = memo('pic', '2026-01-05', { files: [{ type: 'image', url: 'https://static.flomoapp.com/x.jpg' }] });
  const flomo = fakeFlomo([pic]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  vault.failDownloads(true);
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(state.retry.pic, 1);
  // The memo is now older than the lookback window; only its retry entry brings it back.
  vault.failDownloads(false);
  const create = vault.create.bind(vault);
  vault.create = async () => { throw new Error('disk full'); };
  await assert.rejects(runFlomoSync(flomo, vault, state, options()), /disk full/);
  assert.equal(state.retry.pic, 1, 'still waiting');
  vault.create = create;
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.created, 1);
  assert.deepEqual(state.retry, {});
});

// ── Hardening ──

test('a long new memo waits for its full text instead of being saved cut short', async () => {
  const flomo = fakeFlomo([memo('long', '2026-12-09', { content: 'x'.repeat(60) })]);
  flomo.unreadable.add('long');
  const vault = fakeVault();
  const state = emptyFlomoState();
  const first = await runFlomoSync(flomo, vault, state, options());
  assert.equal(first.created, 0);
  assert.equal(first.pending, 1);
  flomo.unreadable.delete('long');
  const second = await runFlomoSync(flomo, vault, state, options());
  assert.equal(second.created, 1);
  assert.match(vault.files.get('00-Inbox/Capture long.md')!, /x{60}/);
  assert.deepEqual(state.retry, {});
});

test('a long memo outside the look-back is still written, marked as cut short, once its attempts run out', async () => {
  const flomo = fakeFlomo([memo('march', '2026-03-10', { content: 'x'.repeat(60) })]);
  flomo.unreadable.add('march');
  const vault = fakeVault();
  const state = emptyFlomoState();
  for (let run = 0; run < FLOMO_ATTACHMENT_ATTEMPTS; run++) await runFlomoSync(flomo, vault, state, options());
  assert.match(vault.files.get('00-Inbox/Capture march.md')!, /> Truncated/);
  assert.deepEqual(state.retry, {});
  assert.deepEqual(state.retryDays, {});
});

test('an existing note never takes a body flomo could only return in part', async () => {
  const entry = memo('n', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  entry.content = 'y'.repeat(60);
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  flomo.unreadable.add('n');
  for (let run = 0; run < FLOMO_ATTACHMENT_ATTEMPTS; run++) await runFlomoSync(flomo, vault, state, options());
  assert.match(vault.files.get('00-Inbox/Capture n.md')!, /memo n #tag/);
  assert.equal(vault.fields.get('00-Inbox/Capture n.md')?.tangrow_flomo_changed, '2026-12-10T09:00:00+08:00');
  assert.deepEqual(state.retry, {});
});

test('a batch reply Tangrow cannot read never counts as a deletion', async () => {
  const replies: unknown[] = [{}, { memos: [{ id: 'a', content: 'x' }] }];
  const { post } = rpcHost((message) => {
    if (message.method === 'initialize') return { protocolVersion: '2025-03-26' };
    return { structuredContent: replies.shift() };
  });
  const client = new FlomoClient('tok', post, async () => {});
  // No list at all: nothing is decided.
  const empty = await client.batchGet(['a', 'b']);
  assert.deepEqual(empty.missing, []);
  assert.deepEqual(empty.omitted, ['a', 'b']);
  // An unreadable row leaves only its own memo undecided; the rest of the reply still counts.
  const partial = await client.batchGet(['a', 'b']);
  assert.deepEqual(partial.missing, ['b']);
  assert.deepEqual(partial.omitted, ['a']);
});

test('a whole search page counts as full even when some rows cannot be read', async () => {
  const row = (n: number) => ({ id: `m${n}`, content: 'x', created_at: n === 0 ? 'soon' : '2026-06-29T00:00:00Z', updated_at: '2026-06-29T00:00:00Z' });
  const { post } = rpcHost((message) => {
    if (message.method === 'initialize') return { protocolVersion: '2025-03-26' };
    return { structuredContent: { memos: Array.from({ length: FLOMO_SEARCH_LIMIT }, (_, n) => row(n)) } };
  });
  const page = await new FlomoClient('tok', post, async () => {}).search('2026-06-29', '2026-06-29');
  assert.equal(page.memos.length, FLOMO_SEARCH_LIMIT - 1);
  assert.equal(page.full, true);
});

test('a memo flomo fails to return by id holds up only itself, and waits out an outage', async () => {
  const flomo = fakeFlomo([memo('s', '2026-12-09', { content: 'x'.repeat(60) }), memo('t', '2026-12-10')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  const broken = { ...flomo, batchGet: async () => { throw new FlomoError('flomo could not read your memos. Try again later.', 'server'); } };
  const first = await runFlomoSync(broken, vault, state, options());
  assert.equal(first.created, 1);
  assert.equal(first.pending, 1);
  // An outage on flomo's side costs no attempt: the memo keeps waiting instead of being saved cut short.
  for (let run = 1; run <= FLOMO_ATTACHMENT_ATTEMPTS; run++) await runFlomoSync(broken, vault, state, options());
  assert.equal(vault.files.has('00-Inbox/Capture s.md'), false);
  assert.equal(state.retry.s, 1);
  const recovered = await runFlomoSync(flomo, vault, state, options());
  assert.equal(recovered.created, 1);
  assert.match(vault.files.get('00-Inbox/Capture s.md')!, /x{60}/);
  const denied = { ...flomo, batchGet: async () => { throw new FlomoError('flomo did not accept the token.', 'auth'); } };
  flomo.memos.push(memo('u', '2026-12-11', { content: 'y'.repeat(60) }));
  await assert.rejects(runFlomoSync(denied, vault, state, options()), (error: unknown) => error instanceof FlomoError && error.kind === 'auth');
});

test('a backfill that fails partway keeps the ranges it already wrote', async () => {
  const all = Array.from({ length: 60 }, (_, n) => memo(`b${n}`, addDays('2026-03-01', n)));
  const flomo = fakeFlomo(all);
  const vault = fakeVault();
  const state = emptyFlomoState();
  const failing = { ...flomo, search: async (start: string, end: string) => {
    if (start >= '2026-04-01') throw new FlomoError('flomo is limiting requests. Tangrow will try again at the next sync.', 'rate');
    return flomo.search(start, end);
  } };
  await assert.rejects(runFlomoSync(failing, vault, state, options()));
  const written = vault.files.size;
  assert.ok(written > 0);
  assert.ok(state.cursor !== null);
  const resumed = await runFlomoSync(flomo, vault, state, options());
  assert.equal(resumed.created, 60 - written);
});

test('a note moved during a sync holds up only itself', async () => {
  const flomo = fakeFlomo([memo('a', '2026-12-08'), memo('b', '2026-12-09')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  flomo.memos[0]!.content = 'a edited';
  flomo.memos[0]!.updatedAt = '2026-12-10T09:00:00+08:00';
  flomo.memos.push(memo('c', '2026-12-10'));
  const read = vault.read;
  vault.read = async (path) => { if (path.endsWith('Capture a.md')) throw new Error('This file or folder no longer exists.'); return read(path); };
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.created, 1);
  assert.equal(report.pending, 1);
});

test('a note that cannot be written keeps waiting past the retry limit, also when its day is behind the cursor', async () => {
  const flomo = fakeFlomo([memo('old', '2026-03-10'), memo('new', '2026-12-10')]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  flomo.memos[0]!.content = 'old edited';
  flomo.memos[0]!.updatedAt = '2026-12-11T09:00:00+08:00';
  // An earlier start day: the next sync scans everything again, and its cursor then moves past March.
  state.cursor = null;
  const read = vault.read;
  vault.read = async (path) => { if (path.endsWith('Capture old.md')) throw new Error('This file or folder no longer exists.'); return read(path); };
  for (let run = 0; run <= FLOMO_ATTACHMENT_ATTEMPTS; run++) await runFlomoSync(flomo, vault, state, options());
  assert.ok(state.retry.old! > FLOMO_ATTACHMENT_ATTEMPTS, 'the unapplied edit is still waiting');
  vault.read = read;
  const recovered = await runFlomoSync(flomo, vault, state, options());
  assert.equal(recovered.updated, 1);
  assert.match(vault.files.get('00-Inbox/Capture old.md')!, /old edited/u);
  assert.equal(state.retry.old, undefined);
});

test('an update records its digest before the note is rewritten', async () => {
  const entry = memo('u', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  const rewrite = vault.rewrite;
  let digestAtRewrite: string | undefined;
  vault.rewrite = async (...args) => { digestAtRewrite = vault.saved.at(-1)?.synced.u; return rewrite(...args); };
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(digestAtRewrite, state.synced.u);
});

test('an update whose body arrived but whose properties did not is finished by the next sync, not marked changed', async () => {
  const entry = memo('p', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  const rewrite = vault.rewrite;
  // The body reaches the note, then the property write fails (Obsidian writes them separately).
  vault.rewrite = async (path, _expected, next) => {
    const { head } = splitFrontmatter(vault.files.get(path)!);
    vault.files.set(path, head + next);
    throw new Error('properties not written');
  };
  await runFlomoSync(flomo, vault, state, options());
  vault.rewrite = rewrite;
  const path = '00-Inbox/Capture p.md';
  const finished = await runFlomoSync(flomo, vault, state, options());
  assert.equal(finished.updated, 1);
  assert.equal(finished.changed, 0);
  assert.equal(vault.fields.get(path)!.tangrow_flomo_updated, entry.updatedAt);
  assert.equal(vault.fields.get(path)!.tangrow_flomo_changed, undefined);
  // Later flomo edits keep arriving.
  entry.content = 'edited again';
  entry.updatedAt = '2026-12-11T09:00:00+08:00';
  assert.equal((await runFlomoSync(flomo, vault, state, options())).updated, 1);
  assert.match(vault.files.get(path)!, /edited again/u);
});

test('an update the note refused, or that failed before the body arrived, keeps the digest of the body last written', async () => {
  const entry = memo('q', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const digest = state.synced.q;
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  const rewrite = vault.rewrite;
  vault.rewrite = async () => { throw new Error('This file or folder no longer exists.'); };
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(state.synced.q, digest);
  assert.equal(vault.saved.at(-1)!.synced.q, digest, 'the saved state is restored too');
  vault.rewrite = async () => false;
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(state.synced.q, digest);
  vault.rewrite = rewrite;
});

test('a failed save before the rewrite, or a note gone before it, keeps the digest of the body last written', async () => {
  const entry = memo('v', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const digest = state.synced.v;
  const path = '00-Inbox/Capture v.md';
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  const save = vault.save;
  let failSave = true;
  vault.save = async (saved) => { if (failSave) { failSave = false; throw new Error('Simulated save failure'); } return save(saved); };
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(state.synced.v, digest, 'the save failed before the note was touched');
  vault.save = save;
  // The note moved after it was read: the host throws before returning a promise, as Obsidian's lookup does.
  const read = vault.read;
  const rewrite = vault.rewrite;
  let reads = 0;
  vault.read = ((target: string) => { if (target === path && ++reads > 1) throw new Error('This file or folder no longer exists.'); return read(target); }) as typeof vault.read;
  vault.rewrite = async () => { throw new Error('This file or folder no longer exists.'); };
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(state.synced.v, digest, 'a synchronous failure of the recovery read still restores the digest');
  assert.equal(vault.saved.at(-1)!.synced.v, digest);
  vault.read = read;
  vault.rewrite = rewrite;
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.updated, 1);
  assert.equal(report.changed, 0);
  assert.match(vault.files.get(path)!, /edited in flomo/u);
});

test('an update Obsidian closed after saving the new digest but before writing the note is finished by the next sync', async () => {
  const entry = memo('k', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const path = '00-Inbox/Capture k.md';
  const original = vault.files.get(path)!;
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  // Obsidian quits right after the state is saved: the note is never written and nothing in memory survives.
  let saved: FlomoState | undefined;
  const rewrite = vault.rewrite;
  vault.rewrite = async () => { saved = structuredClone(vault.saved.at(-1)); throw new Error('Obsidian quit'); };
  await runFlomoSync(flomo, vault, state, options());
  assert.equal(vault.files.get(path), original, 'the note was not written');
  assert.ok(saved && saved.previous.k !== undefined && saved.synced.k !== saved.previous.k);
  vault.rewrite = rewrite;
  const restarted = readFlomoState(JSON.parse(JSON.stringify(saved)));
  const report = await runFlomoSync(flomo, vault, restarted, options());
  assert.equal(report.updated, 1);
  assert.equal(report.changed, 0);
  assert.match(vault.files.get(path)!, /edited in flomo/u);
  assert.equal(vault.fields.get(path)!.tangrow_flomo_changed, undefined);
  assert.deepEqual(restarted.previous, {}, 'nothing is left in flight');
});

test('a note the user edited is still marked changed, and its in-flight digest is dropped', async () => {
  const entry = memo('e', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const path = '00-Inbox/Capture e.md';
  state.previous.e = '0'.repeat(32);
  vault.files.set(path, `${vault.files.get(path)!}\nmy own line`);
  entry.content = 'edited in flomo';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  const report = await runFlomoSync(flomo, vault, state, options());
  assert.equal(report.changed, 1);
  assert.doesNotMatch(vault.files.get(path)!, /edited in flomo/u);
  assert.equal(state.previous.e, undefined);
});

test('a full check never judges a day whose page was full', async () => {
  const crowded = Array.from({ length: FLOMO_SEARCH_LIMIT }, (_, n) => memo(`d${n}`, '2026-10-10'));
  const flomo = fakeFlomo([memo('keep', '2026-10-09'), memo('late', '2026-10-10'), ...crowded]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  // The note of `late` exists, but the crowded day's page never lists it.
  await runFlomoSync(fakeFlomo([memo('keep', '2026-10-09'), memo('late', '2026-10-10')]), vault, state, options());
  flomo.memos.splice(1, 1);
  const report = await runFlomoSync(flomo, vault, state, options('full'));
  assert.equal(report.deleted, 0);
  assert.deepEqual(report.overflowDays, ['2026-10-10']);
});

test('a retried memo older than the look-back is fetched from its own day, not by rescanning everything since', async () => {
  const flomo = fakeFlomo([memo('march', '2026-03-10', { content: 'x'.repeat(60) }), memo('dec', '2026-12-10')]);
  flomo.unreadable.add('march');
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  const before = flomo.calls.length;
  await runFlomoSync(flomo, vault, state, options());
  const searches = flomo.calls.slice(before).filter((call) => call.tool === 'search').map((call) => call.args as string[]);
  assert.ok(searches.some(([start, end]) => start === '2026-03-10' && end === '2026-03-10'));
  assert.ok(searches.every(([start, end]) => start! >= '2026-12-03' || (start === '2026-03-10' && end === '2026-03-10')));
});

test('a write stopped by ended access stops the pass instead of waiting as a retry', async () => {
  const entry = memo('x', '2026-12-09');
  const flomo = fakeFlomo([entry]);
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(flomo, vault, state, options());
  entry.content = 'edited';
  entry.updatedAt = '2026-12-10T09:00:00+08:00';
  vault.rewrite = async () => { throw new Error('Activate Tangrow to use this feature.'); };
  vault.fatal = () => true;
  await assert.rejects(runFlomoSync(flomo, vault, state, options()), /Activate Tangrow/);
  assert.deepEqual(state.retry, {});
});

test('memos synced under an earlier token are never judged deleted, but come back once the new token lists them', async () => {
  const vault = fakeVault();
  const state = emptyFlomoState();
  await runFlomoSync(fakeFlomo([memo('a1', '2026-10-01'), memo('a2', '2026-10-02')]), vault, state, options());
  // What saving a different token does to the state.
  Object.assign(state, { retired: { ...state.retired, ...state.synced }, synced: {}, cursor: null });
  await runFlomoSync(fakeFlomo([memo('b1', '2026-10-03')]), vault, state, options());
  const other = await runFlomoSync(fakeFlomo([memo('b1', '2026-10-03')]), vault, state, options('full'));
  assert.equal(other.deleted, 0, 'another account never marks the old notes');
  // The same account after all: a1 is listed again, so a2 missing from it is a real deletion.
  const same = await runFlomoSync(fakeFlomo([memo('a1', '2026-10-01'), memo('b1', '2026-10-03')]), vault, state, options('full'));
  assert.equal(state.retired.a1, undefined);
  assert.equal(same.created, 0);
  assert.equal(same.deleted, 0, 'a2 was never listed by this token, so it is not judged either');
});
