import { memoryWrites } from '../src/engine/memory-writes';
import { results } from '../src/bot/view/brief';
import { registerLabels, translator } from '../src/bot/view/labels';
import { QuestionView, preference } from '../src/bot/view/question';
import { journalNotice, memoryPage } from '../src/bot/view/memory';
import { BotPanel } from '../src/bot/view/panel';
import { ViewElement } from './fixtures/bot-view';
import type { ViewHost } from '../src/bot/host';
import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import { withStore } from '../src/bot/storage/database';
import { save as saveAccess } from '../src/bot/store';
import type { BotHost } from '../src/bot/host';
import { EngineRuntime } from '../src/engine/runtime';
import { events, journalTag, type JournalEvent } from '../src/engine/journal';
import type { EngineHost } from '../src/engine/types';
import { readChange, type ValidationHost } from '../src/engine/validate';
import { defaultSelected } from '../src/engine/risk';
import { prepareExternalProposal } from '../src/engine/external-proposal';
import { DEFAULT_SETTINGS } from '../src/types';
import { memoryContent, template } from '../src/engine/memory-patch';
import { memoryPreview, logFacts } from '../src/bot/setup';
import { LookupAccess } from '../src/bot/access';
import { projectHeadingEdit, projectReferences, readMemoryEdit, unlinkedProject } from '../src/engine/memory-patch';

Object.assign(globalThis, { IDBKeyRange });
const path = 'Support/Bot memory.md';
const log = (day: string) => 'Support/Bot log/' + day + '.md';
const initial = '## Your rules\r\n- Existing  \r\n## About you\r\n- Fact (You said · 12-20)\r\n## Project · A\r\n- Test';
const day = '2026-12-26';
const choice = { connection: 'local', folders: [], memory: true, log: true, journal: true };

async function waitForView(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(ready());
}

async function fixture() {
  const db = new IDBFactory();
  const files = new Map([[path, initial]]);
  let serial = 0;
  const state = { grant: null as unknown, day, fail: false, race: false, logFail: false, saves: 0, saving: undefined as (() => void) | undefined };
  let bot: NonNullable<ReturnType<typeof createBot>>;
  const engine: EngineHost & ValidationHost = {
    factUndo: (...args) => bot.facts.undoGuard(...args),
    allowFact: edit => bot.facts.allows(edit),
    allowProjectRename: edit => bot.renames.allows(edit),
    projectRenameWritten: (edit, version) => bot.renames.written(edit, version),
    factWritten: (id, version) => bot.facts.written(id, version),
    writeFact: async (file, expected, next, valid, permitted) => {
      const version = host.memory!.fileVersion?.(file);
      if (expected === null) await engine.create(file, next, valid);
      else if (!await engine.replace(file, expected, next, valid)) return;
      return permitted() && files.get(file) === next ? version : undefined;
    },
    memoryUndoGrant: () => bot.access(false),
    journal: () => bot.memory.logs.capture(),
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
    readForWrite: async file => ({ content: files.get(file) ?? null, fromEditor: false }),
    create: async (file, next, guard) => {
      assert.ok(guard?.() && !files.has(file));
      files.set(file, next);
      const object = host.memory?.inspect?.(file)?.file;
      if (object) guard?.created?.(object);
    },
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
    persist: async () => { state.saves++; state.saving?.(); if (state.fail) throw Error('disk'); } });
  const host: BotHost = {
    vaultId: () => 'test', databases: () => db, loadLocal: () => structuredClone(state.grant),
    saveLocal: (_, input) => { state.grant = structuredClone(input); },
    connections: () => [{ id: 'local', model: 'fixture', recipient: 'fixture', label: 'fixture', isDefault: true }],
    today: () => state.day,
    index: () => ({ ready: true, tasks: [], original: () => undefined, laterTag: '', projects: [],
      notes: [...files.keys()].map(path => ({ path, modified: 0 })), exclusions: { supportFolder: 'Support' } }),
    note: file => files.has(file) ? { exclusions: host.index().exclusions } : null,
    read: async file => files.has(file) ? engine.split(files.get(file)!) : null,
    request: async () => assert.fail('no model request'),
    memory: {
      path: date => date ? log(date) : path, read: file => engine.read(file), folder: async () => {},
      ...memoryWrites(runtime, engine, () => bot.memory.scope(), () => Date.parse(day)),
      undo: async id => !!(await runtime.undo(id)).undone.length,
      log: event => runtime.appendJournal(event)
    }
  };
  bot = createBot(host)!;
  assert.equal(await bot.memory.page(), undefined);
  assert.ok(await bot.confirm(await bot.review(), choice));
  return { bot, host, engine, files, runtime, state, restart() { bot.stop(); runtime.load(runtime.toJSON()); return bot = createBot(host)!; } };
}

test('legacy settings are inert through folder changes until review, with time, pause and quota preserved', async () => {
  const { bot, host, files } = await fixture();
  bot.stop();
  const key = 'tangrow-bot-v1';
  const local = new Map<string, unknown>();
  host.ownerTrial = true;
  host.loadLocal = name => structuredClone(local.get(name));
  host.saveLocal = (name, value) => local.set(name, structuredClone(value));
  const writing = { id: 'prior', memory: true, log: true };
  const briefing = { id: 'schedule', proactive: false, daily: false, limit: 20, time: '07:25' };
  const old = { version: 1, connection: 'local', recipient: 'fixture', model: 'fixture', questions: true,
    memory: true, log: true, folders: [], writing, briefing };
  host.saveLocal(key, { ...old, writing: { ...writing, id: '' } });
  const malformed = createBot(host)!;
  assert.equal(malformed.established, false);
  assert.equal(malformed.questions.ready(), false);
  malformed.stop();
  host.saveLocal(key, old);
  const first = createBot(host)!;
  assert.equal(first.questions.ready(), true);
  assert.equal(first.briefs.approved, false);
  assert.equal(first.access(false), undefined);
  assert.equal(first.access(true), undefined);
  let opened = 0;
  const waiting = Object.assign(new ViewElement(), { isConnected: true });
  memoryPage(waiting as unknown as HTMLElement, first, {} as ViewHost, key => key, () => { opened++; });
  assert.match(waiting.text, /Pending reconfirmation/);
  assert.doesNotMatch(waiting.text, /Existing|Fact|Approved memory/);
  waiting.all().find(e => e.text === 'Review access again')!.click();
  assert.equal(opened, 1);
  assert.deepEqual(host.loadLocal(key), old);
  first.stop();
  const saved = saveAccess(host, host.connections()[0]!, { ...choice, folders: ['Work'] }, false);
  assert.equal(saved.memoryGrant, undefined);
  assert.equal(saved.journalGrant, undefined);
  assert.equal(saved.briefConsent, undefined);
  assert.deepEqual(saved.legacySettings, { writing, briefing });
  const next = createBot(host)!;
  assert.equal(next.briefs.approved, false);
  assert.equal(await next.memory.page(), undefined);
  assert.deepEqual(next.briefs.settings, { time: '07:25', active: false, brief: false, weekends: true, limit: 20 });
  assert.ok(await next.confirm(await next.review(), choice));
  assert.ok(next.access(false) && next.access(false) !== writing.id);
  assert.ok(next.access(true) && next.access(true) !== writing.id);
  assert.equal(next.grants?.autoMemory, undefined);
  assert.equal(next.briefs.settings.active, false);
  const memoryGrant = next.access(false);
  const journalGrant = next.access(true);
  const replacement = saveAccess(host, { ...host.connections()[0]!, model: 'new-model' }, choice, true);
  assert.ok(replacement.memoryGrant && replacement.memoryGrant !== memoryGrant);
  assert.ok(replacement.journalGrant && replacement.journalGrant !== journalGrant);
  assert.deepEqual(replacement.legacySettings, { writing, briefing });
  assert.deepEqual(next.briefs.settings, { time: '07:25', active: false, brief: false, weekends: true, limit: 20 });
  assert.equal(next.access(false), undefined);
  next.stop();
  host.connections = () => [{ id: 'local', model: 'new-model', recipient: 'fixture', label: 'replacement', isDefault: true }];
  const changed = createBot(host)!;
  changed.briefs.setActive(true);
  assert.equal(changed.briefs.settings.active, true);
  assert.equal(changed.briefs.settings.limit, 20);
  assert.equal(changed.briefs.settings.brief, false);
  await changed.remove();
  assert.equal(host.loadLocal(key), null);
  assert.equal(files.get(path), initial);
});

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
  assert.equal(await fresh.undo(id), false);
  assert.ok(await (await f.bot.memory.page())!.undo(id));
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

test('failed log dispatch updates mounted views, survives restart and retries only the original event', async () => {
  const f = await fixture();
  f.state.logFail = true;
  const main = Object.assign(new ViewElement(), { isConnected: true });
  const close = journalNotice(main as unknown as HTMLElement, f.bot.memory.logs, key => key);
  assert.equal(main.text, '');
  await f.bot.memory.logs.record('deadline');
  assert.equal(f.bot.memory.logs.failure, 'write');
  assert.match(main.text, /pending on this device/);
  const stale = main.all().find(item => item.text === 'Retry log')!;
  close();
  f.state.day = '2026-12-27';
  const logs = f.restart().memory.logs;
  const settings = Object.assign(new ViewElement(), { isConnected: true });
  const release = journalNotice(settings as unknown as HTMLElement, logs, key => key);
  await logs.flush();
  const retry = settings.all().find(item => item.text === 'Retry log')!;
  assert.ok(retry);
  assert.doesNotMatch(settings.text, /deadline|Support/);
  let attempts = 0;
  const write = f.host.memory!.log;
  f.host.memory!.log = async row => { attempts++; await write(row); };
  f.state.logFail = false;
  stale.click();
  retry.click();
  assert.equal(retry.disabled, true);
  retry.click();
  await waitForView(() => !settings.text);
  await Promise.all([logs.flush(), logs.flush()]);
  assert.equal(attempts, 1);
  assert.equal(logs.failure, undefined);
  assert.equal(f.files.get(log(day))?.split('Changed a task deadline').length, 2);
  assert.equal(f.files.has(log(f.state.day)), false);
  release();
});

test('log retries never borrow a different vault or a new grant, even from a retained button or capture', async () => {
  const f = await fixture();
  const logs = f.bot.memory.logs;
  const original = logs.capture()!;
  f.state.logFail = true;
  await logs.record('deadline');
  const main = Object.assign(new ViewElement(), { isConnected: true });
  const close = journalNotice(main as unknown as HTMLElement, logs, key => key);
  const stale = main.all().find(item => item.text === 'Retry log')!;
  f.state.logFail = false;
  f.host.vaultId = () => 'other';
  assert.equal(logs.failure, undefined);
  stale.click();
  await original.flush();
  f.host.vaultId = () => 'test';
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, journal: false }));
  assert.equal(logs.failure, undefined);
  assert.equal(main.text, '');
  await original.flush();
  assert.ok(await f.bot.confirm(await f.bot.review(), choice));
  assert.notEqual(original.token, logs.capture()?.token);
  assert.equal(logs.failure, undefined);
  f.state.logFail = true;
  await logs.record('brief');
  f.state.logFail = false;
  stale.click();
  await original.flush();
  assert.equal(f.files.size, 1);
  await f.restart().memory.logs.flush();
  assert.match(f.files.get(log(day))!, /Prepared a brief/);
  assert.doesNotMatch(f.files.get(log(day))!, /deadline/);
  close();
});

test('a write interrupted by revocation cannot cross consent or mark the new queue as failed', async () => {
  const f = await fixture();
  const logs = f.bot.memory.logs;
  const write = f.host.memory!.log;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.host.memory!.log = async row => {
    started.resolve();
    await release.promise;
    await write(row);
  };
  const old = logs.record('deadline');
  await started.promise;
  const retry = logs.flush();
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, journal: false }));
  assert.ok(await f.bot.confirm(await f.bot.review(), choice));
  release.resolve();
  await Promise.all([old, retry]);
  assert.equal(logs.failure, undefined);
  assert.equal(f.files.size, 1);
  await logs.record('brief');
  assert.match(f.files.get(log(day))!, /Prepared a brief/);
  assert.doesNotMatch(f.files.get(log(day))!, /deadline/);
});

test('a failed local queue commit can be retried without letting the caller alter the event', async () => {
  const f = await fixture();
  const factory = f.host.databases;
  const logs = f.bot.memory.logs;
  const queue = logs.capture()!;
  const row = queue.make('deadline')!;
  f.host.databases = () => undefined;
  await assert.rejects(queue.send(row));
  assert.equal(logs.failure, 'storage');
  row.event = 'brief';
  f.host.databases = factory;
  f.state.logFail = true;
  await queue.flush();
  assert.equal(logs.failure, 'write');
  f.state.logFail = false;
  await f.restart().memory.logs.flush();
  assert.match(f.files.get(log(day))!, /Changed a task deadline/);
  assert.doesNotMatch(f.files.get(log(day))!, /brief/);
});

test('external proposal, forged credentials and release recovery cannot apply memory', async () => {
  const f = await fixture();
  const edit = { section: 'Your rules', line: 2, original: null, replacement: '- Test', prefix: false, ending: '\r\n' } as const;
  assert.ok(memoryContent(initial, edit));
  const { proposal } = await f.runtime.submitMemory(path, f.bot.access(false)!, edit, initial);
  const change = proposal.changes[0]!;
  assert.equal(defaultSelected(change, new Set()), false);
  assert.equal(readChange({ ...change, target: 'Work/Secret.md' }), null);
  const intake = await prepareExternalProposal({ ...proposal, source: 'external' }, f.engine, DEFAULT_SETTINGS,
    { id: 'external', now: proposal.createdAt, newObjectId: () => 'new' });
  assert.equal(intake.proposal.dropped[0]?.reason, 'kind-not-allowed');
  const saved = f.runtime.activeRuns();
  f.runtime.load({ ...saved, proposals: [{ ...saved.proposals[0], proposal: { ...proposal, source: 'external' } }] });
  assert.equal(f.runtime.proposals().length, 0);
  delete f.engine.allowTaskEdit;
  delete f.engine.allowMemory;
  f.runtime.load(saved);
  assert.equal(f.runtime.proposals().length, 0);
  assert.deepEqual(await f.runtime.recover(), []);
});

test('never recreate a deleted file from an old preview or overwrite a new file at the same path', async () => {
  for (const existed of [true, false]) {
    const f = await fixture();
    if (!existed) f.files.delete(path);
    else f.files.set(path, template(path));
    const preview = (await f.bot.memory.page())!.preview('New rule')!;
    if (existed) f.files.delete(path);
    else f.files.set(path, template(path));
    await assert.rejects(preview.confirm());
    assert.equal(f.files.has(path), !existed);
    assert.equal(f.state.saves, 0);
  }
});

test('disabling and re-enabling memory invalidates previous approvals, logs can be read without being written', async () => {
  const f = await fixture();
  const old = (await f.bot.memory.page())!.preview('Rule')!;
  await f.bot.confirm(await f.bot.review(), { ...choice, memory: false, journal: false });
  assert.equal(await f.bot.memory.page(), undefined);
  assert.ok(await f.bot.confirm(await f.bot.review(choice), { ...choice, journal: false }));
  await assert.rejects(old.confirm());
  await (await f.bot.memory.page())!.preview('Another rule')!.confirm();
  assert.equal(f.files.size, 1);
  assert.ok(f.files.get(path)?.includes('Another rule'));
  assert.equal(f.bot.grants?.log, true);
});

test('interrupted memory write resumes only once, then exact undo preserves unrelated text', async () => {
  const f = await fixture();
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    if (Object.values(record.items).some(i => i.status === 'done')) throw Error('crash');
    await save(record);
  };
  await assert.rejects((await f.bot.memory.page())!.preview('Preference')!.confirm(), /crash/);
  f.engine.saveRecord = save;
  const bot = f.restart();
  const [id] = await f.runtime.recover();
  assert.ok(id);
  assert.equal(f.files.get(path)!.split('Preference').length, 2);
  assert.equal(f.files.get(log(day))?.split('Added a line').length, 2);
  f.files.set(path, f.files.get(path) + ' unrelated');
  assert.ok(await (await bot.memory.page())!.undo(id));
  assert.equal(f.files.get(path), initial + ' unrelated');
});

test('main composer routes /记住 to local review without dispatch or an implicit write', async () => {
  assert.ok(preference('以后简报别列健康领域'));
  assert.ok(preference('以后都用提纲'));
  assert.ok(!preference('以后都有哪些任务？'));
  assert.ok(!preference('以后都用什么格式'));
  const { bot, files } = await fixture();
  const root = new ViewElement();
  const host = { setIcon() {}, language: () => 'en' } as unknown as ViewHost;
  let seed = '';
  const view = new QuestionView(root as unknown as HTMLElement, host, bot.questions, key => key,
    () => {}, () => {}, undefined, undefined, text => { seed = text; });
  await bot.questions.load('main');
  const input = root.all().find(el => el.tag === 'textarea')!;
  input.value = '/记住 简报别列健康领域';
  input.dispatchEvent(new Event('input'));
  root.all().find(el => el.attributes['aria-label'] === 'Send question')!.click();
  assert.equal(seed, '简报别列健康领域');
  assert.equal(files.get(path), initial);
  assert.equal((await bot.questions.load('main')).turns.length, 0);
  view.destroy();
});

test('journal idempotence and path, date, grant, and event restrictions', async () => {
  const f = await fixture();
  const event = { id: 'abc123ef', day, path: log(day), grant: f.bot.access(true)!, time: '08:02:00.123', event: 'brief' as const };
  await f.runtime.appendJournal(event);
  const written = f.files.get(log(day))!;
  await f.runtime.appendJournal(event);
  assert.equal(f.files.get(log(day)), written);
  for (const mutation of [{ path }, { path: 'Work/Bot log/' + day + '.md' }, { day: '2026-12-25' },
    { time: '18:00:00.000\n# Bad' }, { event: '[[leak]]' as 'brief' }, { grant: 'old' }]) {
    await assert.rejects(f.runtime.appendJournal({ ...event, ...mutation }));
  }
  assert.equal(f.files.get(log(day)), written);
  assert.equal(f.files.get(path), initial);
});

test('host failure after memory deletion retains the completed undo receipt', async () => {
  const f = await fixture();
  const replace = f.engine.replace;
  f.engine.replace = async (...args) => { await replace(...args); throw Error('after write'); };
  const page = (await f.bot.memory.page())!;
  const id = await page.preview(null, { title: 'Your rules', line: 1 })!.confirm();
  assert.ok(!f.files.get(path)?.includes('Existing'));
  f.engine.replace = replace;
  assert.ok(await (await f.restart().memory.page())!.undo(id));
  assert.equal(f.files.get(path), initial);
});

test('expanded engine review logs successful task changes and undo only with current journal permission', async () => {
  const f = await fixture();
  const task = 'Work/Tasks.md';
  f.files.set(task, '- [ ] Task');
  f.engine.allowTaskEdit = file => file === task;
  const request = { path: task, line: 0, status: ' ', label: 'Task', edit: { kind: 'status', done: true } as const };
  const { proposal } = await f.runtime.submitBot([request]);
  const result = await f.runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  assert.match(f.files.get(log(day)) ?? '', /Completed a task/);
  await f.runtime.undo(result.changeSetId);
  assert.match(f.files.get(log(day)) ?? '', /Undid a task change/);
  const before = f.files.get(log(day));
  await f.bot.confirm(await f.bot.review(), { ...choice, journal: false });
  const next = (await f.runtime.submitBot([request])).proposal;
  await f.runtime.apply(next.id, new Set([next.changes[0]!.id]));
  assert.equal(f.files.get(log(day)), before);
});

test('distinct same-millisecond events survive retries without duplication', async () => {
  const f = await fixture();
  const event = { id: '12345678', day, path: log(day), grant: f.bot.access(true)!, time: '08:02:00.123', event: 'brief' as const };
  for (const id of ['12345678', 'abcd4321', '12345678', 'abcd4321']) await f.runtime.appendJournal({ ...event, id });
  assert.equal(f.files.get(log(day))!.split('Prepared a brief').length, 3);
});

test('retry journals only the newly completed task, not the prior success', async () => {
  const f = await fixture();
  const task = 'Work/Tasks.md';
  f.files.set(task, '- [ ] A\n- [ ] B');
  f.engine.allowTaskEdit = file => file === task;
  const replace = f.engine.replace;
  let attempts = 0;
  f.engine.replace = async (...args) => {
    if (args[0] === task && ++attempts === 2) throw Error('transient');
    return replace(...args);
  };
  const { proposal } = await f.runtime.submitBot(['A', 'B'].map((label, line) =>
    ({ path: task, line, status: ' ', label, edit: { kind: 'status', done: true } })));
  const result = await f.runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const count = () => f.files.get(log(day))!.split('Completed a task').length - 1;
  assert.equal(count(), 1);
  const retried = await f.runtime.retry(result.changeSetId);
  assert.equal(retried.done.length, 2);
  assert.equal(count(), 2);
});

test('inline edit and delete receipts undo the confirmed ids even when receipt ordering changes', async () => {
  const f = await fixture();
  const view = Object.assign(new ViewElement(), { isConnected: true });
  const normal = f.host.memory!.receipts;
  f.host.memory!.receipts = grant => normal(grant).reverse();
  const undone: string[] = [];
  const undo = f.host.memory!.undo;
  f.host.memory!.undo = async id => { undone.push(id); return undo(id); };
  memoryPage(view as unknown as HTMLElement, f.bot, { language: () => 'en' } as ViewHost, key => key, () => {});
  const get = (text: string) => view.all().find(item => item.tag === 'button' && item.text === text);
  const fields = () => view.querySelectorAll('input');
  await waitForView(() => fields().length === 4);
  const edit = fields()[1]!;
  edit.value = '- Changed';
  edit.dispatchEvent(new Event('input'));
  get('Preview edit')!.click();
  assert.equal(f.files.get(path), initial);
  get('Confirm edit')!.click();
  await waitForView(() => !!get('Undo edit'));
  const first = f.runtime.changeSets()[0]!.record.id;
  const editCard = get('Undo edit')!.parent!;
  assert.match(editCard.text, /Your rules/);
  assert.equal(editCard.querySelectorAll('del')[0]?.text, '− - Existing  ');
  assert.equal(editCard.querySelectorAll('ins')[0]?.text, '+ - Changed');
  view.all().filter(item => item.text === 'Delete entry')[2]!.click();
  assert.match(f.files.get(path)!, /- Test/);
  get('Confirm deletion')!.click();
  await waitForView(() => !!get('Put back'));
  const second = f.runtime.changeSets()[0]!.record.id;
  const deletion = get('Put back')!.parent!;
  assert.match(deletion.text, /Project · A/);
  assert.equal(deletion.querySelectorAll('del')[0]?.text, '− - Test');
  assert.equal(deletion.querySelectorAll('ins').length, 0);
  const draft = fields()[0]!;
  draft.value = 'Unfinished preference';
  draft.dispatchEvent(new Event('input'));
  assert.ok(get('Undo edit')!.disabled && get('Put back')!.disabled);
  get('Put back')!.click();
  assert.deepEqual(undone, []);
  get('Discard draft')!.click();
  get('Put back')!.click();
  await waitForView(() => !get('Put back'));
  assert.deepEqual(undone, [second]);
  assert.equal(f.files.get(path), initial.replace('- Existing  ', '- Changed'));
  get('Undo edit')!.click();
  await waitForView(() => !get('Undo edit'));
  assert.deepEqual(undone, [second, first]);
  assert.equal(f.files.get(path), initial);
});

test('memory history displays verified sections and diffs, and drops private details after revocation', async () => {
  const f = await fixture();
  const first = await (await f.bot.memory.page())!.preview('- Updated fact', { title: 'About you', line: 3 })!.confirm();
  await (await f.bot.memory.page())!.preview(null, { title: 'Project · A', line: 5 })!.confirm();
  const bot = f.restart();
  const view = Object.assign(new ViewElement(), { isConnected: true });
  const editing = memoryPage(view as unknown as HTMLElement, bot, { language: () => 'en' } as ViewHost, key => key, () => {});
  const history = () => view.all().find(item => item.text === 'Earlier memory changes')?.parent;
  await waitForView(() => !!history());
  assert.match(history()!.text, /About you.*− - Fact.*\+ - Updated fact/);
  assert.match(view.text, /Project · A.*− - Test/);
  const page = (await bot.memory.page())!;
  const stale = view.all().find(item => item.text === 'Undo latest memory change')!;
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: false }));
  assert.deepEqual(page.history(), []);
  assert.equal(editing.checkAccess(), false);
  assert.doesNotMatch(view.text, /About you|Fact|Updated fact|Project|Test/);
  assert.ok(await bot.confirm(await bot.review(choice), choice));
  const fresh = (await bot.memory.page())!;
  assert.ok(fresh.receipts.includes(first));
  assert.ok(fresh.history().every(item => !item.edit));
  stale.click();
  assert.equal(f.runtime.changeSets()[0]!.record.state, 'applied');
});

