import assert from 'node:assert/strict';
import { posix, win32 } from 'node:path';
import test from 'node:test';
import { findWorkBuddy } from '../src/engine/providers/workbuddy-desktop';

function desktop(platform: NodeJS.Platform) {
  const path = platform === 'win32' ? win32 : posix;
  const home = platform === 'win32' ? 'C:\\Users\\Test User' : '/home/test user';
  const files = new Set<string>();
  const binaries = new Set<string>();
  const versions = new Map<string, string[]>();
  const env = {
    HOME: home, LANG: 'en_US.UTF-8', PATH: '/other/bin', CODEBUDDY_CONFIG_DIR: 'unrelated', NODE_OPTIONS: 'unrelated',
    CODEBUDDY_API_KEY: 'unrelated', CODEBUDDY_AUTH_TOKEN: 'unrelated', CODEBUDDY_PLUGIN_DIRS: 'unrelated',
    CODEBUDDY_BASE_URL: 'unrelated', WORKBUDDY_CONFIG_DIR: 'unrelated', ACC_PRODUCT_CONFIG_PATH: 'unrelated',
    ELECTRON_RUN_AS_NODE: 'unrelated', CODEBUDDY_INTERNET_ENVIRONMENT: 'unrelated',
    HTTPS_PROXY: 'http://proxy.example.org:3100', http_proxy: 'http://proxy.example.org:3101', NO_PROXY: 'localhost',
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'), ProgramFiles: 'C:\\Program Files'
  };
  const host = {
    platform, home, path, env, isFile: (file: string, executable?: boolean) => (executable ? binaries : files).has(file),
    list: (folder: string) => versions.get(folder) ?? []
  };
  const locate = (...dirs: string[]) => findWorkBuddy(host, dirs);
  function install(runtime: string, resources: string) {
    binaries.add(runtime);
    const cli = path.join(resources, 'app.asar.unpacked', 'cli');
    for (const file of ['bin/codebuddy', 'product.json', 'dist/codebuddy-lite-wb.mjs']) files.add(path.join(cli, file));
    return cli;
  }
  return { host, locate, install, home, files, binaries, versions, env };
}

test('WorkBuddy prefers an absolute standalone CLI and keeps its sign-in separate from the desktop app', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const { host, home, locate, install, binaries, env } = desktop(platform);
    const bin = posix.join(home, '.local/bin');
    binaries.add(posix.join(bin, 'workbuddy'));
    binaries.add('codebuddy');
    assert.equal(locate('.', bin), null);
    binaries.add(posix.join(bin, 'codebuddy'));
    const launch = locate('.', bin, '/opt/homebrew/bin');
    assert.equal(launch?.command, posix.join(bin, 'codebuddy'));
    assert.equal(launch.script, undefined);
    assert.equal(launch.workBuddy, 'cli');
    assert.equal(findWorkBuddy(host, [bin], 'desktop'), null);
    if (platform === 'darwin') install('/Applications/WorkBuddy.app/Contents/MacOS/Electron', '/Applications/WorkBuddy.app/Contents/Resources');
    else install('/opt/WorkBuddy/workbuddy', '/opt/WorkBuddy/resources');
    assert.equal(locate(bin)?.workBuddy, 'both');
    assert.equal(locate(bin)?.command, launch.command);
    assert.equal(locate(bin)?.env?.CODEBUDDY_CONFIG_DIR, undefined);
    assert.equal(locate()?.workBuddy, 'desktop');
    assert.equal(findWorkBuddy(host, [bin], 'desktop')?.command, locate()?.command);
    assert.equal(findWorkBuddy(host, [bin], 'cli')?.command, launch.command);
    binaries.delete(launch.command);
    assert.equal(findWorkBuddy(host, [bin], 'cli'), null);
    assert.equal(launch.env?.HOME, home);
    assert.equal(launch.env?.PATH, bin + ':/opt/homebrew/bin');
    assert.equal(launch.env?.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal');
    assert.equal(launch.env?.CODEBUDDY_DISABLE_PARENT_MEMORY, '1');
    assert.equal(launch.env?.CBC_ENABLE_FUNCTION_HOOKS, '0');
    assert.equal(launch.env?.HTTPS_PROXY, env.HTTPS_PROXY);
    assert.ok(!Object.values(launch.env ?? {}).includes('unrelated'));
    assert.equal(env.CODEBUDDY_INTERNET_ENVIRONMENT, 'unrelated');
  }
});

