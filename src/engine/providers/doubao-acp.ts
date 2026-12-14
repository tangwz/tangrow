import manifest from '../../../manifest.json';
import type { AgentCancellation } from './agents';
import { ProviderError } from './types';

type Request = 'initialize' | 'session/new' | 'session/set_config_option' | 'session/prompt';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): ProviderError {
  return new ProviderError('invalid-output', 'Doubao CLI returned an incomplete or unexpected response. Try again.');
}

function refused(): ProviderError {
  return new ProviderError('invalid-output', 'Doubao requested a tool or an unverified permission mode. The task was stopped.');
}

function decline(frame: Record<string, unknown>, sessionId: string): string | undefined {
  if (frame.method !== 'session/request_permission' || !record(frame.params) || frame.params.sessionId !== sessionId ||
      (typeof frame.id !== 'string' && typeof frame.id !== 'number')) return;
  return JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n';
}

interface SessionConfig {
  mode: boolean;
  permissions: boolean;
  model?: unknown;
}

/** ACP mode options take precedence. Doubao 2.40.2 also reports a separate approval policy. */
function readConfig(options: unknown = []): SessionConfig {
  if (!Array.isArray(options)) throw refused();
  const config: SessionConfig = { mode: false, permissions: false };
  const ids = new Set<string>();
  for (const item of options) {
    if (!record(item) || typeof item.id !== 'string' || ids.has(item.id)) throw invalid();
    ids.add(item.id);
    if (item.id === 'model') config.model = item.currentValue;
    if (item.id === '_permissions') {
      if (item.currentValue !== 'ask_always') throw refused();
      config.permissions = true;
    }
    if (item.category === 'mode') {
      if (item.currentValue !== 'default' && item.currentValue !== 'ask_always') throw refused();
      config.mode = true;
    }
  }
  return config;
}

/**
 * One ACP v1 turn on private stdio. Do not advertise filesystem or terminal capabilities, grant permissions,
 * attach servers or resume conversations. The native CLI still controls its own tools and session history.
 */
export class DoubaoTurn {
  private pending?: Request;
  private id = 0;
  private sessionId = '';
  private answer = '';
  private complete = false;
  private permissionReply?: string;
  private config?: SessionConfig;

  constructor(
    private readonly cwd: string,
    private readonly model: string,
    private readonly prompt: string,
    private readonly progress: ((chars: number) => void) | undefined,
    private readonly failure: (message: string) => ProviderError
  ) {}

  private request(method: Request, params: object): string {
    this.pending = method;
    return JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }) + '\n';
  }

  initialize(): string {
    return this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: manifest.name, version: manifest.version }
    });
  }

  /** A cancellation is a notification. Never send it for an unsubmitted prompt or another session. */
  cancel(): AgentCancellation | undefined {
    if (this.pending !== 'session/prompt') return;
    this.pending = undefined;
    const notification = { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } };
    return {
      input: (this.permissionReply ?? '') + JSON.stringify(notification) + '\n',
      onLine: (line) => {
        let frame: unknown;
        try { frame = JSON.parse(line); } catch { return; }
        if (!record(frame) || frame.jsonrpc !== '2.0') return;
        if ('method' in frame) return decline(frame, this.sessionId);
        // The acknowledgement is a terminal response to the original prompt, not to the notification.
        if (frame.id === this.id && !('error' in frame) && record(frame.result) && frame.result.stopReason === 'cancelled') return null;
      }
    };
  }

  /** Never send the prompt before the actual session acknowledges its mode and any selected model. */
  private sendPrompt(): string {
    return this.request('session/prompt', {
      sessionId: this.sessionId, prompt: [{ type: 'text', text: this.prompt }]
    });
  }

  /** Model selection and option updates replace the entire config. Never carry approvals across a missing field. */
  private verifyConfig(options: unknown, modes?: unknown): void {
    const next = readConfig(options);
    const prior = this.config;
    if (!prior) {
      if (!next.mode && (!record(modes) || modes.currentModeId !== 'default')) throw refused();
    } else {
      if ((!next.mode && !next.permissions) || (prior.mode && !next.mode) || (prior.permissions && !next.permissions)) throw refused();
      if (this.model && next.model !== this.model) throw this.failure('invalid model');
    }
    this.config = next;
  }

  receive(line: string): string | null | undefined {
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { throw invalid(); }
    if (!this.pending || !record(frame) || frame.jsonrpc !== '2.0') throw invalid();
    if ('method' in frame) {
      // Refuse all incoming requests. A pending permission request must also receive a cancellation outcome.
      if ('id' in frame || frame.method !== 'session/update') {
        this.permissionReply = decline(frame, this.sessionId);
        throw refused();
      }
      this.update(frame.params);
      return;
    }
    if (frame.id !== this.id) throw invalid();
    if ('error' in frame) {
      if (!record(frame.error) || 'result' in frame) throw invalid();
      const failed = this.pending;
      this.pending = undefined;
      const { code, message } = frame.error;
      if (code === -32000) throw this.failure('login required');
      if (failed === 'session/set_config_option') throw this.failure('unsupported model');
      throw this.failure(typeof message === 'string' ? message : '');
    }
    const result = frame.result;
    if (!record(result)) throw invalid();
    switch (this.pending) {
      case 'initialize':
        if (result.protocolVersion !== 1) throw invalid();
        return this.request('session/new', { cwd: this.cwd, mcpServers: [] });
      case 'session/new':
        if (typeof result.sessionId !== 'string' || !result.sessionId.trim()) throw invalid();
        // Doubao's ACP "default" is always ask. Never inherit auto-approval or a previous session.
        this.verifyConfig(result.configOptions, result.modes);
        this.sessionId = result.sessionId;
        if (!this.model) return this.sendPrompt();
        return this.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: this.model });
      case 'session/set_config_option':
        this.verifyConfig(result.configOptions);
        return this.sendPrompt();
      case 'session/prompt':
        this.pending = undefined;
        if (result.stopReason !== 'end_turn') throw invalid();
        this.complete = true;
        return null;
    }
  }

  private update(params: unknown): void {
    if (!record(params) || !record(params.update)) throw invalid();
    const update = params.update;
    // Some versions announce session metadata just before replying to session/new.
    if (this.pending === 'session/new' && update.sessionUpdate === 'available_commands_update') return;
    if (!this.sessionId || params.sessionId !== this.sessionId) throw invalid();
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const content = update.content;
        if (this.pending !== 'session/prompt' || !record(content) || content.type !== 'text' || typeof content.text !== 'string') throw invalid();
        this.answer += content.text;
        this.progress?.(this.answer.length);
        return;
      }
      case 'current_mode_update':
        if (update.currentModeId !== 'default') throw refused();
        return;
      case 'config_option_update':
        this.verifyConfig(update.configOptions);
        return;
      case 'plan':
      case 'user_message_chunk':
      case 'agent_thought_chunk':
      case 'available_commands_update':
      case 'session_info_update':
      case 'usage_update':
        return;
      default:
        // Includes tool_call and tool_call_update, even when they arrive without a permission request.
        throw refused();
    }
  }

  reply(remainder: string): string {
    if (remainder.trim() || !this.complete || !this.answer.trim()) throw invalid();
    return this.answer;
  }
}