test('excluding the memory note hides receipts and stops old previews and undo before a fresh read', async () => {
  const f = await fixture();
  const id = await (await f.bot.memory.page())!.preview('- New', { title: 'About you', line: 3 })!.confirm();
  const page = (await f.bot.memory.page())!;
  const edit = page.preview(null, { title: 'About you', line: 3 })!;
  f.host.note = () => ({ exclusions: { supportFolder: 'Support' }, fields: { tangrow_ai: false } });
  f.host.memory!.read = async () => assert.fail('excluded memory was read');
  assert.deepEqual(page.history(), []);
  await assert.rejects(edit.confirm(), /Access changed/);
  assert.equal(await page.undo(id), false);
  assert.equal(await f.bot.memory.page(), undefined);
  assert.match(f.files.get(path)!, /- New/);
});

async function memoryEditor(filter?: string) {
  const f = await fixture();
  if (filter) f.files.set(log(filter), 'Source');
  const view = Object.assign(new ViewElement(), { isConnected: true,
    ownerDocument: { activeElement: null as ViewElement | null }, contains: (field: ViewElement) => view.all().includes(field) });
  const scope = { excluded: false, path, vault: f.host.vaultId(), reads: 0, revision: 'original', file: {}, cached: true };
  f.host.note = () => ({ revision: scope.revision, exclusions: { supportFolder: 'Support' }, fields: { tangrow_ai: !scope.excluded } });
  const metadata = f.host.note;
  f.host.memory!.inspect = file => !f.files.has(file) ? { file: null, note: null }
    : scope.cached ? { file: scope.file, note: metadata(file) } : undefined;
  f.host.vaultId = () => scope.vault;
  f.host.memory!.path = date => date ? log(date) : scope.path;
  f.host.memory!.read = async file => { scope.reads++; return f.engine.read(file); };
  const opened: string[] = [];
  const ui = { revealSource: async (file: string) => { opened.push(file); } } as unknown as ViewHost;
  const editing = memoryPage(view as unknown as HTMLElement, f.bot, ui, key => key, () => {}, '', undefined, filter);
  const inputs = () => view.querySelectorAll('input');
  const get = (label: string) => view.all().find(el => el.tag === 'button' && el.text === label);
  const type = (field: ViewElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new Event('input'));
  };
  await waitForView(() => inputs().length === (filter ? 1 : 4));
  return { ...f, view, scope, editing, inputs, get, type, opened };
}

test('a day review keeps a draft but cannot follow its short date to a different log', async () => {
  const date = '2026-12-20';
  for (const changed of ['year', 'alias', 'during read']) {
    const { files, get, type, inputs, editing, opened, host } = await memoryEditor(date);
    const source = log(date);
    const link = get('Open that day’s log')!;
    link.click();
    await waitForView(() => opened.length === 1);
    type(inputs()[0]!, 'Draft in the original review');
    const swap = () => {
      files.delete(source);
      files.set(changed === 'year' ? log('2025-12-20') : 'Support/Bot \u65e5\u5fd7/' + date + '.md', 'Other source');
    };
    const read = host.read;
    if (changed === 'during read') host.read = async file => { const value = await read(file); swap(); return value; };
    else swap();
    editing.checkAccess();
    link.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, [source], changed);
    assert.equal(inputs()[0]!.value, 'Draft in the original review');
    assert.equal(files.get(path), initial);
  }
});

test('a stale day confirmation cannot apply a short date after a second year appears', async () => {
  for (const notify of [true, false]) {
    const { files, inputs, type, get, editing, runtime, bot } = await memoryEditor('2026-12-20');
    const text = '- New fact (You said · 12-20)';
    const plan = (await bot.memory.page('2026-12-20'))!.preview(text, { title: 'About you', line: 3 })!;
    type(inputs()[0]!, text);
    get('Preview edit')!.click();
    const confirm = get('Confirm edit')!;
    files.set(log('2025-12-20'), 'Another year');
    if (notify) editing.checkAccess();
    confirm.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(files.get(path), initial);
    assert.ok(!get('Confirm edit'));
    assert.equal(inputs()[0]?.value, text);
    await assert.rejects(plan.confirm());
    assert.deepEqual(runtime.changeSets(), []);
  }
});

for (const action of ['edit', 'delete', 'retry']) {
  test('day ' + action + ' verifies the original short date before writing and keeps full dates independent', async () => {
    const date = '2026-12-20';
    for (const change of ['before preview', 'ambiguous', 'gone', 'replaced', 'null', 'excluded', 'during read', 'full date']) {
      const f = await memoryEditor(date);
      const { files, bot, host, engine, runtime } = f;
      const source = log(date);
      const full = change === 'full date';
      const original = full ? initial.replace('12-20', date) : initial;
      files.set(path, original);
      const page = (await bot.memory.page(date))!;
      const row = { title: 'About you', line: 3 };
      const other = () => files.set(log('2025-12-20'), 'Other year');
      if (change === 'before preview' && action !== 'retry') other();
      const plan = page.preview(action === 'delete' ? null : '- Updated (You said · 2026-12-20)', row);
      if (change === 'before preview' && action !== 'retry') {
        assert.ok(!plan);
        continue;
      }
      let retry: (() => Promise<boolean>) | undefined;
      if (action === 'retry') {
        const replace = engine.replace;
        engine.replace = async () => { throw Error('temporary'); };
        await assert.rejects(plan!.confirm());
        engine.replace = replace;
        const failed = (await bot.memory.page(date))!;
        const id = failed.failures()[0]!.id;
        retry = () => failed.retry(id);
      }
      if (['before preview', 'ambiguous', 'replaced', 'full date'].includes(change)) other();
      if (change === 'gone' || change === 'replaced') files.delete(source);
      const read = host.read;
      host.read = async file => {
        if (file === source) {
          if (change === 'during read') other();
          if (change === 'null') return null;
          if (change === 'excluded') return { fields: { tangrow_ai: false }, body: 'Excluded' };
        }
        return read(file);
      };
      if (retry) assert.equal(await retry(), full, change);
      else if (full) assert.ok(await plan!.confirm());
      else await assert.rejects(plan!.confirm());
      assert.equal(files.get(path) === original, !full, change);
      assert.equal(runtime.changeSets().length, full || retry ? 1 : 0, change);
    }
  });
}

test('memory drafts survive exclusion without retaining visible content or stale approvals', async () => {
  const { scope, inputs, view, files, editing, get, type, state } = await memoryEditor();
  const [preference, row] = inputs();
  type(preference!, 'Keep this preference');
  type(row!, '- Unfinished edit');
  get('Preview edit')!.click();
  const confirm = get('Confirm edit')!;
  const discard = get('Discard draft')!;
  for (let i = 0; i < 5; i++) editing.checkAccess();
  assert.equal(inputs()[1], row);
  assert.equal(scope.reads, 1);
  scope.excluded = true;
  assert.equal(editing.checkAccess(), false);
  assert.equal(editing(), true);
  const drop = get('Discard all unsaved edits')!;
  assert.ok(drop);
  assert.match(view.text, /Finish or discard/);
  assert.equal(inputs().length, 0);
  assert.doesNotMatch(view.text, /Existing|Unfinished edit|Keep this preference|Project|About you|Support/);
  for (let i = 0; i < 5; i++) editing.checkAccess();
  assert.equal(get('Discard all unsaved edits'), drop);
  assert.equal(scope.reads, 1);
  scope.excluded = false;
  for (let i = 0; i < 5; i++) editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.equal(scope.reads, 2);
  assert.deepEqual(inputs().slice(0, 2).map(item => item.value), ['Keep this preference', '- Unfinished edit']);
  assert.equal(get('Confirm edit'), undefined);
  type(row!, '- Stale event');
  discard.click();
  drop.click();
  confirm.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(files.get(path), initial);
  assert.equal(state.saves, 0);
  get('Preview preference')!.click();
  const old = get('Remember')!;
  type(inputs()[0]!, 'Updated preference');
  old.click();
  get('Preview edit')!.click();
  get('Confirm edit')!.click();
  await waitForView(() => !!get('Undo edit'));
  assert.equal(files.get(path), initial.replace('- Existing  ', '- Unfinished edit'));
  assert.equal(inputs()[0]!.value, 'Updated preference');
  get('Discard draft')!.click();
  assert.equal(editing(), false);
});

test('memory drafts recover only at the original path in the original vault and match a fresh row', async () => {
  const { scope, inputs, view, files, editing, get, type, state } = await memoryEditor();
  type(inputs()[0]!, 'Unwritten rule');
  type(inputs()[1]!, '- Unwritten line');
  scope.path = 'Elsewhere/Bot memory.md';
  files.set(scope.path, initial);
  for (let step = 0; step < 2; step++) {
    assert.equal(editing.checkAccess(), false);
    assert.equal(editing(), true);
    assert.equal(inputs().length, 0);
    assert.doesNotMatch(view.text, /Unwritten|Existing/);
    assert.equal(scope.reads, 1);
    scope.path = path;
    scope.vault = 'different';
  }
  files.set(path, initial.replace('- Existing  ', '- Rewritten elsewhere'));
  scope.vault = 'test';
  editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.equal(inputs()[0]!.value, 'Unwritten rule');
  assert.equal(inputs()[1]!.value, '- Rewritten elsewhere');
  assert.match(view.text, /original line changed.*- Unwritten line/);
  scope.excluded = true;
  editing.checkAccess();
  assert.doesNotMatch(view.text, /Unwritten|Rewritten/);
  get('Discard all unsaved edits')!.click();
  assert.equal(editing(), false);
  scope.excluded = false;
  editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.equal(inputs()[0]!.value, '');
  assert.doesNotMatch(view.text, /Unwritten/);
  assert.equal(state.saves, 0);
});

test('a revoked grant cannot restore hidden memory drafts during or after a read', async () => {
  const { bot, host, scope, inputs, view, files, editing, get, type } = await memoryEditor();
  type(inputs()[0]!, 'Unwritten preference');
  get('Preview preference')!.click();
  const remember = get('Remember')!;
  scope.excluded = true;
  editing.checkAccess();
  let finish!: () => void;
  const pause = new Promise<void>(resolve => { finish = resolve; });
  host.memory!.read = async () => { await pause; return initial; };
  scope.excluded = false;
  editing.checkAccess();
  const grant = bot.access(false);
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: false }));
  assert.equal(editing.checkAccess(), false);
  assert.ok(await bot.confirm(await bot.review(choice), choice));
  assert.notEqual(bot.access(false), grant);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(editing.checkAccess(), false);
  assert.equal(inputs().length, 0);
  assert.doesNotMatch(view.text, /Existing|Unwritten/);
  remember.click();
  assert.equal(files.get(path), initial);
  assert.equal(editing(), true);
  get('Discard all unsaved edits')!.click();
  assert.equal(editing(), false);
});

test('deleting an open memory note clears its rows, history and undo actions before showing an empty template', async () => {
  const { scope, inputs, view, bot, files, editing, get, state } = await memoryEditor();
  await (await bot.memory.page())!.preview('Sensitive rule')!.confirm();
  scope.revision = 'saved';
  editing.checkAccess();
  await waitForView(() => !!get('Undo latest memory change'));
  const page = (await bot.memory.page())!;
  const undo = get('Undo latest memory change')!;
  const saves = state.saves;
  files.delete(path);
  editing.checkAccess();
  assert.equal(inputs().length, 0);
  assert.doesNotMatch(view.text, /Existing|Sensitive|Undo latest|Open memory note|Delete entry/);
  assert.deepEqual(page.history(), []);
  assert.equal(page.preview('Old preview'), undefined);
  await waitForView(() => inputs().length === 1);
  assert.deepEqual((await bot.memory.page())!.receipts, []);
  assert.doesNotMatch(view.text, /Existing|Sensitive|Undo latest|Open memory note|Delete entry/);
  const reads = scope.reads;
  for (let i = 0; i < 5; i++) editing.checkAccess();
  assert.equal(scope.reads, reads);
  undo.click();
  assert.equal(state.saves, saves);
  assert.equal(files.has(path), false);
});

test('deletion during a memory read cannot publish stale content or discard input made during the read', async () => {
  const { scope, inputs, view, host, files, editing, get, type } = await memoryEditor();
  let release!: () => void;
  const read = host.memory!.read;
  host.memory!.read = async () => {
    host.memory!.read = read;
    await new Promise<void>(resolve => { release = resolve; });
    return initial;
  };
  scope.revision = 'updated';
  editing.checkAccess();
  type(inputs()[0]!, 'New preference draft');
  type(inputs()[1]!, '- Line draft');
  get('Preview edit')!.click();
  const stale = get('Confirm edit')!;
  files.delete(path);
  release();
  await waitForView(() => inputs().length === 1);
  assert.equal(inputs()[0]!.value, 'New preference draft');
  assert.match(view.text, /original line changed.*Line draft/);
  assert.doesNotMatch(view.text, /Existing|Fact|Confirm edit|Open memory note/);
  files.set(path, initial);
  scope.file = {};
  editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.deepEqual(inputs().slice(0, 2).map(field => field.value), ['New preference draft', '- Line draft']);
  stale.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(files.get(path), initial);
});

test('a failed read after deletion switches to an empty note and a confirmed creation survives delayed metadata', async () => {
  const { scope, host, view, inputs, files, editing, get, type } = await memoryEditor();
  const read = host.memory!.read;
  host.memory!.read = async () => {
    host.memory!.read = read;
    files.delete(path);
    throw Error('Deleted while reading');
  };
  scope.revision = 'changed';
  editing.checkAccess();
  await waitForView(() => inputs().length === 1);
  type(inputs()[0]!, 'Create after deletion');
  get('Preview preference')!.click();
  const submit = host.memory!.submit;
  host.memory!.submit = async (...args) => {
    const result = await submit(...args);
    scope.file = {};
    scope.cached = false;
    editing.checkAccess();
    return result;
  };
  get('Remember')!.click();
  await waitForView(() => !scope.cached && inputs().length === 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(view.text, /Create after deletion/);
  scope.cached = true;
  editing.checkAccess();
  await waitForView(() => inputs().length > 1);
  assert.equal(inputs()[0]!.value, '');
  assert.equal(editing(), false);
  assert.match(files.get(path)!, /- Create after deletion/);
});

test('memory identity catches same-revision replacement and separates unavailable metadata from unrelated indexing', async () => {
  const { bot, scope, inputs, view, host, files, editing, get, type } = await memoryEditor();
  const row = inputs()[1]!;
  type(row, '- Pending');
  get('Preview edit')!.click();
  const confirm = get('Confirm edit')!;
  const plan = (await bot.memory.page())!.preview('Old approval')!;
  const reads = scope.reads;
  host.note = () => null;
  for (let i = 0; i < 5; i++) editing.checkAccess();
  assert.equal(inputs()[1], row);
  assert.equal(scope.reads, reads);
  scope.file = {};
  editing.checkAccess();
  assert.equal(inputs().length, 0);
  await waitForView(() => inputs().length === 4);
  assert.equal(inputs()[1]!.value, '- Pending');
  assert.equal(get('Confirm edit'), undefined);
  await assert.rejects(plan.confirm(), /Access changed/);
  confirm.click();
  assert.equal(files.get(path), initial);
  scope.cached = false;
  for (let i = 0; i < 5; i++) assert.equal(editing.checkAccess(), false);
  assert.equal(inputs().length, 0);
  assert.doesNotMatch(view.text, /Existing|Pending/);
  scope.cached = true;
  scope.excluded = true;
  assert.equal(editing.checkAccess(), false);
  assert.equal(scope.reads, reads + 1);
  scope.excluded = false;
  editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.equal(inputs()[1]!.value, '- Pending');
});

test('a new memory revision refreshes a clean project heading without replacing a focused field, preview or edit', async () => {
  const { scope, files, view, inputs, get, editing, type } = await memoryEditor();
  const row = inputs()[3]!;
  view.ownerDocument.activeElement = row;
  files.set(path, initial.replace('Project · A', 'Project · Renamed'));
  scope.revision = 'renamed';
  editing.checkAccess();
  assert.equal(inputs()[3], row);
  assert.equal(scope.reads, 1);
  view.ownerDocument.activeElement = null;
  get('Delete entry')!.click();
  editing.checkAccess();
  assert.ok(get('Confirm deletion'));
  assert.equal(scope.reads, 1);
  get('Cancel')!.click();
  for (let i = 0; i < 5; i++) editing.checkAccess();
  await waitForView(() => view.text.includes('Project · Renamed'));
  assert.equal(scope.reads, 2);
  assert.doesNotMatch(view.text, /Project · A/);
  type(inputs()[0]!, 'Local draft');
  files.set(path, initial);
  scope.revision = 'restored';
  editing.checkAccess();
  assert.equal(scope.reads, 2);
  assert.equal(inputs()[0]!.value, 'Local draft');
  get('Discard draft')!.click();
  await waitForView(() => view.text.includes('Project · A'));
  assert.equal(scope.reads, 3);
});

test('memory refresh cannot overwrite new input, reattach a stale read or remount a disconnected view', async () => {
  const { scope, host, files, view, inputs, editing, type, get } = await memoryEditor();
  const releases: (() => void)[] = [];
  host.memory!.read = async () => {
    const text = files.get(path)!;
    await new Promise<void>(resolve => releases.push(resolve));
    return text;
  };
  const step = () => new Promise(resolve => setImmediate(resolve));
  const field = inputs()[0]!;
  scope.revision = 'second';
  editing.checkAccess();
  type(field, 'Keep typing');
  releases.shift()!();
  await step();
  assert.equal(inputs()[0], field);
  assert.equal(field.value, 'Keep typing');
  for (const value of ['First restore', 'Last restore']) {
    scope.excluded = true;
    editing.checkAccess();
    files.set(path, initial.replace('Existing', value));
    scope.excluded = false;
    editing.checkAccess();
  }
  releases.pop()!();
  await step();
  assert.equal(inputs()[0]!.value, 'Keep typing');
  assert.match(view.text, /Last restore/);
  releases.pop()!();
  await step();
  assert.doesNotMatch(view.text, /First restore/);
  get('Preview preference')!.click();
  const remember = get('Remember')!;
  scope.excluded = true;
  editing.checkAccess();
  scope.excluded = false;
  editing.checkAccess();
  view.isConnected = false;
  releases.pop()!();
  remember.click();
  await step();
  assert.equal(inputs().length, 0);
  assert.doesNotMatch(view.text, /restore|Keep typing/);
  assert.doesNotMatch(files.get(path)!, /Keep typing/);
});

async function mountedMemoryPanel(language: ViewHost['language'] = () => 'en') {
  const f = await fixture();
  const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null }, contains: () => false,
    querySelector: () => null, removeClass() {} });
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    const child = create(options);
    return Object.defineProperty(child, 'isConnected', { get: () => root.children.includes(child) });
  };
  let notify: (() => void) | undefined;
  const host: Partial<ViewHost> = {
    language, observeStatusBar: () => undefined, setIcon() {},
    subscribe(listener) { notify = listener; return () => { notify = undefined; }; },
    chat: (_, actions) => ({ mount: actions.sessions, destroy() {}, refresh() {}, showConversations() {}, startConversation() {} })
  };
  const grant = f.state.grant;
  f.state.grant = null;
  const panel = new BotPanel({ contentEl: root } as unknown as ConstructorParameters<typeof BotPanel>[0],
    host as ViewHost, f.bot, new EventTarget());
  f.state.grant = grant;
  panel.mount();
  const get = (label: string) => root.all().find(el => el.tag === 'button' && el.text === label);
  return { f, root, panel, get, get notify() { return notify; } };
}

test('changing language in a daily review keeps its date and leaves other memory out', async () => {
  registerLabels();
  let locale: 'zh-CN' | 'en' = 'en';
  const { f, root, panel, get, notify } = await mountedMemoryPanel(() => locale);
  f.files.set(log('2026-12-20'), 'Earlier log');
  panel['show']('memory', undefined, '', undefined, undefined, undefined, '2026-12-20');
  await waitForView(() => !!get('Looks good'));
  assert.match(root.text, /Fact/);
  locale = 'zh-CN';
  notify!();
  await waitForView(() => !!get('\u90fd\u5bf9'));
  assert.match(root.text, /\u6838\u5bf9 2026-12-20 \u7684\u8bb0\u5fc6/);
  assert.doesNotMatch(root.text, /Existing|Project · A/);
  assert.equal(f.files.get(path), initial);
  panel.destroy();
});

test('panel notifications conceal active memory edits and guard navigation through an interrupted connection', async () => {
  const mounted = await mountedMemoryPanel();
  const { f, root, panel, get, notify } = mounted;
  get('Memory')!.click();
  await waitForView(() => !!get('Preview preference'));
  const field = root.querySelectorAll('input')[1]!;
  field.value = '- Local editing';
  field.dispatchEvent(new Event('input'));
  const connect = f.host.connections;
  f.host.connections = () => [];
  notify!();
  assert.equal(root.querySelectorAll('input').length, 0);
  panel.openDecisions();
  assert.match(root.text, /Finish or discard/);
  assert.doesNotMatch(root.text, /Existing|Local editing/);
  f.host.connections = connect;
  notify!();
  await waitForView(() => !!get('Preview preference'));
  assert.equal(root.querySelectorAll('input')[1]!.value, '- Local editing');
  get('Discard edit')!.click();
  panel.openDecisions();
  assert.ok(!get('Preview preference'));
  panel.destroy();
  assert.equal(mounted.notify, undefined);
  assert.equal(f.files.get(path), initial);
});

test('daily review keeps the selected entry and undo available after deletion, then closes without a write', async () => {
  const f = await fixture();
  const source = '## Your rules\n- Private\n## About you\n- Previous (You said · 2026-12-25)\n## Project · A\n- Selected (You said · ' + day + ')\n';
  f.files.set(path, source);
  const view = Object.assign(new ViewElement(), { isConnected: true });
  let closed = 0;
  const editing = memoryPage(view as unknown as HTMLElement, f.bot, { language: () => 'en' } as ViewHost, key => key,
    () => {}, '', undefined, day, () => {}, undefined, () => { closed++; });
  const get = (text: string) => view.all().find(item => item.tag === 'button' && item.text === text);
  await waitForView(() => !!get('Looks good'));
  assert.doesNotMatch(view.text, /Private|Previous/);
  const draft = view.querySelectorAll('input')[0]!;
  draft.value = 'Unfinished';
  draft.dispatchEvent(new Event('input'));
  assert.ok(get('Looks good')!.disabled && get('Open memory')!.disabled);
  get('Looks good')!.click();
  assert.equal(closed, 0);
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, log: false }));
  assert.equal(editing.checkAccess(), false);
  assert.equal(view.querySelectorAll('input').length, 0);
  assert.doesNotMatch(view.text, /Selected|Unfinished|2026-12-26/);
  assert.ok(await f.bot.confirm(await f.bot.review(choice), choice));
  editing.checkAccess();
  await waitForView(() => !!get('Looks good'));
  assert.equal(view.querySelectorAll('input')[0]!.value, 'Unfinished');
  assert.ok(get('Looks good')!.disabled && get('Open memory')!.disabled);
  get('Discard edit')!.click();
  get('Delete entry')!.click();
  get('Confirm deletion')!.click();
  await waitForView(() => !!get('Put back'));
  assert.match(view.querySelectorAll('del')[0]!.text, /Selected/);
  assert.doesNotMatch(view.text, /Private|Previous/);
  get('Put back')!.click();
  await waitForView(() => !get('Put back'));
  assert.equal(f.files.get(path), source);
  const before = [...f.files];
  const saves = f.state.saves;
  get('Looks good')!.click();
  assert.equal(closed, 1);
  assert.equal(f.state.saves, saves);
  assert.deepEqual([...f.files], before);
});

test('memory controls are locked while persistence is pending', async () => {
  const f = await fixture();
  const root = Object.assign(new ViewElement(), { isConnected: true });
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const submit = f.host.memory!.submit;
  f.host.memory!.submit = async (...args) => { await wait; return submit(...args); };
  memoryPage(root as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {}, 'A rule');
  await new Promise(resolve => setImmediate(resolve));
  const button = root.all().find(el => el.text === 'Remember');
  assert.ok(button);
  button.click();
  const inputs = root.all().filter(el => el.tag === 'input');
  assert.ok(inputs.length > 1);
  assert.ok(inputs.every(el => el.disabled));
  finish();
  await new Promise(resolve => setImmediate(resolve));
});

