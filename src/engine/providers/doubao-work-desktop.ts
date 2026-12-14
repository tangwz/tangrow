interface Desktop {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  path: typeof import('path');
  isFile(file: string, executable?: boolean): boolean;
}

/** Return the standalone app for the OS to open, never a command from PATH. */
export function findDoubaoWork({ platform, home, env, path, isFile }: Desktop): string | null {
  if (platform === 'darwin') {
    for (const apps of ['/Applications', path.join(home, 'Applications')]) {
      if (!path.isAbsolute(apps)) continue;
      const bundle = path.join(apps, 'DoubaoWork.app');
      if (isFile(path.join(bundle, 'Contents', 'MacOS', 'DoubaoWork'), true)) return bundle;
    }
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    // win32.isAbsolute also accepts UNC shares and paths relative to the current drive.
    if (!/^[A-Za-z]:[\\/]/u.test(local)) return null;
    const root = path.join(local, 'DoubaoWork', 'Application');
    for (const folder of [root, path.join(root, 'app')]) {
      const executable = path.join(folder, 'DoubaoWork.exe');
      if (isFile(executable, true)) return executable;
    }
  }
  return null;
}
