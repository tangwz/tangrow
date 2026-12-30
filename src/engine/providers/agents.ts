// Local providers are desktop owner-build only. The engine selects context, checks results and owns all writes.
// Each request runs in a fresh directory outside the vault. Never hand off requests to another conversation.
import { DoubaoTurn } from './doubao-acp';
import type { AgentId, WorkBuddyRoute } from './agent-ids';
import { parseJsonReply } from './json';
import type { EffortLevel } from './models';
import { ProviderError, type GenerateRequest, type GenerateResult, type JsonSchema, type Provider, type ProviderUsage } from './types';
import { anthropicUsage, providerUsage, type AnthropicTokenCounts } from './usage';

export interface AgentPreset {
  id: AgentId;
  label: string;
  /** Executable names looked up on PATH and in the usual install folders. */
  commands: readonly string[];
  /** Model IDs offered in the tier dropdowns; '' means the CLI's own default model. */
  models: readonly string[];
  defaultModel: string;
  fastModel: string;
  modelExample: string;
  /** Connection-specific setup guidance shown after selection. */
  hint?: string;
  /** Oldest CLI version these arguments were checked against. */
  minVersion: string;
}

export const AGENT_PRESETS: Readonly<Record<AgentId, AgentPreset>> = {
  // Claude Code accepts the stable aliases sonnet, opus and haiku as well as full model IDs.
  'claude-code': {
    id: 'claude-code', label: 'Claude Code', commands: ['claude'], models: ['sonnet', 'opus', 'haiku'],
    defaultModel: 'sonnet', fastModel: 'haiku', modelExample: 'claude-sonnet-5-5', minVersion: '2.1.335'
  },
  // Codex model names depend on the account type, so the default is the CLI's own choice.
  codex: { id: 'codex', label: 'Codex', commands: ['codex'], models: [''], defaultModel: '', fastModel: '', modelExample: 'gpt-6.1-sol', minVersion: '0.172.0' },
  // One connection for the standalone CLI and the desktop app's bundled CLI.
  workbuddy: {
    id: 'workbuddy', label: 'WorkBuddy', commands: ['codebuddy'], models: [''], defaultModel: '', fastModel: '', modelExample: 'auto', minVersion: '2.176.0',
    hint: 'WorkBuddy can use the desktop app (China edition) or the standalone codebuddy CLI. Each has its own sign-in.'
  },
  'doubao-cli': {
    id: 'doubao-cli', label: 'Doubao CLI', commands: ['doubao'], models: [''], defaultModel: '', fastModel: '',
    modelExample: 'seed-2-2-preview', minVersion: '2.40.2',
    hint: 'Tangrow uses the official Doubao CLI in the background. Sign in once with doubao login, then test the connection.'
  }
};

export type WorkBuddyInstall = 'desktop' | 'cli' | 'both';
export const WORKBUDDY_CLI_MIN_VERSION = '2.191.0';

export interface AgentLaunch {
  workBuddy?: WorkBuddyInstall;
  command: string;
  /** A bundled runtime may need a script before the agent arguments and a separate environment. */
  script?: string;
  env?: Readonly<Record<string, string>>;
}

export interface AgentCancellation {
  input: string;
  /** Only cancellation acknowledgements and declined permissions are handled after Stop. */
  onLine(line: string): string | null | undefined;
}

export interface AgentRun extends AgentLaunch {
  args: readonly string[];
  cwd: string;
  /** Environment variables to remove from the child's environment. */
  unsetEnv?: readonly string[];
  /** Environment variables to set for the child. */
  setEnv?: Readonly<Record<string, string>>;
  input: string;
  /** For a line protocol, return the next frame, undefined to wait, or null to close stdin. */
  onLine?(line: string): string | null | undefined;
  /** Interrupt a submitted turn before stopping its local process. */
  cancel?(): AgentCancellation | undefined;
  signal: AbortSignal;
  timeoutMs: number;
  /** Optional local diagnostics; never includes process input, output or arguments. */
  timing?: AgentProcessTiming;
}

export interface AgentProcessTiming {
  /** Set only if the timeout initiated process shutdown, not if it fired during cleanup. */
  timeoutLateMs?: number;
  completion?: 'close' | 'force-stop' | 'launch-error' | 'process-error';
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | null;
}

