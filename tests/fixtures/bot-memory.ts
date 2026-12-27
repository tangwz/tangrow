import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import type { EngineRuntime as Runtime } from '../../src/engine/runtime';
import type { ObsidianEngineHost as Host } from '../../src/engine/obsidian-host';
import type { createMockApp, MarkdownView } from '../obsidian-mock';
import type { EngineRuns } from '../../src/engine/runs';
import { memoryFile } from '../../src/memory-format';
import type { MemoryEdit } from '../../src/engine/types';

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
export const memoryPath = 'Helper/Bot memory.md';
export const logPath = 'Helper/Bot log/2026-12-27.md';

export function memoryVault(app = api.createMockApp(), device = 'local') {
  let id = 0;
  let saved: EngineRuns | undefined;
  let runtime: Runtime;
  const flags = { access: true, allowed: true, vault: 'main', device, now: Date.UTC(2026, 11, 27, 12),
    persist: (_data: EngineRuns) => {}, saves: 0 };
  const host = new api.ObsidianEngineHost(app as never, async record => runtime.saveRecord(record));
  host.memoryAllowed = request => flags.allowed && flags.access && flags.vault === 'main' && request.authority === 'grant'
    && memoryFile(request.target)?.folder === 'Helper';
  function restart() {
    runtime = new api.EngineRuntime({
      host, persist: async () => {
        flags.saves++;
        const data = runtime.toJSON();
        flags.persist(data);
        saved = structuredClone(data);
      },
      canUse: () => flags.access, device: () => flags.device, id: () => device + ++id, now: () => flags.now,
      locale: () => 'en', notify() {}
    });
    runtime.load(saved);
    return runtime;
  }
  restart();
  function open(path: string) {
    const view = new api.MarkdownView();
    view.file = app.vault.getMarkdownFiles().find(file => file.path === path)!;
    view.editor.setValue(view.file.content);
    app.workspace.rootLeaves.push({ view });
    return view;
  }
  const submit = (edit: MemoryEdit, target = edit.type === 'log' ? logPath : memoryPath) =>
    runtime.submitMemory({ target, authority: 'grant', edit });
  return { app, host, flags, open, submit, restart, get engine() { return runtime; } };
}
