import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';

const builds: Record<string, BuildOptions> = await import(path.resolve('scripts/plugin-build.mjs'));
for (const target of ['buildOptions', 'devBuildOptions', 'ownerBuildOptions']) {
  test(target + ' includes only the intended Bot entry and text', async () => {
    const { metafile, outputFiles } = await build({ ...builds[target], write: false, metafile: true });
    const inputs = Object.keys(metafile.inputs).filter(file => /^src\/(bot\/|locales\/bot\.)/.test(file));
    const bundle = outputFiles[0]!.text;
    if (target === 'ownerBuildOptions') {
      assert.ok(inputs.includes('src/bot/entry.ts'));
      assert.ok(!inputs.includes('src/bot/absent.ts'));
      assert.match(bundle, /tangrow-bot-v1/);
    } else {
      assert.deepEqual(inputs, ['src/bot/absent.ts']);
      assert.doesNotMatch(bundle, /tangrow-bot-v1|Set up Bot|Open Bot|src\/bot\/(?!absent)/);
    }
  });
}
