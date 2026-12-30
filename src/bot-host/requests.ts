import type { ChatSessions } from '../chat-sessions';
import type { AgentId, isAgentId } from '../engine/providers/agent-ids';
import type { ProviderPresetId, isProviderPresetId } from '../engine/providers/presets';
import type { GenerateRequest, GenerateResult, Provider } from '../engine/providers/types';
import type { EngineRuntime } from '../engine/runtime';
import type { CaptureSummary, ConnectionEntry } from '../types';

interface RequestInputs {
  dayKey(): string;
  captures(): readonly Pick<CaptureSummary, 'path' | 'processing' | 'processed'>[];
  engine(): Pick<EngineRuntime, 'pendingCount' | 'generating' | 'chat'>;
  cards(): readonly string[];
  materials(): number | undefined;
  yesterdayJournal(day: string): string;
  alive(): boolean;
  chatInFlight(): boolean;
  canUse(): boolean;
  aiEnabled(): boolean;
  connectionList(): readonly Pick<ConnectionEntry, 'id' | 'state' | 'isDefault'>[];
  isAgentId: typeof isAgentId;
  isProviderPresetId: typeof isProviderPresetId;
  describe(id: AgentId | ProviderPresetId): { label: string; model: string; recipient: string };
  provider(id: AgentId | ProviderPresetId): {
    readonly id: Provider['id'];
    generate(input: GenerateRequest, onUsage: NonNullable<GenerateRequest['onUsage']>): Promise<GenerateResult>;
  };
}

/** A short pause while another foreground AI request runs; stopping the waiting one ends it at once. */
function waitForTurn(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = (): void => { globalThis.clearTimeout(timer); reject(signal.reason as Error); };
    const timer = globalThis.setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 200);
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function createChats(sessions: () => Pick<ChatSessions, 'get' | 'nameFirstQuestion' | 'touch' | 'changed'>) {
  return {
    has: (id: string) => !!sessions().get(id),
    dispatched: (id: string, question: string) => {
      const session = sessions().get(id);
      if (!session) return;
      if (!session.persisted) session.pendingParent = true;
      if (!session.stored) sessions().nameFirstQuestion(session, question);
      session.stored = true;
      sessions().touch(session);
      sessions().changed(session);
      return { needsRetry: !session.persisted };
    },
    answered: (id: string) => {
      const session = sessions().get(id);
      if (!session?.stored) return;
      sessions().touch(session);
      sessions().changed(session);
    }
  };
}

export function createRequests(host: RequestInputs) {
  return {
    today: () => host.dayKey(),
    briefCounts: (allowed: ReadonlyMap<string, number>) => ({
      captures: host.captures().filter(c => allowed.has(c.path) && !c.processing && !c.processed).length,
      proposals: host.engine().pendingCount(),
      cards: host.cards().filter(path => allowed.has(path)).length,
      materials: host.materials()
    }),
    yesterdayJournal: host.yesterdayJournal,
    connections: () => !host.canUse() || !host.aiEnabled() ? [] : host.connectionList().flatMap(({ id, state, isDefault }) => {
      if (state !== 'ready' || !(host.isAgentId(id) || host.isProviderPresetId(id))) return [];
      try {
        return [{ id, ...host.describe(id), isDefault: !!isDefault }];
      } catch { return []; }
    }),
    request: async (connection: { id: string }, request: GenerateRequest, dispatch: () => Promise<void>,
      background = false): Promise<GenerateResult> => {
      const { id } = connection;
      // A lookup takes several requests. An answer or organizing run that starts between them delays the next
      // one instead of failing the lookup; background work still gives way.
      while (!background && host.alive() && (host.chatInFlight() || host.engine().generating)) await waitForTurn(request.signal);
      if (!host.alive() || !host.canUse() || !host.aiEnabled() || id === 'doubao-cli'
        || !(host.isAgentId(id) || host.isProviderPresetId(id))) throw new Error('Connection unavailable');
      if (host.chatInFlight() || host.engine().generating) throw new Error('AI busy');
      const provider = host.provider(id);
      const reply = await host.engine().chat({ ...request, messages: [...request.messages] }, {
        id: provider.id,
        generate: async input => {
          await dispatch();
          request.signal.throwIfAborted();
          return provider.generate(input, usage => { input.onUsage?.(usage); request.onUsage?.(usage); });
        }
      }, request.signal, { provider: id, tier: 'strong' }, 'bot', background);
      return { json: reply.json, usage: reply.usage ?? { input: 0, output: 0, inputReported: false, outputReported: false } };
    }
  };
}
