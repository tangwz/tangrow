// Desktop host for local agents: Node's child_process, fs, os and path, loaded at run time so the bundle stays
// usable on mobile, where `require` does not exist. Never touches the vault.
import { AGENT_PRESETS, type AgentHost, type AgentRun, type AgentRunResult, type AgentWorkspace } from './agents';
import { findDoubaoWork } from './doubao-work-desktop';
import { findWorkBuddy } from './workbuddy-desktop';

interface NodeModules {
  childProcess: typeof import('child_process');
  fs: typeof import('fs');
  os: typeof import('os');
  path: typeof import('path');
  openPath(path: string): Promise<boolean>;
}

const OUTPUT_LIMIT = 10 * 1024 * 1024;

function nodeModules(): NodeModules | null {
  const load = (globalThis as { require?: (id: string) => unknown }).require;
  if (typeof load !== 'function') return null;
  try {
    return {
      childProcess: load('child_process') as NodeModules['childProcess'], fs: load('fs') as NodeModules['fs'],
      os: load('os') as NodeModules['os'], path: load('path') as NodeModules['path'],
      async openPath(path) {
        const { shell } = load('electron') as { shell: { openPath(path: string): Promise<string> } };
        return await shell.openPath(path) === '';
      }
    };
  } catch { return null; }
}

/** Folders where the CLIs are usually installed; Obsidian started from the Dock or Finder has a short PATH. */
function searchFolders(node: NodeModules): string[] {
  const home = node.os.homedir();
  const fromPath = (process.env.PATH ?? '').split(node.path.delimiter).filter(Boolean);
  if (process.platform === 'win32') {
    const usual = [node.path.join(home, '.local', 'bin')];
    if (process.env.APPDATA) usual.push(node.path.join(process.env.APPDATA, 'npm'));
    if (process.env.ProgramFiles) usual.push(node.path.join(process.env.ProgramFiles, 'nodejs'));
    return [...new Set([...fromPath, ...usual])];
  }
  const usual = [node.path.join(home, '.local', 'bin'), node.path.join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin',
    node.path.join(home, '.npm-global', 'bin'), node.path.join(home, '.bun', 'bin'), node.path.join(home, '.volta', 'bin'), '/usr/bin'];
  return [...new Set([...fromPath, ...usual])];
}

/** Returns the desktop host, or null on mobile or wherever Node is unavailable. */
export function nodeAgentHost(): AgentHost | null {
  const node = nodeModules();
  if (!node) return null;
  const folders = () => searchFolders(node);
  const isFile = (file: string, executable = false): boolean => {
    try {
      node.fs.accessSync(file, executable ? node.fs.constants.X_OK : node.fs.constants.R_OK);
      return node.fs.statSync(file).isFile();
    } catch { return false; }
  };
  const desktop = { platform: process.platform, home: node.os.homedir(), env: process.env, path: node.path, isFile };
  return {
    doubaoWorkLauncher() {
      const app = findDoubaoWork(desktop);
      return app ? () => node.openPath(app) : undefined;
    },
    async locate(agent, route) {
      if (agent === 'workbuddy') {
        return findWorkBuddy({
          ...desktop,
          list: (folder) => { try { return node.fs.readdirSync(folder); } catch { return []; } }
        }, folders(), route);
      }
      if (process.platform === 'win32') return null;
      const names = AGENT_PRESETS[agent].commands;
      for (const folder of folders()) {
        for (const name of names) {
          const file = node.path.join(folder, name);
          if (isFile(file, true)) return { command: file };
        }
      }
      return null;
    },
    async workspace(): Promise<AgentWorkspace> {
      // The OS temp folder, not the plugin folder: that lives inside the vault, where CLAUDE.md lookups would reach.
      const folder = await node.fs.promises.mkdtemp(node.path.join(node.os.tmpdir(), 'tangrow-agent-'));
      return {
        path: folder,
        async write(name: string, content: string): Promise<string> {
          const file = node.path.join(folder, node.path.basename(name));
          await node.fs.promises.writeFile(file, content, { encoding: 'utf8', mode: 0o600 });
          return file;
        },
        async dispose(): Promise<void> { await node.fs.promises.rm(folder, { recursive: true, force: true }).catch(() => undefined); }
      };
    },
    run(run: AgentRun): Promise<AgentRunResult> {
      return new Promise((resolve, reject) => {
        const env: NodeJS.ProcessEnv = run.env ? { ...run.env } : { ...process.env, PATH: [node.path.dirname(run.command), ...folders()].join(node.path.delimiter) };
        for (const name of run.unsetEnv ?? []) delete env[name];
        Object.assign(env, run.setEnv);
        let child: ReturnType<typeof node.childProcess.spawn>;
        const args = run.script ? [run.script, ...run.args] : [...run.args];
        try { child = node.childProcess.spawn(run.command, args, { cwd: run.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
        catch (error) { reject(error); return; }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        const kill = () => { if (child.exitCode === null) child.kill(); };
        const timer = setTimeout(() => { timedOut = true; kill(); }, run.timeoutMs);
        const onAbort = () => kill();
        run.signal.addEventListener('abort', onAbort, { once: true });
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          run.signal.removeEventListener('abort', onAbort);
          callback();
        };
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk; else kill(); });
        child.stderr?.on('data', (chunk: string) => { if (stderr.length < OUTPUT_LIMIT) stderr += chunk; });
        child.on('error', (error) => finish(() => reject(error)));
        child.on('close', (code) => finish(() => resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) })));
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(run.input);
        if (run.signal.aborted) kill();
      });
    }
  };
}
