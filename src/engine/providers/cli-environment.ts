export interface CliDesktop {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  path: typeof import('path');
  isFile(file: string, executable?: boolean): boolean;
}

// Keep the user's own CLI profile without forwarding other providers' credentials, endpoints or Node overrides.
export function cliEnvironment({ home, env }: CliDesktop): Record<string, string> {
  const result: Record<string, string> = { HOME: home };
  for (const name of [
    'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'USER', 'USERNAME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'
  ]) {
    const value = env[name];
    if (value) result[name] = value;
  }
  return result;
}
