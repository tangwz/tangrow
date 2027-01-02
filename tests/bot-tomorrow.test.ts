import assert from 'node:assert/strict';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { UNDO_WINDOW_MS } from '../src/engine/apply';
import { revisionOfParts } from '../src/engine/revision';
import { emptyRuns, readEngineRuns, type EngineRuns } from '../src/engine/runs';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import { taskReview } from '../src/engine/task-review';
import { renderTaskCards } from '../src/bot/view/tasks';
import type { TaskCards } from '../src/bot/host';
import { translator } from '../src/bot/view/labels';
import { ViewElement } from './fixtures/bot-view';
import { planTomorrow, undoTomorrow, verifyTomorrow } from '../src/engine/follow-recovery';

const path = 'Work/Project.md';
const day = '2027-01-01';
const line = 1;
const old = '> 1. [/]  Task #tag/a ⏳️\t2026-12-19   📅 2026-12-31 ^abc  ';
const updated = old.replace('2026-12-19', day);
const before = '# Heading\r\n' + old + '\r\nOther\nLast';
const after = before.replace(old, updated);
const revision = (text: string) => revisionOfParts(null, text, text);

function fixture(text = before, original = old) {
  const state = {
    text, file: { stat: { ctime: 123 } }, allowed: true, active: true, dirty: false, grant: 'original',
    now: new Date(2026, 11, 31, 18).getTime(), writes: 0, saves: 0, failSave: 0, verify: true, threw: false,
    interrupt: () => {}, disk: emptyRuns()
  };
  let runs = emptyRuns();
  const request = { path, original, day, line, revision: revision(text) };
  const valid = () => state.grant === 'original' && state.active;
  let id = 0;
  const host: EngineRuntimeDeps['host'] = {
    taskFile: p => p === path ? state.file : null,
    allowTaskEdit: p => state.allowed && p === path,
    taskReady: () => 'ready',
    readForWrite: async () => ({ content: state.text, fromEditor: state.dirty }),
    read: async () => state.text,
    replace: async (_, expected, next, guard) => {
      assert.equal(guard?.diskOnly, true);
      const durable = state.disk.changeSets.at(-1)?.record;
      assert.ok(durable?.followUp);
      assert.equal(durable.followUp.expected, revision(next));
      state.interrupt();
      if (!guard?.() || expected !== state.text || state.dirty) return false;
      state.text = next;
      state.writes++;
      if (state.threw) throw Error('lost reply');
      return true;
    },
    saveTask: async (_, expected, check, options) => {
      assert.ok(options?.verifyOnly, 'never flush the editor');
      return state.verify && check() && !state.dirty && state.text === expected;
    },
    split: body => ({ fields: null, body }), serialize: (_, body) => body,
    saveRecord: async record => {
      const entry = runs.changeSets.find(e => e.record.id === record.id)!;
      const previous = entry.record;
      entry.record = structuredClone(record);
      try { await deps.persist('bot'); } catch (error) { entry.record = previous; throw error; }
    },
    create: async () => assert.fail(), trash: async () => assert.fail(), processFrontMatter: async () => assert.fail(),
    resolveLink: link => link, exists: () => true, journal: () => assert.fail('no journal')
  };
  const deps: EngineRuntimeDeps = {
    host, canUse: () => state.active, device: () => 'here', id: () => 'c' + ++id, now: () => state.now,
    locale: () => 'en', notify() {},
    persist: async target => {
      assert.equal(target, 'bot');
      if (++state.saves === state.failSave) throw Error('full');
      state.disk = structuredClone(runs);
    }
  };
  const entry = () => runs.changeSets[0]!;
  return {
    state, host, deps, request, valid, entry,
    write: () => planTomorrow(deps, runs, request, valid),
    undo: () => undoTomorrow(entry(), host, deps.now),
    reload() { runs = readEngineRuns(structuredClone(state.disk), state.now); return runs; },
    verify: () => verifyTomorrow(entry(), host)
  };
}

test('only the planned date changes, including CRLF, tabs, trailing spaces, tags, deadline and checkbox', async () => {
  const f = fixture();
  assert.equal(await f.write(), 'applied');
  assert.equal(f.state.text, after);
  assert.equal(f.state.writes, 1);
  const runs = f.reload();
  assert.equal(runs.changeSets.length, 1);
  assert.deepEqual(runs.proposals, []);
  assert.deepEqual(runs.usageLedger, []);
  assert.equal(runs.pendingLog, undefined);
  assert.equal(f.entry().logging, undefined);
  assert.equal(f.entry().record.state, 'applied');
  f.state.now += UNDO_WINDOW_MS;
  assert.equal((await f.undo()).undone.length, 1);
  assert.equal(f.state.text, before);
});

