import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { EngineRuntime, type EngineRuntimeDeps } from '../src/engine/runtime';
import type { StoredProposal } from '../src/engine/runs';
import type { Change } from '../src/engine/types';
import { taskHost } from './fixtures/task-host';
import { ViewElement } from './fixtures/bot-view';

interface Review {
  renderEditor(row: ViewElement, stored: StoredProposal, change: Change): void;
  onClose(): Promise<void>;
}

async function loadReview() {
  const bundle = await build({
    stdin: { contents: "export { TangrowEngineReview } from './src/engine/review-view'; export { notices } from 'obsidian';", resolveDir: process.cwd() },
    write: false, bundle: true, format: 'cjs', platform: 'node', alias: { obsidian: path.resolve('tests/obsidian-mock.ts') }
  });
  const mod = { exports: {} as { TangrowEngineReview: { prototype: Review }; notices: string[] } };
  new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports;
}

test('a task save that fails after closing review notifies once while active, without touching detached controls', async () => {
  const { TangrowEngineReview, notices } = await loadReview();
  for (const scenario of ['failure', 'success', 'unloaded', 'still open']) {
    notices.length = 0;
    const f = taskHost({ 'Plan.md': '- [ ] One' });
    const saved = await f.engine.submit([{ target: 'Plan.md', before: '- [ ] One', line: 0, action: { kind: 'plan', date: '2026-12-30' } }]);
    const id = saved.proposal.id;
    const barrier = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const engine = new EngineRuntime({
      host: f.host as unknown as EngineRuntimeDeps['host'], now: () => f.state.now, id: () => 'id', device: () => 'local',
      locale: () => 'en', canUse: () => true, notify() {},
      persist: async () => { started.resolve(); await barrier.promise; }
    });
    engine.load(f.engine.toJSON());
    const row = new ViewElement();
    const buttons = new Map<string, () => Promise<void>>();
    const editor = engine.beginTaskEdit(id)!;
    let active = true;
    const review: Review = Object.assign(Object.create(TangrowEngineReview.prototype), {
      taskEditor: editor, shown: { view: 'same' }, currentView: () => 'same', renderPreview() {},
      host: { engine, isPluginActive: () => active, settings: { language: 'en' } },
      ui: {
        t: (key: string) => key,
        button(form: ViewElement, name: string, click: () => Promise<void>) {
          buttons.set(name, click);
          return form.createEl('button', { text: name });
        }
      }
    });
    review.renderEditor(row, saved, saved.proposal.changes[0]!);
    const form = Object.assign(row.children[0]!, { isConnected: true });
    const select = row.all().find(el => el.tag === 'select')!;
    select.value = 'complete';
    const pending = buttons.get('Done')!();
    await started.promise;
    assert.equal(select.disabled, true);
    await buttons.get('Done')!();
    if (scenario !== 'still open') {
      form.isConnected = false;
      await review.onClose();
    }
    active = scenario !== 'unloaded';
    assert.equal(engine.taskEditing(id), true);
    if (scenario === 'success') barrier.resolve();
    else barrier.reject(Error('disk error'));
    await pending;
    assert.equal(notices.length, scenario === 'failure' || scenario === 'still open' ? 1 : 0);
    if (notices.length) assert.match(notices[0]!, /previous action/);
    for (const control of row.querySelectorAll('button, select, input')) assert.equal(control.disabled, scenario !== 'still open');
    if (scenario === 'still open') await review.onClose();
    assert.equal(engine.taskEditing(id), false);
    const current = engine.proposal(id)!.proposal.changes[0]!;
    assert.ok(current.kind === 'edit-task');
    assert.equal(current.action.kind, scenario === 'success' ? 'complete' : 'plan');
    assert.deepEqual(f.writes, []);
  }
});
