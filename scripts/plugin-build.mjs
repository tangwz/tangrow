import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
const notice = 'GPL-3.0-or-later | Copyright (c) 2026 Terence | See LICENSE and NOTICE';

// Exclude the entire import graph, including translations, even in unminified builds.
const omitBot = {
  name: 'omit-bot',
  setup(builder) {
    builder.onResolve({ filter: /^\.\/bot\/entry$/ }, () => ({
      path: fileURLToPath(new URL('../src/bot/absent.ts', import.meta.url))
    }));
  }
};

export const buildOptions = {
  plugins: [omitBot],
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: 'main.js',
  bundle: true,
  format: 'cjs',
  target: 'es2022',
  external: ['obsidian'],
  minify: false,
  define: { __TANGROW_OWNER_BUILD__: 'false', __TANGROW_DEV_TASKS__: 'false' },
  banner: { js: `/* Tangrow ${version} | ${notice} */` }
};

export const ownerBanner = `/* Tangrow ${version} owner build, no access checks |`;

/** For the maintainer's own vaults: access is never restricted and no license requests are made. Never packaged. */
export const ownerBuildOptions = {
  ...buildOptions,
  plugins: [],
  define: { __TANGROW_OWNER_BUILD__: 'true', __TANGROW_DEV_TASKS__: 'true' },
  banner: { js: `${ownerBanner} ${notice} */` }
};

/** `npm run dev`: a release-shaped bundle that also registers the development organizing tasks. */
export const devBuildOptions = { ...buildOptions, define: { ...buildOptions.define, __TANGROW_DEV_TASKS__: 'true' } };