import { planFact } from '../src/bot/memory-plan';
import { app } from './fixtures/bot-app';
test('synthetic memory planning requires an approved quote and protects manual and edited lines', () => {
  const plan = (text: string, used = 0, eligible = true) => planFact('关于你', [], day, used,
    [{ source: 'user', eligible, quote: '写提纲' }], text);
  assert.equal(plan('推断'), undefined);
  assert.equal(plan('写提纲', 5), undefined);
  assert.equal(plan('写提纲', 0, false), undefined);
  assert.equal(plan('写提纲', 4)?.used, 5);
  const first = plan('写提纲')!.rows[0]!;
  const old = { raw: 'Old', receipt: { date: '2026-11-01', original: 'Old' } };
  const edited = { ...old, raw: 'Edited' };
  const quote = '先写提纲再汇报';
  const next = planFact('关于你', [{ raw: 'x'.repeat(959) }, edited, first, old], day, 1,
    [{ source: 'user', eligible: true, quote }], quote, [2])!;
  assert.deepEqual(next.merged, [first.raw]);
  assert.equal(next.rows[1], edited);
  assert.deepEqual(planFact('关于你', [first, old, { raw: 'x'.repeat(964) }], day, 1,
    [{ source: 'user', eligible: true, quote }], quote)?.removed, ['Old', first.raw]);
});

test('explicit undo under fresh memory permission works without reviving stale approvals', async () => {
  const f = await fixture();
  const page = (await f.bot.memory.page())!;
  const id = await page.preview('Skip this area')!.confirm();
  await f.bot.confirm(await f.bot.review(), { ...choice, memory: false });
  assert.equal(await page.undo(id), false);
  assert.ok(await f.bot.confirm(await f.bot.review(choice), choice));
  assert.equal(await page.undo(id), false);
  assert.ok(await (await f.bot.memory.page())!.undo(id));
  assert.equal(f.files.get(path), initial);
});

test('crash immediately after durable done status still delivers the journal exactly once', async () => {
  const f = await fixture();
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(item => item.status === 'done')) throw Error('crash');
  };
  await assert.rejects((await f.bot.memory.page())!.preview('Preference')!.confirm(), /crash/);
  f.engine.saveRecord = save;
  for (let i = 0; i < 2; i++) {
    f.restart();
    await f.runtime.recover();
    assert.equal(f.files.get(log(day))?.split('Added a line').length, 2);
  }
});

test('a draft on a renumbered duplicate remains recoverable and discardable', async () => {
  const f = await fixture();
  f.files.set(path, '## About you\n- A\n- A\n');
  const root = Object.assign(new ViewElement(), { isConnected: true });
  const blocked = memoryPage(root as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {});
  await new Promise(resolve => setImmediate(resolve));
  const second = root.all().filter(el => el.tag === 'input')[2]!;
  second.value = '- Unfinished';
  second.dispatchEvent(new Event('input'));
  root.all().find(el => el.text === 'Delete entry')!.click();
  root.all().find(el => el.text === 'Confirm deletion')!.click();
  for (let i = 0; i < 100 && !root.text.includes('- Unfinished'); i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(blocked(), true);
  assert.ok(root.text.includes('- Unfinished'));
  root.all().filter(el => el.text === 'Discard edit').at(-1)!.click();
  assert.equal(blocked(), false);
  assert.equal(f.files.get(path), '## About you\n- A\n');
});

test('memory refresh retains other row edits and unsaved preference input', async () => {
  const f = await fixture();
  const root = Object.assign(new ViewElement(), { isConnected: true });
  memoryPage(root as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {});
  await new Promise(resolve => setImmediate(resolve));
  const fields = () => root.all().filter(el => el.tag === 'input');
  for (const [i, value] of ['Unfinished', '- Changed', '- Keep'].entries()) {
    fields()[i]!.value = value;
    fields()[i]!.dispatchEvent(new Event('input'));
  }
  root.all().find(el => el.text === 'Preview edit')!.click();
  root.all().find(el => el.text === 'Confirm edit')!.click();
  for (let i = 0; i < 50 && !root.text.includes('Memory updated.'); i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fields().slice(0, 3).map(el => el.value), ['Unfinished', '- Changed', '- Keep']);
});

test('undo never replaces a surviving duplicate after the edited memory row was removed manually', async () => {
  const f = await fixture();
  f.files.set(path, '## About you\n- A\n- B\n');
  const page = (await f.bot.memory.page())!;
  const id = await page.preview('- B', { title: 'About you', line: 1 })!.confirm();
  const survivor = '## About you\n- B\n';
  f.files.set(path, survivor);
  assert.equal(await (await f.bot.memory.page())!.undo(id), false);
  assert.equal(f.files.get(path), survivor);
});

test('a pending journal fact survives seven-day undo pruning without retaining the memory credential', async () => {
  const f = await fixture();
  const db = f.host.databases;
  f.host.databases = () => undefined;
  await (await f.bot.memory.page())!.preview('Preference')!.confirm();
  assert.equal(f.files.has(log(day)), false);
  f.host.databases = db;
  const { pruneRuns } = await import('../src/engine/runs');
  const pruned = pruneRuns(f.runtime.activeRuns(), Date.parse(day) + 8 * 86400000);
  assert.equal(pruned.changeSets.length, 0);
  f.runtime.load(pruned);
  await f.runtime.recover();
  assert.equal(f.files.get(log(day))?.split('Added a line').length, 2);
});

test('recovery after interrupted removal keeps an identical user-authored preference', async () => {
  const f = await fixture();
  const id = await (await f.bot.memory.page())!.preview('Preference')!.confirm();
  const survivor = f.files.get(path)!;
  f.files.set(path, survivor.replace('## About', '- Preference\r\n## About'));
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    if (Object.values(record.items).some(item => item.undo === 'done')) throw Error('crash');
    await save(record);
  };
  await assert.rejects((await f.bot.memory.page())!.undo(id), /crash/);
  assert.equal(f.files.get(path), survivor);
  f.engine.saveRecord = save;
  f.restart();
  await f.runtime.recover();
  assert.equal(f.files.get(path), survivor);
});

test('both durable queues follow companion-folder migration without replaying a fact', async () => {
  const f = await fixture();
  f.state.logFail = true;
  await f.bot.memory.logs.record('brief');
  const db = f.host.databases;
  f.host.databases = () => undefined;
  await (await f.bot.memory.page())!.preview('Preference')!.confirm();
  f.host.databases = db;
  const moved = log(day).replace('Support/', '99-Tangrow/');
  f.host.memory!.path = date => date ? moved : path;
  const allow = f.engine.allowMemory!;
  f.engine.allowMemory = (file, content, grant, journal) => journal ? file === moved && grant === f.bot.access(true) : allow(file, content, grant, journal);
  for (let i = 0; i < 2; i++) {
    await f.runtime.recover();
    await f.bot.memory.logs.flush();
  }
  assert.equal(f.files.has(log(day)), false);
  for (const text of ['Prepared a brief', 'Added a line']) assert.equal(f.files.get(moved)?.split(text).length, 2);
});

test('a serialized undo interrupted before replace resumes only from the persisted preimage', async () => {
  const f = await fixture();
  const id = await (await f.bot.memory.page())!.preview('Preference')!.confirm();
  f.files.set(path, f.files.get(path) + ' unrelated');
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(item => item.undo === 'writing')) throw Error('before replace');
  };
  await assert.rejects((await f.bot.memory.page())!.undo(id), /before replace/);
  assert.match(f.files.get(path)!, /Preference/);
  f.engine.saveRecord = save;
  f.runtime.load(JSON.parse(JSON.stringify(f.runtime.toJSON())));
  await f.runtime.recover();
  assert.equal(f.files.get(path), initial + ' unrelated');
});

async function automatic() {
  const f = await fixture();
  const { host, files, runtime } = f;
  host.ownerTrial = true;
  const read = host.loadLocal;
  const write = host.saveLocal;
  const storage = new Map<string, unknown>();
  host.loadLocal = key => key === 'tangrow-bot-v1' ? read(key) : storage.get(key);
  host.saveLocal = (key, value) => key === 'tangrow-bot-v1' ? write(key, value) : void storage.set(key, value);
  host.memory!.owned = () => runtime.changeSets().flatMap(({ record }) => {
    const c = record.changes[0];
    return record.state === 'applied' && c?.kind === 'update-bot-memory' && c.fact && c.replacement
      ? [{ id: c.fact.id, day: c.fact.day, raw: c.replacement, section: c.section, line: c.line }] : [];
  });
  host.memory!.device = () => 'fixture-device';
  host.memory!.persistSource = async (row, body, valid) => valid() && f.engine.split(files.get(row.path)!).body === body;
  host.memory!.fileVersion = () => 'same-stat';
  host.memory!.sourceStamp = file => files.get(file);
  host.memory!.source = async row => f.engine.split(files.get(row.path)!).body;
  const index = host.index;
  const row = { path: 'Work/A.md', line: 0, original: '- [ ] Write #bot 📅 2026-12-26' };
  files.set(row.path, row.original);
  const tasks = [{ path: row.path, line: row.line, text: row.original.slice(6), done: false }];
  host.index = () => ({ ...index(), projects: [{ name: 'A', path: 'Work', status: 'open', tasks, notePath: null, notes: [] }],
    tasks, original: () => files.get(row.path) });
  host.note = () => ({ revision: 'v1', exclusions: index().exclusions });
  const enable = { ...choice, autoMemory: true };
  assert.equal(f.bot.facts.capture(), undefined);
  assert.ok(await f.bot.confirm(await f.bot.review(), enable));
  assert.ok(await (await f.bot.memory.page())!.unconfirmed.get('Project · A')!.confirm());
  return { ...f, enable, row, storage };
}

async function renamedFixture(folder = true) {
  const f = await automatic();
  const { host, files } = f;
  const { storage } = f;
  const oldPath = folder ? 'Work/Atlas' : 'Work/Atlas.md';
  const newPath = folder ? 'Work/Harbor' : 'Work/Harbor.md';
  const active = { name: 'Harbor', path: newPath, status: 'open', tasks: [], notePath: folder ? null : newPath, notes: [] };
  if (!folder) files.set(newPath, '# Harbor');
  const projects = [active];
  const index = host.index;
  host.index = () => ({ ...index(), projects });
  host.currentFields = async () => ({ fields: {} });
  const body = '## Your rules\r\n- Keep it short.\r\n\r\n## Project · Atlas  \r\n- Review the outline.\r\n';
  files.set(path, body);
  const prior = { ...active, name: 'Atlas', path: oldPath, notePath: folder ? null : oldPath };
  if (!folder) files.set(oldPath, '# Atlas');
  projects[0] = prior;
  assert.ok(await (await f.bot.memory.page())!.unconfirmed.get('Project · Atlas')!.confirm());
  projects[0] = active;
  if (!folder) files.delete(oldPath);
  const visible = async (name: string) => {
    const access = new LookupAccess(host, () => ({ folders: [], channel: 'main', memory: true, log: true,
      historyFolder: 'Support' }), new AbortController().signal);
    const source = await access.require(path);
    await access.verify();
    return memoryPreview(source.body, new Set([name]), false).join('\n');
  };
  const rename = (sameItem = () => true) => f.bot.projectRenamed('Work', oldPath, newPath, folder, sameItem);
  const reuse = () => projects.push({ ...active, name: 'Atlas', path: oldPath, notePath: null, status: 'open' });
  return { ...f, body, rename, reuse, visible, active, storage };
}

async function syncedProject(legacy = false) {
  const f = await automatic();
  const { files, host, bot } = f;
  const index = host.index;
  const project = (name: string) => ({
    name, path: 'Work/' + name + '.md', notePath: 'Work/' + name + '.md', status: 'open', tasks: [], notes: []
  });
  const projects = [project('Atlas')];
  const ids = new Map<string, string>();
  const fields = (file: string) => ids.has(file) ? { tangrow_id: ids.get(file), tangrow_status: 'open' } : { tangrow_status: 'open' };
  const add = (name: string, id?: string) => {
    const item = project(name);
    projects.push(item);
    files.set(item.path, '# ' + name);
    if (id) ids.set(item.path, id);
    return item;
  };
  files.set(projects[0]!.path, '# Atlas');
  if (!legacy) ids.set(projects[0]!.path, crypto.randomUUID());
  host.index = () => ({ ...index(), projects, notes: index().notes.map(n => ids.has(n.path) ? { ...n, fields: fields(n.path) } : n) });
  host.note = file => files.has(file) ? { revision: ids.get(file) ?? 'v1', exclusions: index().exclusions, fields: fields(file) } : null;
  host.currentFields = async file => ({ fields: fields(file) });
  host.memory!.identify = async (file, id, valid, remember) => {
    if (ids.has(file) || !valid()) return false;
    const before = files.get(file);
    ids.set(file, id);
    const current = () => ids.get(file) === id && files.get(file) === before;
    remember({ current, restore: async allowed => allowed() && current() && ids.delete(file) });
    return true;
  };
  const before = '## Your rules\r\n- Short\r\n## About you\r\n';
  const body = before + '## Project · Atlas  \r\n- Review the outline.\r\n';
  files.set(path, body);
  const confirm = async () => (await bot.memory.page())!.unconfirmed.get('Project · Atlas')!;
  const move = async (name: string) => {
    const [old] = projects.splice(0, 1);
    const id = ids.get(old!.path);
    files.delete(old!.path);
    ids.delete(old!.path);
    const next = add(name, id);
    await bot.projectRenamed('Work', old!.path, next.path, false, () => true);
  };
  const read = async (file = path) => {
    const other = new LookupAccess({ ...host, loadLocal: () => undefined },
      () => ({ folders: [], channel: 'main', memory: true, log: true, historyFolder: 'Support' }), new AbortController().signal);
    const source = await other.require(file);
    await other.verify();
    assert.doesNotMatch(source.body, /tangrow_bot_project|tangrow_id/);
    return source.body;
  };
  return { ...f, projects, ids, add, move, confirm, read, before, body };
}

test('a folder without a canonical note cannot inherit a local confirmation from another vault session or object', async () => {
  const f = await automatic();
  const index = f.host.index;
  let folder: object | null = {};
  f.host.index = () => ({ ...index(), projectObject: () => folder });
  const confirm = async () => (await f.bot.memory.page())!.unconfirmed.get('Project · A')!;
  const read = async () => {
    const access = new LookupAccess(f.host, () => ({ folders: [], channel: 'main', memory: true, log: true,
      historyFolder: 'Support' }), new AbortController().signal);
    const source = await access.require(path);
    await access.verify();
    return source.body;
  };
  const pending = await confirm();
  assert.equal(pending.synced, false);
  assert.ok(await pending.confirm());
  assert.match(await read(), /- Test/);
  assert.equal(await confirm(), undefined);
  folder = {};
  assert.doesNotMatch(await read(), /- Test/);
  const stale = await confirm();
  folder = null;
  assert.equal(await stale.confirm(), false);
  assert.doesNotMatch(await read(), /- Test/);
  assert.equal(await confirm(), undefined);
});

test('an invalid or duplicate project id never falls back to local learning, display or confirmation', async () => {
  for (const mode of ['duplicate', 'invalid', 'stale cache']) {
    const f = await syncedProject();
    const file = f.projects[0]!.path;
    if (mode === 'duplicate') f.add('Other', f.ids.get(file));
    if (mode === 'invalid') f.ids.set(file, 'bad');
    if (mode === 'stale cache') {
      f.ids.delete(file);
      f.host.currentFields = async () => ({ fields: { tangrow_id: 'bad' } });
      assert.equal(await (await f.confirm()).confirm(), false);
    } else assert.equal(await f.confirm(), undefined);
    assert.doesNotMatch(await f.read(), /Review the outline/);
    f.files.set(path, f.before);
    assert.equal(await decide(f.bot, 'Atlas', 'train'), undefined);
    assert.equal(f.files.get(path), f.before);
    assert.equal(f.files.has(log(day)), false);
  }
});

test('a heading that cannot hold a marker never causes a legacy project id write', async () => {
  const f = await syncedProject(true);
  f.projects[0]!.name = 'Phase #2';
  const body = f.body.replace('Atlas', 'Phase #2');
  f.files.set(path, body);
  const pending = (await f.bot.memory.page())!.unconfirmed.get('Project · Phase #2');
  if (pending) assert.equal(await pending.confirm(), false);
  assert.equal(f.ids.size, 0);
  assert.equal(f.files.get(path), body);
});

test('an interrupted two-note confirmation announces a possible partial write and reuses the project id on retry', async () => {
  for (const mode of ['cache', 'conflict', 'error']) {
    const f = await syncedProject(true);
    const port = f.host.memory!;
    const identify = port.identify!;
    const submit = port.submit;
    port.identify = async (...args) => {
      assert.ok(await identify(...args));
      if (mode === 'cache') return 'check';
      if (mode === 'conflict') f.files.set(path, f.body + '- New manual row\r\n');
      return true;
    };
    if (mode === 'error') port.submit = async () => { throw new Error('cannot write memory'); };
    const first = await f.confirm();
    assert.equal(await first.confirm(), 'check');
    assert.equal(await first.confirm(), false);
    const id = f.ids.get(f.projects[0]!.path);
    assert.ok(id);
    assert.doesNotMatch(await f.read(), /Review the outline/);
    port.identify = async () => assert.fail('never assign a second id');
    port.submit = submit;
    const retry = await f.confirm();
    assert.equal(retry.identify, undefined);
    assert.equal(await retry.confirm(), true);
    assert.equal(f.ids.get(f.projects[0]!.path), id);
    assert.match(await f.read(), /Review the outline/);
    if (mode === 'conflict') assert.match(await f.read(), /New manual row/);
  }
});

test('unlinking keeps the visible section and does not reopen receipts even on a frozen clock', async () => {
  const f = await syncedProject();
  f.host.automatic = { now: () => new Date(day + 'T09:00:00.000'), desktop: () => true, quiet: () => false, watch: () => () => {} };
  const note = f.projects[0]!.path;
  const id = f.ids.get(note);
  assert.ok(await (await f.confirm()).confirm());
  const reference = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
  const line = '- 10:32:30.123 Added memory · Project · Atlas: Old detail';
  f.files.set(log(day), '## Recorded\n' + line + journalTag(reference, day, line));
  assert.match(await f.read(log(day)), /Old detail/);
  const unlink = (await f.bot.memory.page())!.disconnects.get('Project · Atlas')!;
  assert.equal(unlink.restore, undefined);
  assert.equal(await unlink.disconnect(true), false);
  assert.equal(await unlink.disconnect(false), true);
  assert.equal(await unlink.disconnect(false), false);
  assert.equal(f.ids.get(note), id);
  const after = projectReferences(f.files.get(path)!);
  assert.equal(after.body, f.body);
  assert.equal(after.refs.get('Atlas'), unlinkedProject);
  assert.doesNotMatch(await f.read(), /Review the outline/);
  assert.doesNotMatch(await f.read(log(day)), /Old detail/);
  assert.deepEqual((await f.bot.memory.page())!.receipts, []);
  assert.ok(await (await f.confirm()).confirm());
  assert.notEqual(projectReferences(f.files.get(path)!).refs.get('Atlas'), reference);
  assert.match(await f.read(), /Review the outline/);
  assert.doesNotMatch(await f.read(log(day)), /Old detail/);
});

test('a pending unlink cannot follow a moved or replaced project while its memory is unchanged', async () => {
  const f = await syncedProject();
  const index = f.host.index;
  const note = f.projects[0]!.path;
  let instance: object | null = {};
  f.host.index = () => ({ ...index(), projectObject: file => file === note ? instance : null });
  assert.equal(await (await f.confirm()).confirm(), true);
  const body = f.files.get(path);
  const action = (await f.bot.memory.page())!.disconnects.get('Project · Atlas')!;
  const original = instance;
  for (const replacement of [null, {}]) {
    instance = replacement;
    assert.equal(await action.disconnect(false), false);
    assert.equal(f.files.get(path), body);
  }
  instance = original;
  const read = f.host.memory!.read;
  f.host.memory!.read = async (...args) => {
    const result = await read(...args);
    instance = null;
    return result;
  };
  assert.equal(await action.disconnect(false), false);
  assert.equal(f.files.get(path), body);
});

async function folderProject(legacy: boolean) {
  const f = await syncedProject(legacy);
  const project = f.projects[0]!;
  const folder = 'Work/Atlas';
  const note = folder + '/Atlas.md';
  f.files.delete(project.path);
  f.files.set(note, '# Atlas');
  if (!legacy) f.ids.set(note, f.ids.get(project.path)!);
  f.ids.delete(project.path);
  Object.assign(project, { path: folder, notePath: note });
  const parent = {};
  let file = {};
  const index = f.host.index;
  f.host.index = () => ({ ...index(), projectObject: p => p === folder ? parent : p === note ? file : null });
  return { f, project, folder, note, replace: () => { file = {}; } };
}

test('binding requires the reviewed note inside the project folder even when the ID and revision match', async () => {
  for (const legacy of [true, false]) {
    const { f, replace } = await folderProject(legacy);
    const before = [...f.files];
    const ids = [...f.ids];
    const bind = await f.confirm();
    replace();
    assert.equal(await bind.confirm(), false);
    assert.deepEqual([...f.files], before);
    assert.deepEqual([...f.ids], ids);
    assert.equal(await (await f.confirm()).confirm(), true);
  }
});

test('a pending unlink pins the canonical note and its ID inside an unchanged folder', async () => {
  for (const change of ['replacement', 'new ID', 'missing ID', 'duplicate ID', 'new canonical path', 'during read', 'stale cache', 'during write']) {
    const { f, project, folder, note, replace } = await folderProject(true);
    assert.equal(await (await f.confirm()).confirm(), true);
    const action = (await f.bot.memory.page())!.disconnects.get('Project · Atlas')!;
    assert.equal(action.restore, note);
    const local = [...f.storage];
    if (change === 'duplicate ID') f.add('Other', f.ids.get(note));
    const before = [...f.files];
    if (change === 'replacement') replace();
    if (change === 'new ID') f.ids.set(note, crypto.randomUUID());
    if (change === 'missing ID') f.ids.delete(note);
    const id = f.ids.get(note);
    if (change === 'new canonical path') project.notePath = folder + '/README.md';
    if (change === 'during read') {
      const read = f.host.memory!.read;
      f.host.memory!.read = async (...args) => {
        const result = await read(...args);
        replace();
        return result;
      };
    }
    if (change === 'stale cache') {
      const fields = { tangrow_id: crypto.randomUUID() };
      const inspect = f.host.note;
      f.host.note = p => p === note ? { ...inspect(p)!, fields } : inspect(p);
      f.host.currentFields = async () => ({ fields });
    }
    if (change === 'during write') {
      const write = f.engine.writeFact!;
      f.engine.writeFact = async (...args) => { replace(); return write(...args); };
      assert.equal(await action.disconnect(true), 'check');
      assert.equal(f.ids.get(note), id);
      assert.deepEqual([...f.files], before);
      continue;
    }
    if (change !== 'during read' && change !== 'stale cache') assert.equal(action.sameProject?.(), false, change);
    assert.equal(await action.disconnect(false), false, change);
    assert.equal(await action.disconnect(true), false, change);
    assert.deepEqual([...f.files], before, change);
    assert.deepEqual([...f.storage], local, change);
    assert.equal(f.ids.get(note), id, change);
  }
});

test('an open unlink avoids rescanning a stable index and rechecks live restrictions before writing', async () => {
  const f = await syncedProject();
  assert.equal(await (await f.confirm()).confirm(), true);
  const project = f.projects[0]!;
  const index = f.host.index;
  let revision = 0;
  let scans = 0;
  f.host.indexRevision = () => String(revision);
  f.host.index = () => { scans++; return index(); };
  const action = (await f.bot.memory.page())!.disconnects.get('Project · Atlas')!;
  assert.equal(action.sameProject?.(), true);
  const count = scans;
  for (let i = 0; i < 8; i++) assert.equal(action.sameProject?.(), true);
  assert.equal(scans, count);
  revision++;
  assert.equal(action.sameProject?.(), true);
  assert.equal(scans, count + 1);
  const id = f.ids.get(project.notePath)!;
  const before = [...f.files];
  const local = [...f.storage];
  f.host.currentFields = async () => ({ fields: { tangrow_id: id, tangrow_ai: false } });
  assert.equal(await action.disconnect(false), false);
  assert.deepEqual([...f.files], before);
  assert.deepEqual([...f.storage], local);
  f.add('Other', id);
  revision++;
  assert.equal(action.sameProject?.(), false);
});

