import { EngineRuntime, type EngineRuntimeDeps } from '../../src/engine/runtime';
import type { ChangeSetRecord, TaskRequest } from '../../src/engine/types';
import type { EngineRuns } from '../../src/engine/runs';

export function taskHost(contents: Record<string, string>) {
  const files = new Map(Object.entries(contents));
  const writes: string[] = [];
  let sequence = 0;
  let saved: EngineRuns | undefined;
  let engine: EngineRuntime;
  const state = {
    now: Date.UTC(2026, 11, 27), allowed: true, indexing: false, busy: false, offline: false,
    interrupt: (_record: ChangeSetRecord) => false
  };
  const host = {
    taskEnabled: () => true,
    taskIndexPending: (change) => files.has(change.target) && state.indexing,
    taskAllowed: (change) => files.has(change.target) && state.allowed && !state.indexing,
    taskBusy: () => state.busy,
    exists: path => files.has(path),
    read: async path => files.get(path) ?? null,
    split: body => ({ fields: null, body }),
    resolveLink: () => null,
    replaceTask: async (change, expected, next) => {
      if (state.offline) throw Error('offline');
      if (files.get(change.target) !== expected) return false;
      writes.push(change.target);
      files.set(change.target, next);
      return true;
    },
    saveRecord: async record => {
      if (state.interrupt(record)) throw Error('interrupted');
      await engine.saveRecord(record);
    }
  } satisfies Partial<EngineRuntimeDeps['host']>;
  function restart() {
    engine = new EngineRuntime({
      host: host as unknown as EngineRuntimeDeps['host'], persist: async () => { saved = engine.toJSON(); },
      canUse: () => true, device: () => 'local', now: () => state.now, id: () => 'id' + ++sequence,
      locale: () => 'en', notify() {}
    });
    engine.load(saved);
    return engine;
  }
  restart();
  async function apply(rows: TaskRequest[]) {
    const { proposal } = await engine.submit(rows);
    return engine.apply(proposal.id, new Set(proposal.changes.map(change => change.id)), proposal);
  }
  return { state, files, writes, host, restart, apply, get engine() { return engine; } };
}
