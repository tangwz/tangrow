import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import type { EngineRuntime as Runtime } from '../src/engine/runtime';
import type { ObsidianEngineHost as Host } from '../src/engine/obsidian-host';
import type { createMockApp, MarkdownView } from './obsidian-mock';
import type { EngineRuns } from '../src/engine/runs';
import { prepareExternalProposal } from '../src/engine/external-proposal';
import { validateChanges } from '../src/engine/validate';
import { DEFAULT_SETTINGS } from '../src/types';
import type { Proposal, TaskRequest } from '../src/engine/types';
import { editTaskLine } from '../src/task-edit';
import { insertionPreview } from '../src/engine/review-model';

const bundle = await build({
  stdin: { contents: [
    "export { ObsidianEngineHost } from './src/engine/obsidian-host';",
    "export { EngineRuntime } from './src/engine/runtime';",
    "export { createMockApp, MarkdownView } from './tests/obsidian-mock';"
  ].join('\n'), resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: path.resolve('tests/obsidian-mock.ts') }
});
const harness: { exports: unknown } = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(harness, harness.exports, createRequire(import.meta.url));
const api = harness.exports as {
  createMockApp: typeof createMockApp; MarkdownView: typeof MarkdownView; ObsidianEngineHost: typeof Host; EngineRuntime: typeof Runtime;
};
const target = 'Work/Plan.md';
const before = '>   3. [/]  Draft [[Other]] #work  🔺  ⏳2026-12-21  📅 2026-12-28 ^a  ';
const another = '- [ ] Check';
const original = ['# Plan', before, another, ''].join('\r\n');
const request: TaskRequest = { target, line: 1, before, action: { kind: 'plan', date: '2026-12-30' } };
const second: TaskRequest = { target, line: 2, before: another, action: { kind: 'complete' } };
const other = { ...second, target: 'Work/Other.md' };
const checked = (proposal: Proposal) => new Set(proposal.changes.map(change => change.id));

function fixture() {
  const app = api.createMockApp();
  const file = app.vault.seedFile(target, original);
  const next = app.vault.seedFile(other.target, original);
  let id = 0;
  let saved: EngineRuns | undefined;
  let runtime: Runtime;
  const flags = { allowed: true, enabled: true, access: true, crash: (_data: EngineRuns) => false };
  const host = new api.ObsidianEngineHost(app as never, async record => runtime.saveRecord(record));
  host.taskEnabled = () => flags.enabled;
  host.taskAllowed = (change) => flags.enabled && flags.allowed && (change.action.kind !== 'later' || change.action.tag === 'Someday');
  function restart() {
    runtime = new api.EngineRuntime({
      host, persist: async () => {
        const data = runtime.toJSON();
        if (flags.crash(data)) throw Error('interrupted');
        saved = JSON.parse(JSON.stringify(data));
      },
      canUse: () => flags.access, device: () => 'local', id: () => 'id' + ++id, now: () => Date.UTC(2026, 11, 26),
      locale: () => 'en', notify() {}
    });
    runtime.load(saved);
    return runtime;
  }
  const engine = restart();
  const open = () => {
    const view = new api.MarkdownView();
    view.file = file;
    view.editor.setValue(file.content);
    app.workspace.rootLeaves.push({ view });
    return view;
  };
  return { app, file, next, host, flags, engine, restart, open };
}

test('a result link is one inline link before fields, preserving tags, literal dates, indentation, IDs and breaks', () => {
  for (const tail of ['  🔺 ⏳2026-12-21 ^a  ', '  📅 2026-12-28', ' 🔁 every week', '  ^abc', '  ']) {
    const label = 'Read [[One]] [two](a.md) #work' + tail;
    const text = 'Title\r\n>   - [ ]  ' + label + '\r\nNext';
    const ref = { line: 1, status: ' ', label };
    assert.equal(editTaskLine(text, ref, { kind: 'link', link: '[[Result]]' }).content, text.replace('#work', '#work [[Result]]'));
    assert.throws(() => editTaskLine(text, ref, { kind: 'link', link: '[[X]]\nNew' }));
  }
});