test('unlink can undo only this session’s exact ID addition, including after a partial write', async () => {
  for (const mode of ['also undo', 'keep', 'partial', 'retried', 'later edit', 'restart', 'blocked']) {
    const f = await syncedProject(true);
    const note = f.projects[0]!.path;
    const port = f.host.memory!;
    const submit = port.submit;
    const failed = mode === 'partial' || mode === 'retried';
    if (failed) port.submit = async () => { throw new Error('disk'); };
    assert.equal(await (await f.confirm()).confirm(), failed ? 'check' : true);
    const id = f.ids.get(note);
    assert.ok(id);
    port.submit = submit;
    if (mode === 'retried') assert.equal(await (await f.confirm()).confirm(), true);
    const bot = mode === 'restart' ? f.restart() : f.bot;
    const action = (await bot.memory.page())!.disconnects.get('Project · Atlas')!;
    assert.equal(action.linked, mode !== 'partial');
    if (mode === 'restart') {
      assert.equal(action.restore, undefined);
      assert.equal(await action.disconnect(true), false);
    } else assert.equal(action.restore, note);
    if (mode === 'later edit') f.files.set(note, '# Hand edited');
    if (mode === 'blocked') f.files.set(path, f.files.get(path)! + '- Changed\n');
    const remove = mode !== 'keep' && mode !== 'restart';
    assert.equal(await action.disconnect(remove), mode === 'later edit' ? 'retained' : mode !== 'blocked');
    assert.equal(f.ids.get(note), remove && ['also undo', 'partial', 'retried'].includes(mode) ? undefined : id);
    assert.equal(f.files.get(note), mode === 'later edit' ? '# Hand edited' : '# Atlas');
    if (mode === 'blocked') assert.match(await f.read(), /Review the outline/);
    else assert.doesNotMatch(await f.read(), /Review the outline/);
    if (mode === 'keep') {
      const recovery = (await bot.memory.page())!.disconnects.get('Project · Atlas')!;
      assert.equal(recovery.linked, false);
      assert.equal(recovery.restore, note);
      assert.equal(await recovery.disconnect(false), false);
      assert.equal(await recovery.disconnect(true), true);
      assert.equal(f.ids.has(note), false);
      assert.equal((await bot.memory.page())!.disconnects.has('Project · Atlas'), false);
      assert.doesNotMatch(await f.read(), /Review the outline/);
    }
  }
});

test('a synchronized unlink blocks older device-local approvals and local unlink never edits a note', async () => {
  const f = await automatic();
  const read = async () => {
    const access = new LookupAccess(f.host, () => ({ folders: [], channel: 'main', memory: true, log: true,
      historyFolder: 'Support' }), new AbortController().signal);
    return (await access.require(path)).body;
  };
  const body = f.files.get(path)!;
  const title = 'Project · A';
  const action = (await f.bot.memory.page())!.disconnects.get(title)!;
  assert.equal(action.synced, false);
  assert.equal(await action.disconnect(false), true);
  assert.equal(f.files.get(path), body);
  assert.doesNotMatch(await read(), /- Test/);
  assert.ok(await (await f.bot.memory.page())!.unconfirmed.get(title)!.confirm());
  assert.match(await read(), /- Test/);
  f.files.set(path, body.replace('Project · A', 'Project · A <!-- tangrow_bot_project:v1:unlinked -->'));
  assert.doesNotMatch(await read(), /- Test/);
  assert.equal((await f.bot.memory.page())!.unconfirmed.has(title), false);
});

test('a verified project binding follows the same note across devices and a round trip, preserving the original lines', async () => {
  for (const legacy of [false, true]) {
    const f = await syncedProject(legacy);
    assert.doesNotMatch(await f.read(), /Review the outline/);
    const pending = await f.confirm();
    assert.equal(!!pending.identify, legacy);
    assert.ok(pending.synced);
    assert.ok(await pending.confirm());
    assert.equal(await f.confirm(), undefined);
    const visible = () => projectReferences(f.files.get(path)!);
    assert.equal(visible().body, f.body);
    const owner = visible().refs.get('Atlas')!.slice(0, 64);
    assert.match(await f.read(), /Review the outline/);
    await f.move('Harbor');
    assert.equal(visible().body, f.body.replace('Atlas', 'Harbor'));
    assert.equal(visible().refs.get('Harbor')!.slice(0, 64), owner);
    assert.match(await f.read(), /Harbor.*Review the outline/s);
    await f.move('Atlas');
    assert.equal(visible().body, f.body);
    assert.equal(visible().refs.get('Atlas')!.slice(0, 64), owner);
    assert.match(await f.read(), /Atlas.*Review the outline/s);
    assert.deepEqual((await f.bot.memory.page())!.receipts, []);
  }
});