test('no planned date and no final newline: undo removes exactly the insertion after unrelated edits and shifts', async () => {
  const original = '  - [ ] Test #tag   📅 2026-12-31 ^id  ';
  const f = fixture('Title\r\n' + original, original);
  assert.equal(await f.write(), 'applied');
  const next = original.replace('#tag', '#tag ⏳ ' + day);
  assert.equal(f.state.text, 'Title\r\n' + next);
  f.reload();
  f.state.text = 'New\nText\r\n' + next + '\nFooter';
  assert.equal((await f.undo()).undone.length, 1);
  assert.equal(f.state.text, 'New\nText\r\n' + original + '\nFooter');
});

for (const [why, text] of [
  ['edited', after.replace('Task', 'Updated')], ['checked', after.replace('[/]', '[x]')],
  ['duplicate', after + '\n' + updated], ['collision', after + '\n' + old], ['fenced', '~~~\n' + updated + '\n~~~']
] as const) test('undo refuses the task and records the reason: ' + why, async () => {
  const f = fixture();
  assert.equal(await f.write(), 'applied');
  f.state.text = text;
  assert.equal((await f.undo()).skipped.length, 1);
  assert.equal(f.state.text, text);
  assert.equal(f.state.writes, 1);
  f.reload();
  assert.equal(f.entry().record.followUp?.issue, why === 'duplicate' || why === 'collision' ? 'duplicate' : 'changed');
});

test('undo expires after seven days and cannot follow a different file with the same path', async () => {
  for (const mode of ['expired', 'replacement', 'dirty']) {
    const f = fixture();
    assert.equal(await f.write(), 'applied');
    if (mode === 'expired') f.state.now += UNDO_WINDOW_MS + 1;
    if (mode === 'replacement') f.state.file = structuredClone(f.state.file);
    if (mode === 'dirty') f.state.dirty = true;
    await assert.rejects(f.undo());
    assert.equal(f.state.text, after);
  }
});

for (const race of ['revoked', 'replaced grant', 'paused', 'midnight', 'file', 'ctime', 'editor', 'other line', 'same line', 'duplicate']) {
  test('rechecks at the atomic replacement: ' + race, async () => {
    const f = fixture();
    const s = f.state;
    let called = false;
    s.interrupt = () => {
      called = true;
      if (race === 'revoked') s.allowed = false;
      if (race === 'replaced grant') s.grant = 'new';
      if (race === 'paused') s.active = false;
      if (race === 'midnight') s.now += 86400000;
      if (race === 'file') s.file = structuredClone(s.file);
      if (race === 'ctime') s.file.stat.ctime++;
      if (race === 'editor') s.dirty = true;
      if (race === 'other line') s.text += '!';
      if (race === 'same line') s.text = s.text.replace('Task', 'Edit');
      if (race === 'duplicate') s.text += '\n' + old;
    };
    assert.equal(await f.write(), 'unchanged');
    assert.ok(called);
    assert.equal(s.writes, 0);
  });
}

test('rejects stale file snapshots, wrong coordinates, duplicate rows, colliding results and unsaved edits before staging', async () => {
  for (const mode of ['digest', 'shift', 'duplicate', 'result', 'dirty', 'tomorrow', 'recurring', 'ambiguous']) {
    const f = fixture();
    if (mode === 'digest') f.state.text += ' ';
    if (mode === 'shift') f.request.line++;
    if (mode === 'duplicate') f.state.text += '\n' + old;
    if (mode === 'result') f.state.text += '\n' + updated;
    if (mode === 'dirty') f.state.dirty = true;
    if (mode === 'tomorrow') f.request.day = '2027-01-02';
    if (mode === 'recurring' || mode === 'ambiguous') {
      f.request.original += mode === 'recurring' ? ' 🔁 every week' : ' ⏳ 2026-02-30';
      f.state.text = before.replace(old, f.request.original);
    }
    if (mode !== 'digest') f.request.revision = revision(f.state.text);
    assert.equal(await f.write(), 'unchanged', mode);
    assert.equal(f.state.writes + f.state.saves, 0, mode);
  }
});

test('a failed first checkpoint never touches the file or leaves a credential', async () => {
  const f = fixture();
  f.state.failSave = 1;
  assert.equal(await f.write(), 'unchanged');
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.writes, 0);
  assert.equal(f.entry(), undefined);
});

