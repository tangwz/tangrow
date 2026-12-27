import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import type { EngineRuntime as Runtime } from '../src/engine/runtime';
import type { ObsidianEngineHost as Host } from '../src/engine/obsidian-host';
import type { createMockApp, MarkdownView } from './obsidian-mock';
import type { EngineRuns } from '../src/engine/runs';
import type { TaskRequest } from '../src/engine/types';

const bundle = await build({
  stdin: { contents: [
    "export { ObsidianEngineHost } from './src/engine/obsidian-host';",
    "export { EngineRuntime } from './src/engine/runtime';",
    "export { createMockApp, MarkdownView } from './tests/obsidian-mock';"
  ].join('\n'), resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: path.resolve('tests/obsidian-mock.ts') }
});
const module = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(module, module.exports, createRequire(import.meta.url));
const api = module.exports as {
  createMockApp: typeof createMockApp; MarkdownView: typeof MarkdownView; ObsidianEngineHost: typeof Host; EngineRuntime: typeof Runtime;
};
const first: TaskRequest = { target: 'Work.md', line: 1, before: '- [ ] Check', action: { kind: 'complete' } };
const second = { ...first, line: 2, before: '- [ ] Next' };
const other = { ...second, target: 'Elsewhere.md' };
const content = '# Work\r\n- [ ] Check\r\n- [ ] Next\r\n';
const written = content.replace('[ ] Check', '[x] Check');

async function fixture(rows: TaskRequest[]) {
  const app = api.createMockApp();
  const file = app.vault.seedFile(first.target, content);
  const extra = app.vault.seedFile(other.target, content);
  let id = 0;
  let saved: EngineRuns | undefined;
  let engine: Runtime;
  const flags = { allowed: true, crash: false };
  const host = new api.ObsidianEngineHost(app as never, record => engine.saveRecord(record));
  host.taskEnabled = () => true;
  host.taskAllowed = () => flags.allowed;
  const restart = () => {
    engine = new api.EngineRuntime({
      host, persist: async () => {
        const data = engine.toJSON();
        if (flags.crash && data.changeSets.some(entry => Object.values(entry.record.items).some(item => item.status === 'done'))) throw Error('power loss');
        saved = structuredClone(data);
      },
      canUse: () => true, device: () => 'here', id: () => 'id' + ++id, now: () => Date.UTC(2026, 11, 26),
      locale: () => 'en', notify() {}
    });
    engine.load(saved);
    return engine;
  };
  const runtime = restart();
  const { proposal } = await runtime.submit(rows);
  const ids = proposal.changes.map(change => change.id);
  const apply = () => runtime.apply(proposal.id, new Set(ids), proposal);
  const open = () => {
    const view = new api.MarkdownView();
    view.file = file;
    view.editor.setValue(file.content);
    app.workspace.rootLeaves.push({ view });
    return view;
  };
  return { app, file, extra, flags, engine: runtime, restart, apply, open, proposal, ids };
}

test('a unique written row survives a lost acknowledgement and unrelated edits without breaking the adjacent task', async () => {
  const { app, apply, flags, restart, file } = await fixture([first, second]);
  flags.crash = true;
  await assert.rejects(apply(), /power loss/);
  assert.equal(file.content, written);
  file.content += 'Keep this';
  flags.crash = false;
  const restored = restart();
  const [id] = await restored.recover();
  assert.ok(id);
  assert.equal(file.content, written.replace('[ ] Next', '[x] Next') + 'Keep this');
  assert.deepEqual(app.vault.processedPaths, [first.target, first.target]);
  assert.equal((await restart().undo(id)).undone.length, 2);
  assert.equal(file.content, content + 'Keep this');
});

