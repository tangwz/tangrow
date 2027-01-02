// Desktop host for local agents: Node's child_process, fs, os and path, loaded at run time so the bundle stays
// usable on mobile, where `require` does not exist. Never touches the vault.
import { AGENT_PRESETS, type AgentCancellation, type AgentHost, type AgentRun, type AgentRunResult, type AgentWorkspace } from './agents';
import { findDoubaoCli } from './doubao-cli';
import { ProviderError } from './types';
import { findWorkBuddy } from './workbuddy-desktop';

interface NodeModules {
  childProcess: typeof import('child_process');
  fs: typeof import('fs');
  os: typeof import('os');
  path: typeof import('path');
}

const OUTPUT_LIMIT = 10 * 1024 * 1024;
const CANCEL_GRACE_MS = 1500;
const STOP_GRACE_MS = 2000;

function stopWindowsTree(node: NodeModules, pid: number): boolean {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
  try {
    const stopper = node.childProcess.spawn(node.path.join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true });
    stopper.on('error', () => undefined);
    return true;
  } catch { return false; }
}

function nodeModules(): NodeModules | null {
  const load = (globalThis as { require?: (id: string) => unknown }).require;
  if (typeof load !== 'function') return null;
  try {
    return {
      childProcess: load('child_process') as NodeModules['childProcess'], fs: load('fs') as NodeModules['fs'],
      os: load('os') as NodeModules['os'], path: load('path') as NodeModules['path']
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
export function nodeAgentHost(shutdown?: AbortSignal): AgentHost | null {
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
    async locate(agent, route) {
      if (agent === 'doubao-cli') return findDoubaoCli(desktop, folders());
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
        const stopped = () => run.signal.aborted || shutdown?.aborted;
        const aborted = () => new ProviderError('aborted', 'Request stopped.');
        if (stopped()) { reject(aborted()); return; }
        const env: NodeJS.ProcessEnv = run.env ? { ...run.env } : { ...process.env, PATH: [node.path.dirname(run.command), ...folders()].join(node.path.delimiter) };
        for (const name of run.unsetEnv ?? []) delete env[name];
        Object.assign(env, run.setEnv);
        let child: ReturnType<typeof node.childProcess.spawn>;
        const args = run.script ? [run.script, ...run.args] : [...run.args];
        const windows = process.platform === 'win32';
        const ownGroup = !windows;
        try { child = node.childProcess.spawn(run.command, args, { cwd: run.cwd, env, stdio: 'pipe', windowsHide: true, detached: ownGroup }); }
        catch (error) {
          if (run.timing) run.timing.completion = 'launch-error';
          reject(error);
          return;
        }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        let failure: unknown;
        let closing = false;
        let cancellation: AgentCancellation | undefined;
        let terminate: ReturnType<typeof setTimeout> | undefined;
        let forceStop: ReturnType<typeof setTimeout> | undefined;
        let treeStopped = false;
        const signal = (name: 'SIGTERM' | 'SIGKILL') => {
          if (ownGroup && child.pid && child.pid > 1) {
            try { process.kill(-child.pid, name); return; } catch { /* The group may have exited. */ }
          }
          if (windows && child.pid && !treeStopped) {
            treeStopped = stopWindowsTree(node, child.pid);
            if (treeStopped) return;
          }
          if (child.exitCode === null && child.signalCode === null) child.kill(name);
        };
        const kill = () => {
          if (closing || settled) return;
          closing = true;
          // A disconnected CLI may leave an online task running. Give it a bounded chance to cancel first.
          cancellation = child.stdin?.writable ? run.cancel?.() : undefined;
          if (cancellation) {
            child.stdin?.write(cancellation.input);
            terminate = setTimeout(() => {
              cancellation = undefined;
              child.stdin?.destroy();
              signal('SIGTERM');
            }, CANCEL_GRACE_MS);
          } else {
            child.stdin?.destroy();
            signal('SIGTERM');
          }
          forceStop = setTimeout(() => {
            signal('SIGKILL');
            // A helper can inherit the pipes and outlive the launcher, delaying Node's close event indefinitely.
            child.stdout?.destroy();
            child.stderr?.destroy();
            complete(child.exitCode, child.signalCode, 'force-stop');
          }, STOP_GRACE_MS);
        };
        const deadline = run.timing && performance.now() + run.timeoutMs;
        const timer = setTimeout(() => {
          if (run.timing && deadline !== undefined && !closing)
            run.timing.timeoutLateMs = Math.max(0, performance.now() - deadline);
          timedOut = true;
          kill();
        }, run.timeoutMs);
        const onAbort = () => kill();
        run.signal.addEventListener('abort', onAbort, { once: true });
        shutdown?.addEventListener('abort', onAbort, { once: true });
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(terminate);
          clearTimeout(forceStop);
          run.signal.removeEventListener('abort', onAbort);
          shutdown?.removeEventListener('abort', onAbort);
          callback();
        };
        const complete = (code: number | null, exitSignal: NodeJS.Signals | null, completion: 'close' | 'force-stop') => finish(() => {
          if (run.timing) Object.assign(run.timing, { completion, exitCode: code, exitSignal });
          if (shutdown?.aborted) { reject(aborted()); return; }
          if (failure) { reject(failure); return; }
          resolve({ code, stdout, stderr, ...(timedOut ? { timedOut } : {}) });
        });
        let size = 0;
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          // One-shot CLIs may flush usage on SIGTERM. Only interactive protocols stop exchanging normal frames.
          if (settled || (run.onLine && closing && !cancellation)) return;
          size += chunk.length;
          if (size > OUTPUT_LIMIT) {
            failure ??= new ProviderError('invalid-output', 'The assistant returned too much data. Try a smaller request.');
            kill();
            return;
          }
          stdout += chunk;
          if (!run.onLine) return;
          try {
            // ACP frames can span reads. Keep stdin open only while this turn needs more exchanges.
            let end: number;
            while ((end = stdout.indexOf('\n')) >= 0) {
              const line = stdout.slice(0, end).trim();
              stdout = stdout.slice(end + 1);
              if (!line) continue;
              if (stopped()) kill();
              const pending = cancellation;
              if (closing && !pending) return;
              const next = pending ? pending.onLine(line) : run.onLine(line);
              // A progress callback can abort during onLine. Do not write any new prompt after that point.
              if (closing && !pending) continue;
              if (next === null) {
                cancellation = undefined;
                child.stdin?.end();
              } else if (next !== undefined) child.stdin?.write(next);
            }
          } catch (error) {
            failure ??= error;
            kill();
          }
        });
        child.stderr?.on('data', (chunk: string) => { if (stderr.length < OUTPUT_LIMIT) stderr += chunk; });
        let spawned = false;
        if (run.timing) child.once('spawn', () => { spawned = true; });
        child.on('error', (error) => finish(() => {
          if (run.timing) run.timing.completion = spawned ? 'process-error' : 'launch-error';
          reject(error);
        }));
        child.on('close', (code, exitSignal) => complete(code, exitSignal, 'close'));
        child.stdin?.on('error', () => undefined);
        if (stopped()) kill();
        else if (run.onLine) child.stdin?.write(run.input);
        else child.stdin?.end(run.input);
      });
    }
  };
}
