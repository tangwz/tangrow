import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';
import { EngineRuntime } from '../src/engine/runtime';
import type { EngineHost } from '../src/engine/types';
import { readChange, type ValidationHost } from '../src/engine/validate';
import { defaultSelected } from '../src/engine/risk';
import { prepareExternalProposal } from '../src/engine/external-proposal';
import { DEFAULT_SETTINGS } from '../src/types';
import { memoryContent, template } from '../src/engine/memory-patch';
import { memoryPreview, logFacts } from '../src/bot/setup';

Object.assign(globalThis, { IDBKeyRange });
const path = 'Support/Bot memory.md';
const log = (day: string) => 'Support/Bot log/' + day + '.md';
const initial = '## Your rules\r\n- Existing  \r\n## About you\r\n- Fact (You said · 12-20)\r\n## Project · A\r\n- Test';
const day = '2026-12-26';
const choice = { connection: 'local', folders: [], memory: true, log: true, journal: true };

async function fixture() {
  const db = new IDBFactory();
  const files = new Map([[path, initial]]);
  let serial = 0;
  const state = { grant: null as unknown, day, fail: false, race: false, logFail: false, saves: 0 };
  let bot: NonNullable<ReturnType<typeof createBot>>;
  const engine: EngineHost & ValidationHost = {
    allowTaskEdit: () => false,
    allowMemory: (file, _, token, journal) => !!token && bot.access(journal) === token &&
      (journal ? !state.logFail && file.startsWith('Support/Bot log/') : file === path),
    split: raw => {
      const header = /^---\ntangrow_bot_log: (.+)\n---\n/u.exec(raw);
      return header ? { fields: { tangrow_bot_log: header[1] }, body: raw.slice(header[0].length) } : { fields: null, body: raw };
    },
    serialize: (_, body) => body,
    saveRecord: record => runtime.saveRecord(record),
    read: async file => files.get(file) ?? null,
    create: async (file, next, guard) => { assert.ok(guard?.() && !files.has(file)); files.set(file, next); },
    replace: async (file, before, next, guard) => {
      if (state.race) files.set(file, before + 'manual');
      if (!guard?.() || files.get(file) !== before) return false;
      files.set(file, next);
      return true;
    },
    resolveLink: () => null, exists: file => files.has(file),
    processFrontMatter: async () => assert.fail(), trash: async () => assert.fail()
  };
  const runtime = new EngineRuntime({ host: engine, canUse: () => true, device: () => 'test', notify() {},
    now: () => Date.parse(day), id: () => 'm' + ++serial, locale: () => 'en',
    persist: async () => { state.saves++; if (state.fail) throw Error('disk'); } });
  const host: BotHost = {
    vaultId: () => 'test', databases: () => db, loadLocal: () => structuredClone(state.grant),
    saveLocal: (_, input) => { state.grant = structuredClone(input); },
    connections: () => [{ id: 'local', model: 'fixture', recipient: 'fixture', label: 'fixture', isDefault: true }],
    today: () => state.day,
    index: () => ({ ready: true, tasks: [], original: () => undefined, laterTag: '', projects: [],
      notes: [...files.keys()].map(path => ({ path, modified: 0 })), exclusions: { supportFolder: 'Support' } }),
    note: () => null,
    read: async file => files.has(file) ? engine.split(files.get(file)!) : null,
    request: async () => assert.fail('no model request'),
    memory: {
      path: date => date ? log(date) : path, read: file => engine.read(file), folder: async () => {},
      submit: async (file, grant, edit) => {
        const { proposal } = await runtime.submitMemory(file, grant, edit);
        const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
        if (!result.summary.done.length) throw Error('conflict');
        return result.changeSetId;
      },
      receipts: grant => runtime.changeSets().filter(c => runtime.undoable(c) &&
        c.record.changes.some(change => change.kind === 'update-bot-memory' && change.grant === grant)).map(c => c.record.id),
      undo: async id => !!(await runtime.undo(id)).undone.length,
      log: event => runtime.appendJournal(event)
    }
  };
  bot = createBot(host)!;
  assert.equal(await bot.memory.page(), undefined);
  assert.ok(await bot.confirm(await bot.review(), choice));
  return { bot, host, engine, files, runtime, state, restart() { bot.stop(); runtime.load(runtime.toJSON()); return bot = createBot(host)!; } };
}