test('only approved task fields change and exact undo survives two restarts, including CRLF', async () => {
  for (const [action, after] of [
    [request.action, before.replace('2026-12-21', '2026-12-30')],
    [{ kind: 'due', date: '2026-12-30' }, before.replace('2026-12-28', '2026-12-30')],
    [{ kind: 'later', tag: 'Someday' }, before.replace('#work', '#work #Someday')],
    [{ kind: 'complete' }, before.replace('[/]', '[x]')]
  ] as const) {
    const { engine, file, restart } = fixture();
    const { proposal } = await engine.submit([{ ...request, action }]);
    assert.equal(file.content, original);
    const live = restart();
    const shown = live.proposal(proposal.id)!.proposal;
    const diff = insertionPreview(shown.changes[0]!, '', 'en');
    assert.deepEqual([diff?.removed, diff?.added], [[before], [after]]);
    await assert.rejects(live.apply(shown.id, checked(shown)));
    const result = await live.apply(shown.id, checked(shown), shown);
    assert.deepEqual(result.summary.done, [...checked(shown)]);
    assert.equal(file.content, original.replace(before, after));
    const again = restart();
    assert.equal(again.changeSet(result.changeSetId)?.source, 'bot');
    assert.deepEqual((await again.undo(result.changeSetId)).skipped, []);
    assert.equal(file.content, original);
    assert.equal(restart().changeSets()[0]?.record.state, 'undone');
  }
});

test('ordinary tasks and external intake cannot submit private kinds or claim a local origin', async () => {
  const { engine, host, file } = fixture();
  const { proposal } = await engine.submit([request]);
  const raw = [...proposal.changes, { ...proposal.changes[0], kind: 'update-bot-memory', id: 'mem' }];
  const common = { taskId: proposal.taskId, taskVersion: 1, sources: [], targets: [{ path: target, revision: null }], createFolders: [] };
  assert.deepEqual(validateChanges(raw, { ...common, allowedChanges: ['edit-task'] }, host).changes, []);
  for (const source of ['bot', 'external']) {
    const result = await prepareExternalProposal({ ...proposal, source, changes: raw }, host, DEFAULT_SETTINGS,
      { id: 'p', now: proposal.createdAt, newObjectId: () => 'n' });
    assert.equal(result.proposal.changes.length, 0);
    assert.ok(result.proposal.dropped.length);
  }
  const intake = { key: 'k', submissionId: null, path: 'proposal.json', digest: 'd' };
  assert.equal(await engine.importExternal(intake, { ...proposal, id: 'p', source: 'external', taskId: 'external' }, []), false);
  for (const field of ['source', 'taskId', 'after']) {
    const data = engine.toJSON();
    const candidate = data.proposals[0]!.proposal;
    if (field === 'after') Object.assign(candidate.changes[0]!, { after: '- [ ] Overwrite' });
    else if (field === 'taskId') candidate.taskId = 'external';
    else candidate.source = 'external';
    engine.load(data);
    assert.equal(engine.pendingCount(), 0);
    engine.load({ ...data, proposals: [{ proposal, sources: [], usage: null }] });
  }
  await engine.dismiss(proposal.id);
  assert.equal(engine.pendingCount(), 0);
  assert.equal(file.content, original);
});

test('submit refuses malformed, repeated, missing, excluded and unapproved edits, including stale previews', async () => {
  const { engine, flags, file } = fixture();
  for (const invalid of [{ line: -1 }, { line: 2 }, { before: 'body' }, { target: '../Plan.md' }, { kind: 'update-bot-memory' },
    { target: 'Missing.md' }, { action: { kind: 'plan', date: '2026-02-29' } },
    { action: { kind: 'later', tag: 'Different' } }, { action: { kind: 'link', link: '[[x]]' } }]) {
    await assert.rejects(engine.submit([{ ...request, ...invalid } as TaskRequest]));
  }
  await assert.rejects(engine.submit([request, request]));
  file.content += before;
  await assert.rejects(engine.submit([request]));
  file.content = original;
  for (const key of ['access', 'enabled', 'allowed'] as const) {
    flags[key] = false;
    await assert.rejects(engine.submit([request]));
    flags[key] = true;
  }
  const { proposal } = await engine.submit([request]);
  await engine.edit(proposal.id, proposal.changes[0]!.id, { action: { kind: 'due', date: '2026-12-29' } });
  await assert.rejects(engine.apply(proposal.id, checked(proposal), proposal));
  assert.equal(file.content, original);
  const changed = engine.proposal(proposal.id)!.proposal;
  flags.access = false;
  await assert.rejects(engine.apply(changed.id, checked(changed), changed));
  flags.access = true;
  flags.allowed = false;
  assert.equal((await engine.apply(changed.id, checked(changed), changed)).summary.paused.length, 1);
  assert.equal(file.content, original);
});