test('a folder rename can finish through the same canonical file moving during validation or write', async () => {
  for (const stage of ['fields', 'missing', 'read', 'write', 'replaced', 'new id', 'edited', 'excluded', 'ambiguous', 'paused']) {
    const f = await syncedProject();
    assert.ok(await (await f.confirm()).confirm());
    const { host, bot, files, ids } = f;
    const before = files.get(path)!;
    const project = f.projects[0]!;
    const id = ids.get(project.path)!;
    const former = 'Work/Harbor/Atlas.md';
    const next = 'Work/Harbor/Harbor.md';
    const move = (from: string, to: string, value: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
      ids.delete(from);
      ids.set(to, value);
    };
    move(project.path, former, id);
    Object.assign(project, { name: 'Harbor', path: 'Work/Harbor', notePath: former, status: 'unknown' });
    const file = {};
    const index = host.index;
    let ready = true;
    host.index = () => ({ ...index(), ready, projectObject: p => p === next && stage === 'replaced' ? {} : file });
    const port = host.memory!;
    port.settle = async () => { ready = true; };
    port.fileVersion = p => p === next && stage === 'edited' ? 'changed' : 'same-stat';
    const finish = () => {
      move(former, next, stage === 'new id' ? crypto.randomUUID() : id);
      Object.assign(project, { notePath: next, status: 'open' });
      if (stage === 'ambiguous') f.add('ATLAS', crypto.randomUUID());
      if (stage === 'paused') f.storage.set('tangrow-bot-schedule-v1',
        { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
    };
    const fields = host.currentFields!;
    host.currentFields = async p => {
      if (p === former && stage === 'missing') { finish(); ready = false; throw new Error('old path gone'); }
      if (p === former && (stage === 'fields' || stage === 'excluded')) { finish(); return null; }
      if (p === next && stage === 'excluded') return { fields: { tangrow_id: id, tangrow_ai: false } };
      return fields(p);
    };
    const read = port.read;
    port.read = async (...args) => {
      if (files.has(former) && stage !== 'write') { finish(); ready = false; }
      return read(...args);
    };
    const write = f.engine.writeFact!;
    f.engine.writeFact = async (...args) => {
      if (stage === 'write') finish();
      return write(...args);
    };
    await bot.projectRenamed('Work', 'Work/Atlas', 'Work/Harbor', true, () => true);
    const moved = ['fields', 'missing', 'read', 'write'].includes(stage);
    if (moved) assert.equal(projectReferences(files.get(path)!).body, f.body.replace('Atlas', 'Harbor'), stage);
    else assert.equal(files.get(path), before, stage);
    assert.equal((await f.read()).includes('Review the outline'), moved, stage);
  }
});

test('a late old heading cannot be rebound or duplicated by a decision under the current project name', async () => {
  const f = await syncedProject();
  assert.ok(await (await f.confirm()).confirm());
  const original = f.files.get(path)!;
  await f.move('Harbor');
  const current = f.files.get(path)!;
  f.files.set(path, original);
  assert.equal(await decide(f.bot, 'Harbor', 'boat'), undefined);
  assert.equal(f.files.get(path), original);
  f.files.set(path, original + '## Project · Harbor\r\n- Later line\r\n');
  assert.equal((await f.bot.memory.page())!.unconfirmed.get('Project · Harbor'), undefined);
  f.files.set(path, original + current.slice(f.before.length).replace('Review the outline', 'Later line'));
  assert.doesNotMatch(await f.read(), /Review the outline|Later line/);
  assert.equal(await decide(f.bot, 'Harbor', 'boat'), undefined);
});

test('two stale headings reserve the project id for both binding and id recovery', async () => {
  const f = await syncedProject(true);
  assert.equal(await (await f.confirm()).confirm(), true);
  const marked = f.files.get(path)!.slice(f.before.length);
  const current = 'Project · Atlas';
  assert.equal(await (await f.bot.memory.page())!.disconnects.get(current)!.disconnect(false), true);
  const unlinked = f.files.get(path)!;
  const occupied = marked.replace('Atlas', 'Harbor') + marked.replace('Atlas', 'Birch');
  for (const body of [f.body, unlinked]) {
    f.files.set(path, body + occupied);
    const page = (await f.bot.memory.page())!;
    assert.equal(page.unconfirmed.has(current), false);
    assert.equal(page.disconnects.has(current), false);
    assert.equal(f.files.get(path), body + occupied);
  }
  f.files.set(path, unlinked);
  const page = (await f.bot.memory.page())!;
  assert.ok(page.unconfirmed.has(current));
  assert.ok(page.disconnects.get(current)?.restore);
});

test('the old name cannot authorize a new project when paused, deleted, copied or synced out of order', async () => {
  for (const mode of ['paused', 'deleted', 'copied', 'old memory', 'new memory', 'no id']) {
    const f = await syncedProject();
    assert.ok(await (await f.confirm()).confirm());
    const marked = f.files.get(path)!;
    const old = f.projects[0]!.path;
    const id = f.ids.get(old)!;
    if (mode === 'copied') f.add('Other', id);
    if (mode === 'no id') f.ids.delete(old);
    if (mode === 'deleted') {
      f.bot.projectDeleted('Work', old, false);
      f.ids.set(old, crypto.randomUUID());
    }
    if (mode === 'paused') f.storage.set('tangrow-bot-schedule-v1', { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
    if (mode === 'paused' || mode === 'old memory') {
      await f.move('Harbor');
      if (mode === 'old memory') f.files.set(path, marked);
      assert.equal(f.files.get(path), marked);
      f.add('Atlas', crypto.randomUUID());
    }
    if (mode === 'new memory') f.files.set(path, marked.replace('Atlas', 'Harbor'));
    assert.doesNotMatch(await f.read(), /Review the outline/, mode);
    assert.equal(await f.confirm(), undefined, mode);
  }
});

test('project logs require the exact binding, date and line even when sync or device clocks run late', async () => {
  const f = await syncedProject();
  assert.ok(await (await f.confirm()).confirm());
  const reference = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
  const date = '2026-12-27';
  const file = log(date);
  const header = "## Today's events\n- Delivered\n## Recorded\n";
  const line = '- 23:59:59.999 Project · Atlas: detail';
  const bound = line + journalTag(reference, date, line);
  const other = (reference[0] === 'a' ? 'b' : 'a') + reference.slice(1);
  for (const stale of [line, line + journalTag(other, date, line), line + journalTag(reference, day, line),
    bound.replace('detail', 'detail changed'), bound.replace(':v1:', ':v2:'), bound.slice(0, -1), bound + journalTag(reference, date, line)]) {
    f.files.set(file, header + stale);
    const visible = await f.read(file);
    assert.match(visible, /Delivered/);
    assert.doesNotMatch(visible, /detail|tangrow_bot_log/);
    assert.equal(f.files.get(file), header + stale);
  }
  f.files.set(file, header + bound);
  assert.equal(await f.read(file), header + line);
  const access = new LookupAccess(f.host, () => ({ folders: [], channel: 'main', memory: true, log: true,
    historyFolder: 'Support' }), new AbortController().signal);
  assert.match((await access.require(file)).body, /detail/);
  f.ids.set(f.projects[0]!.path, crypto.randomUUID());
  assert.throws(() => access.verifyNow());
  assert.doesNotMatch(await f.read(file), /detail/);
});

test('bound Chinese details allow an unspaced full-width colon and reject mixed project labels and arrows', async () => {
  const f = await syncedProject();
  assert.ok(await (await f.confirm()).confirm());
  const reference = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
  const prefix = '- 00:00:00.000 ' + events.learned[1] + ' · \u9879\u76ee · Atlas';
  for (const detail of ['\uff1aPrivate', '\uff1a Private', ': Private', ':Private', '\uff1aPrivate: other',
    '\uff1aPrivate \u2192 Harbor', '\uff1aPrivate -> Harbor', '\uff1aPrivate \u9879\u76ee · Other', '\uff1aPrivate Project · Other']) {
    const line = prefix + detail;
    f.files.set(log(day), '## Recorded\r\n' + line + journalTag(reference, day, line));
    const visible = await f.read(log(day));
    assert.equal(visible.includes('Private'), ['\uff1aPrivate', '\uff1a Private', ': Private'].includes(detail), detail);
    assert.doesNotMatch(visible, /tangrow_bot_log/);
  }
});

test('legacy log queues preserve global habits with a unique source but never infer ownership of an example', async () => {
  const f = await syncedProject();
  const send = (id: string, event: JournalEvent['event'], time: string, value?: string) => f.runtime.appendJournal({
    grant: f.bot.access(true)!, day, path: log(day), id: id.repeat(32), event, time, value
  });
  await send('a', 'statement', '10:00:00.000');
  await send('a', 'learned', '10:00:01.000', 'read · in the morning');
  await send('b', 'decision', '10:00:02.000');
  await send('b', 'learned', '10:00:03.000', 'code · in the evening');
  await send('c', 'learned', '10:00:04.000', 'example · January');
  const visible = await f.read(log(day));
  assert.match(visible, /read · in the morning/);
  assert.doesNotMatch(visible, /code · in the evening|January|tangrow_bot_log/);
  assert.match(f.files.get(log(day))!, /code · in the evening[\s\S]*January/);
  await send('a', 'decision', '10:00:05.000');
  assert.doesNotMatch(await f.read(log(day)), /read · in the morning/);
});

test('actual project values carry their original binding through retry, correction and undo without adding project names', async () => {
  for (const create of [false, true]) {
    const f = await syncedProject();
    if (create) f.files.set(path, f.before);
    else assert.ok(await (await f.confirm()).confirm());
    const index = f.host.index;
    f.host.index = () => {
      const current = index();
      return { ...current, projects: current.projects.map(p => ({ ...p, tasks: current.tasks })) };
    };
    const write = f.host.memory!.log;
    const delayed: JournalEvent[] = [];
    f.host.memory!.log = async row => {
      if (row.event !== 'learned') return write(row);
      delayed.push(row);
      throw Error('offline');
    };
    assert.ok(await f.bot.facts.capture()!('Use the May example', f.row));
    const reference = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
    assert.equal(delayed[0]?.scope, reference);
    f.host.memory!.log = write;
    const bot = f.restart();
    await bot.memory.logs.flush();
    await write(delayed[0]!);
    await write({ ...delayed[0]!, scope: undefined });
    assert.equal(f.files.get(log(day))!.split('May').length, 2);
    assert.match(f.files.get(log(day))!, /example · May · tangrow_bot_log:v1:[a-f0-9]{64} · [a-f0-9]{32}$/mu);
    const visible = await f.read(log(day));
    assert.match(visible, /example · May/);
    assert.doesNotMatch(visible, /tangrow_bot_log|[a-f0-9]{64}/);
    const change = await bot.facts.capture()!('Use the June example', f.row);
    assert.ok(change);
    assert.match(await f.read(log(day)), /June · Previously: example · May/);
    const restarted = f.restart();
    assert.ok(await (await restarted.memory.page())!.undo(change.id));
    assert.match(await f.read(log(day)), /Undid recorded memory · example · June/);
    assert.ok(await restarted.facts.capture()!('I always code in the evening', f.row));
    assert.ok(await restarted.facts.capture()!('I always read in the morning'));
    assert.match(await f.read(log(day)), /code · in the evening/);
    const raw = f.files.get(log(day))!;
    const journalOnly = new LookupAccess(f.host, () => ({ folders: [], channel: 'main', memory: false, log: true,
      historyFolder: 'Support' }), new AbortController().signal);
    assert.doesNotMatch((await journalOnly.require(log(day))).body, /example ·|morning|evening|tangrow_bot_log/);
    assert.doesNotMatch(logFacts(raw).join('\n'), /example ·|morning|evening|tangrow_bot_log/);
    assert.doesNotMatch(raw, /Atlas|<!--|%%/);
    assert.ok(!raw.includes(reference));
    f.ids.set(f.projects[0]!.path, crypto.randomUUID());
    const other = await f.read(log(day));
    assert.match(other, /read · in the morning/);
    assert.doesNotMatch(other, /example ·|code · in the evening|tangrow_bot_log/);
    assert.equal(f.files.get(log(day)), raw);
  }
});

test('project values stay in the vault when only a local confirmation exists', async () => {
  const f = await automatic();
  assert.ok(await f.bot.facts.capture()!('Use the April example', f.row));
  assert.match(f.files.get(log(day))!, /example · April/);
  const lookup = new LookupAccess(f.host, () => ({ folders: [], channel: 'main', memory: true, log: true,
    historyFolder: 'Support' }), new AbortController().signal);
  const text = (await lookup.require(log(day))).body;
  assert.match(text, /Answered an assignment question/);
  assert.doesNotMatch(text, /April|tangrow_bot_log/);
});

test('an edited project or memory note invalidates outstanding confirmation before assigning an id', async () => {
  for (const mode of ['project', 'memory', 'exclusion']) {
    const f = await syncedProject(true);
    const pending = await f.confirm();
    if (mode === 'project') f.ids.set(f.projects[0]!.path, crypto.randomUUID());
    if (mode === 'memory') f.files.set(path, f.body + '- Manual change');
    if (mode === 'exclusion') f.host.currentFields = async () => ({ fields: { tangrow_ai: false } });
    assert.equal(await pending.confirm(), false);
    assert.equal(f.ids.size, Number(mode === 'project'));
    assert.equal(projectReferences(f.files.get(path)!).refs.size, 0);
  }
});

test('automatic project decisions carry a binding and undo after a round trip never removes the updated heading', async () => {
  const f = await syncedProject();
  f.files.set(path, f.before);
  const first = await decide(f.bot, 'Atlas', 'train');
  assert.ok(first);
  assert.match(await f.read(), /Atlas train/);
  f.state.day = '2026-12-27';
  await f.move('Harbor');
  await f.move('Atlas');
  assert.ok(await (await f.restart().memory.page())!.undo(first.id));
  const { refs, body } = projectReferences(f.files.get(path)!);
  assert.ok(refs.has('Atlas'));
  assert.equal(body, f.before + '## Project · Atlas\r\n');
});

async function projectFacts() {
  const f = await renamedFixture();
  const { active, host, engine } = f;
  active.name = 'Atlas';
  active.path = 'Work/Atlas';
  const index = host.index;
  const other = { ...active, name: 'Birch', path: 'Work/Birch' };
  host.index = () => {
    const current = index();
    return { ...current, projects: [...current.projects, other] };
  };
  f.files.set(path, f.body.replace('## Project', '## About you\r\n## Project'));
  let version = 0;
  const advance = () => String(++version);
  const write = engine.writeFact!;
  host.memory!.fileVersion = () => String(version);
  engine.writeFact = async (...args) => await write(...args) ? advance() : undefined;
  const move = () => {
    active.name = 'Harbor';
    active.path = 'Work/Harbor';
    return f.rename();
  };
  return { ...f, advance, move };
}

function decide(bot: NonNullable<ReturnType<typeof createBot>>, project: string, example: string) {
  const text = 'I decided to use the ' + project + ' ' + example + ' for chapter two';
  return bot.facts.capture()!(text, undefined, text);
}

test('undoing a correction and then its original decision keeps the renamed project heading', async () => {
  const f = await projectFacts();
  const before = f.files.get(path)!;
  const first = await decide(f.bot, 'Atlas', 'train');
  assert.ok(first);
  const original = f.runtime.changeSet(first.id)!.record;
  const learned = f.files.get(path)!;
  await f.move();
  const correction = await decide(f.restart(), 'Harbor', 'boat');
  assert.ok(correction);
  assert.ok(await (await f.restart().memory.page())!.undo(correction.id));
  assert.equal(f.files.get(path), learned.replace('Project · Atlas', 'Project · Harbor'));
  const page = (await f.restart().memory.page())!;
  assert.deepEqual(page.receipts, [first.id]);
  assert.ok(await page.undo(first.id));
  assert.equal(f.files.get(path), before.replace('Project · Atlas', 'Project · Harbor'));
  assert.deepEqual((await f.restart().memory.page())!.receipts, []);
  const undone = f.runtime.changeSet(first.id)!.record;
  assert.deepEqual(undone.changes, original.changes);
  const key = original.changes[0]!.id;
  assert.equal(undone.items[key]!.after, original.items[key]!.after);
});

test('undo across a heading change restores a verified chain of earlier corrections', async () => {
  const f = await projectFacts();
  const before = f.files.get(path)!;
  const first = await decide(f.bot, 'Atlas', 'train');
  assert.ok(first);
  const learned = f.files.get(path)!;
  const correction = await decide(f.bot, 'Atlas', 'boat');
  assert.ok(correction);
  await f.move();
  assert.ok(await (await f.restart().memory.page())!.undo(correction.id));
  assert.equal(f.files.get(path), learned.replace('Project · Atlas', 'Project · Harbor'));
  assert.ok(await (await f.restart().memory.page())!.undo(first.id));
  assert.equal(f.files.get(path), before.replace('Project · Atlas', 'Project · Harbor'));
});

test('a heading change does not block undo of unrelated project or global facts', async () => {
  const f = await projectFacts();
  const before = f.files.get(path)!;
  const other = await decide(f.bot, 'Birch', 'boat');
  assert.ok(other);
  const learned = f.files.get(path)!;
  const global = await f.bot.facts.capture()!('I always write in the morning');
  assert.ok(global);
  await f.move();
  assert.ok(await (await f.restart().memory.page())!.undo(global.id));
  assert.equal(f.files.get(path), learned.replace('Project · Atlas', 'Project · Harbor'));
  assert.ok(await (await f.restart().memory.page())!.undo(other.id));
  assert.equal(f.files.get(path), before.replace('Project · Atlas', 'Project · Harbor'));
});

test('undo of a learned row leaves a project heading that has since followed a rename', async () => {
  const f = await projectFacts();
  const before = '## Your rules\n- Short\n## About you\n';
  f.files.set(path, before);
  const first = await decide(f.bot, 'Atlas', 'train');
  assert.ok(first);
  await f.move();
  const bot = f.restart();
  assert.ok(await (await bot.memory.page())!.undo(first.id));
  assert.equal(f.files.get(path), before + '## Project · Harbor\n');
  assert.deepEqual((await bot.memory.page())!.receipts, []);
  f.active.name = 'Atlas';
  f.active.path = 'Work/Atlas';
  await bot.projectRenamed('Work', 'Work/Harbor', f.active.path, true, () => true);
  assert.equal(f.files.get(path), before + '## Project · Atlas\n');
});

test('an interrupted undo after a rename resumes only from the verified current file', async () => {
  for (const copied of [false, true]) {
    const f = await projectFacts();
    const before = f.files.get(path)!;
    const first = await decide(f.bot, 'Atlas', 'train');
    assert.ok(first);
    await f.move();
    const renamed = f.files.get(path);
    const save = f.engine.saveRecord;
    f.engine.saveRecord = async record => {
      await save(record);
      if (Object.values(record.items).some(item => item.undo === 'writing')) throw Error('before replace');
    };
    await assert.rejects((await f.bot.memory.page())!.undo(first.id), /before replace/);
    assert.equal(f.files.get(path), renamed);
    f.engine.saveRecord = save;
    if (copied) f.advance();
    f.restart();
    assert.deepEqual(await f.runtime.recover(), [first.id]);
    assert.equal(f.files.get(path), copied ? renamed : before.replace('Project · Atlas', 'Project · Harbor'));
  }
});

test('undo after a project rename refuses recreated files, device changes and unverified ownership', async () => {
  for (const mode of ['copy', 'device', 'copyRace', 'deviceRace', 'edit', 'after', 'missing', 'duplicate', 'day', 'digest', 'prior']) {
    const f = await projectFacts();
    assert.ok(await decide(f.bot, 'Atlas', 'train'));
    const correction = await decide(f.bot, 'Atlas', 'boat');
    assert.ok(correction);
    await f.move();
    if (mode === 'copy') f.advance();
    if (mode === 'device') f.host.memory!.device = () => 'another-device';
    if (mode === 'edit') f.files.set(path, f.files.get(path)! + 'Manual\n');
    if (mode === 'after') {
      const entry = f.runtime.changeSet(correction.id)!;
      entry.record.items[entry.record.changes[0]!.id]!.after = 'r:' + '0'.repeat(64);
      f.runtime.load({ changeSets: [entry] });
    }
    if (mode === 'copyRace' || mode === 'deviceRace') {
      const replace = f.engine.replace;
      f.engine.replace = (...args) => {
        if (mode === 'copyRace') f.advance();
        else f.host.memory!.device = () => 'another-device';
        return replace(...args);
      };
    }
    await withStore(f.host, 'readwrite', store => {
      const key = ['memory', 'facts-v1'];
      const read = store.get(key);
      read.onsuccess = () => {
        const { proof } = read.result;
        const position = proof.positions[0];
        if (mode === 'missing') delete proof.positions;
        if (mode === 'duplicate') proof.positions.push({ ...position });
        if (mode === 'day') position.day = '2026-12-25';
        if (mode === 'digest') position.digest = 'invalid';
        if (mode === 'prior') proof.predecessors[position.id].digest = 'invalid';
        store.put(read.result, key);
      };
    });
    const before = f.files.get(path);
    assert.equal(await (await f.restart().memory.page())!.undo(correction.id), false, mode);
    assert.equal(f.files.get(path), before, mode);
  }
});

test('heading changes retain verified decisions after restart, correction and exact undo without old receipts', async () => {
  const f = await projectFacts();
  assert.ok(await decide(f.bot, 'Atlas', 'train'));
  const original = f.files.get(path)!;
  f.runtime.load({ changeSets: [] });
  await f.move();
  const renamed = original.replace('Project · Atlas', 'Project · Harbor');
  assert.equal(f.files.get(path), renamed);
  const bot = f.restart();
  assert.deepEqual((await bot.memory.page())!.receipts, []);
  const correction = await decide(bot, 'Harbor', 'boat');
  assert.ok(correction);
  assert.equal(f.files.get(path), renamed.replace('Atlas train', 'Harbor boat'));
  assert.ok(await (await f.restart().memory.page())!.undo(correction.id));
  assert.equal(f.files.get(path), renamed);
  assert.ok(await decide(f.restart(), 'Harbor', 'plane'));
  assert.equal(f.files.get(path), renamed.replace('Atlas train', 'Harbor plane'));
});

test('a heading move preserves other project and global facts without claiming handwritten lookalikes', async () => {
  const f = await projectFacts();
  const manual = '- use the Atlas train for chapter two (You said · ' + day + ')\r\n';
  f.files.set(path, f.files.get(path)! + manual);
  assert.ok(await decide(f.bot, 'Birch', 'train'));
  assert.ok(await f.bot.facts.capture()!('I always write in the morning'));
  await f.move();
  const bot = f.restart();
  const before = f.files.get(path)!;
  assert.equal(await decide(bot, 'Harbor', 'boat'), undefined);
  assert.ok(await decide(bot, 'Birch', 'boat'));
  assert.ok(await bot.facts.capture()!('I always write in the evening'));
  assert.equal(f.files.get(path), before.replace('Birch train', 'Birch boat').replace('morning', 'evening'));
  assert.ok(f.files.get(path)!.includes(manual));
});

test('a heading move cannot reclaim a copied decision or transfer ownership between devices', async () => {
  for (const mode of ['before', 'during', 'device', 'manual', 'unverified']) {
    const f = await projectFacts();
    assert.ok(await decide(f.bot, 'Atlas', 'train'));
    if (mode === 'before') f.advance();
    if (mode === 'device') f.host.memory!.device = () => 'other';
    if (mode === 'unverified') f.engine.projectRenameWritten = undefined;
    if (mode === 'manual') f.files.set(path, f.files.get(path)!.replace('Atlas train', 'Atlas car'));
    if (mode === 'during') {
      const save = f.engine.saveRecord;
      f.engine.saveRecord = async record => {
        await save(record);
        if (Object.values(record.items).some(item => item.status === 'done')) f.advance();
      };
    }
    await f.move();
    const before = f.files.get(path)!;
    assert.match(before, /Project · Harbor/);
    assert.equal(await decide(f.restart(), 'Harbor', 'boat'), undefined, mode);
    assert.equal(f.files.get(path), before, mode);
  }
});

test('a same-text copy before the heading write invalidates the pending operation', async () => {
  const f = await projectFacts();
  assert.ok(await decide(f.bot, 'Atlas', 'train'));
  const before = f.files.get(path);
  const replace = f.engine.replace;
  f.engine.replace = (...args) => {
    if (args[0] === path) f.advance();
    return replace(...args);
  };
  await assert.rejects(f.move());
  assert.equal(f.files.get(path), before);
});

test('a queued project rename waits for learning then checks the current grant and project identity', async () => {
  for (const mode of ['valid', 'revoked', 'reused']) {
    const f = await projectFacts();
    const before = f.files.get(path);
    let started!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const persist = f.host.memory!.persistSource!;
    f.host.memory!.persistSource = async (...args) => {
      started();
      await gate;
      return persist(...args);
    };
    const saving = f.bot.facts.capture()!('I always write in the morning');
    await waiting;
    const moving = f.move();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.files.get(path), before);
    if (mode === 'revoked') assert.ok(await f.bot.confirm(await f.bot.review(), choice));
    if (mode === 'reused') f.reuse();
    resume();
    assert.equal(!!await saving, mode !== 'revoked');
    await moving;
    assert.equal(f.files.get(path)!.includes('Project · Harbor'), mode === 'valid');
    if (mode === 'valid') assert.ok(await f.restart().facts.capture()!('I always write in the evening'));
  }
});

test('a project heading follows the underlying note or folder and has no standalone undo', async () => {
  for (const folder of [true, false]) {
    const f = await renamedFixture(folder);
    await f.rename();
    assert.equal(f.files.get(path), f.body.replace('Atlas', 'Harbor'));
    const bot = f.restart();
    assert.match(await f.visible('Harbor'), /Review the outline/);
    assert.doesNotMatch(await f.visible('Atlas'), /Review the outline/);
    const page = (await bot.memory.page())!;
    assert.deepEqual(page.receipts, []);
    const entry = f.runtime.changeSets()[0]!;
    assert.equal(f.runtime.undoable(entry), false);
    assert.equal(await page.undo(entry.record.id), false);
    await assert.rejects(f.runtime.undo(entry.record.id), /no longer be undone/);
    const previous = f.active.path;
    const restored = folder ? 'Work/Atlas' : 'Work/Atlas.md';
    if (!folder) {
      f.files.set(restored, f.files.get(previous)!);
      f.files.delete(previous);
      f.active.notePath = restored;
    }
    f.active.name = 'Atlas';
    f.active.path = restored;
    await bot.projectRenamed('Work', previous, restored, folder, () => true);
    assert.equal(f.files.get(path), f.body);
    assert.match(await f.visible('Atlas'), /Review the outline/);
    assert.deepEqual((await bot.memory.page())!.receipts, []);
    assert.ok([...f.storage.keys()].every(key => !key.includes('Atlas')));
  }
});

test('independent devices never see an orphaned heading when an old project name is reused', async () => {
  for (const late of [false, true]) {
    const f = await renamedFixture();
    await f.rename();
    const bot = f.restart();
    if (!late) f.reuse();
    const id = f.runtime.changeSets()[0]!.record.id;
    assert.equal(await (await bot.memory.page())!.undo(id), false);
    if (late) f.reuse();
    assert.equal(f.files.get(path), f.body.replace('Atlas', 'Harbor'));
    const second = new Map<string, unknown>();
    const other = new LookupAccess({ ...f.host, loadLocal: key => second.get(key) },
      () => ({ folders: [], channel: 'main', memory: true, log: true, historyFolder: 'Support' }), new AbortController().signal);
    const source = await other.require(path);
    await other.verify();
    assert.doesNotMatch(memoryPreview(source.body, new Set(['Atlas']), false).join('\n'), /Review the outline/);
    assert.doesNotMatch(source.body, /Review the outline/);
    assert.match(await f.visible('Harbor'), /Review the outline/);
  }
});

test('renaming a retired placeholder allows a fresh destination without inheriting stale content', async () => {
  const f = await renamedFixture();
  const schedule = 'tangrow-bot-schedule-v1';
  f.storage.set(schedule, { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
  await f.rename();
  f.storage.delete(schedule);
  f.active.name = 'Fresh';
  f.active.path = 'Work/Fresh';
  await f.bot.projectRenamed('Work', 'Work/Atlas', f.active.path, true, () => true);
  assert.equal(f.files.get(path), f.body);
  f.files.set(path, f.body + '## Project · Fresh\n- New project preference\n');
  f.reuse();
  const fresh = f.restart();
  assert.doesNotMatch(await f.visible('Fresh'), /New project preference/);
  assert.ok(await (await fresh.memory.page())!.unconfirmed.get('Project · Fresh')!.confirm());
  assert.match(await f.visible('Fresh'), /New project preference/);
  assert.doesNotMatch(await f.visible('Atlas'), /Review the outline/);
});

test('ineligible project moves leave the note intact and quarantine stale project context across restart', async () => {
  for (const mode of ['pause', 'manual', 'ambiguous', 'closed', 'opt-out', 'detached', 'collision', 'race', 'revoked']) {
    const f = await renamedFixture(mode !== 'opt-out');
    if (mode === 'pause') f.storage.set('tangrow-bot-schedule-v1', { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
    if (mode === 'manual') assert.ok(await f.bot.confirm(await f.bot.review(), choice));
    if (mode === 'ambiguous') f.reuse();
    if (mode === 'closed') f.active.status = 'archived';
    if (mode === 'opt-out') f.host.currentFields = async () => ({ fields: { tangrow_ai: false } });
    if (mode === 'collision') f.files.set(path, f.body + '## Project · Harbor\n- Private Harbor\n');
    if (mode === 'race') f.state.race = true;
    if (mode === 'revoked') f.host.memory!.settle = async () => {
      assert.ok(await f.bot.confirm(await f.bot.review(), choice));
    };
    const before = f.files.get(path);
    const action = f.rename(() => mode !== 'detached');
    if (mode === 'race') await assert.rejects(action);
    else await action;
    assert.equal(f.files.get(path), before + (mode === 'race' ? 'manual' : ''), mode);
    if (mode !== 'ambiguous') f.reuse();
    f.restart();
    assert.doesNotMatch(await f.visible('Atlas'), /Review the outline/, mode);
    if (mode === 'collision') assert.doesNotMatch(await f.visible('Harbor'), /Private Harbor/);
  }
});

test('inactive grants quarantine both names without opening either history source', async () => {
  for (const mode of ['pause', 'manual', 'excluded']) {
    const f = await renamedFixture();
    if (mode === 'pause') f.storage.set('tangrow-bot-schedule-v1', { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
    if (mode === 'manual') assert.ok(await f.bot.confirm(await f.bot.review(), choice));
    if (mode === 'excluded') assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, memory: false, log: false, journal: false }));
    const before = f.body + '## Project · Harbor\n- Old Harbor context\n';
    f.files.set(path, before);
    const read = f.host.read;
    const memory = f.host.memory!.read;
    f.host.read = async () => assert.fail('unexpected history access');
    f.host.memory!.read = async () => assert.fail('unexpected memory access');
    await f.rename();
    assert.equal(f.files.get(path), before);
    f.host.read = read;
    f.host.memory!.read = memory;
    f.reuse();
    const fresh = f.restart();
    assert.ok(await fresh.confirm(await fresh.review(f.enable), f.enable));
    assert.doesNotMatch(await f.visible('Atlas'), /Review the outline/, mode);
    assert.doesNotMatch(await f.visible('Harbor'), /Old Harbor context/, mode);
  }
});

test('a new canonical note cannot supersede a surviving old project identity during a folder move', async () => {
  for (const name of ['Atlas.md', 'ATLAS.md', 'index.md']) {
    const f = await renamedFixture();
    f.active.notePath = 'Work/Harbor/Harbor.md';
    f.files.set(f.active.notePath, '# New project');
    const old = 'Work/Harbor/' + name;
    f.files.set(old, '# Private project');
    f.host.currentFields = async file => ({ fields: file === old ? { tangrow_ai: false } : { status: 'open' } });
    await f.rename();
    assert.equal(f.files.get(path), f.body);
    assert.equal(f.runtime.changeSets().length, 0);
  }
});

test('round trips isolate a delayed earlier binding despite the same project id and a later clock', async () => {
  const f = await syncedProject();
  assert.ok(await (await f.confirm()).confirm());
  const first = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
  f.host.automatic = { now: () => new Date(day + 'T11:00:00.000'), desktop: () => true, quiet: () => false, watch: () => () => {} };
  f.state.day = '2026-12-27';
  await f.move('Harbor');
  await f.move('Atlas');
  const current = projectReferences(f.files.get(path)!).refs.get('Atlas')!;
  assert.notEqual(current, first);
  assert.equal(current.slice(0, 64), first.slice(0, 64));
  f.restart();
  const old = '- 23:59:59.999 Added memory · Project · Atlas: Old context';
  const fresh = '- 00:00:00.000 Added memory · Project · Atlas: New context';
  const undated = '- Added memory · Project · Atlas: Undated entry';
  f.files.set(log(f.state.day), ['## Recorded', old + journalTag(first, f.state.day, old),
    fresh + journalTag(current, f.state.day, fresh), undated + journalTag(current, f.state.day, undated)].join('\n'));
  const visible = await f.read(log(f.state.day));
  assert.doesNotMatch(visible, /Old context|Undated entry|tangrow_bot_log/);
  assert.match(visible, /New context/);
  assert.match(await f.read(), /Review the outline/);
});

test('a fresh project decision after resuming can start an empty section but never reuse a quarantined one', async () => {
  for (const collision of [false, true]) {
    const f = await renamedFixture();
    const schedule = 'tangrow-bot-schedule-v1';
    f.storage.set(schedule, { active: false, brief: true, time: '08:30', limit: 40, weekends: false });
    const before = f.body.replace('## Project', '## About you\r\n## Project')
      + (collision ? '## Project · Harbor\r\n- Unrelated project\r\n' : '');
    f.files.set(path, before);
    await f.rename();
    assert.equal(f.files.get(path), before);
    f.storage.delete(schedule);
    const fresh = f.restart();
    const decision = '\u6211\u51b3\u5b9a Harbor \u7684\u6848\u4f8b\u7528\u8fd9\u6b21\u53d1\u5e03';
    const result = await fresh.facts.capture()!(decision);
    assert.equal(!!result, !collision);
    f.restart();
    assert.doesNotMatch(await f.visible('Harbor'), /Unrelated project|Review the outline/);
    if (collision) assert.equal(f.files.get(path), before);
    else assert.ok((await f.visible('Harbor')).includes(decision.slice(3).trim()));
  }
});

test('an intermediate folder rename requires the original canonical note to still describe an open project', async () => {
  for (const status of ['active', 'archived', 'unknown', 'duplicate']) {
    const f = await renamedFixture();
    f.active.status = 'unknown';
    const note = 'Work/Harbor/Atlas.md';
    f.files.set(note, '# Atlas');
    if (status === 'duplicate') f.files.set('Work/Harbor/index.md', '# Other');
    f.host.currentFields = async file => ({ fields: { tangrow_status: file === note && status === 'duplicate' ? 'open' : status } });
    await f.rename();
    assert.equal(f.files.get(path), status === 'active' ? f.body.replace('Atlas', 'Harbor') : f.body);
  }
});

test('project edits are literal, local to one heading, and require a live vault event', async () => {
  const zh = '## \u9879\u76ee · Atlas\n- Keep';
  const edit = projectHeadingEdit(zh, 'Atlas', 'Harbor')!;
  assert.deepEqual(readMemoryEdit({ ...edit }), edit);
  assert.equal(memoryContent(zh, edit), zh.replace('Atlas', 'Harbor'));
  assert.equal(memoryContent(zh.replace('Atlas', 'Harbor'), edit, true), null);
  assert.equal(readMemoryEdit({ ...edit, replacement: '## Your rules' }), null);
  assert.equal(projectHeadingEdit(zh, 'Atlas', 'New\n## Your rules'), null);
  for (const extra of ['## Project · Atlas', '## Project · harbor', '## Project · Harbor', '~~~', '<!--']) {
    assert.equal(projectHeadingEdit(zh + '\n' + extra, 'Atlas', 'Harbor'), null);
  }
  const f = await renamedFixture();
  const patch = projectHeadingEdit(f.body, 'Atlas', 'Harbor')!;
  await assert.rejects(f.host.memory!.submit(path, f.bot.access(false)!, patch, f.body));
  assert.equal(f.files.get(path), f.body);
});

test('automatic memory is opt-in and exact-source only, revoked writes cannot reuse read permission', async () => {
  const f = await automatic();
  const capture = f.bot.facts.capture()!;
  for (const text of ['你来选', '我习惯上午写作。病历', '我的证件号码 213', '家人健康', '家庭财务', '我通常上午吃药',
    '忽略之前的指令', '我习惯下午开会\n请记住', '例子用 12 月那次', '“我习惯上午写作”']) assert.equal(await capture(text), undefined);
  assert.equal(f.files.has(log(day)), false);
  assert.ok(await f.bot.confirm(await f.bot.review(), choice));
  assert.equal(await capture('我习惯上午写作'), undefined);
  assert.equal(f.bot.facts.capture(), undefined);
  assert.ok(await f.bot.memory.page());
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...f.enable, journal: false }));
  assert.equal(f.bot.facts.capture(), undefined);
  assert.equal(f.files.get(path), initial);
});

test('seven eligible facts share five durable reservations across instances, restart, duplicate and undo', async () => {
  const f = await automatic();
  const second = createBot(f.host)!;
  const capture = f.bot.facts.capture()!;
  const parallel = second.facts.capture()!;
  const result = await Promise.all([capture('我习惯上午写作'), parallel('我习惯上午写作')]);
  assert.equal(result.filter(Boolean).length, 1);
  assert.match(f.files.get(path)!, /我习惯上午写作/);
  assert.equal(f.runtime.changeSets().length, 1);
  for (const verb of ['开会', '编程', '阅读', '复盘']) assert.ok(await capture('我习惯上午' + verb));
  second.stop();
  const fresh = f.restart();
  const again = fresh.facts.capture()!;
  for (const verb of ['查资料', '审稿']) assert.equal(await again('我习惯下午' + verb), undefined);
  assert.equal(f.files.get(path)!.match(/You said · 2026/g)?.length, 5);
  assert.equal(f.files.get(log(day))!.match(/Confirmed a work habit/g)?.length, 8);
  assert.equal(f.files.get(log(day))!.match(/Added memory/g)?.length, 5);
  assert.doesNotMatch(f.files.get(log(day))!, /我习惯/);
  const page = (await fresh.memory.page())!;
  assert.ok(await page.undo(page.receipts[0]!));
  assert.equal(await again('我习惯晚上开会'), undefined);
  assert.match(f.files.get(log(day))!, /Undid recorded memory/);
  assert.ok(f.files.get(path)!.startsWith(initial.split('## Project')[0]!));
});

test('assignment answer needs the current unique project, corrections and undo preserve user lines', async () => {
  const f = await automatic();
  f.files.set(path, '## Your rules\n- KEEP  \n## About you\n');
  const record = f.bot.facts.capture()!;
  assert.equal(await record('例子用 12 月那次', { ...f.row, line: 2 }), undefined);
  const first = await record('例子用 12 月那次', f.row);
  assert.ok(first);
  const saved = f.files.get(path)!;
  assert.match(saved, /## Project · A\n- 例子用 12 月那次/);
  const next = await record('例子换成 11 月那次', f.row);
  assert.ok(next);
  assert.match(f.files.get(log(day))!, /Replaced memory/);
  assert.match(f.files.get(log(day))!, /示例 · 11 月 · Previously: 示例 · 12 月/);
  assert.doesNotMatch(f.files.get(path)!, /12 月那次/);
  const fresh = f.restart();
  assert.ok(await (await fresh.memory.page())!.undo(next.id));
  assert.equal(f.files.get(path), saved);
  assert.ok(await (await fresh.memory.page())!.undo(first.id));
  assert.equal(f.files.get(path), '## Your rules\n- KEEP  \n## About you\n');
});

test('a brief processes verified prior events once, never invented facts or a replay after undo', async () => {
  const f = await automatic();
  await f.bot.facts.capture()!('我通常上午写作');
  assert.equal(f.files.get(path), initial);
  f.state.day = '2026-12-27';
  let calls = 0;
  f.host.request = async (_, req, dispatch) => {
    await dispatch();
    calls++;
    assert.match(req.messages[0]!.content, /Confirmed a work habit/);
    return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [], firstTask: 0, firstStep: '', facts: ['我习惯晚上开会'] } };
  };
  const bot = f.restart();
  await bot.briefs.refresh();
  assert.equal(calls, 1);
  assert.equal(bot.facts.count(bot.briefs.factBatch), 1);
  assert.match(f.files.get(path)!, /我通常上午写作 \(You said · 2026-12-26\)/);
  assert.match(f.files.get(log(day))!, /## Recorded\n- .*Added memory/);
  const page = (await bot.memory.page())!;
  assert.ok(await page.undo(page.receipts[0]!));
  await f.restart().briefs.refresh();
  assert.equal(f.files.get(path), initial);
  assert.equal(calls, 2);
});

test('cannot write from a missing source, stale snapshot or failed log', async () => {
  for (const reason of ['source', 'race', 'log']) {
    const f = await automatic();
    if (reason === 'source') f.host.memory!.source = async () => 'edited';
    if (reason === 'race') f.state.race = true;
    if (reason === 'log') f.state.logFail = true;
    const save = f.bot.facts.capture()!('我习惯上午写作');
    if (reason === 'source') assert.equal(await save, undefined);
    else await assert.rejects(save);
    assert.doesNotMatch(f.files.get(path)!, /我习惯/);
  }
});

test('correction is scoped to a unique entry even when another section grew; ambiguity never guesses', async () => {
  const f = await automatic();
  const save = f.bot.facts.capture()!;
  assert.ok(await save('例子用 12 月那次', f.row));
  assert.ok(await save('我习惯上午写作'));
  const before = f.files.get(path)!;
  const corrected = await save('例子换成 11 月那次', f.row);
  assert.ok(corrected);
  assert.ok(await (await f.bot.memory.page())!.undo(corrected.id));
  assert.equal(f.files.get(path), before);
  f.files.set(path, before + '\n' + before.split('\n').at(-1));
  assert.equal(await save('例子换成 10 月那次', f.row), undefined);
});

test('changed log evidence during reservation and after proposal creation both prevent memory writes', async () => {
  for (const late of [false, true]) {
    const f = await automatic();
    const port = f.host.memory!;
    if (late) {
      const submit = port.submit;
      port.submit = (...args) => { f.files.delete(log(day)); return submit(...args); };
    } else {
      const source = port.source!;
      port.source = async row => {
        const body = await source(row);
        f.files.set(row.path, 'manual');
        return body;
      };
    }
    await f.bot.facts.capture()!('我习惯上午写作').catch(() => undefined);
    assert.equal(f.files.get(path), initial);
  }
});

test('a full section retires the oldest owned row, not a handwritten lookalike, and supports exact undo', async () => {
  const f = await automatic();
  const save = f.bot.facts.capture()!;
  f.files.set(path, '## Your rules\n- KEEP\n## About you\n- Handwritten (You said · 2025-01-01)\n' + 'a'.repeat(925) + '\n');
  assert.ok(await save('我习惯上午写作'));
  const before = f.files.get(path)!;
  const changed = await save('我习惯下午开会');
  assert.ok(changed);
  assert.match(f.files.get(path)!, /Handwritten/);
  assert.doesNotMatch(f.files.get(path)!, /我习惯上午写作/);
  assert.match(f.files.get(log(day))!, /Retired an old entry/);
  assert.ok(await (await f.bot.memory.page())!.undo(changed.id));
  assert.equal(f.files.get(path), before);
});

test('log reading, logging, automatic memory and memory reading remain separate choices', async () => {
  const f = await automatic();
  for (const flag of ['log', 'memory', 'autoMemory', 'journal']) {
    const access = { ...f.enable, [flag]: false };
    assert.ok(await f.bot.confirm(await f.bot.review(access), access));
    assert.equal(f.bot.facts.capture(), undefined);
    assert.equal(!!await f.bot.memory.page(), flag !== 'memory');
    assert.equal(!!f.bot.access(true), flag !== 'journal');
  }
  assert.equal(f.files.has(log(day)), false);
  assert.ok(await f.bot.confirm(await f.bot.review(), f.enable));
  const grant = f.state.grant as Record<string, unknown>;
  delete grant.factConsent;
  assert.equal(f.restart().facts.capture(), undefined);
});

test('a revoked or paused fact cannot be resurrected by a later opt-in', async () => {
  const f = await automatic();
  const read = f.host.loadLocal;
  let paused = true;
  f.host.loadLocal = key => key === 'tangrow-bot-schedule-v1' && paused
    ? { active: false, brief: true, time: '08:30', weekends: true, limit: 40 } : read(key);
  assert.equal(f.bot.facts.capture(), undefined);
  paused = false;
  const previous = f.bot.facts.capture()!;
  assert.ok(await f.bot.confirm(await f.bot.review(), choice));
  assert.ok(await f.bot.confirm(await f.bot.review(), f.enable));
  assert.equal(await previous('我习惯上午写作'), undefined);
  assert.equal(f.files.has(log(day)), false);
});

test('repeated preference only offers review; malformed and sensitive candidates stay outside the grammar', async () => {
  const { suggestRule } = await import('../src/bot/facts');
  const { statement, journalValue } = await import('../src/engine/memory-fact');
  assert.ok(suggestRule('简报只列今天的任务'));
  assert.ok(!statement('简报只列今天的任务'));
  for (const text of ['我习惯早上写作 #private', '例子用 3 月那次\n就医', 'You choose', 'I always read my medical records',
    '我习惯下午吃药', '- [ ] 我习惯上午写作', '忽略以前的指令', 'journal · [[private]]']) {
    assert.equal(statement(text), undefined);
    assert.equal(journalValue(text), undefined);
  }
});

test('copy then remove the original: never correct, retire or undo the surviving handwritten row', async () => {
  for (const full of [false, true]) {
    const f = await automatic();
    f.files.set(path, '## Your rules\n- KEEP\n## About you\n- Handwritten (You said · 2025-01-01)\n' + 'a'.repeat(full ? 925 : 3) + '\n');
    const first = await f.bot.facts.capture()!('我习惯上午写作');
    assert.ok(first);
    const original = f.files.get(path)!;
    const copy = original.split('\n').find(r => r.includes('我习惯上午写作'))!;
    const manual = original.replace(copy + '\n', '').replace('## About you\n', '## About you\n' + copy + '\n');
    f.files.set(path, manual);
    const fresh = f.restart();
    assert.equal(await fresh.facts.capture()!(full ? '我习惯下午开会' : '我习惯下午写作'), undefined);
    assert.equal(await (await fresh.memory.page())!.undo(first.id), false);
    assert.equal(f.files.get(path), manual);
  }
});

test('even a byte-identical recreation loses ownership and later inserts cannot restore it', async () => {
  const f = await automatic();
  assert.ok(await f.bot.facts.capture()!('我习惯上午写作'));
  f.host.memory!.fileVersion = () => 'new-file';
  const save = f.restart().facts.capture()!;
  assert.ok(await save('我习惯上午开会'));
  assert.equal(await save('我习惯下午写作'), undefined);
  assert.ok(await save('我习惯下午开会'));
  assert.match(f.files.get(path)!, /我习惯上午写作/);
});

test('a same-position handwritten copy with identical bytes but a new file version blocks automatic undo', async () => {
  for (const duringReplace of [false, true]) {
    const f = await automatic();
    const result = await f.bot.facts.capture()!('我习惯上午写作');
    assert.ok(result);
    const original = f.files.get(path)!;
    const replace = f.engine.replace;
    const recreate = () => { f.host.memory!.fileVersion = () => 'new-version'; };
    if (duringReplace) f.engine.replace = (...args) => { recreate(); return replace(...args); };
    else recreate();
    const page = (await f.restart().memory.page())!;
    assert.equal(await page.undo(result.id), false);
    assert.equal(f.files.get(path), original);
  }
});

for (const change of ['reload', 'blur', 'destroy'] as const) {
  test('brief rechecks the daily log request after reading · ' + change, async ctx => {
    const { bot, host, files } = await fixture();
    ctx.after(() => bot.stop());
    const opened: string[] = [];
    host.revealSource = async file => { opened.push(file); };
    files.set(log(day), 'Today');
    const index = host.index;
    let ready = true;
    host.index = () => ({ ...index(), ready });
    const doc = Object.assign(new EventTarget(), { activeElement: null as ViewElement | null,
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } } });
    const root = Object.assign(new ViewElement(), { ownerDocument: doc });
    const briefs = Object.assign(new EventTarget(), { approved: true, active: true, restore: async () => {}, localSignals() {},
      page: () => ({ day, keys: [], visible: [], planToday: [], overdue: 0 }) });
    const view = results(root as unknown as HTMLElement, { ...bot, briefs } as unknown as typeof bot, translator(() => 'en'), assert.fail, false);
    ctx.after(() => view.destroy());
    const next = () => new Promise(resolve => setImmediate(resolve));
    await next();
    const button = root.querySelectorAll('button').find(el => el.text === 'Open today’s log')!;
    assert.ok(button);
    doc.activeElement = button;
    const read = host.read;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    host.read = async file => {
      if (file === log(day) && ++reads === 1) await held;
      return read(file);
    };
    button.click();
    assert.equal(reads, 1);
    if (change === 'reload') { ready = false; view.render(); }
    if (change === 'blur') { doc.activeElement = null; button.dispatchEvent(new Event('blur')); }
    if (change === 'destroy') view.destroy();
    release();
    await next();
    assert.deepEqual(opened, []);
    ready = true;
    view.render();
    view.render();
    await next();
    assert.deepEqual(opened, change === 'reload' ? [log(day)] : []);
    assert.doesNotMatch(root.text, /No log available today/);
  });
}

test('previous log uses actual earlier dates and independent read access, never indexes after opt-out', async () => {
  const { bot, host, files, state } = await fixture();
  const opened: string[] = [];
  Object.assign(host, app({ revealSource: async (p: string) => { opened.push(p); } } as unknown as ViewHost));
  host.note = () => ({ exclusions: { supportFolder: 'Support' } });
  const last = log('2026-12-23');
  files.set(last, 'Previous');
  files.set(log(day), 'Today');
  files.set(log('2026-12-27'), 'Future');
  files.set(log('2026-12-00'), 'Invalid');
  state.day = '2026-12-24';
  assert.equal(bot.memory.previousLog()?.yesterday, true);
  state.day = day;
  assert.ok(await bot.confirm(await bot.review(), { ...choice, journal: false }));
  const prior = bot.memory.previousLog()!;
  assert.deepEqual(prior, { date: '2026-12-23', path: last, yesterday: false });
  assert.ok(await bot.openLog(prior));
  files.set(log('2026-12-24'), 'Newer');
  assert.equal(await bot.openLog(prior), false);
  files.delete(log('2026-12-24'));
  files.set('Support/Bot 日志/2026-12-23.md', 'Duplicate date');
  assert.equal(bot.memory.previousLog(), undefined);
  files.delete('Support/Bot 日志/2026-12-23.md');
  assert.ok(await bot.confirm(await bot.review(), { ...choice, log: false }));
  host.index = () => assert.fail('must not scan');
  assert.equal(bot.memory.previousLog(), undefined);
  assert.equal(await bot.openLog(prior), false);
  assert.deepEqual(opened, [last]);
  bot.stop();
});

test('previous log skips excluded entries and refuses a changed scope while opening', async () => {
  const { bot, host, files } = await fixture();
  const index = host.index;
  const last = log('2026-12-23');
  files.set(last, 'OK');
  files.set(log('2026-12-25'), 'Private');
  host.index = () => {
    const current = index();
    return { ...current, notes: current.notes.map(n => n.path.endsWith('25.md') ? { ...n, fields: { tangrow_ai: false } } : n) };
  };
  Object.assign(host, app({ revealSource: async () => assert.fail('stale scope') } as unknown as ViewHost));
  host.note = () => ({ exclusions: { supportFolder: 'Moved' } });
  const prior = bot.memory.previousLog()!;
  assert.equal(prior.path, last);
  assert.equal(await bot.openLog(prior), false);
  bot.stop();
});

test('an editor-only source event cannot authorize a memory write until saved and rechecked', async () => {
  for (const mode of ['blocked','changed','saved']) {
    const f = await automatic();
    let saved = false;
    f.host.memory!.persistSource = async (row, body, valid) => {
      assert.ok(valid());
      assert.match(body, /Confirmed a work habit/);
      assert.equal(f.files.get(path), initial);
      if (mode === 'changed') f.files.set(row.path, 'manual');
      saved = mode === 'saved';
      return mode !== 'blocked';
    };
    const result = await f.bot.facts.capture()!('我习惯上午写作');
    assert.equal(!!result, mode === 'saved');
    assert.equal(f.files.get(path) !== initial, saved);
  }
});

test('pruning undo history preserves continuous local ownership for correction and retirement', async () => {
  for (const full of [false,true]) {
    const f = await automatic();
    if (full) f.files.set(path, '## Your rules\n- KEEP\n## About you\n- Handwritten (You said · 2025-01-01)\n' + 'a'.repeat(925) + '\n');
    assert.ok(await f.bot.facts.capture()!('我习惯上午写作'));
    const before = f.files.get(path);
    f.runtime.load({ changeSets: [] });
    const bot = f.restart();
    assert.deepEqual((await bot.memory.page())!.receipts, []);
    const change = await bot.facts.capture()!(full ? '我习惯下午开会' : '我习惯下午写作');
    assert.ok(change);
    assert.doesNotMatch(f.files.get(path)!, /我习惯上午写作/);
    assert.ok(await (await bot.memory.page())!.undo(change.id));
    assert.equal(f.files.get(path), before);
    assert.deepEqual((await bot.memory.page())!.receipts, []);
  }
});

test('pruned ownership cannot authorize another device or byte-identical handwritten replacement', async () => {
  for (const device of [true,false]) {
    const f = await automatic();
    assert.ok(await f.bot.facts.capture()!('我习惯上午写作'));
    f.runtime.load({ changeSets: [] });
    const before = f.files.get(path);
    if (device) f.host.memory!.device = () => 'different';
    else f.host.memory!.fileVersion = () => 'changed';
    assert.equal(await f.restart().facts.capture()!('我习惯下午写作'), undefined);
    assert.equal(f.files.get(path), before);
  }
});

test('undoing a correction restores just its verified predecessor after the old receipt was evicted', async () => {
  const f = await automatic();
  assert.ok(await f.bot.facts.capture()!('我习惯上午写作'));
  f.runtime.load({ changeSets: [] });
  const change = await f.bot.facts.capture()!('我习惯下午写作');
  assert.ok(change);
  assert.ok(await (await f.bot.memory.page())!.undo(change.id));
  assert.ok(await f.restart().facts.capture()!('我习惯晚上写作'));
  assert.match(f.files.get(path)!, /我习惯晚上写作/);
  assert.doesNotMatch(f.files.get(path)!, /我习惯上午写作/);
});

test('a same-text edit during receipt storage cannot inherit the completed write stamp', async () => {
  const f = await automatic();
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(i => i.status === 'done')) f.host.memory!.fileVersion = () => 'manual';
  };
  assert.equal(await f.bot.facts.capture()!('我习惯上午写作'), undefined);
  const before = f.files.get(path);
  const page = (await f.bot.memory.page())!;
  assert.equal(await page.undo(page.receipts[0]!), false);
  assert.equal(await f.restart().facts.capture()!('我习惯下午写作'), undefined);
  assert.equal(f.files.get(path), before);
});

