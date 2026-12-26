import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import * as obsidian from './obsidian-mock';

const builds: Record<string, BuildOptions> = await import(path.resolve('scripts/plugin-build.mjs'));

async function boot(options: BuildOptions) {
  const { outputFiles } = await build({ ...options, write: false });
  const effects: string[] = [];
  const reads: string[] = [];
  const module = { exports: {} as { default: new (app: obsidian.MockApp) => obsidian.Plugin & {
    onload(): Promise<void>; onunload(): void; chatSessions: unknown;
  } } };
  const require = createRequire(import.meta.url);
  const request = () => { effects.push('request'); throw new Error('unexpected request'); };
  const api = { ...obsidian, requestUrl: request };
  const timer = () => effects.push('timer');
  const database = { open: (name: string) => { effects.push('db:' + name); throw new Error('no database'); } };
  const win = { setTimeout: timer, setInterval: timer, clearInterval() {}, clearTimeout() {}, indexedDB: database, fetch: request };
  new Function('module', 'exports', 'require', 'window', 'indexedDB', 'setTimeout', 'setInterval', 'fetch', outputFiles[0]!.text)(
    module, module.exports, (id: string) => id === 'obsidian' ? api : require(id), win, database, timer, timer, request);
  const app = Object.assign(obsidian.createMockApp(), {
    loadLocalStorage(key: string) { reads.push(key); return null; },
    saveLocalStorage() { effects.push('save'); }
  });
  for (const emitter of [app.vault, app.workspace, app.metadataCache]) {
    const original = emitter.on;
    emitter.on = (...args) => { effects.push('event:' + args[0]); return original(...args); };
  }
  const plugin = new module.exports.default(app);
  await plugin.onload();
  assert.ok(plugin.chatSessions);
  plugin.onunload();
  return { effects, reads };
}

test('unconfigured owner startup reads one vault marker and adds no work over the same build with the stub', async () => {
  const stub = await boot({ ...builds.buildOptions, define: builds.ownerBuildOptions!.define });
  const owner = await boot(builds.ownerBuildOptions!);
  assert.deepEqual(stub.reads, []);
  assert.deepEqual(owner.reads, ['tangrow-bot-v1']);
  assert.deepEqual(owner.effects, stub.effects);
  assert.equal(owner.effects.filter(effect => /^(db:|request|save)/.test(effect)).length, 0);
});