for (const mode of ['reply', 'read-back', 'checkpoint'] as const) test('unconfirmed ' + mode + ' never reports success, restart only verifies', async () => {
  const f = fixture();
  f.state.failSave = mode === 'checkpoint' ? 2 : 0;
  f.state.threw = mode === 'reply';
  f.state.verify = mode !== 'read-back';
  assert.equal(await f.write(), 'unverified');
  assert.equal(f.state.text, after);
  f.reload();
  assert.equal(f.entry().record.state, 'applying');
  f.state.threw = false;
  f.state.verify = true;
  f.state.dirty = true;
  assert.equal(await f.verify(), false);
  f.state.dirty = false;
  assert.ok(await f.verify());
  assert.equal(f.state.writes, 1);
  assert.equal(f.entry().record.state, 'applied');
  assert.equal((await f.undo()).undone.length, 1);
  assert.equal(f.state.text, before);
});

test('interrupted write never replays or claims a matching row in a changed file', async () => {
  for (const disk of [before, after + '\nOther change']) {
    const f = fixture();
    f.host.replace = async () => { throw Error('interrupted'); };
    assert.equal(await f.write(), 'unverified');
    f.state.text = disk;
    f.reload();
    assert.ok(await f.verify());
    assert.equal(f.entry().record.items[f.entry().record.changes[0]!.id]?.status, 'paused');
    assert.equal(f.state.text, disk);
  }
});

test('a lost undo checkpoint recovers against the shifted file, without a second write', async () => {
  const f = fixture();
  await f.write();
  f.state.text = 'Added\n' + after;
  f.state.failSave = f.state.saves + 2;
  await assert.rejects(f.undo());
  f.reload();
  assert.equal(f.entry().record.state, 'undoing');
  assert.ok(await f.verify());
  assert.equal(f.entry().record.state, 'undone');
  assert.equal(f.state.writes, 2);
  assert.equal(f.state.text, 'Added\n' + before);
});

test('a legacy task credential without followUp still loads and undoes normally', async () => {
  const f = fixture();
  const runtime = new EngineRuntime({ ...f.deps, persist: async () => {} });
  f.host.saveRecord = record => runtime.saveRecord(record);
  f.host.journal = undefined;
  f.host.saveTask = undefined;
  f.host.replace = async (_, expected, next) => {
    if (expected !== f.state.text) return false;
    f.state.text = next;
    return true;
  };
  const { proposal } = await runtime.submitBot([{ path, original: old, line, status: '/', label: old.split(']  ')[1]!,
    edit: { kind: 'date', marker: '⏳', date: day } }]);
  const { changeSetId } = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  assert.equal(f.state.text, after);
  runtime.load(runtime.toJSON());
  assert.equal(runtime.changeSet(changeSetId)?.record.followUp, undefined);
  await runtime.undo(changeSetId);
  assert.equal(f.state.text, before);
});

test('the runtime serializes two windows, publishes one undo receipt and only verifies an interrupted click on restart', async () => {
  const f = fixture();
  const runtime = new EngineRuntime({ ...f.deps, persist: async () => {
    f.state.disk = runtime.activeRuns();
  } });
  f.host.saveRecord = record => runtime.saveRecord(record);
  const engine = runtime as EngineRuntime & { planTomorrow: NonNullable<TaskCards['planTomorrow']> };
  const review = taskReview(runtime, f.host, () => true);
  const click = () => engine.planTomorrow(f.request, f.valid);
  assert.deepEqual(await Promise.all([click(), click()]), ['applied', 'unchanged']);
  assert.equal(f.state.writes, 1);
  assert.equal(runtime.proposals().length, 0);
  assert.equal(review.list().length, 1);
  assert.equal(review.list()[0]?.undoable, true);
  await runtime.undo(review.list()[0]!.id);
  assert.equal(f.state.text, before);
  f.state.verify = false;
  assert.equal(await click(), 'unverified');
  const writes = f.state.writes;
  runtime.load(f.state.disk);
  f.state.verify = true;
  await runtime.recover();
  assert.equal(f.state.writes, writes);
  assert.equal(review.list().at(-1)?.undoable, true);
});

