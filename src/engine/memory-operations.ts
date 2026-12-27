import type { EngineRuntime } from './runtime';
import type { ObsidianEngineHost } from './obsidian-host';
import type { ChangeSetRecord, MemoryRequest } from './types';
import { exclusionReason, type ContextExclusions } from './context';
import { memoryFile, MEMORY_TASK } from '../memory-format';

export function memoryOperations(host: ObsidianEngineHost, engine: EngineRuntime, options: {
  exclusions(): ContextExclusions | undefined;
  enabled(request: MemoryRequest, undo: boolean): boolean;
  parts: NonNullable<ObsidianEngineHost['memoryParts']>;
  record(record: ChangeSetRecord, previous: ChangeSetRecord): Promise<void> | undefined;
  folder(path: string): Promise<void>;
}) {
  host.memoryAllowed = (request, undo) => {
    const rules = options.exclusions();
    if (!rules?.supportFolder || !options.enabled(request, undo)) return false;
    const allowed = (path: string) => memoryFile(path)?.folder === rules.supportFolder
      && !exclusionReason(path, null, { ...rules, supportFolder: undefined });
    return allowed(request.target) && (request.edit.type !== 'learn' || allowed(request.edit.proof.path));
  };
  host.botRecorded = options.record;
  host.memoryParts = options.parts;
  const receipts = () => engine.changeSets().flatMap(entry => {
    if (entry.record.taskId !== MEMORY_TASK || !engine.ownDevice(entry)) return [];
    return [{ record: entry.record, undoable: engine.undoable(entry), retryable: engine.retryable(entry) }];
  });
  return {
    submit: (request: MemoryRequest) => engine.submitMemory(request),
    receipts,
    folder: options.folder,
    undo: async (id: string) => receipts().some(r => r.record.id === id && r.undoable) && (await engine.undo(id)).undone.length === 1,
    retry: async (id: string) => receipts().some(r => r.record.id === id && r.retryable) && (await engine.retry(id)).done.length === 1
  };
}
