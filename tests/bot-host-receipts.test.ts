import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_BOT_CHANGE_SETS, type StoredChangeSet } from '../src/engine/runs';
import type { EngineHost, MemoryChange } from '../src/engine/types';
import { setup } from './bot-host-fixture';

const day = '2026-12-30';

test('owned uses the first change, local device, current access and current memory path in receipt order', async t => {
  const { plugin, host, bot, win, unload } = await setup(t);
  const memory = host.memory!;
  const device = memory.device!();
  assert.ok(device);
  assert.equal(device, win.localStorage.getItem('tangrow:engine-device:v1'));
  const grant = bot.access(false)!;
  const target = memory.path();
  const change: MemoryChange = { kind: 'update-bot-memory', id: 'row', section: 'About you', line: 4, target,
    grant: 'earlier', reason: '', confidence: 'high', sources: [], prefix: false, ending: '\n', original: null,
    replacement: '- Read (You said · ' + day + ')', fact: { day, id: 'a'.repeat(32), action: 'learned', heading: false } };
  const entry: StoredChangeSet = { source: 'bot', device, proposalId: 'proposal', record: {
    id: 'set', version: 1, taskId: change.kind, taskVersion: 1, appliedAt: new Date().toISOString(), state: 'applied',
    changes: [change], items: { row: { status: 'done' } }, sources: {}, broken: [], chain: {}
  } };
  const record = (patch: Partial<StoredChangeSet['record']>) => ({ ...entry, record: { ...entry.record, ...patch } });
  const access = t.mock.method(bot, 'access');
  const path = t.mock.method(bot.memory, 'path');
  const rows: StoredChangeSet[] = [
    { ...entry, source: undefined }, { ...entry, device: 'other' }, record({ state: 'undone' }), record({ changes: [] }),
    record({ changes: [{ ...change, kind: 'add-task', text: 'read' }, change] }),
    record({ changes: [{ ...change, fact: undefined }] }), record({ changes: [{ ...change, replacement: null }] }),
    entry, record({ changes: [{ ...change, target: 'Other.md' }] }), record({ items: {} }),
    record({ items: { row: { status: 'paused' } } }), record({ changes: [{ ...change, line: 7 }] })
  ];
  t.mock.method(plugin.engine, 'changeSets', () => rows);
  const owned = { section: change.section, line: 4, raw: change.replacement, day, id: change.fact!.id };
  assert.deepEqual(memory.owned!(grant), [owned, { ...owned, line: 7 }]);
  assert.deepEqual(access.mock.calls.map(c => c.arguments), Array(5).fill([false]));
  assert.deepEqual(path.mock.calls.map(c => c.arguments), Array(5).fill([]));
  assert.deepEqual(memory.owned!('earlier'), []);
  assert.equal(path.mock.callCount(), 5);
  rows.splice(0, rows.length, entry);
  plugin.settings = { ...plugin.settings, supportFolder: 'Elsewhere' };
  assert.deepEqual(memory.owned!(grant), []);
  unload();
  assert.deepEqual(memory.owned!(grant), []);
});

