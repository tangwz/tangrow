import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, type Metafile } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { buildOptions } = await import(path.join(root, 'scripts/plugin-build.mjs')) as { buildOptions: Record<string, unknown> };
const LOCAL_AGENTS = 'src/locales/local-agents.zh-CN.json';
// The connection state words, read from the source: the module itself needs Obsidian to load.
const stateSource = /CONNECTION_STATE_LABELS[^=]*=\s*\{([^}]+)\}/u.exec(readFileSync(path.join(root, 'src/settings/connections.ts'), 'utf8'))?.[1] ?? '';
const STATE_LABELS = [...stateSource.matchAll(/:\s*'([^']+)'/gu)].map((match) => match[1]!);

// The release bundle as `npm run build` makes it: which word lists it keeps, and the text of its code.
const result = await build({ ...buildOptions, absWorkingDir: root, write: false, metafile: true, sourcemap: false, logLevel: 'silent' });
const output = Object.values((result.metafile as Metafile).outputs).find((entry) => entry.entryPoint === 'src/main.ts');
assert.ok(output);
const packs = Object.entries(output.inputs).filter(([file, input]) => file.startsWith('src/locales/') && input.bytesInOutput > 0).map(([file]) => file);
const released: Record<string, string> = Object.assign({}, ...packs.map((file) => JSON.parse(readFileSync(path.join(root, file), 'utf8')) as Record<string, string>));
const bundle = result.outputFiles!.find((file) => file.path.endsWith('main.js'))!.text;
const ascii = (text: string) => text.replace(/[^\x00-\x7f]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
const inBundle = (key: string) => [JSON.stringify(key), `'${key.replace(/'/gu, "\\'")}'`].some((literal) => bundle.includes(literal) || bundle.includes(ascii(literal)));

test('the release build keeps the local agent word list, since it offers local agents (#119, #121)', () => {
  assert.ok(packs.length > 10, 'the release build keeps its word lists');
  assert.equal(packs.includes(LOCAL_AGENTS), true);
});

test('every connection state reads in Chinese in the release build (#119)', () => {
  assert.deepEqual(STATE_LABELS, ['Available', 'Needs sign-in', 'Needs update', 'Not found']);
  for (const label of STATE_LABELS) assert.ok(released[label], `"${label}" has no Chinese in the release build`);
  assert.equal(released.Available, '可用');
});

test('text the release code carries is translated by word lists the release build loads (#119)', () => {
  const local = JSON.parse(readFileSync(path.join(root, LOCAL_AGENTS), 'utf8')) as Record<string, string>;
  const missing = Object.keys(local).filter((key) => inBundle(key) && !released[key]);
  assert.deepEqual(missing, [], 'move these to a word list the release build loads, such as settings-center');
});
