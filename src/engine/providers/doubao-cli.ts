import type { AgentLaunch } from './agents';
import { cliEnvironment, type CliDesktop } from './cli-environment';

/** Prefer the native runtime installed by the official npm package. Never execute a shell shim or a desktop URL. */
export function findDoubaoCli(desktop: CliDesktop, folders: readonly string[]): AgentLaunch | null {
  const { platform, path, env, home, isFile } = desktop;
  const windows = platform === 'win32';
  const absolute = (folder: string) => windows ? /^[A-Za-z]:[\\/]/u.test(folder) : path.isAbsolute(folder);
  const dirs = folders.filter(absolute);
  let data: string;
  if (platform === 'darwin') data = path.join(home, 'Library', 'Application Support');
  else if (platform === 'linux') data = env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  else if (windows) data = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  else return null;
  const runtime = path.join(data, 'doubao_cli', 'app', 'current');
  const name = windows ? 'doubao.exe' : 'doubao';
  const command = [runtime, ...dirs].filter(absolute).map((folder) => path.join(folder, name)).find((file) => isFile(file, true));
  if (!command) return null;
  const child = cliEnvironment(desktop);
  if (platform === 'linux' && env.XDG_DATA_HOME && absolute(env.XDG_DATA_HOME)) child.XDG_DATA_HOME = env.XDG_DATA_HOME;
  return { command, env: { ...child, PATH: dirs.join(path.delimiter), DOUBAO_CLI_NO_UPDATE_CHECK: '1' } };
}
