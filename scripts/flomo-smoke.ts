// Read-only smoke test of the flomo sync reader against the real MCP service (docs/FLOMO.md).
// Prints counts and dates only, never memo text, and writes nothing.
// Usage: FLOMO_TOKEN=... npm run smoke:flomo -- [startDay]
import { FlomoClient, addDays, collectRange } from '../src/flomo';

const token = process.env.FLOMO_TOKEN;
if (!token) { console.error('FLOMO_TOKEN is not set'); process.exit(1); }
let requests = 0;
const client = new FlomoClient(token, async (url, headers, body) => {
  requests++;
  const response = await fetch(url, { method: 'POST', headers, body });
  return { status: response.status, headers: { 'mcp-session-id': response.headers.get('mcp-session-id') ?? '' }, text: await response.text() };
});
await client.check();
console.log('check: ok');
const today = new Date().toISOString().slice(0, 10);
const start = process.argv[2] ?? '2015-01-01';
const ranges = await collectRange((from, to) => client.search(from, to), start, addDays(today, 1));
const memos = ranges.flatMap((range) => range.memos);
console.log(`ranges: ${ranges.length}, memos: ${memos.length}, truncated: ${memos.filter((memo) => memo.truncated).length}, attachments: ${memos.reduce((n, memo) => n + memo.files.length, 0)}, requests: ${requests}`);
console.log('incomplete days:', ranges.filter((range) => !range.complete).map((range) => range.start).join(', ') || 'none');
console.log('duplicate ids across ranges:', memos.length - new Set(memos.map((memo) => memo.id)).size);
const sample = memos.filter((memo) => memo.truncated).slice(0, 3).map((memo) => memo.id);
if (sample.length) {
  const { memos: full, missing } = await client.batchGet(sample);
  console.log(`batch_get: ${full.length} returned, still truncated: ${full.filter((memo) => memo.truncated).length}, missing: ${missing.length}`);
}