test('memory review is installed before controller assignment and shared only for the duration of an apply', async t => {
  const { plugin, host, bot, app, unload } = await setup(t, plugin => {
    const engineHost: EngineHost = plugin.engineHost;
    assert.equal(engineHost.memoryReview!('unknown'), undefined);
    assert.equal(plugin.engine.memoryUndoTarget!(), undefined);
    assert.equal(typeof plugin.engine.reviewMemoryRetry, 'function');
  });
  const memory = host.memory!;
  assert.equal(memory.batchLimit, MAX_BOT_CHANGE_SETS);
  const grant = bot.access(false)!;
  const path = memory.path();
  const content = '## Your rules\n- Read\n';
  app.vault.seedFile(path, content);
  const { engine } = plugin;
  const scope = t.mock.method(bot.memory, 'scope');
  assert.equal(engine.memoryUndoTarget!(), path);
  const engineHost: EngineHost = plugin.engineHost;
  const review = t.mock.fn(engineHost.memoryReview!);
  engineHost.memoryReview = review;
  const check = t.mock.fn(() => true);
  const created = t.mock.fn(() => {});
  const edit = { section: 'Your rules', line: 1, prefix: false, ending: '\n', original: '- Read', replacement: '- Write' } as const;
  const id = await memory.submit(path, grant, edit, content, check, created);
  const receipt = engine.changeSet(id)!;
  const key = receipt.record.changes[0]!.id;
  assert.deepEqual(review.mock.calls.map(c => c.arguments), [[key]]);
  assert.deepEqual(review.mock.calls[0]?.result, { check, created });
  assert.ok(check.mock.callCount());
  assert.equal(review(key), undefined);
  assert.deepEqual(memory.receipts(grant).map(r => r.id), [id]);
  assert.equal(engine.reviewMemoryRetry!(receipt), undefined);
  assert.deepEqual(memory.failures!(path, grant, content), []);
  assert.equal(await memory.retry!(id, path, grant, content, () => true), false);
  scope.mock.mockImplementation(() => undefined);
  assert.equal(engine.memoryUndoTarget!(), undefined);
  assert.deepEqual(memory.receipts(grant), []);
  scope.mock.restore();
  assert.equal(engine.memoryUndoTarget!(), path);
  unload();
  assert.equal(engine.memoryUndoTarget!(), undefined);
});

test('journal events and undo go to the current engine and propagate failures', async t => {
  const { plugin, host } = await setup(t);
  const { log, path, undo } = host.memory!;
  const row = { id: 'event', path: path(day), day, time: '10:00', grant: 'log', event: 'edited' } as const;
  const append = t.mock.method(plugin.engine, 'appendJournal', async () => { throw Error('journal'); });
  const pending = log(row);
  assert.equal(pending, append.mock.calls[0]?.result);
  assert.equal(append.mock.calls[0]?.arguments[0], row);
  await assert.rejects(pending, /journal/);
  const revert = t.mock.method(plugin.engine, 'undo', async (id: string) => {
    if (id === 'failed') throw Error('undo failed');
    return { undone: id === 'saved' ? ['one'] : [], skipped: ['two'] };
  });
  assert.equal(await undo('saved'), true);
  assert.equal(await undo('missing'), false);
  await assert.rejects(undo('failed'), /undo failed/);
  assert.deepEqual(revert.mock.calls.map(c => c.arguments), [['saved'], ['missing'], ['failed']]);
});

test('log folders open the left file explorer only for a real folder and require reveal support', async t => {
  const { host, workspace, app: { vault } } = await setup(t);
  const { folder } = host.memory!;
  const open = t.mock.method(workspace, 'ensureSideLeaf');
  await assert.rejects(folder('missing'), /Missing log folder/);
  await assert.rejects(folder(vault.seedFile('Note.md', '').path), /Missing log folder/);
  assert.equal(open.mock.callCount(), 0);
  const logs = vault.seedFolder('Logs');
  await folder(logs.path);
  assert.deepEqual(open.mock.calls.map(c => c.arguments), [['file-explorer', 'left', { active: true }]]);
  assert.deepEqual(workspace.locatedFiles, [logs.path]);
  const revealInFolder = t.mock.fn(async (_file: object) => {});
  open.mock.mockImplementationOnce(async () => ({ view: { revealInFolder } }));
  await folder(logs.path);
  assert.equal(revealInFolder.mock.calls[0]?.arguments[0], logs);
  open.mock.mockImplementationOnce(async () => { throw Error('workspace'); });
  await assert.rejects(folder(logs.path), /workspace/);
  Object.assign(workspace, { ensureSideLeaf: async () => ({ view: {} }) });
  await assert.rejects(folder(logs.path), /File explorer unavailable/);
});