function renderReceipt(runs: EngineRuns, f: ReturnType<typeof fixture>, status?: HTMLElement) {
  const runtime = new EngineRuntime({ ...f.deps, persist: async () => { f.state.disk = runtime.activeRuns(); } });
  runtime.load(runs);
  f.host.saveRecord = record => runtime.saveRecord(record);
  const root = new ViewElement();
  renderTaskCards(root as unknown as HTMLElement, translator(() => 'en'), {
    ...taskReview(runtime, f.host, () => true), undo: (id: string) => runtime.undo(id)
  } as unknown as TaskCards, undefined, undefined, undefined, status);
  return root;
}

test('revoking access to a displayed tomorrow receipt announces the change without note details or replay', async () => {
  const f = fixture();
  await f.write();
  const runtime = new EngineRuntime(f.deps);
  runtime.load(f.reload());
  let revoked = false;
  const tasks = taskReview(runtime, f.host, target => !revoked || target !== path) as unknown as TaskCards;
  const render = (status: ViewElement) => {
    const root = new ViewElement();
    renderTaskCards(root as unknown as HTMLElement, translator(() => 'en'), tasks, undefined, undefined, undefined, status as unknown as HTMLElement);
    return root;
  };
  const status = new ViewElement();
  assert.match(render(status).text, /Undo within/);
  const message = 'Cannot verify the saved note and access. Check for unsaved edits or a change in permissions.';
  for (let i = 0; i < 2; i++) {
    revoked = true;
    const hidden = render(status);
    assert.equal(status.text, message);
    assert.equal(hidden.text, message);
    assert.deepEqual(hidden.querySelectorAll('button'), []);
    status.textContent = '';
    render(status);
    assert.equal(status.text, '');
    const reopened = new ViewElement();
    render(reopened);
    assert.equal(reopened.text, '');
    revoked = false;
    assert.match(render(status).text, /Undo within/);
  }
});

test('undo from a saved tomorrow receipt announces only the engine-confirmed outcome', async () => {
  for (const changed of [false, true]) {
    const f = fixture();
    await f.write();
    const status = new ViewElement();
    const root = renderReceipt(f.reload(), f, status as unknown as HTMLElement);
    assert.equal(status.text, '');
    const edited = after.replace(day, '2027-01-12');
    if (changed) f.state.text = edited;
    root.querySelectorAll('button')[0]!.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(status.text, changed ? 'Changes undone: 0. Skipped: 1. This task has changed. Undo left it untouched.' : 'Changes undone: 1. Skipped: 0.');
    assert.equal(f.state.text, changed ? edited : before);
  }
});

test('a failed retry after manual rescheduling does not repeat the saved conflict counts', async t => {
  const f = fixture();
  t.mock.method(Date, 'now', () => f.state.now);
  await f.write();
  const status = new ViewElement();
  const root = renderReceipt(f.reload(), f, status as unknown as HTMLElement);
  const edited = after.replace(day, '2027-01-12');
  f.state.text = edited;
  const undo = async () => {
    root.querySelectorAll('button')[0]!.click();
    await new Promise(resolve => setImmediate(resolve));
  };
  await undo();
  assert.match(status.text, /Skipped: 1/);
  const save = t.mock.method(f.host, 'saveRecord', async () => { throw Error('full'); });
  await undo();
  assert.equal(save.mock.callCount(), 1);
  assert.equal(status.text, 'Action failed. Check the task and try again.');
  assert.equal(f.state.text, edited);
});

test('after refresh the receipt identifies the exact change and offers undo, with no approval action', async () => {
  const f = fixture();
  await f.write();
  const root = renderReceipt(f.reload(), f);
  for (const label of [path, '2026-12-19', day, '2026-12-31', '7 days', 'overdue']) assert.ok(root.text.includes(label), label);
  assert.deepEqual(root.all().filter(el => el.tag === 'button').map(el => el.text), ['Undo']);
});

test('the public and development bundles leave out tomorrow actions and recovery', async () => {
  const builds: Record<string, BuildOptions> = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
  for (const target of ['buildOptions', 'devBuildOptions', 'ownerBuildOptions']) {
    const { outputFiles } = await build({ ...builds[target], write: false });
    const bundle = outputFiles[0]!.text;
    for (const marker of ['src/bot/follow-action.ts', 'src/engine/follow-recovery.ts', 'planTomorrow', 'verifyTomorrow']) {
      assert.equal(bundle.includes(marker), target === 'ownerBuildOptions', target + ' ' + marker);
    }
  }
});