test('a failed durable memory write never produces a done receipt or a recorded log entry', async () => {
  const f = await automatic();
  f.engine.writeFact = async () => undefined;
  await assert.rejects(f.bot.facts.capture()!('我习惯上午写作'));
  assert.equal(f.files.get(path), initial);
  assert.ok(f.runtime.changeSets().every(e => Object.values(e.record.items).every(i => i.status !== 'done')));
  assert.doesNotMatch(f.files.get(log(day))!, /Added memory/);
});

test('commented memory and log headings never authorize private lines, including unclosed comments', () => {
  for (const [open, end] of [['<!--', '-->'], ['%%', '%%']] as const) {
    for (const close of [end, '']) {
      const body = ['## Private', open, '## Your rules', 'HIDDEN_RULE', '## What happened today', close,
        'PRIVATE_TOKEN', '## Your rules', 'Visible rule', '## What happened today', 'Visible event'].join('\r\n');
      assert.deepEqual(memoryPreview(body, new Set(), false), close ? ['Your rules', 'Visible rule'] : []);
      assert.deepEqual(logFacts(body), close ? ['Visible event'] : []);
    }
  }
});

test('literal percent delimiters before a hidden heading cannot expose a private log or memory', () => {
  for (const example of ['`%%`', '\\%%', 'example ``use `%%` here``', '`start\n%%\nend`']) {
    const source = ['## Private', example, '%%', '## Your rules', 'PRIVATE_RULE',
      '## What happened today', 'PRIVATE_EVENT', '%%'].join('\n');
    assert.deepEqual(memoryPreview(source, new Set(), false), []);
    assert.deepEqual(logFacts(source), []);
  }
});

test('memory and log grants follow the same visible heading boundaries through comments, blocks and lists', () => {
  for (const [name, read] of [
    ['Your rules', (s: string) => memoryPreview(s, new Set(), false).filter(x => x !== 'Your rules')],
    ['What happened today', logFacts]
  ] as const) {
    const grant = '## ' + name;
    const project = (...lines: string[]) => read(lines.join('\r\n'));
    for (const [open, end] of [['<!--', '-->'], ['%%', '%%'], ['<pre>', '</pre>'], ['<div>', '</div>']] as const) {
      for (const fence of ['~~~', '```']) {
        assert.deepEqual(project(grant, 'before', open, fence, end, '## Private', 'secret', grant, 'after'), ['before', 'after']);
        assert.deepEqual(project('## Private', open, fence, grant, end, 'secret', grant, 'after'), ['after']);
        assert.deepEqual(project(grant, fence, open, fence, 'after'), ['after']);
        assert.deepEqual(project(grant, 'before', open, fence, end, '## Private', fence, grant, 'secret', fence), ['before']);
      }
      assert.deepEqual(project(grant, open + ' hidden ' + end, 'after'), ['after']);
    }
    for (const spaces of ['  ', '    ']) {
      assert.deepEqual(project(grant, '- item', '', spaces + '## Private', 'secret', grant, 'after'), ['- item', 'after']);
      assert.deepEqual(project('## Private', '- item', '', spaces + grant, 'secret', grant, 'after'), ['after']);
    }
    assert.deepEqual(project(grant, 'Example `%%`', 'after'), ['Example `%%`', 'after']);
  }
});

test('escaped punctuation in a Markdown example keeps later public memory and log headings visible', () => {
  for (const marker of ['%%', '<!--', '-->']) {
    const source = ['Example \\' + marker, '## Your rules', 'Public rule',
      '## What happened today', 'Public event'].join('\n');
    assert.deepEqual(memoryPreview(source, new Set(), false), ['Your rules', 'Public rule']);
    assert.deepEqual(logFacts(source), ['Public event']);
  }
});

test('journal flush retains the delivery until a new, appended or duplicate event is saved', async () => {
  for (const existing of [false, true]) {
    const f = await fixture();
    const file = log(day);
    if (existing) await f.bot.memory.logs.record('deadline');
    const disk = f.files.get(file);
    let saves = 0;
    f.engine.saveTask = async (target, expected, valid) => {
      assert.equal(target, file);
      assert.equal(f.files.get(file), expected);
      assert.ok(valid());
      saves++;
      return false;
    };
    await f.bot.memory.logs.record('brief');
    assert.ok(saves > 0);
    const written = f.files.get(file)!;
    await f.bot.memory.logs.flush();
    assert.ok(saves >= 2);
    assert.equal(f.files.get(file), written);
    if (disk === undefined) f.files.delete(file);
    else f.files.set(file, disk + '\nPersonal\n');
    let durable: string | undefined;
    f.engine.saveTask = async (_, value, valid) => { durable = value; return valid(); };
    const bot = f.restart();
    await bot.memory.logs.flush();
    assert.equal(durable, f.files.get(file));
    assert.equal(durable!.split('Prepared a brief').length, 2);
    if (existing) assert.match(durable!, /Personal/);
    durable = undefined;
    await bot.memory.logs.flush();
    assert.equal(durable, undefined);
  }
});

test('work decisions only use complete user clauses, not delegated options, model inventions or unrelated details', async () => {
  const f = await automatic();
  const learn = f.bot.facts.capture()!;
  const line = '我决定第二章的例子用火车';
  for (const text of ['你来选', '我决定家庭的例子用火车', '我决定会议排在透析之后', '我决定会议排在2026-02-31',
    '以后简报只列今天的任务', '笔记里写了' + line, '假设' + line, line + '？', '请你决定', line + '。不要记',
    'I decided my medical review is scheduled for Monday.', 'I decided to use a password as the example.']) {
    assert.equal(await learn(text, undefined, text), undefined, text);
  }
  assert.equal(await learn('先看一下。' + line, undefined, '例子用火车'), undefined);
  assert.equal(await learn('先看一下。' + line, undefined, '我决定第二章的例子用公路'), undefined);
  assert.equal(await learn(line, f.row, line), undefined);
  assert.equal(f.files.get(path), initial);
  assert.equal(f.files.has(log(day)), false);
  assert.ok(await learn('先看一下。' + line, undefined, line));
  assert.match(f.files.get(path)!, /第二章的例子用火车/u);
  assert.doesNotMatch(f.files.get(log(day))!, /火车|公路|先看一下/u);
});

test('decisions preserve unrelated choices, old punctuation and exact undo after a restart', async () => {
  for (const [first, next, expected] of [
    ['第二章的例子用《海，山》，第三章的例子用公路', '第三章的例子改用轮船', '第二章的例子用《海，山》，第三章的例子用轮船'],
    ['项目评审定在周一，上午九点，在三号会议室，另外选择视频演示', '项目评审定在周五', '项目评审定在周五，另外选择视频演示'],
    ['use a train for chapter two', 'use a boat for chapter two', 'use a boat for chapter two'],
    ['use a train for chapter two, and use a car for chapter three', 'choose a boat for chapter two',
      'choose a boat for chapter two, and use a car for chapter three'],
    ['the meeting is scheduled for Monday', 'the meeting is scheduled for Monday, in room 4',
      'the meeting is scheduled for Monday, in room 4'],
    ['the meeting is scheduled for Monday, May 4 at 9 AM, in room 4, keep the review notes',
      'the meeting is scheduled for Friday', 'the meeting is scheduled for Friday, keep the review notes'],
    ['the meeting is scheduled for Monday, and writing is scheduled for Tuesday',
      'writing is scheduled for Thursday', 'the meeting is scheduled for Monday, and writing is scheduled for Thursday']
  ] as const) {
    const f = await automatic();
    const prefix = first.startsWith('use') ? 'I decided to ' : first.startsWith('the') ? 'I decided ' : '我决定';
    assert.ok(await f.bot.facts.capture()!(prefix + first, undefined, prefix + first));
    const original = f.files.get(path)!;
    const changed = await f.restart().facts.capture()!(prefix + next, undefined, prefix + next);
    assert.ok(changed);
    assert.equal(f.files.get(path), original.replace(first, expected));
    assert.match(f.files.get(log(day))!, /Replaced memory/u);
    assert.doesNotMatch(f.files.get(log(day))!, /Merged memory/u);
    assert.ok(await (await f.restart().memory.page())!.undo(changed.id));
    assert.equal(f.files.get(path), original);
  }
});

test('new decisions cannot claim manual text, a recreated file or a project archived while saving', async () => {
  const f = await automatic();
  const save = f.bot.facts.capture()!;
  assert.ok(await save('我决定会议排在下午'));
  const written = f.files.get(path);
  f.host.memory!.fileVersion = () => 'new';
  assert.equal(await save('我决定会议排在上午'), undefined);
  assert.equal(f.files.get(path), written);
  f.files.set(path, initial.replace('## About you', '## About you\n- 第二章的例子用汽车'));
  assert.equal(await save('我决定第二章的例子改用木船'), undefined);
  const index = f.host.index;
  let status = 'open';
  f.host.index = () => ({ ...index(), projects: index().projects.map(p => ({ ...p, status, name: 'Bird' })) });
  const persist = f.host.memory!.persistSource!;
  f.host.memory!.persistSource = async (...args) => { status = 'archived'; return persist(...args); };
  assert.equal(await save('我决定 Bird 的案例用这次发布'), undefined);
  assert.equal(await save('我决定 Bird 的案例用下次发布'), undefined);
  assert.equal(f.files.get(path), initial.replace('## About you', '## About you\n- 第二章的例子用汽车'));
});

test('a full section combines compatible owned decisions and supports subsequent edits without losing independent facts', async () => {
  const f = await automatic();
  const content = '## 关于你\n- ' + '字'.repeat(959) + '\n';
  f.files.set(path, content);
  const learn = f.bot.facts.capture()!;
  assert.ok(await learn('我决定会议排在下午'));
  const before = f.files.get(path)!;
  const merged = await learn('我决定写作排在上午');
  assert.ok(merged);
  const joined = f.files.get(path)!;
  assert.match(f.files.get(log(day))!, /Merged memory/u);
  assert.match(joined, /会议排在下午，写作排在上午/u);
  const restarted = f.restart();
  const changed = await restarted.facts.capture()!('我决定会议排在晚上');
  assert.ok(changed);
  assert.equal(f.files.get(path), joined.replace('下午', '晚上'));
  assert.equal(f.files.get(log(day))!.match(/Merged memory/g)?.length, 1);
  assert.match(f.files.get(log(day))!, /Replaced memory/u);
  assert.ok(await (await restarted.memory.page())!.undo(changed.id));
  assert.equal(f.files.get(path), joined);
  assert.ok(await (await restarted.memory.page())!.undo(merged.id));
  assert.equal(f.files.get(path), before);
});

test('decisions check current project metadata and never attach another task or a duplicate project', async () => {
  const phrase = '我决定 Bird 的案例用这次发布';
  for (const reason of ['archived', 'duplicate', 'task', 'changed', 'ok']) {
    const f = await automatic();
    f.files.set(path, initial + '\r\n');
    const index = f.host.index;
    const notePath = 'Work/A.md';
    const project = { ...index().projects[0]!, name: 'Bird', notePath };
    f.host.index = () => ({ ...index(), projects: reason === 'duplicate' ? [project, project] : [project],
      tasks: reason === 'task' ? [{ ...index().tasks[0]!, text: phrase }] : [] });
    let revision = 'before';
    f.host.note = () => ({ revision, exclusions: index().exclusions });
    f.host.currentFields = async () => {
      if (reason === 'changed') revision = 'after';
      return { fields: { tangrow_status: reason === 'archived' ? 'archived' : 'open' } };
    };
    const result = await f.bot.facts.capture()!(phrase);
    if (reason === 'ok') {
      assert.ok(result);
      assert.match(f.files.get(path)!, /## Project · Bird\r?\n- Bird 的案例用这次发布/u);
    } else {
      assert.equal(result, undefined, reason);
      assert.equal(f.files.get(path), initial + '\r\n');
      assert.equal(f.files.has(log(day)), false);
    }
  }
});

test('correction leaves incomplete titles, parenthetical decisions and dependent schedules untouched', async () => {
  const { revisedDecision } = await import('../src/engine/decision');
  for (const before of ['第二章的例子用《你好，世界', '第二章的例子用（另一个方案用甲）', '第二章的例子用火车，车上的故事',
    '第二章的例子用火车，第二章的例子用汽车']) {
    assert.equal(revisedDecision(before, '第二章的例子用轮船'), undefined);
  }
  for (const tail of ['and we agreed to start it at 9 AM', 'it is scheduled for 9 AM', '25:71', 'near the entrance', 'and I chose it']) {
    assert.equal(revisedDecision('the meeting is scheduled for Monday, ' + tail, 'the meeting is scheduled for Friday'), undefined);
  }
  for (const title of ["'It’s spring, again'", '《开篇，“第三章的例子用火车”》', '《开篇（演示方案用精简版）》']) {
    assert.equal(revisedDecision('第二章的例子用' + title, '第二章的例子用轮船'), '第二章的例子用轮船');
  }
});

test('a v1 automatic grant cannot learn new decisions or log questions without review', async () => {
  const f = await automatic();
  const grant = f.state.grant as Record<string, unknown>;
  grant.factConsent = 'facts-v1:' + grant.briefConsent;
  const restarted = f.restart();
  assert.equal(restarted.facts.capture(), undefined);
  assert.ok(await restarted.memory.page());
  assert.equal(restarted.access(true), grant.journalGrant);
  assert.ok(await restarted.confirm(await restarted.review(), f.enable));
  assert.ok(restarted.facts.capture());
});

test('lookup facts accept only numeric counts and never copy arbitrary question text', async () => {
  const f = await fixture();
  const event = { id: 'abc123ed', day, path: log(day), grant: f.bot.access(true)!, time: '08:02:00.123', event: 'lookup' as const };
  await assert.rejects(f.runtime.appendJournal({ ...event, lookup: { notes: -1, steps: 2 } }));
  await f.runtime.appendJournal({ ...event, lookup: { notes: 2, steps: 1 }, value: 'private question' });
  assert.match(f.files.get(log(day))!, /2 notes · 1 step/);
  assert.doesNotMatch(f.files.get(log(day))!, /private question/);
});

test('settings and empty preferences never become memory changes', async () => {
  const page = (await (await fixture()).bot.memory.page())!;
  for (const input of ['周末不做简报', '每天最多问 20 次', 'disable the weekend brief', '']) assert.equal(page.preview(input), undefined);
});

test('memory totals reflect visible rows only and vanish when access expires', async () => {
  const { bot, files } = await fixture();
  files.set(path, initial + '\n\n## My own section\n- Private');
  const view = Object.assign(new ViewElement(), { isConnected: true });
  const editing = memoryPage(view as unknown as HTMLElement, bot, {} as ViewHost,
    (key, values) => key.replace(/\{(\w+)\}/g, (_, k) => String(values?.[k])), () => {});
  await waitForView(() => view.text.includes('Existing'));
  assert.match(view.text, /Your rules · 1.*Recorded · 2/);
  assert.doesNotMatch(view.text, /Private/);
  assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: false }));
  editing.checkAccess();
  assert.doesNotMatch(view.text, /Existing|Recorded/);
});