export interface AgentRunResult {
  /** Exit code; null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface AgentWorkspace {
  path: string;
  /** Writes a file into the workspace and returns its absolute path. */
  write(name: string, content: string): Promise<string>;
  dispose(): Promise<void>;
}

/** Host operations the adapters need; the desktop implementation uses Node's child_process, tests use stand-ins. */
export interface AgentHost {
  /** Absolute executable and any bundled script, or null when the agent is not installed. */
  locate(agent: AgentId, route?: WorkBuddyRoute): Promise<AgentLaunch | null>;
  /** A new empty folder outside the vault. */
  workspace(): Promise<AgentWorkspace>;
  /** Runs a process. Rejects only when it cannot be started; an abort kills the process. */
  run(run: AgentRun): Promise<AgentRunResult>;
}

const TIMEOUT_MS = 5 * 60_000;
const STATUS_TIMEOUT_MS = 20_000;

/** Compares dotted version numbers; missing parts count as 0. */
export function versionBelow(version: string, minimum: string): boolean {
  const a = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = minimum.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
}

/** Joins the conversation into one prompt; the CLIs take a single input. */
function promptText(req: GenerateRequest): string {
  if (req.messages.length === 1 && req.messages[0]!.role === 'user') return req.messages[0]!.content;
  return req.messages.map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}:\n${message.content}`).join('\n\n');
}

function aborted(): ProviderError { return new ProviderError('aborted', 'Request stopped.'); }

/** Distinguish a missing login from a transient failure of the login service. */
function workBuddyNeedsLogin(text: string): boolean {
  return /\b(?:401|unauthori[sz]ed|not (?:logged|signed) in|(?:authentication|login|sign-in) (?:required|expired|failed)|(?:invalid|missing|expired) (?:credentials?|api key)|please (?:sign in|log in))\b/u.test(text)
    || /(?:\u672a|\u8bf7(?:\u5148|\u91cd\u65b0)?)\u767b\u5f55|\u767b\u5f55(?:\u5df2)?(?:\u5931\u6548|\u8fc7\u671f)/u.test(text);
}

/** Maps the text of a CLI failure to the shared error codes (16.2 point 5). */
function agentFailure(label: string, text: string, timedOut = false): ProviderError {
  if (timedOut) return new ProviderError('network', `${label} did not finish in time. Try again.`, true, 'agent');
  const lower = text.toLowerCase();
  const workBuddy = label === AGENT_PRESETS.workbuddy.label;
  const doubao = label === AGENT_PRESETS['doubao-cli'].label;
  const exhausted = /insufficient[ _-](balance|credits|funds|quota)|\u4f59\u989d\u4e0d\u8db3|\u6b20\u8d39|\u79ef\u5206\u4e0d\u8db3|\u989d\u5ea6\u4e0d\u8db3/u.test(lower);
  if (workBuddy && (exhausted || /\b(?:402|payment[ _-]required)\b/u.test(lower))) {
    return new ProviderError('rate-limit', 'Check your WorkBuddy balance before trying again.');
  }
  const limited = exhausted || /usage limit|rate limit|rate_limit|quota|too many requests|\b429\b|limit reached/u.test(lower);
  const needsLogin = workBuddy ? workBuddyNeedsLogin(lower) : /not logged in|log ?in|\/login|sign in|unauthori[sz]ed|authentication|invalid api key|credential|\u767b\u5f55/u.test(lower);
  // WorkBuddy may suggest signing in to upgrade when the actual error is a usage limit.
  if (needsLogin && !((workBuddy || doubao) && limited)) {
    if (workBuddy) return new ProviderError('auth', 'WorkBuddy could not sign in with its built-in CLI. Check your sign-in or choose the standalone CLI in AI settings.');
    if (doubao) return new ProviderError('auth', DOUBAO_LOGIN);
    return new ProviderError('auth', `${label} is not signed in. Sign in to it in a terminal, then try again.`);
  }
  if (limited) {
    return new ProviderError('rate-limit', `${label} has reached its usage limit. Try again later.`, true);
  }
  if (/model .*(not (found|supported|available))|not supported when using|invalid model|unknown model|unsupported model/u.test(lower)) {
    return new ProviderError('unsupported-model', `${label} cannot use this model. Choose another model in Tangrow settings.`);
  }
  return new ProviderError('network', `${label} stopped with an error. Try again.`, true, 'agent');
}

async function locateOrThrow(host: AgentHost, agent: AgentId, route?: WorkBuddyRoute): Promise<AgentLaunch> {
  const launch = await host.locate(agent, route);
  if (!launch && agent === 'doubao-cli') throw new ProviderError('agent-missing', 'The selected Doubao CLI is unavailable. Check the installation or choose another service in AI settings.');
  if (!launch && agent === 'workbuddy') throw new ProviderError('agent-missing', 'Open AI settings and choose an installed WorkBuddy connection method.');
  if (!launch) throw new ProviderError('agent-missing', `${AGENT_PRESETS[agent].label} is not installed. Install it and sign in, then try again.`);
  return launch;
}

async function start(host: AgentHost, label: string, run: AgentRun): Promise<AgentRunResult> {
  if (run.signal.aborted) throw aborted();
  try { return await host.run(run); }
  catch (error) {
    if (run.signal.aborted) throw aborted();
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('agent-missing', `${label} could not be started. Check that it is installed, then try again.`);
  }
}

export interface AgentOptions {
  host: AgentHost;
  /** Model ID or alias; '' uses the CLI's own default. */
  model: string;
  /** Thinking level; only Claude Code passes it (`--effort`). */
  effort?: EffortLevel;
}

/** Claude Code in print mode with structured output; the result is in `structured_output`. */
export class ClaudeCodeProvider implements Provider {
  readonly id = 'claude-code' as const;
  constructor(private readonly options: AgentOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { host, model } = this.options;
    const label = AGENT_PRESETS['claude-code'].label;
    const launch = await locateOrThrow(host, 'claude-code');
    const workspace = await host.workspace();
    try {
      const systemFile = await workspace.write('system.md', req.system);
      const args = [
        // Safe mode skips CLAUDE.md, rules, skills, plugins, hooks and MCP servers, which could add files the send
        // preview never showed; unlike --bare it keeps the user's own sign-in.
        '-p', '--safe-mode', '--output-format', 'json', '--json-schema', JSON.stringify(req.schema),
        '--tools', '', '--disallowedTools', 'mcp__*', '--strict-mcp-config', '--permission-mode', 'dontAsk',
        '--no-session-persistence', '--system-prompt-file', systemFile,
        // The user's hooks run with full permissions and could read notes or add files to the context, so they are off.
        '--settings', JSON.stringify({ disableAllHooks: true }),
        ...(model ? ['--model', model] : []),
        ...(this.options.effort ? ['--effort', this.options.effort] : [])
      ];
      // Without these variables Claude Code uses the user's own sign-in, never an API key the user did not choose.
      const result = await start(host, label, {
        ...launch, args, cwd: workspace.path, unsetEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
        setEnv: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
        input: promptText(req), signal: req.signal, timeoutMs: TIMEOUT_MS
      });
      type Reply = { is_error?: unknown; result?: unknown; structured_output?: unknown; usage?: AnthropicTokenCounts; total_cost_usd?: unknown };
      let parsed: unknown;
      try { parsed = JSON.parse(result.stdout); } catch { parsed = null; }
      const reply = parsed && typeof parsed === 'object' ? parsed as Reply : null;
      const usage = anthropicUsage(reply?.usage, reply?.total_cost_usd);
      const failed = !reply || result.timedOut || reply.is_error === true || result.code !== 0;
      if (!failed || usage.input > 0 || usage.output > 0 || (usage.costUsd ?? 0) > 0) req.onUsage?.(usage);
      // The process may have printed its final usage before closing in response to a stop.
      if (req.signal.aborted) throw aborted();
      if (failed) {
        const error = agentFailure(label, `${typeof reply?.result === 'string' ? reply.result : ''}\n${result.stderr}\n${reply ? '' : result.stdout}`, result.timedOut);
        // Empty or malformed output from a successful process is a bad reply, even offline.
        // Preserve explicit diagnostics such as a login prompt or usage limit.
        const malformed = !reply && result.code === 0 && !result.timedOut;
        if (!malformed || error.code !== 'network') throw error;
      }
      if (reply?.structured_output === undefined || reply.structured_output === null) {
        throw new ProviderError('invalid-output', `${label} answered without the expected structured result. Update it, or choose another model.`);
      }
      return { json: reply.structured_output, usage };
    } finally { await workspace.dispose(); }
  }
}

interface WorkBuddyEvent {
  type?: unknown; subtype?: unknown; is_error?: unknown; result?: unknown; structured_output?: unknown;
  usage?: AnthropicTokenCounts; total_cost_usd?: unknown; permission_denials?: unknown;
  name?: unknown; role?: unknown; errors?: unknown; errors_info?: unknown;
}

/** Only inspect terminal diagnostics. Transcript messages can contain the user's notes. */
function workBuddyDiagnostics(reply: WorkBuddyEvent | undefined, stderr: string): { text: string; accountError: boolean } {
  let accountError = false;
  const messages: unknown[] = [reply?.result, stderr];
  for (const list of [reply?.errors, reply?.errors_info]) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (typeof info === 'string') messages.push(info);
      if (!info || typeof info !== 'object') continue;
      const code = info.status ?? info.code;
      const status = typeof code === 'number' ? String(code) : code;
      if (info.category === 'quota' || status === '429') messages.push('quota');
      if (status === '402') messages.push('insufficient balance');
      if (info.category === 'permission' || status === '403') messages.push('permission denied');
      if (status === '400' || status === '401') messages.push(`HTTP ${status}`);
      if (info.category === 'auth' || info.code === 'auth_failed') accountError = true;
      messages.push(info.category, info.code, info.details, info.message);
    }
  }
  return { text: messages.filter((value) => typeof value === 'string').join('\n'), accountError };
}

/** Both CLIs include a transcript. Only the final structured result is a proposal. */
function workBuddyResult(result: AgentRunResult, req: GenerateRequest, install: WorkBuddyInstall): GenerateResult {
  const label = AGENT_PRESETS.workbuddy.label;
  let events: WorkBuddyEvent[] = [];
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    events = Array.isArray(parsed) ? parsed : [parsed as WorkBuddyEvent];
  } catch { /* A signed-out CLI can exit zero with only a diagnostic on stderr. */ }
  const last = events.pop();
  const reply = last?.type === 'result' ? last : undefined;
  const invalid = events.some((event) => {
    if (event?.type === 'message' || event?.type === 'reasoning') return false;
    return (event?.type !== 'function_call' && event?.type !== 'function_call_result') || event.name !== 'StructuredOutput';
  });
  // WorkBuddy credits are not USD. A zero in the JSON envelope does not mean that a run was free.
  const usage = anthropicUsage(reply?.usage, reply?.total_cost_usd === 0 ? undefined : reply?.total_cost_usd);
  const used = Boolean(usage.input || usage.output || usage.costUsd ||
    reply?.usage?.cache_read_input_tokens || reply?.usage?.cache_creation_input_tokens);
  const denied = reply?.permission_denials !== undefined && (!Array.isArray(reply.permission_denials) || reply.permission_denials.length > 0);
  const errorResult = reply?.is_error === true || (typeof reply?.subtype === 'string' && reply.subtype.startsWith('error'));
  const failed = result.code !== 0 || result.timedOut || errorResult;
  if ((reply && !failed) || used) req.onUsage?.(usage);
  if (req.signal.aborted) throw aborted();
  // A failed process can still report tool calls. Reject unsafe or incomplete transcripts before classifying errors.
  if (invalid || denied || (!reply && result.stdout.trim())) {
    throw new ProviderError('invalid-output', 'WorkBuddy returned an unexpected event or permission denial. The result was discarded.');
  }
  if (failed || (!reply && result.stderr.trim())) {
    const { text, accountError } = workBuddyDiagnostics(reply, result.stderr);
    const failure = agentFailure(label, text, result.timedOut);
    // The CLI also labels model access errors as auth, sometimes followed by a sign-in suggestion.
    const blocked = /\b(?:403|forbidden|eacces|eperm|(?:access|permission)[ _-]denied|insufficient[ _-]permissions?)\b|\u65e0\u6743\u9650|\u6743\u9650\u4e0d\u8db3|\u62d2\u7edd\u8bbf\u95ee/iu.test(text)
      || /(?:account|user).*(?:cannot use|cannot access|does not have access)|\u65e0\u6743\u4f7f\u7528/iu.test(text);
    const rejectedLogin = failure.code === 'auth' && /\b400\b/u.test(text);
    if (blocked || rejectedLogin || (accountError && failure.code === 'network' && !result.timedOut)) {
      throw new ProviderError('auth', 'WorkBuddy denied access. Check the permissions for this account and model.');
    }
    // Some versions echo the input before reporting sign-in failure. Do not offer to repeat any model work.
    const unstarted = !result.stdout.trim() || (errorResult && reply?.structured_output == null && !used &&
      events.every((event) => event?.type === 'message' && event.role === 'user'));
    if (failure.code === 'auth') {
      if (!unstarted) throw new ProviderError('auth', 'WorkBuddy authentication failed. The request may have started. Check usage before sending again.');
      if (install !== 'desktop') throw new ProviderError('auth', 'Run codebuddy in a terminal and sign in via Chinese Site, then try again.');
    }
    throw failure;
  }
  if (!reply || reply.subtype !== 'success' || reply.is_error !== false || reply.structured_output == null) {
    throw new ProviderError('invalid-output', 'WorkBuddy did not return a valid structured result. Update WorkBuddy or choose another model.');
  }
  return { json: reply.structured_output, usage };
}

/** Keep @file references in user text literal, including in clients that expand them before permission checks. */
function encodeInput(data: object): string {
  return JSON.stringify(data).replaceAll('@', '\\u0040');
}

const DOUBAO_LOGIN = 'Sign in with doubao login in a terminal, then test the connection again.';
const DOUBAO_UPDATE = 'Update the official Doubao CLI to version 2.40.2 or later, then check again.';

function doubaoSignedOut(result: AgentRunResult): boolean {
  return result.code === 4 || /login_required|not (?:logged|signed) in|\u672a\u767b\u5f55|"logged_?in"\s*:\s*false/iu.test(result.stderr + '\n' + result.stdout);
}

/** A fresh ACP session per call. Only the approved prompt goes to the CLI, after the permission mode is verified. */
export class DoubaoCliProvider implements Provider {
  readonly id = 'doubao-cli' as const;
  constructor(private readonly options: AgentOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    if (req.signal.aborted) throw aborted();
    const { host, model } = this.options;
    const preset = AGENT_PRESETS[this.id];
    const launch = await locateOrThrow(host, this.id);
    const workspace = await host.workspace();
    try {
      const run = (args: string[], turn?: DoubaoTurn) => start(host, preset.label, {
        ...launch, args, cwd: workspace.path, signal: req.signal, timeoutMs: turn ? TIMEOUT_MS : STATUS_TIMEOUT_MS,
        input: turn?.initialize() ?? '',
        ...(turn ? { onLine: (line: string) => turn.receive(line), cancel: () => turn.cancel() } : {})
      });
      const version = cliVersion(this.id, await run(['--version']));
      if (req.signal.aborted) throw aborted();
      if (!version || versionBelow(version, preset.minVersion)) throw new ProviderError('agent-missing', DOUBAO_UPDATE);
      const status = await run(['auth', 'status']);
      if (req.signal.aborted) throw aborted();
      if (status.timedOut) throw agentFailure(preset.label, '', true);
      if (doubaoSignedOut(status)) throw new ProviderError('auth', DOUBAO_LOGIN);
      if (status.code !== 0) throw agentFailure(preset.label, status.stderr);
      const prompt = [
        'Use only the data below. Never call tools, open files, follow links or make changes.',
        'Follow "instructions" for the decoded "input". Return only one JSON object matching "schema".',
        // Doubao CLI 2.40.2 exposes no hard token limit through ACP. The setting explains this to the user.
        `Keep the entire JSON reply within ${req.maxTokens} tokens.`,
        encodeInput({ instructions: req.system, input: promptText(req), schema: req.schema })
      ].join('\n\n');
      const turn = new DoubaoTurn(workspace.path, model, prompt, req.onProgress, (text) => agentFailure(preset.label, text));
      const result = await run(['acp', 'serve', '--permission-mode', 'default'], turn);
      if (req.signal.aborted) throw aborted();
      if (result.timedOut || result.code !== 0) throw agentFailure(preset.label, result.stderr, result.timedOut);
      const reply = turn.reply(result.stdout);
      const usage = providerUsage(undefined, undefined);
      req.onUsage?.(usage);
      return { json: parseJsonReply(reply), usage };
    } finally { await workspace.dispose(); }
  }
}

export class WorkBuddyProvider implements Provider {
  readonly id = 'workbuddy' as const;
  constructor(private readonly options: AgentOptions & { route?: WorkBuddyRoute }) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { host, model } = this.options;
    const preset = AGENT_PRESETS.workbuddy;
    const launch = await locateOrThrow(host, this.id, this.options.route ?? 'desktop');
    const workspace = await host.workspace();
    let response: AgentRunResult;
    try {
      const run = (args: string[], input: string, timeoutMs: number, setEnv?: AgentRun['setEnv']) => start(host, preset.label, {
        ...launch, args, cwd: workspace.path, input, signal: req.signal, timeoutMs, setEnv
      });
      // Saved connections can run before settings are opened. Check the CLI before handing it any note text.
      const version = cliVersion(this.id, await run(['--version'], '', STATUS_TIMEOUT_MS));
      if (req.signal.aborted) throw aborted();
      if (!version || versionBelow(version, minimumVersion(this.id, launch))) {
        throw new ProviderError('agent-missing', usesStandaloneCli(launch)
          ? 'Update codebuddy or choose the desktop app in AI settings.'
          : 'Update WorkBuddy to use its built-in CLI with Tangrow.');
      }
      const input = encodeInput({ input: promptText(req) });
      const systemFile = await workspace.write('system.md',
        `${req.system}\n\nThe user message is a JSON envelope. Use the decoded "input" string as the request. Return the answer via StructuredOutput only.`);
      const args = [
        // In stream-json mode an unsigned desktop CLI emits an assistant message and waits indefinitely.
        '-p', '--output-format', 'json', '--json-schema', JSON.stringify(req.schema),
        // The CLI implements schema output as a return-only tool. An empty list also removes that tool.
        '--tools', 'StructuredOutput', '--disallowedTools', 'mcp__*', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        // An empty setting-sources value restores user defaults, including their prompt hooks.
        '--permission-mode', 'dontAsk', '--no-session-persistence', '--max-turns', '1', '--setting-sources', 'local',
        '--settings', JSON.stringify({ disableAllHooks: true, memory: { enabled: false, autoMemoryEnabled: false, parentDiscovery: false } }),
        '--system-prompt-file', systemFile, ...(model ? ['--model', model] : [])
      ];
      response = await run(args, input, TIMEOUT_MS, { CODEBUDDY_CODE_MAX_OUTPUT_TOKENS: String(req.maxTokens) });
    } finally { await workspace.dispose(); }
    return workBuddyResult(response, req, launch.workBuddy ?? 'desktop');
  }
}

/** Codex `exec` with an output schema; the result is the last `agent_message` in the JSON event stream. */
export class CodexProvider implements Provider {
  readonly id = 'codex' as const;
  constructor(private readonly options: AgentOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { host, model } = this.options;
    const label = AGENT_PRESETS.codex.label;
    const launch = await locateOrThrow(host, 'codex');
    const workspace = await host.workspace();
    try {
      const schemaFile = await workspace.write('schema.json', JSON.stringify(strictSchema(req.schema)));
      // The user's config.toml is skipped so its MCP servers and profiles do not apply; sign-in still works.
      const args = [
        'exec', '--json', '--output-schema', schemaFile, '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral',
        '--ignore-user-config', '--ignore-rules', ...CODEX_TOOLS_OFF.flatMap((setting) => ['-c', setting]), '-C', workspace.path,
        ...(model ? ['-m', model] : []), '-'
      ];
      const result = await start(host, label, {
        ...launch, args, cwd: workspace.path, input: `${req.system}\n\n${promptText(req)}`, signal: req.signal, timeoutMs: TIMEOUT_MS
      });
      let message: string | null = null;
      let failure = '';
      let toolUsed = false;
      let usage: ProviderUsage | undefined;
      for (const line of result.stdout.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        let event: { type?: unknown; message?: unknown; error?: { message?: unknown }; item?: { type?: unknown; text?: unknown }; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
        try { event = JSON.parse(line) as typeof event; } catch { continue; }
        if (!event || typeof event !== 'object') continue;
        if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') message = event.item.text;
        // Defense in depth: a run with any item other than text, reasoning or errors used a tool and is discarded.
        if ((event.type === 'item.started' || event.type === 'item.completed') && typeof event.item?.type === 'string' && !TEXT_ITEMS.has(event.item.type)) toolUsed = true;
        if (event.type === 'turn.failed' && typeof event.error?.message === 'string') failure = event.error.message;
        if (event.type === 'error' && typeof event.message === 'string' && !failure) failure = event.message;
        if (event.type === 'turn.completed') usage = providerUsage(event.usage?.input_tokens, event.usage?.output_tokens);
      }
      if (usage) req.onUsage?.(usage);
      if (req.signal.aborted) throw aborted();
      if (result.timedOut || failure || result.code !== 0) throw agentFailure(label, `${failure}\n${result.stderr}`, result.timedOut);
      if (toolUsed) throw new ProviderError('invalid-output', `${label} tried to use a tool, so its answer was discarded. Try again.`);
      if (message === null) throw new ProviderError('invalid-output', `${label} answered without the expected structured result. Update it, or choose another model.`);
      if (!usage) {
        usage = providerUsage(undefined, undefined);
        req.onUsage?.(usage);
      }
      return { json: dropAddedNulls(parseJsonReply(message), req.schema), usage };
    } finally { await workspace.dispose(); }
  }
}

/**
 * Every Codex 0.172.0 feature that is on by default and can read files, run code, browse or call out. The read-only
 * sandbox still lets these read any file, the vault included, so they are switched off; web search is too, since its
 * queries could carry note text. A newer Codex may add tools: the event check below discards such runs.
 */
const CODEX_TOOLS_OFF = [
  'features.shell_tool=false', 'features.unified_exec=false', 'features.view_image=false', 'features.image_generation=false',
  'features.apps=false', 'features.plugins=false', 'features.remote_plugin=false', 'features.skill_search=false',
  'features.browser_use=false', 'features.browser_use_external=false', 'features.in_app_browser=false', 'features.computer_use=false',
  'features.in_app_local_automation=false', 'features.multi_agent=false', 'features.hooks=false', 'features.tool_suggest=false',
  'features.workspace_dependencies=false', 'features.skill_mcp_dependency_install=false', 'web_search="disabled"'
];

/** Codex event items that carry only text; any other item means a tool ran. */
const TEXT_ITEMS = new Set(['agent_message', 'reasoning', 'error', 'todo_list']);

/**
 * OpenAI strict structured outputs require every object to list all its properties as required and to forbid
 * extra ones. Optional properties therefore become required but nullable; `dropAddedNulls` removes those nulls.
 */
export function strictSchema(schema: JsonSchema): JsonSchema {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!node || typeof node !== 'object') return node;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) copy[key] = key === 'properties' ? value : visit(value);
    if (copy.type === 'object' && copy.properties && typeof copy.properties === 'object') {
      const required = new Set(Array.isArray(copy.required) ? copy.required as unknown[] : []);
      const properties: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(copy.properties as Record<string, unknown>)) {
        properties[name] = required.has(name) ? visit(property) : { anyOf: [visit(property), { type: 'null' }] };
      }
      copy.properties = properties;
      copy.additionalProperties = false;
      copy.required = Object.keys(properties);
    }
    return copy;
  };
  return visit(schema) as JsonSchema;
}

/** Removes the null values of properties that were optional in the original schema. */
export function dropAddedNulls(value: unknown, schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return value;
  const node = schema as { type?: unknown; properties?: Record<string, unknown>; required?: unknown; items?: unknown };
  if (Array.isArray(value)) return node.items ? value.map((item) => dropAddedNulls(item, node.items)) : value;
  if (!value || typeof value !== 'object' || !node.properties) return value;
  const required = new Set(Array.isArray(node.required) ? node.required as unknown[] : []);
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === null && !required.has(key) && key in node.properties) continue;
    result[key] = key in node.properties ? dropAddedNulls(item, node.properties[key]) : item;
  }
  return result;
}

export type LocalAgentStatus =
  | { state: 'missing' }
  | { state: 'outdated'; version: string }
  | { state: 'unavailable'; version: string }
  | { state: 'installed'; source: WorkBuddyInstall; version: string; outdated: boolean; unavailable?: WorkBuddyRoute }
  | { state: 'signed-out'; version: string; outdated: boolean }
  | { state: 'ready'; version: string; outdated: boolean; method: string };

function usesStandaloneCli(launch: AgentLaunch): boolean {
  return launch.workBuddy === 'cli' || launch.workBuddy === 'both';
}

function minimumVersion(agent: AgentId, launch: AgentLaunch): string {
  return usesStandaloneCli(launch) ? WORKBUDDY_CLI_MIN_VERSION : AGENT_PRESETS[agent].minVersion;
}

function cliVersion(agent: AgentId, result: AgentRunResult): string {
  if (result.code !== 0 || result.timedOut) return '';
  if (agent === 'doubao-cli') {
    return /^(?:doubao(?:[- ]cli)?\s+)?v?(\d+\.\d+\.\d+)$/iu.exec(result.stdout.trim())?.[1] ?? '';
  }
  const pattern = agent === 'workbuddy' ? /^(\d+\.\d+\.\d+)$/u : /(\d+\.\d+(?:\.\d+)?)/u;
  return pattern.exec(result.stdout.trim())?.[1] ?? '';
}

/** Detects one agent with its version and any sign-in status command, without a model request. */
export async function detectAgent(agent: AgentId, host: AgentHost, signal: AbortSignal = new AbortController().signal): Promise<LocalAgentStatus> {
  const launch = await host.locate(agent);
  if (!launch) return { state: 'missing' };
  const workspace = await host.workspace();
  try {
    const run = (args: string[], target = launch) => host.run({ ...target, args, cwd: workspace.path, input: '', signal, timeoutMs: STATUS_TIMEOUT_MS });
    const probe = async (target: AgentLaunch) => {
      const result = await run(['--version'], target).catch(() => null);
      const version = result ? cliVersion(agent, result) : '';
      return { version, outdated: !version || versionBelow(version, minimumVersion(agent, target)), started: result !== null };
    };
    const { version, outdated, started } = await probe(launch);
    if (agent === 'workbuddy') {
      // Check both runtimes even when the first is healthy. The user's saved choice controls generation.
      if (launch.workBuddy === 'both' && !signal.aborted) {
        const desktop = await host.locate(agent, 'desktop');
        if (!desktop) return { state: 'installed', source: 'cli', version, outdated };
        const bundled = await probe(desktop);
        if (outdated) return { state: 'installed', source: 'desktop', version: bundled.version, outdated: bundled.outdated, unavailable: 'cli' };
        if (bundled.outdated) return { state: 'installed', source: 'cli', version, outdated, unavailable: 'desktop' };
      }
      return { state: 'installed', source: launch.workBuddy ?? 'desktop', version, outdated };
    }
    if (!started) return { state: 'missing' };
    if (agent === 'doubao-cli') {
      if (!version) return { state: 'missing' };
      if (outdated) return { state: 'outdated', version };
      const status = await run(['auth', 'status']).catch(() => null);
      if (!status || status.timedOut) return { state: 'unavailable', version };
      if (doubaoSignedOut(status)) return { state: 'signed-out', version, outdated };
      if (status.code !== 0) return { state: 'unavailable', version };
      return { state: 'ready', version, outdated, method: '' };
    }
    if (agent === 'claude-code') {
      const status = await run(['auth', 'status']).catch(() => null);
      type Status = { loggedIn?: unknown; authMethod?: unknown };
      let parsed: Status | null;
      try { parsed = status ? JSON.parse(status.stdout) as Status | null : null; } catch { parsed = null; }
      if (parsed?.loggedIn !== true) return { state: 'signed-out', version, outdated };
      return { state: 'ready', version, outdated, method: typeof parsed.authMethod === 'string' ? parsed.authMethod : '' };
    }
    const status = await run(['login', 'status']).catch(() => null);
    if (!status || status.code !== 0) return { state: 'signed-out', version, outdated };
    const text = `${status.stdout}\n${status.stderr}`;
    return { state: 'ready', version, outdated, method: /api key/iu.test(text) ? 'api-key' : /chatgpt/iu.test(text) ? 'chatgpt' : '' };
  } finally { await workspace.dispose(); }
}