test('interrupted undo without a disk change leaves a manual undo after restart', async () => {
  const f = fixture();
  await f.write();
  const replace = f.host.replace;
  f.host.replace = async () => { throw Error('closed before writing'); };
  await assert.rejects(f.undo());
  f.reload();
  assert.ok(await f.verify());
  assert.equal(f.state.writes, 1);
  const root = renderReceipt(f.reload(), f);
  assert.ok(root.querySelectorAll('button').some(button => button.text === 'Undo'));
  f.host.replace = replace;
  assert.equal((await f.undo()).undone.length, 1);
  assert.equal(f.state.text, before);
});

test('unsafe edits or damaged proof cannot be loaded as tomorrow operations', async () => {
  const f = fixture();
  await f.write();
  for (const patch of [{ created: null }, { expected: 'bad digest' }, { issue: 'unknown' }]) {
    const data = structuredClone(f.state.disk);
    Object.assign(data.changeSets[0]!.record.followUp!, patch);
    assert.equal(readEngineRuns(data, f.state.now).changeSets.length, 0);
  }
  const data = structuredClone(f.state.disk);
  Object.assign(data.changeSets[0]!.record.changes[0]!, { rowRevision: revision(before) });
  assert.equal(readEngineRuns(data, f.state.now).changeSets.length, 0);
});

async function obsidianAdapter() {
  const bundle = await build({
    stdin: { contents: `
      export { createMockApp, MarkdownView } from './tests/obsidian-mock';
      export { ObsidianEngineHost } from './src/engine/obsidian-host';
    `, resolveDir: process.cwd() },
    bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: './tests/obsidian-mock.ts' }
  });
  const owner = { exports: {} as typeof import('./obsidian-mock') & typeof import('../src/engine/obsidian-host') };
  new Function('module', bundle.outputFiles[0]!.text)(owner);
  return owner.exports;
}

test('only a failed preflight read allows retry after staging a tomorrow edit', async () => {
  const adapter = await obsidianAdapter();
  for (const failure of ['preflight', 'process', 'readback']) {
    const app = adapter.createMockApp();
    const original = '- [ ] Read #work';
    const text = 'Notes\r\n' + original;
    const f = fixture(text, original);
    const file = app.vault.seedFile(path, text);
    const host = new adapter.ObsidianEngineHost(app as never, f.host.saveRecord);
    host.allowTaskEdit = () => true;
    f.deps.host = host;
    const read = app.vault.read.bind(app.vault);
    const process = app.vault.process.bind(app.vault);
    let reads = 0, attempts = 0;
    app.vault.read = async file => {
      reads++;
      if ((reads === 2 && failure === 'preflight') || (reads === 3 && failure === 'readback')) throw Error('Locked');
      return read(file);
    };
    app.vault.process = async (file, transform) => {
      attempts++;
      if (failure === 'process') throw Error('Disconnected');
      return process(file, transform);
    };
    if (failure === 'preflight') {
      assert.equal(await f.write(), 'unchanged');
      assert.equal(f.entry().record.followUp?.issue, 'unchanged');
      assert.equal(attempts, 0);
      assert.equal(file.content, text);
      f.reload();
      assert.equal(await f.write(), 'applied');
    } else {
      assert.equal(await f.write(), 'unverified');
      assert.equal(attempts, 1);
      assert.equal(await f.write(), 'unverified');
      assert.equal(f.state.disk.changeSets.length, 1);
      assert.equal(f.entry().record.state, 'applying');
    }
    assert.equal(attempts, 1);
    assert.equal(file.content === text, failure === 'process');
  }
});

test('Obsidian adapter never saves either editor or returns replacement text after a late conflict', async () => {
  const adapter = await obsidianAdapter();
  for (const mode of ['already dirty', 'late edit', 'composing', 'consent', 'disk', 'file']) {
    const app = adapter.createMockApp();
    const original = '- [ ] Read #work';
    const text = 'Notes\r\n' + original;
    const f = fixture(text, original);
    const file = app.vault.seedFile(path, text);
    const host = new adapter.ObsidianEngineHost(app as never, f.host.saveRecord);
    host.allowTaskEdit = () => true;
    f.deps.host = host;
    const views = [new adapter.MarkdownView(), new adapter.MarkdownView()];
    for (const view of views) {
      view.file = file;
      view.editor.setValue(text);
      app.workspace.rootLeaves.push({ view });
    }
    const other = views[1]!;
    if (mode === 'already dirty') other.editor.setValue('Draft');
    let returned = 0;
    app.vault.process = async (_, transform) => {
      if (mode === 'late edit') other.editor.setValue('Draft');
      if (mode === 'composing') Object.assign(other.editor, { cm: { composing: true } });
      if (mode === 'consent') f.state.grant = 'new';
      if (mode === 'disk') file.content += '!';
      if (mode === 'file') { app.vault.entries.delete(path); app.vault.seedFile(path, text); }
      const next = transform(file.content);
      returned++;
      return next;
    };
    assert.equal(await f.write(), 'unchanged', mode);
    assert.equal(returned, 0, 'even a no-op return could trigger a disk write: ' + mode);
    assert.equal(file.content, mode === 'disk' ? text + '!' : text);
    assert.equal(other.getViewData(), ['already dirty', 'late edit'].includes(mode) ? 'Draft' : text);
    assert.deepEqual(views.map(view => view.saves), [0, 0]);
  }
});