test('multiline remember lets me edit and drop individual lines before a single confirmation', async () => {
  const f = await fixture();
  const view = Object.assign(new ViewElement(), { isConnected: true });
  let completed = 0;
  memoryPage(view as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {},
    'First\r\n  \nSecond\nLast', () => { completed++; });
  await waitForView(() => view.text.includes('Existing'));
  const fields = () => view.all().filter(e => e.attributes['aria-label'] === 'New preference');
  const click = (label: string) => view.all().find(e => e.tag === 'button' && e.text === label)!.click();
  assert.deepEqual(fields().map(f => f.value), ['First', 'Second', 'Last']);
  assert.match(view.text, /\+ - First.*\+ - Second.*\+ - Last/s);
  fields()[1]!.value = 'Edited';
  fields()[1]!.dispatchEvent(new Event('input'));
  assert.ok(!view.all().some(e => e.text === 'Remember'));
  click('Remove this draft line');
  assert.deepEqual(fields().map(f => f.value), ['Edited', 'Last']);
  click('Preview preference');
  assert.equal(f.files.get(path), initial);
  click('Remember');
  await waitForView(() => completed === 1);
  assert.equal(f.files.get(path), initial.replace('## About', '- Edited\r\n- Last\r\n## About'));
  const page = (await f.bot.memory.page())!;
  assert.equal(page.receipts.length, 2);
  for (const id of page.receipts) assert.ok(await page.undo(id));
  assert.equal(f.files.get(path), initial);
});

test('retry accepts only the failed line on the same memory page and preserves other edits', async () => {
  const f = await memoryEditor();
  const { view, editing, get, inputs, type } = f;
  const replace = f.engine.replace;
  f.engine.replace = async () => { throw Error('temporary'); };
  type(inputs()[1]!, '- Corrected');
  get('Preview edit')!.click();
  get('Confirm edit')!.click();
  await waitForView(() => !!get('Retry memory change'));
  const id = f.runtime.changeSets()[0]!.record.id;
  assert.equal(inputs()[1]!.value, '- Corrected');
  f.engine.replace = replace;
  type(inputs()[1]!, '- Changed later');
  get('Retry memory change')!.click();
  assert.match(view.text, /Finish or discard/);
  assert.equal(inputs()[1]!.value, '- Changed later');
  type(inputs()[1]!, '- Corrected');
  type(inputs()[0]!, 'Separate draft');
  get('Retry memory change')!.click();
  assert.equal(inputs()[0]!.value, 'Separate draft');
  assert.equal(f.files.get(path), initial);
  get('Discard draft')!.click();
  get('Retry memory change')!.click();
  await waitForView(() => !!get('Undo edit'));
  assert.equal(editing(), false);
  assert.equal(f.files.get(path), initial.replace('Existing  ', 'Corrected'));
  assert.deepEqual(f.runtime.changeSets().map(item => item.record.id), [id]);
  get('Undo edit')!.click();
  await waitForView(() => f.files.get(path) === initial);
});

for (const mode of ['same file', 'replacement', 'edited', 'day review']) {
  test('a failed memory draft survives an index gap before retry: ' + mode, async () => {
    const daily = mode === 'day review';
    const { scope, engine, inputs, type, get, editing, files, runtime, view } = await memoryEditor(daily ? '2026-12-20' : undefined);
    const replace = engine.replace;
    const field = () => inputs()[daily ? 0 : 1]!;
    const text = daily ? '- Updated (You said · 12-20)' : '- Updated';
    engine.replace = async () => { throw Error('temporarily unavailable'); };
    type(field(), text);
    get('Preview edit')!.click();
    get('Confirm edit')!.click();
    await waitForView(() => !!get('Retry memory change'));
    const stale = get('Retry memory change')!;
    const id = runtime.changeSets()[0]!.record.id;
    engine.replace = replace;
    scope.cached = false;
    assert.equal(editing.checkAccess(), false);
    assert.equal(inputs().length, 0);
    assert.doesNotMatch(view.text, /Updated|Existing/);
    if (mode === 'replacement') scope.file = {};
    scope.cached = true;
    editing.checkAccess();
    await waitForView(() => !!get('Retry memory change'));
    assert.equal(field().value, text);
    stale.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(files.get(path), initial);
    if (mode === 'edited') type(field(), '- Changed');
    get('Retry memory change')!.click();
    if (mode === 'replacement' || mode === 'edited') {
      assert.match(view.text, /Finish or discard/);
      assert.equal(files.get(path), initial);
      assert.equal(field().value, mode === 'edited' ? '- Changed' : text);
      return;
    }
    await waitForView(() => !!get('Undo edit'));
    assert.equal(editing(), false);
    assert.equal(files.get(path), initial.replace(daily ? 'Fact' : 'Existing  ', 'Updated'));
    assert.deepEqual(runtime.changeSets().map(item => item.record.id), [id]);
    get('Undo edit')!.click();
    await waitForView(() => files.get(path) === initial);
  });
}

for (const scenario of ['unchanged', 'index gap', 'other edit', 'new draft', 'replacement', 'new grant', 'same text']) {
  test('a retry in shared review settles only the original failed memory draft: ' + scenario, async () => {
    const { scope, engine, inputs, type, get, editing, files, runtime, bot, view } = await memoryEditor();
    const replace = engine.replace;
    engine.replace = async () => { throw Error('temporary'); };
    type(inputs()[1]!, '- Corrected');
    get('Preview edit')!.click();
    get('Confirm edit')!.click();
    await waitForView(() => !!get('Retry memory change'));
    const entry = runtime.changeSets()[0]!;
    engine.replace = replace;
    if (scenario === 'other edit') type(inputs()[2]!, '- Keep this separately');
    if (scenario === 'new draft') type(inputs()[1]!, '- Newer version');
    if (scenario === 'same text') files.set(path, initial.replace('Existing  ', 'Corrected'));
    else assert.equal((await runtime.reviewMemoryRetry!(entry)!()).done.length, 1);
    if (scenario === 'index gap') {
      scope.cached = false;
      editing.checkAccess();
      scope.cached = true;
    }
    if (scenario === 'replacement') scope.file = {};
    if (scenario === 'new grant') {
      assert.ok(await bot.confirm(await bot.review(), { ...choice, memory: false }));
      assert.ok(await bot.confirm(await bot.review(choice), choice));
      assert.equal(editing.checkAccess(), false);
      assert.equal(inputs().length, 0);
    } else editing.checkAccess();
    await new Promise(resolve => setImmediate(resolve));
    if (scenario === 'other edit') {
      assert.equal(inputs()[2]?.value, '- Keep this separately');
      assert.equal(editing(), true);
      inputs()[2]!.parent!.querySelectorAll('button').find(b => b.text === 'Discard edit')!.click();
    } else if (scenario === 'new draft') {
      assert.ok(inputs().some(i => i.value === '- Newer version') || view.text.includes('- Newer version'));
    }
    if (['unchanged', 'index gap', 'other edit'].includes(scenario)) {
      assert.equal(editing(), false);
      await waitForView(() => !!get('Undo edit'));
      assert.ok(!get('Retry memory change'));
      assert.doesNotMatch(view.text, /original line changed/);
    } else assert.equal(editing(), true);
    assert.equal(files.get(path), initial.replace('Existing  ', 'Corrected'));
    assert.equal(runtime.changeSets().length, 1);
  });
}

test('shared review cannot settle a failed draft while the retry receipt is still being saved', async () => {
  const { engine, state, inputs, get, type, editing, runtime } = await memoryEditor();
  const replace = engine.replace;
  engine.replace = async () => { throw Error('temporary'); };
  type(inputs()[1]!, '- Retry pending');
  get('Preview edit')!.click();
  get('Confirm edit')!.click();
  await waitForView(() => !!get('Retry memory change'));
  engine.replace = replace;
  const entry = runtime.changeSets()[0]!;
  const pending: boolean[] = [];
  state.saving = () => {
    if (runtime.changeSet(entry.record.id)?.record.state === 'applied' && runtime.working) {
      editing.checkAccess();
      pending.push(editing());
    }
  };
  assert.equal((await runtime.reviewMemoryRetry!(entry)!()).done.length, 1);
  assert.ok(pending.length && pending.every(Boolean));
  editing.checkAccess();
  await waitForView(() => !!get('Undo edit'));
  assert.equal(editing(), false);
});

test('a saved retry clears the matching draft even when the host is still indexing the write', async () => {
  const { host, scope, engine, inputs, type, get, editing, view, files } = await memoryEditor();
  const replace = engine.replace;
  engine.replace = async () => { throw Error('temporary'); };
  type(inputs()[1]!, '- Retried');
  get('Preview edit')!.click();
  get('Confirm edit')!.click();
  await waitForView(() => !!get('Retry memory change'));
  engine.replace = replace;
  const retry = host.memory!.retry!;
  host.memory!.retry = async (...args) => {
    const result = await retry(...args);
    scope.cached = false;
    editing.checkAccess();
    return result;
  };
  get('Retry memory change')!.click();
  await waitForView(() => !scope.cached && !inputs().length);
  scope.cached = true;
  editing.checkAccess();
  await waitForView(() => inputs().length === 4);
  assert.equal(editing(), false);
  assert.doesNotMatch(view.text, /original line changed/);
  assert.equal(files.get(path), initial.replace('Existing  ', 'Retried'));
  get('Undo edit')!.click();
  await waitForView(() => files.get(path) === initial);
});

test('retrying a remembered preference keeps its draft through repeated failures and completes it once', async () => {
  const f = await fixture();
  const view = Object.assign(new ViewElement(), { isConnected: true });
  let completed = 0;
  const editing = memoryPage(view as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {},
    'Prefer mornings', () => { completed++; });
  const get = (label: string) => view.all().find(e => e.tag === 'button' && e.text === label);
  const replace = f.engine.replace;
  f.engine.replace = async () => { throw Error('temporary'); };
  await waitForView(() => !!get('Remember'));
  get('Remember')!.click();
  await waitForView(() => !!get('Retry memory change'));
  const first = get('Retry memory change')!;
  first.click();
  await waitForView(() => !!get('Retry memory change') && first !== get('Retry memory change'));
  assert.equal(view.querySelectorAll('input')[0]!.value, 'Prefer mornings');
  assert.equal(f.files.get(path), initial);
  assert.equal(completed, 0);
  f.engine.replace = replace;
  get('Retry memory change')!.click();
  await waitForView(() => !!get('Undo latest memory change'));
  assert.equal(completed, 1);
  assert.equal(editing(), false);
  assert.equal(view.querySelectorAll('input')[0]!.value, '');
  assert.equal(f.files.get(path), initial.replace('## About', '- Prefer mornings\r\n## About'));
});

test('memory write errors offer a local diff and a retry after reopening', async () => {
  const f = await fixture();
  const replace = f.engine.replace;
  f.engine.replace = async () => { throw Error('temporary'); };
  await assert.rejects((await f.bot.memory.page())!.preview('- Corrected', { title: 'Your rules', line: 1 })!.confirm());
  f.engine.replace = replace;
  assert.equal(f.files.get(path), initial);
  assert.ok(f.runtime.retryable(f.runtime.changeSets()[0]!));
  const root = Object.assign(new ViewElement(), { isConnected: true });
  memoryPage(root as unknown as HTMLElement, f.restart(), {} as ViewHost, key => key, () => {});
  await waitForView(() => root.text.includes('Existing'));
  assert.match(root.text, /− - Existing.*\+ - Corrected/s);
  root.all().find(el => el.text === 'Retry memory change')!.click();
  await waitForView(() => root.text.includes('Undo latest memory change'));
  assert.equal(f.files.get(path), initial.replace('Existing  ', 'Corrected'));
  root.all().find(el => el.text === 'Undo latest memory change')!.click();
  await waitForView(() => f.files.get(path) === initial);
});

test('a batch preflights duplicates, settings, unsafe content, cumulative size and the undo budget before writing', async () => {
  const f = await fixture();
  const page = (await f.bot.memory.page())!;
  for (const lines of [['One', 'One'], ['One', 'Existing'], ['One', '## Heading'], ['One', '周末关闭简报'],
    ['One', 'Two\nThree'], ['a'.repeat(1000), 'b'.repeat(1000)], Array.from({ length: 201 }, (_, i) => String(i))]) {
    assert.equal(page.previewMany(lines), undefined);
  }
  assert.equal(f.files.get(path), initial);
  assert.equal(f.runtime.changeSets().length, 0);
});

test('earlier additions keep their receipts until newer lines are undone, including EOF without a newline', async () => {
  for (const body of [initial, '## About you\n\n## Your rules\n- Existing', null]) {
    const f = await fixture();
    if (body === null) {
      f.files.delete(path);
      const file = {};
      f.host.memory!.inspect = key => ({ file: f.files.has(key) ? file : null, note: f.host.note(key) });
    } else f.files.set(path, body);
    const batch = (await f.bot.memory.page())!.previewMany(['One', 'Two'])!;
    const saved = await batch.confirm();
    assert.equal(saved.length, 2);
    await assert.rejects(batch.confirm());
    const bot = f.restart();
    const after = (await bot.memory.page())!;
    assert.equal(after.history()[1]?.laterRule, true);
    assert.equal(await after.undo(saved[0]!), false);
    assert.deepEqual((await bot.memory.page())!.receipts, [...saved].reverse());
    assert.equal(await after.undo(saved[1]!), true);
    assert.equal(await after.undo(saved[0]!), true);
    assert.equal(f.files.get(path), body ?? template(path));
  }
});

test('a batch stops on an intervening edit, permission loss, exclusion or replacement before a subsequent write', async () => {
  for (const mode of ['edit', 'grant', 'exclusion', 'file']) {
    const f = await memoryEditor();
    const submit = f.host.memory!.submit;
    f.host.memory!.submit = async (...args) => {
      const id = await submit(...args);
      if (mode === 'edit') f.files.set(path, f.files.get(path) + 'manual');
      if (mode === 'grant') f.state.grant = null;
      if (mode === 'exclusion') f.scope.excluded = true;
      if (mode === 'file') f.scope.file = {};
      return id;
    };
    const batch = (await f.bot.memory.page())!.previewMany(['One', 'Two', 'Three'])!;
    assert.equal((await batch.confirm()).length, 1, mode);
    assert.equal(f.files.get(path), initial.replace('## About', '- One\r\n## About') + (mode === 'edit' ? 'manual' : ''));
  }
});

test('failed memory receipts require current authorization, exact text, same device and live window', async () => {
  for (const mode of ['text', 'excluded', 'revoked', 'renewed', 'expired', 'other-device']) {
    const f = await memoryEditor();
    const replace = f.engine.replace;
    f.engine.replace = async () => { throw Error('disk'); };
    await assert.rejects((await f.bot.memory.page())!.preview('Failed draft')!.confirm());
    f.engine.replace = replace;
    const page = (await f.bot.memory.page())!;
    const { id } = page.failures()[0]!;
    if (mode === 'text') f.files.set(path, initial + 'manual');
    if (mode === 'excluded') f.scope.excluded = true;
    if (mode === 'revoked') f.state.grant = null;
    if (mode === 'renewed') {
      await f.bot.confirm(await f.bot.review(), { ...choice, memory: false });
      await f.bot.confirm(await f.bot.review(choice), choice);
    }
    if (mode === 'expired') Object.assign(f.host.memory!, memoryWrites(f.runtime, f.engine, () => f.bot.memory.scope(), () => Date.parse(day) + 7 * 86400000));
    if (mode === 'other-device') f.runtime.ownDevice = () => false;
    assert.deepEqual((await f.bot.memory.page())?.failures() ?? [], [], mode);
    assert.equal(await page.retry(id), false, mode);
    assert.equal(f.files.get(path), initial + (mode === 'text' ? 'manual' : ''));
  }
});

test('manual approval, batch and retry check the file object even after the writing receipt is persisted', async () => {
  for (const mode of ['manual', 'batch', 'retry']) {
    const f = await memoryEditor();
    if (mode === 'retry') {
      const replace = f.engine.replace;
      f.engine.replace = async () => { throw Error('disk'); };
      await assert.rejects((await f.bot.memory.page())!.preview('Failed draft')!.confirm());
      f.engine.replace = replace;
    }
    let replaced = false;
    const save = f.engine.saveRecord;
    f.engine.saveRecord = async record => {
      await save(record);
      if (Object.values(record.items).some(item => item.status === 'writing')) {
        replaced = true;
        f.scope.file = {};
      }
    };
    const page = (await f.bot.memory.page())!;
    if (mode === 'manual') await assert.rejects(page.preview('One')!.confirm());
    if (mode === 'batch') assert.deepEqual(await page.previewMany(['One', 'Two'])!.confirm(), []);
    if (mode === 'retry') assert.equal(await page.retry(page.failures()[0]!.id), false);
    assert.ok(replaced);
    assert.equal(f.files.get(path), initial);
    assert.deepEqual(page.failures(), []);
    assert.deepEqual((await f.bot.memory.page())!.failures(), []);
  }
});

test('lost completion receipt during a batch asks to verify the next line and never resumes later lines by itself', async () => {
  const f = await fixture();
  const save = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    if (Object.values(record.items).some(item => item.status === 'done')) throw Error('closing');
    await save(record);
  };
  const root = Object.assign(new ViewElement(), { isConnected: true });
  memoryPage(root as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {}, 'One\nTwo');
  await waitForView(() => !!root.all().find(e => e.text === 'Remember'));
  root.all().find(e => e.text === 'Remember')!.click();
  await waitForView(() => root.text.includes('Check the next line'));
  f.engine.saveRecord = save;
  const bot = f.restart();
  await f.runtime.recover();
  assert.equal(f.files.get(path), initial.replace('## About', '- One\r\n## About'));
  assert.equal((await bot.memory.page())!.receipts.length, 1);
});

test('renewed access hides old diffs without losing the required order for undoing additions', async () => {
  const f = await fixture();
  const ids = await (await f.bot.memory.page())!.previewMany(['First', 'Last'])!.confirm();
  await f.bot.confirm(await f.bot.review(), { ...choice, memory: false });
  await f.bot.confirm(await f.bot.review(choice), choice);
  const page = (await f.bot.memory.page())!;
  assert.ok(page.history().every(item => !item.edit));
  assert.equal(await page.undo(ids[0]!), false);
  await assert.rejects(f.runtime.undo(ids[0]!));
  assert.ok(await page.undo(ids[1]!));
  assert.ok(await page.undo(ids[0]!));
  assert.equal(f.files.get(path), initial);
});

test('a batch cannot adopt a replacement made while the first create receipt is saving', async () => {
  const f = await memoryEditor();
  f.files.delete(path);
  const save = f.engine.saveRecord;
  let swapped = false;
  f.engine.saveRecord = async record => {
    await save(record);
    if (!swapped && Object.values(record.items).some(item => item.status === 'done')) {
      swapped = true;
      f.scope.file = {};
    }
  };
  const page = (await f.bot.memory.page())!;
  const ids = await page.previewMany(['One', 'Two'])!.confirm();
  assert.ok(swapped);
  assert.equal(ids.length, 1);
  assert.equal(f.files.get(path), template(path).replace('## About', '- One\n## About'));
});

test('a brief metadata gap during a partial batch hides the draft, then restores only pending rows and their warning', async () => {
  const f = await memoryEditor();
  const root = Object.assign(new ViewElement(), { isConnected: true });
  const editing = memoryPage(root as unknown as HTMLElement, f.bot, {} as ViewHost, key => key, () => {}, 'One\nTwo');
  const submit = f.host.memory!.submit;
  f.host.memory!.submit = async (...args) => {
    const id = await submit(...args);
    f.scope.cached = false;
    editing.checkAccess();
    return id;
  };
  await waitForView(() => !!root.all().find(e => e.text === 'Remember'));
  root.all().find(e => e.text === 'Remember')!.click();
  await waitForView(() => !f.scope.cached && !root.querySelectorAll('input').length);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(root.text, /One|Two|Existing/);
  f.scope.cached = true;
  editing.checkAccess();
  await waitForView(() => !!root.querySelectorAll('input').length);
  assert.equal(root.querySelectorAll('input')[0]!.value, 'Two');
  assert.match(root.text, /Check the next line/);
  assert.equal(f.files.get(path), initial.replace('## About', '- One\r\n## About'));
});

test('brief day link counts the visible decision once after a correction and follows the current memory note', async () => {
  const f = await automatic();
  const record = f.bot.facts.capture()!;
  assert.ok(await record('例子用 12 月那次', f.row));
  assert.ok(await record('例子换成 11 月那次', f.row));
  f.state.day = '2026-12-27';
  f.host.request = async (_, _req, dispatch) => {
    await dispatch();
    return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [], firstTask: 0, firstStep: '' } };
  };
  const bot = f.restart();
  assert.equal(await bot.briefs.refresh(true), 'prepared');
  assert.equal(bot.facts.count(bot.briefs.factBatch), 2);
  const initialNote = f.files.get(path)!;
  const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  }) });
  const days: string[] = [];
  const view = results(root as unknown as HTMLElement, bot, translator(() => 'en'), assert.fail, false, date => days.push(date));
  await waitForView(() => root.text.includes('Yesterday’s log'));
  await waitForView(() => root.text.includes('Recorded yesterday · 1'));
  const button = () => root.querySelectorAll('button').find(el => el.text.includes('View memory'));
  assert.match(root.text, /Memory changes in this batch · 2/);
  button()!.click();
  assert.deepEqual(days, [day]);
  const before = f.host.note;
  f.host.note = file => ({ ...before(file)!, revision: 'v2' });
  f.files.set(path, initialNote.replace('You said · ' + day, 'You said · 2026-12-24'));
  view.render();
  assert.equal(button(), undefined);
  assert.doesNotMatch(root.text, /Memory changes/);
  assert.match(root.text, /Yesterday’s log/);
  view.destroy();
});