test('preference confirmation and restart undo preserve mixed line endings, log never consumes undo', async () => {
  const f = await fixture();
  const preview = (await f.bot.memory.page())!.preview('Skip this area')!;
  assert.equal(f.state.saves, 0);
  assert.equal(f.files.get(path), initial);
  const id = await preview.confirm();
  await assert.rejects(preview.confirm());
  assert.equal(f.files.get(path), initial.replace('## About', '- Skip this area\r\n## About'));
  assert.equal(f.runtime.changeSets().length, 1);
  assert.doesNotMatch(f.files.get(log(day))!, /Skip this area|<!--|\[\[/u);
  const page = (await f.restart().memory.page())!;
  assert.deepEqual(page.receipts, [id]);
  assert.ok(await page.undo(id));
  assert.equal(f.files.get(path), initial);
  assert.equal(f.runtime.changeSets().length, 1);
  assert.equal(logFacts(f.files.get(log(day))!).length, 0);
});

test('edit, delete and restore individual user and project rows, no whole-note overwrite', async () => {
  for (const [title, line] of [['About you', 3], ['Project · A', 5], ['Your rules', 1]] as const) {
    for (const value of [null, '- Changed']) {
      const f = await fixture();
      const page = (await f.bot.memory.page())!;
      const id = await page.preview(value, { title, line })!.confirm();
      assert.equal(f.files.get(path)?.includes('<!--'), false);
      assert.ok(await (await f.restart().memory.page())!.undo(id));
      assert.equal(f.files.get(path), initial);
    }
  }
});

test('memory preview cannot inject headings, links, comments or unbounded rules', async () => {
  const f = await fixture();
  const page = (await f.bot.memory.page())!;
  for (const text of ['[[note]]', '# H', 'x\n## heading', '<!--x-->', 'x'.repeat(2000)]) assert.equal(page.preview(text), undefined);
  assert.equal(memoryPreview('## Your rules\n' + 'x'.repeat(2100), new Set())[1]?.length, 2100);
  f.files.delete(path);
  const fresh = (await f.bot.memory.page())!;
  const id = await fresh.preview('Rule')!.confirm();
  assert.ok(await fresh.undo(id));
  assert.equal(f.files.get(path), template(path));
});

test('revoked grants, stale approvals, persistence failure, atomic race and later user edits', async () => {
  for (const mode of ['revoke', 'stale', 'persist', 'race', 'undo']) {
    const f = await fixture();
    const page = (await f.bot.memory.page())!;
    const preview = page.preview('- Updated', { title: 'Your rules', line: 1 })!;
    if (mode === 'revoke') f.state.grant = null;
    if (mode === 'stale') f.files.set(path, initial.replace('Existing', 'Changed'));
    if (mode === 'persist') f.state.fail = true;
    if (mode === 'race') f.state.race = true;
    if (mode === 'undo') {
      const id = await preview.confirm();
      const user = initial.replace('Existing', 'Personal');
      f.files.set(path, user);
      assert.equal(await page.undo(id), false);
      assert.equal(f.files.get(path), user);
    } else {
      await assert.rejects(preview.confirm());
      assert.equal(f.files.get(path), mode === 'race' ? initial + 'manual' : mode === 'stale' ? initial.replace('Existing', 'Changed') : initial);
      assert.equal(f.files.size, 1);
    }
  }
});

test('journal retries after restart on original day, protects user changes and has no engine credential', async () => {
  const f = await fixture();
  f.state.logFail = true;
  await f.bot.memory.logs.record('brief');
  assert.equal(f.files.size, 1);
  f.state.logFail = false;
  f.state.day = '2026-12-27';
  const bot = f.restart();
  await bot.memory.logs.flush();
  assert.match(f.files.get(log(day))!, /Prepared a brief/);
  await bot.memory.logs.record('brief');
  const newer = log(f.state.day);
  f.files.set(newer, f.files.get(newer)!.replace('Prepared a brief', 'Personal'));
  await bot.memory.logs.record('deadline');
  assert.match(f.files.get(newer)!, /Personal[\s\S]*Changed a task deadline/);
  assert.equal(f.runtime.changeSets().length + f.state.saves, 0);
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: false, journal: false }));
  const before = [...f.files];
  assert.equal(await bot.memory.page(), undefined);
  await bot.memory.logs.record('brief');
  await bot.remove();
  assert.deepEqual([...f.files], before);
  assert.equal(await f.restart().memory.page(), undefined);
});

test('external proposal, forged credentials and release recovery cannot apply memory', async () => {
  const f = await fixture();
  const edit = { section: 'Your rules', line: 2, original: null, replacement: '- Test', prefix: false, ending: '\r\n' } as const;
  assert.ok(memoryContent(initial, edit));
  const { proposal } = await f.runtime.submitMemory(path, f.bot.access(false)!, edit);
  const change = proposal.changes[0]!;
  assert.equal(defaultSelected(change, new Set()), false);
  assert.equal(readChange({ ...change, target: 'Work/Secret.md' }), null);
  const intake = await prepareExternalProposal({ ...proposal, source: 'external' }, f.engine, DEFAULT_SETTINGS,
    { id: 'external', now: proposal.createdAt, newObjectId: () => 'new' });
  assert.equal(intake.proposal.dropped[0]?.reason, 'kind-not-allowed');
  const saved = f.runtime.toJSON();
  f.runtime.load({ ...saved, proposals: [{ ...saved.proposals[0], proposal: { ...proposal, source: 'external' } }] });
  assert.equal(f.runtime.proposals().length, 0);
  delete f.engine.allowTaskEdit;
  delete f.engine.allowMemory;
  f.runtime.load(saved);
  assert.equal(f.runtime.proposals().length, 0);
  assert.deepEqual(await f.runtime.recover(), []);
});
