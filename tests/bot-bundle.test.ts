import assert from 'node:assert/strict';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';

const builds: Record<string, BuildOptions> = await import(new URL('../scripts/plugin-build.mjs', import.meta.url).href);
for (const target of ['buildOptions', 'devBuildOptions', 'ownerBuildOptions']) {
  test(target + ' includes only the intended Bot entry and text', async () => {
    const { metafile, outputFiles } = await build({ ...builds[target], write: false, metafile: true });
    const inputs = Object.keys(metafile.inputs).filter(file => /^src\/(bot\/|locales\/bot\.)/.test(file));
    const bundle = outputFiles[0]!.text;
    assert.equal(bundle.includes('tangrow:history:v1:'), target === 'ownerBuildOptions');
    assert.equal(bundle.includes('tangrow-bot-candy'), target === 'ownerBuildOptions');
    assert.equal(bundle.includes('Recovered Bot lookup'), target === 'ownerBuildOptions');
    assert.equal(bundle.includes('Confirmed a work habit'), target === 'ownerBuildOptions');
    assert.equal(bundle.includes('tangrow_bot_log:v1:'), target === 'ownerBuildOptions');
    assert.equal(bundle.includes('projectNoteWithId'), target === 'ownerBuildOptions');
    // Inline editing is shared. Task dialogs and memory writes are owner-only.
    assert.ok(bundle.includes('aria-keyshortcuts'));
    for (const marker of ['editTaskDialog', 'src/engine/task-review.ts', 'src/engine/memory-writes.ts',
      'applyFollowUp', 'src/engine/follow-recovery.ts', 'src/engine/task-request.ts']) {
      assert.equal(bundle.includes(marker), target === 'ownerBuildOptions', marker);
    }
    if (target === 'ownerBuildOptions') {
      assert.ok(inputs.includes('src/bot/entry.ts'));
      assert.ok(!inputs.includes('src/bot/absent.ts'));
      assert.match(bundle, /tangrow-bot-v1/);
      assert.ok(inputs.includes('src/locales/bot.zh-CN.json'));
      assert.ok(inputs.some(file => file.startsWith('src/bot/view/')));
      assert.ok(bundle.includes('Set up Bot'));
    } else {
      assert.deepEqual(inputs, ['src/bot/absent.ts']);
      assert.ok(bundle.includes('src/bot/absent.ts'));
      assert.doesNotMatch(bundle, /databases: \(\) => globalThis.indexedDB|tangrow-bot-v1|Set up Bot|Open Bot|src\/bot\/(?!absent)/);
    }
  });
}
