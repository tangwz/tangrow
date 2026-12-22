// Builds the official-site upload: site/ plus the released plugin ZIP that buyers download from /download/.
// Usage: npm run package:site -- <path to the released tangrow-x.y.z.zip>
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = path.join(root, 'site');
const source = process.argv[2];
if (!source) throw new Error('Pass the released plugin ZIP: npm run package:site -- <path to tangrow-x.y.z.zip>');

const { siteConfig } = await import(new URL('../site/config.js', import.meta.url).href);
const name = /^\.\/download\/(tangrow-\d+\.\d+\.\d+\.zip)$/.exec(siteConfig.links.download)?.[1];
if (!name) throw new Error('site/config.js must point the download at ./download/tangrow-x.y.z.zip.');

// The page tells buyers which file and checksum to expect, so a mismatched ZIP must never ship.
const zip = await readFile(path.resolve(source));
const digest = createHash('sha256').update(zip).digest('hex');
const start = await readFile(path.join(site, 'start/index.html'), 'utf8');
if (!start.includes(`href="../download/${name}"`) || start.match(/tangrow-\d+\.\d+\.\d+\.zip/g).some(other => other !== name)) {
  throw new Error(`site/start/index.html must use ${name} everywhere it names the ZIP.`);
}
if (!start.includes(digest)) throw new Error(`SHA-256 ${digest} is not the checksum shown in site/start/index.html.`);

const temporary = await mkdtemp(path.join(tmpdir(), 'tangrow-site-'));
try {
  await cp(site, temporary, {
    recursive: true,
    filter: file => file !== path.join(site, 'README.md') && path.basename(file) !== '.DS_Store',
  });
  // mkdtemp is private to its owner; extracting that mode as root would lock the web server out.
  await chmod(temporary, 0o755);
  await mkdir(path.join(temporary, 'download'), { recursive: true });
  await writeFile(path.join(temporary, 'download', name), zip);
  const output = path.join(root, 'output/tangrow-site.tar.gz');
  await mkdir(path.dirname(output), { recursive: true });
  // Without these, macOS adds ._ files and extended attributes that end up on the server.
  await promisify(execFile)('tar', ['--no-xattrs', '-czf', output, '-C', temporary, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  console.log(output);
} finally { await rm(temporary, { recursive: true, force: true }); }
