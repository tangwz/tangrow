import type { WorkBuddyRoute } from './agent-ids';
import type { AgentLaunch } from './agents';

interface Desktop {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  path: typeof import('path');
  isFile(file: string, executable?: boolean): boolean;
  list(folder: string): string[];
}

/** Always pair the CLI with the runtime from the same installation, even during an update. */
function* installations({ platform, home, env, path, list }: Desktop): Generator<[string, string]> {
  if (platform === 'darwin') {
    for (const apps of ['/Applications', path.join(home, 'Applications')]) {
      const contents = path.join(apps, 'WorkBuddy.app', 'Contents');
      yield [path.join(contents, 'MacOS', 'Electron'), path.join(contents, 'Resources')];
    }
  } else if (platform === 'linux') {
    for (const root of ['/opt/WorkBuddy', '/opt/apps/workbuddy']) {
      yield [path.join(root, 'workbuddy'), path.join(root, 'resources')];
    }
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const bases = [path.join(local, 'Programs'), local, env.ProgramFiles, env['ProgramFiles(x86)']];
    for (const base of bases) {
      if (!base || !path.isAbsolute(base)) continue;
      const root = path.join(base, 'WorkBuddy');
      // New desktop releases use a small launcher at the root and keep Electron in versions/<version>.
      const versions = path.join(root, 'versions');
      const names = list(versions).filter((name) => /^\d+\.\d+\.\d+(?:\.\d+)?$/u.test(name));
      for (const name of names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
        yield [path.join(versions, name, 'WorkBuddy-app.exe'), path.join(versions, name, 'resources')];
      }
      yield [path.join(root, 'WorkBuddy.exe'), path.join(root, 'resources')];
    }
  }
}

/** Keep the normal user home, but never inherit credentials, custom endpoints, plugins or Node overrides. */
function cliEnvironment({ home, env }: Desktop): Record<string, string> {
  const result: Record<string, string> = {
    HOME: home, CODEBUDDY_DISABLE_AUTO_MEMORY: '1', CODEBUDDY_DISABLE_PARENT_MEMORY: '1', CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: '1',
    CBC_ENABLE_FUNCTION_HOOKS: '0', CODEBUDDY_DISABLE_FILE_LOGS: '1', CODEBUDDY_DISABLE_TRACE_COLLECTOR: '1', DISABLE_TELEMETRY: '1'
  };
  for (const name of [
    'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'USER', 'USERNAME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'
  ]) {
    const value = env[name];
    if (value) result[name] = value;
  }
  return result;
}

/** The standalone CLI uses its own default profile. Never point it at WorkBuddy's desktop profile. */
function findCodeBuddy(desktop: Desktop, folders: readonly string[]): AgentLaunch | null {
  const { platform, path, isFile } = desktop;
  const dirs = folders.filter((folder) => path.isAbsolute(folder));
  // npm launchers on macOS and Linux need node on PATH even when Obsidian was opened from the Dock.
  const env = { ...cliEnvironment(desktop), PATH: dirs.join(path.delimiter), CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' };
  const windows = platform === 'win32';
  for (const dir of dirs) {
    const command = path.join(dir, windows ? 'codebuddy.exe' : 'codebuddy');
    if (isFile(command, true)) return { command, env };
    // Windows npm creates a .cmd shim. Invoke the installed package with Node directly, without a shell.
    if (!windows) continue;
    const script = path.join(dir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy');
    if (!isFile(script)) continue;
    const node = dirs.map((folder) => path.join(folder, 'node.exe')).find((file) => isFile(file, true));
    if (node) return { command: node, script, env };
  }
  return null;
}

/** Use the desktop profile through the CLI itself. */
function findDesktop(desktop: Desktop): AgentLaunch | null {
  const { home, path, isFile } = desktop;
  for (const [command, resources] of installations(desktop)) {
    if (!isFile(command, true)) continue;
    const cli = path.join(resources, 'app.asar.unpacked', 'cli');
    const script = path.join(cli, 'bin', 'codebuddy');
    const product = path.join(cli, 'product.json');
    if (!isFile(script) || !isFile(product) || !isFile(path.join(cli, 'dist', 'codebuddy-lite-wb.mjs'))) continue;
    const profile = path.join(home, '.workbuddy');
    const env = {
      ...cliEnvironment(desktop), ELECTRON_RUN_AS_NODE: '1', CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
      CODEBUDDY_CONFIG_DIR: profile, WORKBUDDY_CONFIG_DIR: profile, ACC_PRODUCT_CONFIG_PATH: product
    };
    return { command, script, env };
  }
  return null;
}

/** Unpinned discovery is for version checks only. Never send a request through a different account. */
export function findWorkBuddy(desktop: Desktop, folders: readonly string[] = [], route?: WorkBuddyRoute): AgentLaunch | null {
  const app = findDesktop(desktop);
  if (route !== 'desktop') {
    const cli = findCodeBuddy(desktop, folders);
    if (cli) return { ...cli, workBuddy: app ? 'both' : 'cli' };
    if (route === 'cli') return null;
  }
  return app ? { ...app, workBuddy: 'desktop' } : null;
}