test('an ambiguous, moved, forbidden or editor-only result is never claimed as a recovered write', async () => {
  for (const mode of ['repeat', 'moved', 'both', 'denied', 'dirty', 'ime']) {
    const { app, apply, flags, restart, open, file } = await fixture([first]);
    flags.crash = true;
    await assert.rejects(apply(), /power loss/);
    flags.crash = false;
    if (mode === 'repeat') file.content += '- [x] Check';
    if (mode === 'moved') file.content = 'Inserted\n' + written;
    if (mode === 'both') file.content += first.before;
    if (mode === 'denied') flags.allowed = false;
    if (mode === 'dirty') { file.content = content; open().editor.setValue(written); }
    if (mode === 'ime') Object.assign(open().editor, { cm: { composing: true } });
    const atRestart = file.content;
    const restored = restart();
    await restored.recover();
    assert.equal(restored.undoable(restored.changeSets()[0]!), false, mode);
    assert.equal(file.content, atRestart);
    assert.deepEqual(app.vault.processedPaths, [first.target]);
  }
});

test('unsaved text or composition before and during undo leaves a durable retry without repeating successful reversals', async () => {
  for (const mode of ['dirty', 'ime', 'late dirty', 'late ime']) {
    const { app, apply, engine, open, file, extra, restart, ids } = await fixture([first, other]);
    const { changeSetId } = await apply();
    open();
    const view = open();
    const cm = { composing: false };
    Object.assign(view.editor, { cm });
    const busy = () => {
      if (mode.endsWith('ime')) cm.composing = true;
      else view.editor.setValue(file.content + 'Not saved yet');
    };
    const process = app.vault.process.bind(app.vault);
    if (mode.startsWith('late')) app.vault.process = async (note, transform) => {
      if (note === file) busy();
      return process(note, transform);
    };
    else busy();
    const result = await engine.undo(changeSetId);
    assert.deepEqual(result.skipped, [], mode);
    assert.deepEqual(result.undone, [ids[1]], mode);
    assert.equal(file.content, written);
    assert.equal(extra.content, content);
    app.vault.process = process;
    const restored = restart();
    assert.deepEqual(await restored.recover(), []);
    assert.equal(restored.undoable(restored.changeSet(changeSetId)!), true);
    cm.composing = false;
    file.content = view.getViewData();
    app.workspace.rootLeaves.length = 0;
    await restored.undo(changeSetId);
    assert.equal(file.content, mode.endsWith('ime') ? content : content + 'Not saved yet');
    assert.equal(app.vault.processedPaths.filter(path => path === other.target).length, 2);
    assert.equal(restored.undoable(restored.changeSet(changeSetId)!), false);
  }
});

test('editing the task itself while an undo waits never authorizes replacing it', async () => {
  const { apply, engine, open, file, app, restart, ids } = await fixture([first]);
  const { changeSetId } = await apply();
  const view = open();
  const personal = written.replace('Check', 'Changed by me');
  view.editor.setValue(personal);
  await engine.undo(changeSetId);
  file.content = personal;
  assert.deepEqual((await restart().undo(changeSetId)).skipped, ids);
  assert.equal(file.content, personal);
  assert.deepEqual(app.vault.processedPaths, [first.target]);
});

test('task review checks individual rows with the same uniqueness and permission rules used at write time', async () => {
  const { file, engine, ids, proposal, flags, apply, open } = await fixture([first, second]);
  const stale = async () => [...await engine.staleTargets(proposal)];
  file.content += 'Unrelated';
  assert.deepEqual(await stale(), []);
  file.content = content + first.before;
  assert.deepEqual(await stale(), [ids[0]]);
  file.content = content.replace('Next', 'User edit');
  assert.deepEqual(await stale(), [ids[1]]);
  flags.allowed = false;
  assert.deepEqual(await stale(), ids);
  flags.allowed = true;
  const cm = { composing: true };
  Object.assign(open().editor, { cm });
  assert.deepEqual(await stale(), ids);
  cm.composing = false;
  const { summary } = await apply();
  assert.deepEqual(summary.paused.map(item => item.id), [ids[1]]);
});