test('WorkBuddy on Windows launches the native executable or Node with the npm entry, never a cmd shim', () => {
  const { home, locate, files, binaries } = desktop('win32');
  const npm = win32.join(home, 'AppData', 'Roaming', 'npm');
  const dir = win32.join('C:\\Program Files', 'nodejs');
  const node = win32.join(dir, 'node.exe');
  const script = win32.join(npm, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
  binaries.add(win32.join(npm, 'codebuddy.cmd'));
  assert.equal(locate(npm, dir), null);
  files.add(script);
  assert.equal(locate(npm, dir), null);
  binaries.add(node);
  const installed = locate(npm, dir);
  assert.equal(installed?.command, node);
  assert.equal(installed.script, script);
  assert.equal(installed.env?.PATH, npm + ';' + dir);
  const native = win32.join(npm, 'codebuddy.exe');
  binaries.add(native);
  assert.equal(locate(npm, dir)?.command, native);
  assert.equal(locate(npm, dir)?.script, undefined);
});

test('WorkBuddy pairs the Mac app runtime with its own script and profile, without relying on shell setup', () => {
  const { locate, install, home, files, binaries, env } = desktop('darwin');
  binaries.add('/other/bin/codebuddy');
  binaries.add('/other/bin/workbuddy');
  install('/Applications/WorkBuddy AI.app/Contents/MacOS/Electron', '/Applications/WorkBuddy AI.app/Contents/Resources');
  assert.equal(locate(), null);
  const contents = posix.join(home, 'Applications/WorkBuddy.app/Contents');
  const runtime = posix.join(contents, 'MacOS/Electron');
  const cli = install(runtime, posix.join(contents, 'Resources'));
  const launch = locate();
  assert.equal(launch?.command, runtime);
  assert.equal(launch.script, posix.join(cli, 'bin/codebuddy'));
  assert.equal(launch.env?.ACC_PRODUCT_CONFIG_PATH, posix.join(cli, 'product.json'));
  assert.equal(launch.env?.CODEBUDDY_CONFIG_DIR, posix.join(home, '.workbuddy'));
  assert.equal(launch.env?.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(launch.env?.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1');
  assert.equal(launch.env?.CBC_ENABLE_FUNCTION_HOOKS, '0');
  assert.equal(launch.env?.CODEBUDDY_DISABLE_AUTO_MEMORY, '1');
  assert.equal(launch.env?.HTTPS_PROXY, env.HTTPS_PROXY);
  assert.equal(launch.env?.http_proxy, env.http_proxy);
  assert.equal(launch.env?.NO_PROXY, env.NO_PROXY);
  assert.ok(!Object.values(launch.env ?? {}).includes('unrelated'));
  assert.equal(env.CODEBUDDY_CONFIG_DIR, 'unrelated');
  files.delete(posix.join(cli, 'dist/codebuddy-lite-wb.mjs'));
  assert.equal(locate(), null);
  install('/Applications/WorkBuddy.app/Contents/MacOS/Electron', '/Applications/WorkBuddy.app/Contents/Resources');
  assert.equal(locate()?.command, '/Applications/WorkBuddy.app/Contents/MacOS/Electron');
});

test('WorkBuddy recognizes the Linux application layout', () => {
  const { install, locate } = desktop('linux');
  install('/opt/WorkBuddy/workbuddy', '/opt/WorkBuddy/resources');
  assert.equal(locate()?.script, '/opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy');
});

test('WorkBuddy on Windows prefers the newest complete desktop version, never a shell shim', () => {
  const { locate, install, versions, env, binaries } = desktop('win32');
  const root = win32.join(env.LOCALAPPDATA, 'Programs', 'WorkBuddy');
  const folder = win32.join(root, 'versions');
  versions.set(folder, ['5.9.0', '5.10.0', '5.11.0', '6.0.0-other']);
  binaries.add(win32.join(root, 'WorkBuddy.exe'));
  binaries.add(win32.join(root, 'codebuddy.cmd'));
  binaries.add(win32.join(folder, '5.11.0', 'WorkBuddy-app.exe'));
  assert.equal(locate(), null);
  for (const name of ['5.9.0', '5.10.0', '6.0.0-other']) {
    install(win32.join(folder, name, 'WorkBuddy-app.exe'), win32.join(folder, name, 'resources'));
  }
  assert.equal(locate()?.command, win32.join(folder, '5.10.0', 'WorkBuddy-app.exe'));
  assert.equal(locate()?.script, win32.join(folder, '5.10.0', 'resources/app.asar.unpacked/cli/bin/codebuddy'));
  versions.clear();
  const previous = win32.join(env.ProgramFiles, 'WorkBuddy');
  install(win32.join(previous, 'WorkBuddy.exe'), win32.join(previous, 'resources'));
  assert.equal(locate()?.command, win32.join(previous, 'WorkBuddy.exe'));
});
