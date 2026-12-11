// Local agent CLIs as model backends (docs/AI-ENGINE.md 16.2): Claude Code and Codex, run once per request with
// every tool off, in an empty folder outside the vault. They only generate structured JSON; context selection,
// validation and writing stay in the engine. Desktop and owner build only until the terms are confirmed (16.6).
import type { AgentId } from './agent-ids';
import { parseJsonReply } from './json';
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
  /** Oldest CLI version these arguments were checked against (2026-12-09). Older versions get an update hint. */
  minVersion: string;
}

export const AGENT_PRESETS: Readonly<Record<AgentId, AgentPreset>> = {
  // Claude Code accepts the stable aliases sonnet, opus and haiku as well as full model IDs.
  'claude-code': {
    id: 'claude-code', label: 'Claude Code', commands: ['claude'], models: ['sonnet', 'opus', 'haiku'],
    defaultModel: 'sonnet', fastModel: 'haiku', modelExample: 'claude-sonnet-5-5', minVersion: '2.1.335'
  },
  // Codex model names depend on the account type, so the default is the CLI's own choice.
  codex: { id: 'codex', label: 'Codex', commands: ['codex'], models: [''], defaultModel: '', fastModel: '', modelExample: 'gpt-6.1-sol', minVersion: '0.172.0' }
};

export interface AgentRun {
  command: string;
  args: readonly string[];
  cwd: string;
  /** Environment variables to remove from the child's environment. */
  unsetEnv?: readonly string[];
  /** Environment variables to set for the child. */
  setEnv?: Readonly<Record<string, string>>;
  input: string;
  signal: AbortSignal;
  timeoutMs: number;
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
  /** Absolute path of the agent's executable, or null when it is not installed. */
  locate(agent: AgentId): Promise<string | null>;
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

function aborted(): ProviderError { return new ProviderError('aborted', 'The request was stopped.'); }

/** Maps the text of a CLI failure to the shared error codes (16.2 point 5). */
function agentFailure(label: string, text: string, timedOut = false): ProviderError {
  if (timedOut) return new ProviderError('network', `${label} did not finish in time. Try again.`, true);
  const lower = text.toLowerCase();
  if (/not logged in|log ?in|\/login|unauthori[sz]ed|authentication|invalid api key|credential/u.test(lower)) {
    return new ProviderError('auth', `${label} is not signed in. Sign in to it in a terminal, then try again.`);
  }
  if (/usage limit|rate limit|rate_limit|quota|too many requests|429|limit reached/u.test(lower)) {
    return new ProviderError('rate-limit', `${label} has reached its usage limit. Try again later.`, true);
  }
  if (/model .*(not (found|supported|available))|not supported when using|invalid model|unknown model/u.test(lower)) {
    return new ProviderError('unsupported-model', `${label} cannot use this model. Choose another model in Tangrow settings.`);
  }
  return new ProviderError('network', `${label} stopped with an error. Try again.`, true);
}

async function locateOrThrow(host: AgentHost, agent: AgentId): Promise<string> {
  const command = await host.locate(agent);
  if (!command) throw new ProviderError('agent-missing', `${AGENT_PRESETS[agent].label} is not installed. Install it and sign in, then try again.`);
  return command;
}

async function start(host: AgentHost, label: string, run: AgentRun): Promise<AgentRunResult> {
  if (run.signal.aborted) throw aborted();
  try { return await host.run(run); }
  catch { throw new ProviderError('agent-missing', `${label} could not be started. Check that it is installed, then try again.`); }
}

export interface AgentOptions {
  host: AgentHost;
  /** Model ID or alias; '' uses the CLI's own default. */
  model: string;
}

/** Claude Code in print mode with structured output; the result is in `structured_output`. */
export class ClaudeCodeProvider implements Provider {
  readonly id = 'claude-code' as const;
  constructor(private readonly options: AgentOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { host, model } = this.options;
    const label = AGENT_PRESETS['claude-code'].label;
    const command = await locateOrThrow(host, 'claude-code');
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
        ...(model ? ['--model', model] : [])
      ];
      // Without these variables Claude Code uses the user's own sign-in, never an API key the user did not choose.
      const result = await start(host, label, {
        command, args, cwd: workspace.path, unsetEnv: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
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
        throw agentFailure(label, `${typeof reply?.result === 'string' ? reply.result : ''}\n${result.stderr}\n${reply ? '' : result.stdout}`, result.timedOut);
      }
      if (reply.structured_output === undefined || reply.structured_output === null) {
        throw new ProviderError('invalid-output', `${label} answered without the expected structured result. Update it, or choose another model.`);
      }
      return { json: reply.structured_output, usage };
    } finally { await workspace.dispose(); }
  }
}

/** Codex `exec` with an output schema; the result is the last `agent_message` in the JSON event stream. */
export class CodexProvider implements Provider {
  readonly id = 'codex' as const;
  constructor(private readonly options: AgentOptions) {}

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const { host, model } = this.options;
    const label = AGENT_PRESETS.codex.label;
    const command = await locateOrThrow(host, 'codex');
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
        command, args, cwd: workspace.path, input: `${req.system}\n\n${promptText(req)}`, signal: req.signal, timeoutMs: TIMEOUT_MS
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
  | { state: 'signed-out'; version: string; outdated: boolean }
  | { state: 'ready'; version: string; outdated: boolean; method: string };

/** Detects one agent with its version and sign-in status commands, which send no request to the model. */
export async function detectAgent(agent: AgentId, host: AgentHost, signal: AbortSignal = new AbortController().signal): Promise<LocalAgentStatus> {
  const command = await host.locate(agent);
  if (!command) return { state: 'missing' };
  const workspace = await host.workspace();
  try {
    const run = (args: string[]) => host.run({ command, args, cwd: workspace.path, input: '', signal, timeoutMs: STATUS_TIMEOUT_MS });
    let versionResult: AgentRunResult;
    try { versionResult = await run(['--version']); } catch { return { state: 'missing' }; }
    const version = /(\d+\.\d+(?:\.\d+)?)/u.exec(versionResult.stdout)?.[1] ?? '';
    const outdated = !version || versionBelow(version, AGENT_PRESETS[agent].minVersion);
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
