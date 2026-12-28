// Keeps site/ on the published plugin release and builds the upload that serves it.
//   npm run site:update -- <released ZIP>   write its version, size and SHA-256 into the pages
//   npm run package:site -- <released ZIP>  check the pages against it, then build output/tangrow-site.tar.gz
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'site');
const updating = process.argv[2] === '--update';
const source = process.argv[updating ? 3 : 2];
if (!source) throw new Error(`Pass the released plugin ZIP: npm run ${updating ? 'site:update' : 'package:site'} -- <path to tangrow-x.y.z.zip>`);

const name = path.basename(source);
const version = /^tangrow-(\d+\.\d+\.\d+)\.zip$/.exec(name)?.[1];
if (!version) throw new Error(`Expected a release named tangrow-x.y.z.zip, not ${name}.`);
const zip = await readFile(path.resolve(source));
const digest = createHash('sha256').update(zip).digest('hex');
const archived = async file => (await execute('unzip', ['-p', path.resolve(source), `tangrow/${file}`], { maxBuffer: 64 * 1024 * 1024 })).stdout;
const manifest = JSON.parse(await archived('manifest.json'));
if (manifest.id !== 'tangrow' || manifest.version !== version) throw new Error(`${name} holds ${manifest.id} ${manifest.version}.`);
if (!(await archived('main.js')).startsWith(`/* Tangrow ${version} | GPL-3.0-or-later |`)) {
  throw new Error(`${name} is not a release build of Tangrow ${version}.`);
}

// Only text that names the current download belongs here. Statements about one particular version, such as
// what 1.0.0 was tested on, need a person to decide and are listed after an update instead.
const rules = {
  'config.js': [[/"\.\/download\/tangrow-\d+\.\d+\.\d+\.zip"/g, `"./download/${name}"`]],
  'index.html': [[/>v\d+\.\d+\.\d+ 更新日志</g, `>v${version} 更新日志<`]],
  'en/index.html': [[/>v\d+\.\d+\.\d+ changelog</g, `>v${version} changelog<`]],
  'start/index.html': [
    [/href="\.\.\/download\/tangrow-\d+\.\d+\.\d+\.zip"/g, `href="../download/${name}"`],
    [/tangrow-\d+\.\d+\.\d+/g, `tangrow-${version}`],
    [/releases\/tag\/v\d+\.\d+\.\d+/g, `releases/tag/v${version}`],
    [/<small>v\d+\.\d+\.\d+ · [\d.]+ MB</g, `<small>v${version} · ${(zip.length / 1e6).toFixed(1)} MB<`],
    [/<code class="sha">[0-9a-f]{64}</g, `<code class="sha">${digest}<`],
  ],
};
const pages = [];
for (const [file, replacements] of Object.entries(rules)) {
  const current = await readFile(path.join(site, file), 'utf8');
  let next = current;
  for (const [pattern, text] of replacements) {
    if (!next.match(pattern)) throw new Error(`site/${file} no longer has text matching ${pattern}. Update the rules in scripts/package-site.mjs.`);
    next = next.replace(pattern, text);
  }
  // The upload holds this one file, so any other quoted download address would be a dead link for buyers.
  const dead = next.match(/"[^"]*\/download\/[^"]*"/g)?.find(link => !/^"\.\.?\//.test(link) || !link.endsWith(`/download/${name}"`));
  if (dead) throw new Error(`site/${file} links to ${dead}, but the upload only holds download/${name}.`);
  pages.push({ file, current, next });
}
const outdated = pages.filter(page => page.current !== page.next);

if (updating) await update();
else await pack();

async function update() {
  // A rejected candidate can carry the same version number, so the published release decides which ZIP is real.
  const { stdout } = await execute('gh', ['release', 'view', `v${version}`, '--repo', 'tangwz/tangrow', '--json', 'assets,isDraft']);
  const release = JSON.parse(stdout);
  if (release.isDraft) throw new Error(`GitHub Release v${version} is still a draft. Publish it before updating the site.`);
  const published = release.assets.find(asset => asset.name === name)?.digest;
  if (published !== `sha256:${digest}`) {
    throw new Error(`${name} is not the ZIP published in GitHub Release v${version}: ${published ?? 'no such asset'} there, sha256:${digest} here.`);
  }
  for (const { file, next } of outdated) {
    await writeFile(path.join(site, file), next);
    console.log(`Updated site/${file}`);
  }
  if (outdated.length) console.log('Retake by hand: site/og-image.png, site/og-image-en.png and site/start/img/enable.png show the version.');
  else console.log(`site/ already matches ${name}.`);
  for (const { file, next } of pages) {
    next.split('\n').forEach((line, index) => {
      const others = line.replace(/<[^>]*>/g, ' ').match(/(?<![\w.-])\d+\.\d+\.\d+(?![\w.])/g) ?? [];
      if (others.length) console.log(`Check by hand: site/${file}:${index + 1} mentions ${[...new Set(others)].join(', ')}`);
    });
  }
}

async function versionAssets(directory) {
  const assetUrl = async file => {
    const bytes = await readFile(path.join(directory, file));
    return file + '?v=' + createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  };
  const rewrite = async (file, references) => {
    const target = path.join(directory, file);
    let text = await readFile(target, 'utf8');
    for (const [before, after] of references) {
      if (!text.includes(before)) throw new Error(`Missing asset reference ${before} in site/${file}`);
      text = text.replaceAll(before, after);
    }
    await writeFile(target, text);
  };

  await rewrite('site.js', [
    ['"./config.js"', `"./${await assetUrl('config.js')}"`],
    ['"./nowpay.js"', `"./${await assetUrl('nowpay.js')}"`],
  ]);
  const script = await assetUrl('site.js');
  const style = await assetUrl('styles.css');
  for (const { file } of pages) {
    if (!file.endsWith('.html')) continue;
    const base = file.includes('/') ? '../' : '';
    await rewrite(file, [
      [`src="${base}site.js"`, `src="${base}${script}"`],
      [`href="${base}styles.css"`, `href="${base}${style}"`],
    ]);
  }
}

async function pack() {
  if (outdated.length) {
    throw new Error(`${outdated.map(page => `site/${page.file}`).join(', ')} does not match ${name} (SHA-256 ${digest}). Run npm run site:update with the published ZIP first.`);
  }
  const temporary = await mkdtemp(path.join(tmpdir(), 'tangrow-site-'));
  try {
    await cp(site, temporary, {
      recursive: true,
      filter: file => file !== path.join(site, 'README.md') && path.basename(file) !== '.DS_Store',
    });
    // mkdtemp is private to its owner; extracting that mode as root would lock the web server out.
    await chmod(temporary, 0o755);
    await versionAssets(temporary);
    await mkdir(path.join(temporary, 'download'), { recursive: true });
    await writeFile(path.join(temporary, 'download', name), zip);
    const output = path.join(root, 'output/tangrow-site.tar.gz');
    await mkdir(path.dirname(output), { recursive: true });
    // Without these, macOS adds ._ files and extended attributes that end up on the server.
    await execute('tar', ['--no-xattrs', '-czf', output, '-C', temporary, '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    console.log(output);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
