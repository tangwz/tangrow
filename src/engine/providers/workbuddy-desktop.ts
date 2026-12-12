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

/** Use the desktop profile through the CLI itself. Do not inherit CLI API keys, plugins or Node overrides. */
export function findWorkBuddy(desktop: Desktop): AgentLaunch | null {
  const { home, path, isFile } = desktop;
  for (const [command, resources] of installations(desktop)) {
    if (!isFile(command, true)) continue;
    const cli = path.join(resources, 'app.asar.unpacked', 'cli');
    const script = path.join(cli, 'bin', 'codebuddy');
    const product = path.join(cli, 'product.json');
    if (!isFile(script) || !isFile(product) || !isFile(path.join(cli, 'dist', 'codebuddy-lite-wb.mjs'))) continue;
    const profile = path.join(home, '.workbuddy');
    const env: Record<string, string> = {
      HOME: home, ELECTRON_RUN_AS_NODE: '1', CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
      CODEBUDDY_CONFIG_DIR: profile, WORKBUDDY_CONFIG_DIR: profile, ACC_PRODUCT_CONFIG_PATH: product,
      CODEBUDDY_DISABLE_AUTO_MEMORY: '1', CODEBUDDY_DISABLE_PARENT_MEMORY: '1', CODEBUDDY_DISABLE_SYSTEM_REMINDER_MD: '1',
      CBC_ENABLE_FUNCTION_HOOKS: '0', CODEBUDDY_DISABLE_FILE_LOGS: '1', CODEBUDDY_DISABLE_TRACE_COLLECTOR: '1', DISABLE_TELEMETRY: '1'
    };
    for (const name of [
      'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'USER', 'USERNAME',
      'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'
    ]) {
      const value = desktop.env[name];
      if (value) env[name] = value;
    }
    return { command, script, env };
  }
  return null;
}
