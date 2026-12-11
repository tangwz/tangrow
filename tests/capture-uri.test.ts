import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPTURE_URI_DEDUPE_MS, CAPTURE_URI_ID_LIMIT, CAPTURE_URI_TEXT_LIMIT, CaptureRateLimiter, captureSourceUrl,
  parseCaptureUri, readCaptureUriIds, recordCaptureUriId, seenCaptureUriId
} from '../src/capture-uri';

test('an external capture needs text after trimming and keeps only supported parameters', () => {
  for (const text of [undefined, '', '   \n\t ']) assert.deepEqual(parseCaptureUri({ action: 'tangrow-capture', text }), { ok: false, reason: 'empty' });
  assert.deepEqual(parseCaptureUri({ text: 'true' }), { ok: true, request: { text: 'true', open: false }, sourceIgnored: false });
  const parsed = parseCaptureUri({
    action: 'tangrow-capture', vault: 'Notes', text: '  一个想法 🌱\n第二行  ', id: ' 2026-12-09T08:00:00Z ', open: 'true',
    folder: '90-Archive', title: 'Injected', tangrow_kind: 'project', 'x-success': 'https://example.com/callback'
  });
  assert.deepEqual(parsed, { ok: true, request: { text: '一个想法 🌱\n第二行', id: '2026-12-09T08:00:00Z', open: true }, sourceIgnored: false });
  for (const open of ['1', 'yes', 'TRUE', '']) {
    const result = parseCaptureUri({ text: 'x', open });
    assert.ok(result.ok && result.request.open === false, open);
  }
});

test('the text limit counts characters, not UTF-16 code units, after trimming', () => {
  const limit = 'a'.repeat(CAPTURE_URI_TEXT_LIMIT);
  assert.equal(parseCaptureUri({ text: ` ${limit} ` }).ok, true);
  assert.deepEqual(parseCaptureUri({ text: `${limit}b` }), { ok: false, reason: 'too-long' });
  // Each emoji is two UTF-16 code units but one character.
  assert.equal(parseCaptureUri({ text: '🌱'.repeat(CAPTURE_URI_TEXT_LIMIT) }).ok, true);
  assert.deepEqual(parseCaptureUri({ text: '🌱'.repeat(CAPTURE_URI_TEXT_LIMIT + 1) }), { ok: false, reason: 'too-long' });
});

test('only absolute http(s) sources are kept; others are ignored without dropping the text', () => {
  assert.equal(captureSourceUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(captureSourceUrl(' HTTP://Example.com '), 'http://example.com/');
  for (const source of ['javascript:alert(1)', 'file:///etc/passwd', 'obsidian://open?vault=x', 'data:text/plain,hi', 'ftp://example.com',
    'example.com', '/relative', '', 'https://user:secret@example.com/', 'https://example.com/\nnext: line', `https://example.com/${'a'.repeat(2048)}`]) {
    assert.equal(captureSourceUrl(source), null, source);
    const parsed = parseCaptureUri({ text: 'kept', source });
    assert.deepEqual(parsed, { ok: true, request: { text: 'kept', open: false }, sourceIgnored: true }, source);
  }
  // 230 CJK characters fit the raw limit but grow past it once percent-encoded.
  const wide = `https://example.com/${'中'.repeat(230)}`;
  assert.ok(wide.length < 2048);
  assert.equal(captureSourceUrl(wide), null);
  const normalized = captureSourceUrl(`https://example.com/${'中'.repeat(10)}`)!;
  assert.equal(captureSourceUrl(normalized), normalized);
  assert.deepEqual(parseCaptureUri({ text: 'kept', source: 'https://example.com' }),
    { ok: true, request: { text: 'kept', source: 'https://example.com/', open: false }, sourceIgnored: false });
});

test('an unusable request ID disables deduplication instead of rejecting the capture', () => {
  for (const id of ['', '   ', 'a'.repeat(201), 'line\nbreak']) {
    const parsed = parseCaptureUri({ text: 'x', id });
    assert.ok(parsed.ok && parsed.request.id === undefined, JSON.stringify(id));
  }
  const parsed = parseCaptureUri({ text: 'x', id: 'a'.repeat(200) });
  assert.ok(parsed.ok && parsed.request.id?.length === 200);
});

test('the rate limit accepts 10 requests in any 60 seconds and warns once per overflow burst', () => {
  const limiter = new CaptureRateLimiter();
  const start = 1_000_000;
  for (let index = 0; index < 10; index++) assert.equal(limiter.take(start + index * 1000), 'accept');
  assert.equal(limiter.take(start + 10_000), 'warn');
  assert.equal(limiter.take(start + 11_000), 'drop');
  assert.equal(limiter.take(start + 59_999), 'drop');
  // The first request leaves the window, freeing one slot.
  assert.equal(limiter.take(start + 60_000), 'accept');
  assert.equal(limiter.take(start + 60_001), 'warn');
  assert.equal(limiter.take(start + 200_000), 'accept');
});

test('request IDs are deduplicated for 7 days and stored without text', () => {
  const now = Date.UTC(2026, 11, 9);
  let ids = recordCaptureUriId([], 'shortcut-1', now);
  assert.deepEqual(ids, [{ id: 'shortcut-1', at: now }]);
  assert.equal(seenCaptureUriId(ids, 'shortcut-1', now + CAPTURE_URI_DEDUPE_MS - 1), true);
  assert.equal(seenCaptureUriId(ids, 'shortcut-1', now + CAPTURE_URI_DEDUPE_MS), false);
  assert.equal(seenCaptureUriId(ids, 'shortcut-2', now), false);
  ids = recordCaptureUriId(ids, 'shortcut-1', now + 5);
  assert.deepEqual(ids, [{ id: 'shortcut-1', at: now + 5 }]);
  // Expired, malformed, and text-bearing entries are dropped or reduced on load.
  const loaded = readCaptureUriIds([
    { id: 'old', at: now - CAPTURE_URI_DEDUPE_MS }, { id: 'fresh', at: now - 1, text: 'secret' }, { id: 7, at: now }, { id: 'bad', at: 'now' },
    null, 'fresh', { id: 'line\nbreak', at: now }, { id: 'fresh', at: now - 10 }
  ], now);
  assert.deepEqual(loaded, [{ id: 'fresh', at: now - 1 }]);
  assert.deepEqual(readCaptureUriIds({ id: 'x' }, now), []);
  const many = Array.from({ length: CAPTURE_URI_ID_LIMIT + 5 }, (_, index) => ({ id: `id-${index}`, at: now - CAPTURE_URI_ID_LIMIT - 5 + index }));
  const capped = readCaptureUriIds(many, now);
  assert.equal(capped.length, CAPTURE_URI_ID_LIMIT);
  assert.equal(capped[0]!.id, 'id-5');
});
