import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const packager = fileURLToPath(new URL('../scripts/package-site.mjs', import.meta.url));
const pages = ['config.js', 'index.html', 'en/index.html', 'start/index.html'];
const releaseBanner = '/* Tangrow 9.8.7 | GPL-3.0-or-later | test */';

/** Runs the script against a copy of the real pages, so rewording them without updating its rules fails here. */
async function fixture(context: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'tangrow-site-test-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'scripts'));
  await mkdir(path.join(root, 'bin'));
  const script = path.join(root, 'scripts/package-site.mjs');
  await copyFile(packager, script);
  await cp(fileURLToPath(new URL('../site', import.meta.url)), path.join(root, 'site'), { recursive: true });
  const run = (...args: string[]) => execute(process.execPath, [script, ...args], {
    env: { ...process.env, PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}` },
  });
  const zip = async (name = 'tangrow-9.8.7.zip', banner = releaseBanner, version = '9.8.7') => {
    const folder = await mkdtemp(path.join(root, 'build-'));
    await mkdir(path.join(folder, 'tangrow'));
    await writeFile(path.join(folder, 'tangrow/manifest.json'), JSON.stringify({ id: 'tangrow', version }));
    await writeFile(path.join(folder, 'tangrow/main.js'), `${banner}\n`);
    await execute('zip', ['-q', '-r', name, 'tangrow'], { cwd: folder });
    const file = path.join(folder, name);
    return { file, digest: createHash('sha256').update(await readFile(file)).digest('hex') };
  };
  /** Stands in for `gh release view`. */
  const publish = (digest: string, isDraft = false) => writeFile(path.join(root, 'bin/gh'),
    `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify({ isDraft, assets: [{ name: 'tangrow-9.8.7.zip', digest: `sha256:${digest}` }] })}\nJSON\n`,
    { mode: 0o755 });
  const read = () => Promise.all(pages.map(page => readFile(path.join(root, 'site', page), 'utf8')));
  return { root, run, zip, publish, read, output: path.join(root, 'output/tangrow-site.tar.gz') };
}

test('updating the site moves every download reference to the published release, which can then be packaged', async context => {
  const target = await fixture(context);
  const release = await target.zip();
  await target.publish(release.digest);
  const { stdout } = await target.run('--update', release.file);
  const [config, chinese, english, start] = await target.read() as [string, string, string, string];
  assert.match(config, /download: "\.\/download\/tangrow-9\.8\.7\.zip"/);
  assert.match(chinese, />v9\.8\.7 更新日志</);
  assert.match(english, />v9\.8\.7 changelog</);
  assert.deepEqual([...new Set(start.match(/tangrow-\d+\.\d+\.\d+/g))], ['tangrow-9.8.7']);
  assert.match(start, /releases\/tag\/v9\.8\.7"/);
  assert.match(start, /<small>v9\.8\.7 · 0\.0 MB</);
  assert.ok(start.includes(`<code class="sha">${release.digest}<`));

  // What an older version was tested on is a statement of fact: it stays, and is listed for a person to check.
  assert.ok(chinese.includes('1.0.0 只在 Mac 上完成验收'));
  assert.deepEqual(stdout.match(/Check by hand: \S+?(?=:\d)/g), ['Check by hand: site/index.html', 'Check by hand: site/en/index.html']);
  assert.match(stdout, /Retake by hand: site\/og-image\.png/);

  await target.run(release.file);
  const extracted = path.join(target.root, 'extracted');
  await mkdir(extracted);
  await execute('tar', ['-xzf', target.output, '-C', extracted]);
  assert.deepEqual(await readFile(path.join(extracted, 'download/tangrow-9.8.7.zip')), await readFile(release.file));
  const guide = await readFile(path.join(extracted, 'start/index.html'), 'utf8');
  assert.equal(guide.replace(/\?v=[a-f0-9]{16}/g, ''), start);
  await assert.rejects(readFile(path.join(extracted, 'README.md')), { code: 'ENOENT' });
  // The web server runs as another user and must be able to open the site folder itself.
  const { stdout: entries } = await execute('tar', ['-tvzf', target.output]);
  assert.match(entries.split('\n').find(entry => entry.endsWith(' ./'))!, /^drwxr-xr-x/);
});

test('a ZIP other than the published one never reaches the site', async context => {
  const target = await fixture(context);
  const before = await target.read();
  const release = await target.zip();
  await target.publish('0'.repeat(64));
  await assert.rejects(target.run('--update', release.file), /is not the ZIP published in GitHub Release v9\.8\.7/);
  await target.publish(release.digest, true);
  await assert.rejects(target.run('--update', release.file), /still a draft/);
  await target.publish(release.digest);
  await assert.rejects(target.run('--update', (await target.zip('tangrow-9.8.7.zip', '/* Tangrow 9.8.7 owner build, no access checks | */')).file), /not a release build/);
  await assert.rejects(target.run('--update', (await target.zip('tangrow-9.8.7.zip', releaseBanner, '9.8.6')).file), /holds tangrow 9\.8\.6/);
  await assert.rejects(target.run('--update', (await target.zip('plugin.zip')).file), /Expected a release named/);
  assert.deepEqual(await target.read(), before);
});

test('packaging refuses pages that describe another ZIP and keeps the previous upload', async context => {
  const target = await fixture(context);
  await mkdir(path.dirname(target.output));
  await writeFile(target.output, 'Previous upload');
  const release = await target.zip();
  await assert.rejects(target.run(release.file), /site\/config\.js.*does not match tangrow-9\.8\.7\.zip/);
  await target.publish(release.digest);
  await target.run('--update', release.file);
  const start = path.join(target.root, 'site/start/index.html');
  await writeFile(start, (await readFile(start, 'utf8')).replace(release.digest, 'f'.repeat(64)));
  await assert.rejects(target.run(release.file), /site\/start\/index\.html does not match/);
  assert.equal(await readFile(target.output, 'utf8'), 'Previous upload');
});

test('rewording a page so that a version can no longer be found stops the update', async context => {
  const target = await fixture(context);
  const release = await target.zip();
  await target.publish(release.digest);
  const home = path.join(target.root, 'site/index.html');
  await writeFile(home, (await readFile(home, 'utf8')).replace(' 更新日志<', ' 发布说明<'));
  const before = await target.read();
  await assert.rejects(target.run('--update', release.file), /site\/index\.html no longer has text matching/);
  assert.deepEqual(await target.read(), before);
});

test('a malformed download address is neither updated nor packaged', async context => {
  const target = await fixture(context);
  const release = await target.zip();
  await target.publish(release.digest);
  await target.run('--update', release.file);
  for (const [page, link] of [['config.js', '"./download/tangrow-9.8.7.zip"'], ['start/index.html', 'href="../download/tangrow-9.8.7.zip"']] as const) {
    const file = path.join(target.root, 'site', page);
    const valid = await readFile(file, 'utf8');
    // Only the first of several links is broken, which a search for any correct one would miss.
    await writeFile(file, valid.replace(link, link.replace('.zip"', '.zip.zip"')));
    await assert.rejects(target.run(release.file), new RegExp(`site/${page} (links to|no longer has)`));
    await assert.rejects(target.run('--update', release.file), new RegExp(`site/${page} (links to|no longer has)`));
    await writeFile(file, valid);
  }
  await target.run(release.file);
});

test('packaging invalidates cached entry points and their imports even for a config-only release', async context => {
  const target = await fixture(context);
  const release = await target.zip();
  await target.publish(release.digest);
  await target.run('--update', release.file);
  const packed = async () => {
    await target.run(release.file);
    const read = async (file: string) => (await execute('tar', ['-xOf', target.output, './' + file])).stdout;
    const url = async (file: string) => file + '?v=' + createHash('sha256').update(await read(file)).digest('hex').slice(0, 16);
    const entry = await url('site.js');
    const stylesheet = await url('styles.css');
    const config = await url('config.js');
    const checkout = await url('nowpay.js');
    const script = await read('site.js');
    assert.ok(script.includes(`from "./${config}"`));
    assert.ok(script.includes(`import("./${checkout}")`));
    for (const prefix of ['', 'en/', 'start/']) {
      const html = await read(prefix + 'index.html');
      const base = prefix ? '../' : '';
      assert.ok(html.includes(`src="${base}${entry}"`));
      assert.ok(html.includes(`href="${base}${stylesheet}"`));
    }
    return { entry, stylesheet, config, checkout };
  };
  const original = await target.read();
  const first = await packed();
  assert.deepEqual(await target.read(), original);
  const append = async (file: string) => {
    const location = path.join(target.root, 'site', file);
    await writeFile(location, await readFile(location, 'utf8') + '\n');
  };
  await append('config.js');
  const next = await packed();
  assert.notEqual(next.config, first.config);
  assert.notEqual(next.entry, first.entry);
  assert.equal(next.stylesheet, first.stylesheet);
  assert.equal(next.checkout, first.checkout);
  await append('nowpay.js');
  await append('styles.css');
  const last = await packed();
  assert.notEqual(last.entry, next.entry);
  assert.notEqual(last.checkout, next.checkout);
  assert.notEqual(last.stylesheet, next.stylesheet);
  assert.equal(last.config, next.config);
});

test('a missing checkout import aborts packaging rather than shipping a stale reference', async context => {
  const target = await fixture(context);
  const release = await target.zip();
  await target.publish(release.digest);
  await target.run('--update', release.file);
  const script = path.join(target.root, 'site/site.js');
  await writeFile(script, (await readFile(script, 'utf8')).replace('./nowpay.js', './nowpay.js?v=old'));
  await assert.rejects(target.run(release.file), /Missing asset reference .*nowpay.js.*site\/site.js/);
  await assert.rejects(readFile(target.output), { code: 'ENOENT' });
});