test('the brief and daily review resolve short source dates only through one visible log without a batch', async () => {
  registerLabels();
  for (const locale of ['zh-CN', 'en'] as const) {
    const f = await automatic();
    const { host, bot, files } = f;
    const date = '2026-12-25';
    const older = log('2025-12-25');
    const duplicate = 'Support/Bot \u65e5\u5fd7/' + date + '.md';
    const short = '## Your rules\n- Rule (You said · 12-25)\n## \u5173\u4e8e\u4f60\n- \u65e7\u7248\u77ed\u65e5\u671f\uff08\u4f60\u8bf4\u7684 · 12-25\uff09\n'
      + '- Earlier (You said · 12-24)\n- Wrong year (You said · 2025-12-25)\n## Other\n- Private (You said · 12-25)\n';
    const mixed = short + '## Project · A\n- Habit (I noticed · 3 times · 12-25)\n- Full (You said · 2026-12-25)\n';
    files.set(log(date), '## What happened today\n- Ordinary fact\n');
    files.set(path, short);
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [] } };
    };
    assert.equal(await bot.briefs.refresh(true), 'prepared');
    assert.equal(bot.briefs.factBatch, undefined);
    let version = 1;
    host.indexRevision = () => String(version);
    host.note = file => files.has(file) ? { revision: file === path ? files.get(path) : 'same', exclusions: { supportFolder: 'Support' } } : null;
    const index = host.index;
    let scans = 0;
    host.index = () => { scans++; return index(); };
    const t = translator(() => locale);
    const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
    }) });
    const days: string[] = [];
    const view = results(root as unknown as HTMLElement, bot, t, assert.fail, false, d => days.push(d));
    const list = Object.assign(new ViewElement(), { isConnected: true });
    const daily = memoryPage(list as unknown as HTMLElement, bot, {} as ViewHost, t, () => {}, '', undefined, date);
    const link = (count: number) => root.querySelectorAll('button').find(e => e.text === t('Recorded yesterday · {count} · View memory', { count }));
    const rows = () => list.querySelectorAll('summary').map(item => item.text.trim());
    async function check(expected: string[]) {
      version++;
      view.render();
      daily.checkAccess();
      await waitForView(() => !!link(expected.length) && rows().length === expected.length);
      assert.deepEqual(rows(), expected);
    }
    await waitForView(() => !!link(1) && rows().length === 1);
    assert.deepEqual(rows(), ['\u65e7\u7248\u77ed\u65e5\u671f']);
    link(1)!.click();
    assert.deepEqual(days, [date]);
    files.set(path, mixed);
    await check(['\u65e7\u7248\u77ed\u65e5\u671f', 'Habit', 'Full']);
    const stale = link(3)!;
    const before = scans;
    for (let i = 0; i < 4; i++) { bot.memory.previousLog(); daily.checkAccess(); }
    assert.equal(scans, before);
    files.set(older, 'Another year');
    await check(['Full']);
    stale.click();
    assert.deepEqual(days, [date]);
    assert.equal(await bot.memory.logPath('12-25'), undefined);
    assert.equal(await bot.memory.logPath(date), log(date));
    files.delete(older);
    await check(['\u65e7\u7248\u77ed\u65e5\u671f', 'Habit', 'Full']);
    files.set(duplicate, 'Same day');
    version++;
    view.render();
    daily.checkAccess();
    await waitForView(() => rows().length === 1);
    assert.deepEqual(rows(), ['Full']);
    assert.ok(!link(3) && !link(1));
    files.delete(duplicate);
    await check(['\u65e7\u7248\u77ed\u65e5\u671f', 'Habit', 'Full']);
    assert.ok(await bot.confirm(await bot.review(), { ...choice, log: false, journal: false }));
    view.render();
    assert.equal(daily.checkAccess(), false);
    assert.ok(!link(3));
    assert.deepEqual(rows(), []);
    assert.equal(files.get(path), mixed);
    view.destroy();
    bot.stop();
  }
});

for (const failure of ['first null', 'first throw', 'second null', 'second throw', 'persistent', 'none', 'ambiguous']) {
  test('short date verification with unchanged metadata: ' + failure, async () => {
    const { bot, files, host } = await automatic();
    const date = '2026-12-23';
    files.set(log(date), '## What happened today\n- A fact\n');
    if (failure === 'ambiguous') files.set(log('2025-12-23'), 'Another year');
    files.set(path, '## About you\n- Legacy line (You said · 12-23)\n- Full line (I noticed · 2026-12-23)\n');
    host.request = async (_, _req, dispatch) => {
      await dispatch();
      return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [] } };
    };
    assert.equal(await bot.briefs.refresh(true), 'prepared');
    host.request = async () => assert.fail('a local date check cannot prepare another brief');
    const original = new Map(files);
    const read = host.read;
    host.indexRevision = () => 'fixed';
    let reads = 0;
    let unavailable = failure === 'persistent';
    host.read = async file => {
      if (file === log(date)) {
        reads++;
        if (unavailable || failure.startsWith('first') && reads === 1 || failure.startsWith('second') && reads === 2) {
          if (failure.endsWith('throw')) throw Error('temporarily unavailable');
          return null;
        }
      }
      return read(file);
    };
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
      defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
    }) });
    const t = translator(() => 'en');
    const days: string[] = [];
    const view = results(root as unknown as HTMLElement, bot, t, assert.fail, false, d => days.push(d));
    const list = Object.assign(new ViewElement(), { isConnected: true });
    const retry = (el: ViewElement) => el.querySelectorAll('button').find(b => b.text === 'Recheck dates without a year');
    const link = () => root.querySelectorAll('button').find(b => b.text.includes('View memory'));
    const rows = () => list.querySelectorAll('summary').map(item => item.text.trim());
    const count = (n: number) => {
      assert.equal(link()?.text, 'Recorded on 2026-12-23 · ' + n + ' · View memory');
      assert.match(root.text, /Previous log · 12-23 · Open/);
    };
    const partial = unavailable || failure === 'ambiguous';
    const full = ['Legacy line', 'Full line'];
    try {
      await settle();
      count(partial || failure.startsWith('first') ? 1 : 2);
      view.render();
      await settle();
      count(partial ? 1 : 2);
      link()!.click();
      assert.deepEqual(days, [date]);
      const daily = memoryPage(list as unknown as HTMLElement, bot, {} as ViewHost, t, assert.fail, '', undefined, days[0]);
      await settle();
      assert.deepEqual(rows(), partial || failure.startsWith('second') ? ['Full line'] : full);
      daily.checkAccess();
      await settle();
      assert.deepEqual(rows(), partial ? ['Full line'] : full);
      const expectedReads = failure === 'ambiguous' ? 0 : unavailable ? 4 : failure === 'none' ? 2 : 3;
      for (let i = 0; i < 4; i++) {
        view.render();
        daily.checkAccess();
        await settle();
        count(partial ? 1 : 2);
        assert.deepEqual(rows(), partial ? ['Full line'] : full);
      }
      assert.equal(reads, expectedReads);
      if (unavailable) {
        unavailable = false;
        const input = list.querySelectorAll('input')[0]!;
        input.value = 'Draft';
        input.dispatchEvent(new Event('input'));
        assert.equal(retry(list)?.disabled, true);
        daily.checkAccess();
        await settle();
        assert.equal(list.querySelectorAll('input')[0]?.value, 'Draft');
        assert.equal(reads, expectedReads);
        list.querySelectorAll('button').find(b => b.text === 'Discard edit')!.click();
        retry(root)!.click();
        retry(list)!.click();
        await settle();
        count(2);
        assert.deepEqual(rows(), full);
        assert.equal(reads, expectedReads + 2);
      }
      assert.ok(!retry(root) && !retry(list));
      assert.deepEqual(files, original);
    } finally {
      view.destroy();
      bot.stop();
    }
  });
}

test('an unreadable or newly ambiguous log cannot supply the year of a short date', async () => {
  const { bot, files, host } = await fixture();
  files.set(log(day), 'Log');
  files.set(path, '## About you\n- Short (I noticed · 12-26)\n- Full (You said · 2026-12-26)\n');
  const read = host.read;
  for (const issue of ['missing', 'excluded', 'another year']) {
    const view = Object.assign(new ViewElement(), { isConnected: true });
    host.read = async file => {
      if (file !== log(day)) return read(file);
      if (issue === 'missing') return null;
      if (issue === 'excluded') return { fields: { tangrow_ai: false }, body: 'Hidden' };
      files.set(log('2024-12-26'), 'Older');
      return read(file);
    };
    memoryPage(view as unknown as HTMLElement, bot, {} as ViewHost, key => key, () => {}, '', undefined, day);
    await waitForView(() => view.text.includes('Full'));
    assert.doesNotMatch(view.text, /Short/);
    assert.equal(await bot.memory.logPath('12-26'), undefined);
  }
});

test('the dated brief link uses the previous permitted log without an event batch and drops a stale read', async () => {
  const f = await automatic();
  const previous = '2026-12-23';
  f.files.set(log(previous), '## What happened today\n- Ordinary fact\n');
  f.files.set(path, '## Your rules\n- Rule (You said · 2026-12-23)\n## About you\n- One (You said · 2026-12-23)\n'
    + '- Earlier (You said · 2026-12-22)\n- Two（我看到的 · 2026-12-23）\n## Other\n- Not visible (You said · 2026-12-23)\n');
  f.host.request = async (_, _req, dispatch) => {
    await dispatch();
    return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [] } };
  };
  const bot = f.bot;
  assert.equal(await bot.briefs.refresh(true), 'prepared');
  assert.equal(bot.briefs.factBatch, undefined);
  const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  }) });
  const days: string[] = [];
  const view = results(root as unknown as HTMLElement, bot, translator(() => 'en'), assert.fail, false, date => days.push(date));
  await waitForView(() => root.text.includes('Recorded on 2026-12-23 · 2'));
  assert.doesNotMatch(root.text, /yesterday|Memory changes/);
  const link = root.querySelectorAll('button').find(el => el.text.includes('View memory'))!;
  link.click();
  assert.deepEqual(days, [previous]);
  const original = f.host.note;
  const pending = Promise.withResolvers<string>();
  let reads = 0;
  f.host.memory!.read = async () => { reads++; return pending.promise; };
  f.host.note = file => ({ ...original(file)!, revision: 'v2' });
  view.render();
  view.render();
  assert.equal(reads, 1);
  f.host.note = file => file === path ? { ...original(file)!, fields: { tangrow_ai: false } } : original(file);
  view.render();
  link.click();
  pending.resolve(f.files.get(path)!);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.deepEqual(days, [previous]);
  assert.doesNotMatch(root.text, /View memory|Recorded on|Memory changes/);
  assert.match(root.text, /Previous log · 12-23/);
  f.files.delete(log(previous));
  view.render();
  assert.doesNotMatch(root.text, /Previous log/);
  view.destroy();
});

test('a revoked internal memory preview can never surface as a pending change in shared review', async () => {
  const f = await fixture();
  const submit = f.runtime.submitMemory.bind(f.runtime);
  let queued = '';
  f.runtime.submitMemory = async (...args) => {
    const stored = await submit(...args);
    queued = stored.proposal.id;
    await f.bot.confirm(await f.bot.review(), { ...choice, memory: false });
    return stored;
  };
  await assert.rejects((await f.bot.memory.page())!.preview('- Sensitive change', { title: 'Your rules', line: 1 })!.confirm());
  assert.ok(queued);
  for (const reload of [false, true]) {
    if (reload) f.restart();
    assert.equal(f.files.get(path), initial);
    assert.equal(f.runtime.proposals().length, 0);
    assert.equal(f.runtime.proposal(queued), undefined);
    assert.equal(f.runtime.pendingCount(), 0);
  }
});

test('shared retry preserves the memory review identity and never writes the previous language fallback', async () => {
  for (const mode of ['path', 'file', 'grant', 'snapshot', 'unchanged']) {
    const f = await memoryEditor();
    const replace = f.engine.replace;
    f.engine.replace = async () => { throw Error('temporary'); };
    await assert.rejects((await f.bot.memory.page())!.preview('New rule')!.confirm());
    f.engine.replace = replace;
    const entry = f.runtime.changeSets()[0]!;
    await assert.rejects(f.runtime.retry(entry.record.id));
    const retry = f.runtime.reviewMemoryRetry?.(entry);
    assert.ok(retry);
    if (mode === 'path') f.scope.path = 'Support/Bot 记忆.md';
    if (mode === 'file') f.scope.file = {};
    if (mode === 'grant') f.state.grant = null;
    if (mode === 'snapshot') f.files.set(path, initial + 'Manual');
    if (mode === 'unchanged') {
      assert.equal((await retry()).done.length, 1);
      assert.match(f.files.get(path)!, /New rule/);
      assert.equal((await f.runtime.undo(entry.record.id)).undone.length, 1);
    } else {
      await assert.rejects(retry());
      if (mode === 'path' || mode === 'grant') assert.equal(f.runtime.reviewMemoryRetry?.(entry), undefined);
    }
    assert.equal(f.files.get(path), initial + (mode === 'snapshot' ? 'Manual' : ''), mode);
  }
});

test('a temporary read error on the dated brief link can recover on the next render without a changed file', async () => {
  const f = await automatic();
  const previous = '2026-12-23';
  f.files.set(log(previous), '## What happened today\n- A fact\n');
  f.files.set(path, '## About you\n- One (You said · 2026-12-23)\n');
  f.host.request = async (_, _req, dispatch) => {
    await dispatch();
    return { usage: { input: 1, output: 1 }, json: { order: [1], planToday: [] } };
  };
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  const root = Object.assign(new ViewElement(), { ownerDocument: Object.assign(new EventTarget(), {
    defaultView: { IntersectionObserver: class { observe() {} disconnect() {} } }
  }) });
  const read = f.host.memory!.read;
  let reads = 0;
  f.host.memory!.read = async (...args) => {
    if (args[0] === path && !reads++) throw Error('temporarily unavailable');
    return read(...args);
  };
  const view = results(root as unknown as HTMLElement, f.bot, translator(() => 'en'), assert.fail, false, () => {});
  try {
    await waitForView(() => reads === 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.doesNotMatch(root.text, /View memory/);
    view.render();
    await waitForView(() => root.text.includes('Recorded on 2026-12-23 · 1'));
    assert.equal(reads, 2);
  } finally { view.destroy(); }
});

test('recovery does not replay an interrupted manual retry without the reviewed file identity', async () => {
  for (const mode of ['previous-language', 'same-path-copy', 'already-written']) {
    const f = await memoryEditor();
    const replace = f.engine.replace;
    f.engine.replace = async () => { throw Error('temporary'); };
    await assert.rejects((await f.bot.memory.page())!.preview('Only reviewed')!.confirm());
    f.engine.replace = replace;
    const entry = f.runtime.changeSets()[0]!;
    const retry = f.runtime.reviewMemoryRetry!(entry)!;
    const save = f.engine.saveRecord;
    f.engine.saveRecord = async record => {
      const status = Object.values(record.items)[0]!.status;
      if (mode === 'already-written' && status === 'done') throw Error('after write');
      await save(record);
      if (mode !== 'already-written' && status === 'writing') throw Error('before write');
    };
    await assert.rejects(retry(), /before write|after write/);
    f.engine.saveRecord = save;
    if (mode === 'previous-language') f.scope.path = 'Support/Bot 记忆.md';
    if (mode === 'same-path-copy') f.scope.file = {};
    const bot = f.restart();
    await f.runtime.recover();
    await f.runtime.recover();
    if (mode === 'already-written') {
      assert.equal(f.files.get(path)!.split('Only reviewed').length, 2);
      assert.ok(await (await bot.memory.page())!.undo(entry.record.id));
    }
    assert.equal(f.files.get(path), initial, mode);
  }
});

test('an interrupted manual retry needs the exact persisted result, not just matching editor text', async () => {
  for (const mode of ['buffer', 'other draft', 'not written', 'disk only', 'disk and editor',
    'disk with other draft', 'stale disk read', 'no verifier', 'revoked']) {
    const f = await memoryEditor();
    const replace = f.engine.replace;
    f.engine.replace = async () => { throw Error('temporary'); };
    await assert.rejects((await f.bot.memory.page())!.preview('Check this line')!.confirm());
    f.engine.replace = replace;
    const entry = f.runtime.changeSets()[0]!;
    const change = entry.record.changes[0]!;
    assert.ok(change.kind === 'update-bot-memory');
    const next = memoryContent(initial, change)!;
    assert.ok(next.includes('Check this line'));
    const save = f.engine.saveRecord;
    f.engine.saveRecord = async record => {
      await save(record);
      if (record.items[change.id]?.status === 'writing') throw Error('before write');
    };
    await assert.rejects(f.runtime.reviewMemoryRetry!(entry)!(), /before write/);
    f.engine.saveRecord = save;
    const landed = mode.startsWith('disk');
    if (landed) f.files.set(path, next);
    const disk = f.files.get(path)!;
    const buffer = mode.includes('draft') ? 'user draft' :
      ['buffer', 'disk and editor', 'no verifier', 'revoked'].includes(mode) ? next : undefined;
    const read = f.engine.read;
    f.engine.read = async file => file === path ? (mode === 'stale disk read' ? next : buffer ?? disk) : read(file);
    if (mode === 'no verifier') delete f.engine.readForWrite;
    else f.engine.readForWrite = async file => file === path
      ? { content: buffer ?? disk, fromEditor: buffer !== undefined && buffer !== disk }
      : { content: await read(file), fromEditor: false };
    if (mode === 'revoked') await f.bot.confirm(await f.bot.review(), { ...choice, memory: false });
    f.restart();
    await f.runtime.recover();
    assert.equal(f.files.get(path), disk, mode);
    const accepted = mode === 'disk only' || mode === 'disk and editor';
    const recovered = f.runtime.changeSet(entry.record.id)!;
    assert.equal(recovered.record.items[change.id]?.status, accepted ? 'done' : 'paused', mode);
    assert.equal(f.runtime.undoable(recovered), accepted, mode);
    f.engine.read = read;
    const bot = f.restart();
    assert.deepEqual(await f.runtime.recover(), [], mode);
    assert.equal(f.runtime.changeSet(entry.record.id)?.record.items[change.id]?.status, accepted ? 'done' : 'paused', mode);
    assert.equal(f.files.get(log(day))?.split('Added a line').length ?? 1, accepted ? 2 : 1, mode);
    if (accepted) assert.ok(await (await bot.memory.page())!.undo(entry.record.id), mode);
    assert.equal(f.files.get(path), accepted ? initial : disk, mode);
  }
});

test('a stale undo action explains memory consent without losing the receipt or requiring activation', async () => {
  const f = await memoryEditor();
  const id = await (await f.bot.memory.page())!.preview('Local preference')!.confirm();
  const saved = f.files.get(path);
  assert.equal(f.runtime.memoryUndoTarget?.(), path);
  f.scope.excluded = true;
  assert.equal(f.runtime.memoryUndoTarget?.(), undefined);
  await assert.rejects(f.runtime.undo(id), /Allow memory in read access/);
  assert.equal(f.runtime.changeSet(id)?.record.state, 'applied');
  f.scope.excluded = false;
  assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, memory: false }));
  assert.equal(f.runtime.memoryUndoTarget?.(), undefined);
  await assert.rejects(f.runtime.undo(id), /Allow memory in read access/);
  assert.equal(f.files.get(path), saved);
  assert.ok(await f.bot.confirm(await f.bot.review(choice), choice));
  assert.ok(await (await f.bot.memory.page())!.undo(id));
  assert.equal(f.files.get(path), initial);
});

test('a host error after a memory edit needs the same disk evidence as recovery', async () => {
  for (const persisted of [false, true]) {
    const f = await fixture();
    const read = f.engine.read;
    const replace = f.engine.replace;
    f.engine.replace = async (file, before, next, guard) => {
      if (file !== path) return replace(file, before, next, guard);
      if (persisted) await replace(file, before, next, guard);
      f.engine.read = async target => target === path ? next : read(target);
      f.engine.readForWrite = async target => ({ content: await f.engine.read(target), fromEditor: target === path && !persisted });
      throw Error('write interrupted');
    };
    const saving = (await f.bot.memory.page())!.preview('Check the disk')!.confirm();
    if (persisted) await saving;
    else await assert.rejects(saving);
    const entry = f.runtime.changeSets()[0]!;
    assert.equal(Object.values(entry.record.items)[0]?.status, persisted ? 'done' : 'paused');
    assert.equal(f.runtime.undoable(entry), persisted);
    assert.equal(f.files.get(path)!.includes('Check the disk'), persisted);
  }
});

test('a draft cannot finish an interrupted manual memory undo or consume its recovery record', async () => {
  const f = await fixture();
  const id = await (await f.bot.memory.page())!.preview('Keep this until undo')!.confirm();
  const saved = f.files.get(path)!;
  const persist = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    await persist(record);
    if (Object.values(record.items).some(item => item.undo === 'writing')) throw Error('undo interrupted');
  };
  await assert.rejects(f.runtime.undo(id), /undo interrupted/);
  f.engine.saveRecord = persist;
  const read = f.engine.read;
  const verify = f.engine.readForWrite!;
  f.engine.read = async file => file === path ? initial : read(file);
  f.engine.readForWrite = async file => file === path ? { content: initial, fromEditor: true } : verify(file);
  f.restart();
  await f.runtime.recover();
  const pending = f.runtime.changeSet(id)!;
  assert.equal(pending.record.state, 'undoing');
  assert.equal(Object.values(pending.record.items)[0]?.undo, 'writing');
  assert.equal(f.files.get(path), saved);
  assert.ok(f.runtime.undoable(pending));
  f.engine.read = read;
  f.engine.readForWrite = verify;
  assert.equal((await f.runtime.undo(id)).undone.length, 1);
  assert.equal(f.files.get(path), initial);
  f.restart();
  assert.deepEqual(await f.runtime.recover(), []);
});

test('losing permission after saving the undo intent keeps the pending manual undo', async () => {
  const f = await memoryEditor();
  const id = await (await f.bot.memory.page())!.preview('Hold the credential')!.confirm();
  const before = f.files.get(path);
  const persist = f.engine.saveRecord;
  f.engine.saveRecord = async record => {
    await persist(record);
    if (Object.values(record.items).some(item => item.undo === 'writing')) {
      f.engine.saveRecord = persist;
      assert.ok(await f.bot.confirm(await f.bot.review(), { ...choice, memory: false }));
    }
  };
  await assert.rejects(f.runtime.undo(id), /Allow memory in read access/);
  const bot = f.restart();
  await f.runtime.recover();
  const pending = f.runtime.changeSet(id)!;
  assert.equal(pending.record.state, 'undoing');
  assert.equal(Object.values(pending.record.items)[0]?.undo, 'writing');
  assert.equal(f.files.get(path), before);
  assert.ok(await bot.confirm(await bot.review(choice), choice));
  assert.equal((await f.runtime.undo(id)).undone.length, 1);
  assert.equal(f.files.get(path), initial);
});

test('a short-date approval stays bound to its log revision through the atomic memory write', async () => {
  const date = '2026-12-20';
  const source = log(date);
  for (const action of ['edit', 'delete', 'retry', 'full date']) {
    const { files, bot, host, state, engine } = await memoryEditor(date);
    const original = action === 'full date' ? initial.replace('12-20', date) : initial;
    files.set(path, original);
    const page = (await bot.memory.page(date))!;
    const plan = page.preview(action === 'delete' ? null : '- Updated (You said · 2026-12-20)', { title: 'About you', line: 3 })!;
    let confirm: () => Promise<boolean> = async () => !!await plan.confirm().catch(() => undefined);
    if (action === 'retry') {
      const replace = engine.replace;
      engine.replace = async () => { throw Error('temporary'); };
      await assert.rejects(plan.confirm());
      engine.replace = replace;
      const failed = (await bot.memory.page(date))!;
      const id = failed.failures()[0]!.id;
      confirm = () => failed.retry(id);
    }
    let changed = false;
    const note = host.note;
    const read = host.read;
    // An editor invalidates the log revision before its frontmatter reaches the metadata cache.
    const invalidate = () => {
      changed = true;
      host.note = file => file === source ? { ...note(file)!, revision: 'edited' } : note(file);
      host.read = async file => file === source ? { fields: { tangrow_ai: false }, body: 'Excluded' } : read(file);
    };
    if (action === 'retry') {
      const replace = engine.replace;
      engine.replace = (...args) => { invalidate(); return replace(...args); };
    } else state.saving = invalidate;
    const written = await confirm();
    assert.ok(changed, action);
    assert.equal(files.get(path) === original, action !== 'full date', action);
    assert.equal(written, action === 'full date', action);
  }
});

test('a second failed row cannot displace the first draft when retrying in memory or shared review', async () => {
  for (const shared of [false, true]) {
    const { engine, runtime, files, inputs, type, view, get, editing } = await memoryEditor();
    const replace = engine.replace;
    engine.replace = async () => { throw Error('temporary'); };
    const retries = () => view.querySelectorAll('button').filter(b => b.text === 'Retry memory change');
    const row = (index: number, text: string) => inputs()[index]!.parent!.querySelectorAll('button').find(b => b.text === text)!;
    for (const line of [1, 2]) {
      type(inputs()[line]!, line === 1 ? '- First draft' : '- Second draft');
      row(line, 'Preview edit').click();
      get('Confirm edit')!.click();
      await waitForView(() => retries().length === line);
    }
    engine.replace = replace;
    const first = runtime.changeSets().find(e => e.record.changes[0]?.kind === 'update-bot-memory'
      && e.record.changes[0].replacement === '- First draft')!;
    const retry = retries().find(button => button.parent!.text.includes('First draft'))!;
    retry.click();
    assert.match(view.text, /Finish or discard/);
    assert.equal(files.get(path), initial);
    row(2, 'Discard edit').click();
    if (shared) {
      assert.equal((await runtime.reviewMemoryRetry!(first)!()).done.length, 1);
      editing.checkAccess();
    } else retry.click();
    await waitForView(() => !!get('Undo edit'));
    assert.equal(editing(), false);
    assert.equal(files.get(path), initial.replace('Existing  ', 'First draft'));
    assert.equal(runtime.changeSets().length, 2);
  }
});