test('owner host connects the dedicated button and pins the exact bytes indexed for the displayed file', async () => {
  const builds: Record<string, BuildOptions> = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
  const { outputFiles } = await build({ ...builds.ownerBuildOptions, write: false });
  const obsidian = await import('./obsidian-mock');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const app = Object.assign(obsidian.createMockApp(), { loadLocalStorage: () => null, saveLocalStorage() {} });
  type Owner = { onload(): Promise<void>; onunload(): void; indexTaskLabels(file: typeof obsidian.TFile.prototype): void;
    bot: { questions: { host: import('../src/bot/host').BotHost } } };
  const module = { exports: {} as { default: new (vault: typeof app) => Owner } };
  const timer = () => 0;
  const win = { setTimeout: timer, setInterval: timer, clearInterval() {}, clearTimeout() {} };
  new Function('module', 'exports', 'require', 'window', 'setTimeout', 'setInterval', 'fetch', outputFiles[0]!.text)(
    module, module.exports, (id: string) => id === 'obsidian' ? obsidian : require(id), win, timer, timer, () => assert.fail());
  const plugin = new module.exports.default(app);
  await plugin.onload();
  try {
    const host = plugin.bot.questions.host;
    Object.assign(app.workspace, { layoutReady: true });
    Object.assign(app.metadataCache, { inProgressTaskCount: 0 });
    const file = app.vault.seedFile(path, before);
    plugin.indexTaskLabels(file);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof host.ui?.tasks?.planTomorrow, 'function');
    const shown = host.followFile?.(path);
    assert.equal(shown?.file, file);
    assert.equal(shown?.revision, revision(before));
    file.stat.mtime++;
    assert.equal(host.followFile?.(path), undefined);
  } finally { plugin.onunload(); }
});

for (const deferred of [false, true]) test('runtime ' + (deferred ? 'wakeTasks' : 'recover') + ' only verifies an interrupted click on the original disk', async () => {
  const f = fixture();
  f.host.replace = async () => { throw Error('app closed'); };
  assert.equal(await f.write(), 'unverified');
  const runtime = new EngineRuntime({ ...f.deps, persist: async () => {} });
  const id = f.entry().record.id;
  let attempts = 0;
  f.host.replace = async () => { attempts++; return false; };
  f.host.saveRecord = record => runtime.saveRecord(record);
  f.host.taskReady = () => deferred ? 'busy' : 'ready';
  runtime.load(f.state.disk);
  await runtime.recover();
  if (deferred) {
    f.host.taskReady = () => 'ready';
    runtime.wakeTasks?.();
    await runtime.whenIdle();
  }
  assert.equal(attempts, 0);
  assert.equal(runtime.changeSet(id)?.record.state, 'applied');
  assert.equal(runtime.undoable(runtime.changeSet(id)!), false);
  assert.equal(f.state.text, before);
});

test('two independent local histories cannot both commit the credential for the same click', async () => {
  const { IDBFactory } = await import('fake-indexeddb');
  const { LocalHistory } = await import('../src/engine/local-history');
  const db = new IDBFactory();
  const a = fixture(), b = fixture();
  for (const f of [a, b]) {
    const local = new LocalHistory(db, 'vault', () => true, f.deps.device);
    const privateSave = async () => assert.fail('wrote plugin data');
    await local.restore(null, async () => null, privateSave, () => false);
    const persist = f.deps.persist;
    f.deps.persist = async target => {
      await persist(target);
      await local.save({ engine: f.state.disk }, target, privateSave);
    };
  }
  const outcomes = await Promise.all([a.write(), b.write()]);
  assert.deepEqual(outcomes.sort(), ['applied', 'unchanged']);
  assert.equal(a.state.writes + b.state.writes, 1);
});