test('one changed row pauses, independent rows still run and undo never erases later edits', async () => {
  const { engine, file, next } = fixture();
  const { proposal } = await engine.submit([request, second, other]);
  file.content = original.replace('Draft', 'New draft');
  const { changeSetId, summary } = await engine.apply(proposal.id, checked(proposal), proposal);
  assert.deepEqual(summary.paused, [{ id: proposal.changes[0]!.id, reason: 'conflict' }]);
  assert.equal(summary.done.length, 2);
  assert.match(file.content, /New draft.*\r\n- \[x\] Check/);
  next.content += 'Personal note';
  file.content = file.content.replace('Check', 'Checked by me');
  const result = await engine.undo(changeSetId);
  assert.deepEqual(result.skipped, [proposal.changes[1]!.id]);
  assert.match(file.content, /Checked by me/);
  assert.equal(next.content, original + 'Personal note');
});

test('atomic guard rejects a second editor, composition, lost permission, a duplicate or a concurrent replacement', async () => {
  for (const mode of ['dirty', 'composing', 'excluded', 'duplicate', 'replace', 'missing']) {
    const { app, engine, file, flags, open } = fixture();
    const { proposal } = await engine.submit([request]);
    open();
    const other = open();
    const apply = app.vault.process.bind(app.vault);
    if (mode === 'missing') await app.vault.trash(file, false);
    app.vault.process = async (note, transform) => {
      if (mode === 'dirty') other.editor.setValue(original + 'typing');
      if (mode === 'composing') Object.assign(other.editor, { cm: { composing: true } });
      if (mode === 'excluded') flags.allowed = false;
      if (mode === 'duplicate') note.content += before;
      if (mode === 'replace') note.content = 'new';
      return apply(note, transform);
    };
    const { summary } = await engine.apply(proposal.id, checked(proposal), proposal);
    assert.equal(summary.done.length, 0, mode);
    assert.equal(summary.paused[0]?.reason, mode === 'missing' ? 'missing' : 'conflict', mode);
    assert.equal(file.content, mode === 'replace' ? 'new' : mode === 'duplicate' ? original + before : original);
    if (mode === 'dirty') assert.equal(other.getViewData(), original + 'typing');
  }
});

test('recovery across files resumes an interrupted apply and undo exactly once and stays dormant without a task host', async () => {
  const { app, file, engine, next, flags, restart } = fixture();
  const { proposal } = await engine.submit([request, other]);
  flags.crash = data => data.changeSets.some(entry => Object.values(entry.record.items).some(item => item.status === 'done'));
  await assert.rejects(engine.apply(proposal.id, checked(proposal), proposal), /interrupted/);
  assert.notEqual(file.content, original);
  assert.equal(next.content, original);
  flags.crash = () => false;
  flags.enabled = false;
  const dormant = restart();
  assert.deepEqual(dormant.changeSets(), []);
  assert.deepEqual(await dormant.recover(), []);
  assert.equal(dormant.toJSON().changeSets.length, 1);
  flags.enabled = true;
  flags.access = false;
  const live = restart();
  const [id] = await live.recover();
  assert.ok(id);
  assert.equal(next.content, original.replace('[ ]', '[x]'));
  assert.deepEqual(app.vault.processedPaths, [target, other.target]);
  flags.crash = data => data.changeSets.some(entry => Object.values(entry.record.items).some(item => item.undo === 'done'));
  await assert.rejects(live.undo(id), /interrupted/);
  assert.equal(next.content, original);
  flags.crash = () => false;
  assert.deepEqual(await restart().recover(), [id]);
  assert.equal(file.content, original);
  assert.deepEqual(app.vault.processedPaths, [target, other.target, other.target, target]);
});

test('transient write failures retry only the missing file and a failed credential save writes nothing', async () => {
  const { app, engine, file, next, flags, restart } = fixture();
  const { proposal } = await engine.submit([request, other]);
  flags.crash = () => true;
  await assert.rejects(engine.apply(proposal.id, checked(proposal), proposal));
  assert.deepEqual(app.vault.processedPaths, []);
  assert.ok(engine.proposal(proposal.id));
  flags.crash = () => false;
  const process = app.vault.process.bind(app.vault);
  app.vault.process = async (note, transform) => {
    if (note === file) throw Error('offline');
    return process(note, transform);
  };
  const result = await engine.apply(proposal.id, checked(proposal), proposal);
  assert.equal(result.summary.paused[0]?.reason, 'error');
  assert.notEqual(next.content, original);
  app.vault.process = process;
  const live = restart();
  assert.equal((await live.retry(result.changeSetId)).done.length, 2);
  assert.deepEqual(app.vault.processedPaths, [other.target, target]);
  await live.undo(result.changeSetId);
  assert.equal(file.content, original);
  assert.equal(next.content, original);
});
