import type { Plugin } from 'obsidian';
import type { ContextExclusions, exclusionReason } from '../engine/context';
import type { LocalHistory } from '../engine/local-history';
import type { ObsidianEngineHost } from '../engine/obsidian-host';
import type { EngineRuntime } from '../engine/runtime';
import type { ChangeSetRecord, EngineHost } from '../engine/types';
import type { Settings } from '../types';

type Hook<K extends keyof EngineHost> = NonNullable<EngineHost[K]>;
interface HookInputs {
  engine: Pick<EngineRuntime, 'verifyOnly'>;
  host: ObsidianEngineHost;
  history: Pick<LocalHistory, 'held'>;
  settings(): Settings;
  alive(): boolean;
  canUse(): boolean;
  bot(): {
    taskAccess(): boolean;
    allowsCompletion: Hook<'allowProjectCompletion'>;
    allowsPlan(day: string, consent: string): boolean;
    relays: { canScheduleLine: Hook<'allowRelaySchedule'> };
    facts: { written: Hook<'factWritten'>; undoGuard: Hook<'factUndo'>; allows: Hook<'allowFact'> };
    renames: { allows: Hook<'allowProjectRename'>; written: Hook<'projectRenameWritten'> };
    access(journal: boolean): string | undefined;
    memory: { logs: { capture: Hook<'journal'> } };
  } | null;
  engineExclusions(): ContextExclusions;
  exclusionReason: typeof exclusionReason;
  hasValidSupportFolder(settings: Settings): boolean;
  queue(): { owner?: symbol; tail: Promise<void> };
  owner: symbol;
  saveBot(): Promise<void>;
  saving(save: Promise<void>): void;
}

/**
 * Installed once this device's undo history is verified and before the engine loads its records.
 * Without these hooks the engine never presents, resumes or undoes a Bot record, as in the release build.
 */
export function installEngineHooks(input: HookInputs) {
  const { engine, host, history } = input;
  engine.verifyOnly = history.held.bind(history);
  host.allowProjectCompletion = (path, consent, fields) => input.alive() && input.canUse()
    && !!input.bot()?.allowsCompletion(path, consent, fields);
  host.allowRelaySchedule = original => !!input.bot()?.relays.canScheduleLine(original);
  host.allowBriefPlan = (consent, edit) => edit.kind === 'date' && edit.marker === '⏳'
    && !!edit.date && !!input.bot()?.allowsPlan(edit.date, consent);
  host.factWritten = (id, version) => input.bot()?.facts.written(id, version);
  host.factUndo = async (...args) => input.bot()?.facts.undoGuard(...args);
  host.allowFact = change => !!input.bot()?.facts.allows(change);
  host.allowProjectRename = change => !!input.bot()?.renames.allows(change);
  host.projectRenameWritten = (change, version) => input.bot()?.renames.written(change, version);
  host.memoryUndoGrant = () => input.bot()?.access(false);
  host.journal = () => input.bot()?.memory.logs.capture();
  host.allowMemory = (path, content, grant, journal) => {
    if (!input.alive() || !grant || input.bot()?.access(journal) !== grant || !input.hasValidSupportFolder(input.settings())) return false;
    const { supportFolder, ...rules } = input.engineExclusions();
    if (!supportFolder || !path.startsWith(supportFolder + '/')) return false;
    const name = path.slice(supportFolder.length + 1);
    if (!(journal ? /^Bot (?:log|日志)\/\d{4}-\d\d-\d\d\.md$/u : /^Bot (?:memory|记忆)\.md$/u).test(name)) return false;
    const { fields } = host.split(content ?? '');
    if (content && /^---[ \t]*\r?\n/u.test(content) && (!fields || !journal)) return false;
    return !input.exclusionReason(path, fields, rules);
  };
  // Keep failed task drafts out of every snapshot, even the next queued unload flush.
  host.saveTaskEdit = (stage, rollback) => {
    const queue = input.queue();
    const save = queue.tail.then(async () => {
      if (!input.alive() || queue.owner !== input.owner) throw new Error('Tangrow could not complete this action.');
      stage();
      try { await input.saveBot(); }
      catch (error) { rollback(); throw error; }
    });
    queue.tail = save.catch(() => undefined);
    input.saving(save);
    return save;
  };
  host.laterTag = () => input.settings().laterTag;
  host.allowTaskEdit = (path, content) => {
    if (!input.alive() || !input.bot()?.taskAccess()) return false;
    const { fields } = host.split(content);
    if (fields === null && /^---[ \t]*\r?\n/u.test(content)) return false;
    return !input.exclusionReason(path, fields, input.engineExclusions());
  };
}

/** Follows a saved task change. Do not wait on the split lock while holding the engine queue. */
export function taskChangeSaved(bot: {
  taskAccess(): boolean;
  splits: { restore(): Promise<unknown> };
  delegate: { syncSchedules(): Promise<unknown> };
  briefs: { first: { restore(): Promise<unknown> } };
  trial?: { taskSaved(id: string, proposalId: string | undefined, undone: boolean): Promise<void> };
} | null, record: ChangeSetRecord, proposalId?: string) {
  if (!bot?.taskAccess()) return;
  if (record.taskId === 'edit-task') {
    void bot.splits.restore().catch(() => {});
    void bot.delegate.syncSchedules().catch(() => {});
    void bot.briefs.first.restore().catch(() => {});
  }
  // A follow-up submits one edit. Persist its outcome now, before the shorter
  // undo history expires, even if the user never opens settings this week.
  if (!bot.trial || !record.id || record.changes.length !== 1) return;
  const item = record.items[record.changes[0]!.id];
  const undone = record.state === 'undone';
  if (item?.status === 'done' && (!undone || item.undo === 'done'))
    return bot.trial.taskSaved(record.id, proposalId, undone).catch(() => {});
}

/** Task changes left unfinished by the last session continue once their notes are ready. */
export function resumeTaskChanges(plugin: Pick<Plugin, 'app' | 'registerEvent'>, engine: Pick<EngineRuntime, 'changeSets' | 'wakeTasks'>) {
  if (!engine.changeSets().some(e => e.record.taskId === 'edit-task' && ['applying', 'undoing'].includes(e.record.state))) return;
  const wake = () => engine.wakeTasks?.();
  plugin.registerEvent(plugin.app.metadataCache.on('resolved', wake));
  plugin.registerEvent(plugin.app.metadataCache.on('changed', wake));
  plugin.registerEvent(plugin.app.workspace.on('layout-change', wake));
}
