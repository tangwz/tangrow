import type { Notice, Plugin } from 'obsidian';
import type { pileHistory } from '../engine/pile-approval';
import type { prepareBackgroundProposal } from '../engine/background-organize';
import type { memoryWrites } from '../engine/memory-writes';
import type { ObsidianEngineHost } from '../engine/obsidian-host';
import type { ConnectionConfig, isAgentConfig } from '../engine/providers/factory';
import type { Provider } from '../engine/providers/types';
import type { EngineRuntime } from '../engine/runtime';
import type { taskSubmissions } from '../engine/task-dialog';
import type { taskReview } from '../engine/task-review';
import type { Settings, Snapshot } from '../types';
import { createBackground } from './background';
import { createMemory } from './memory';
import { createNotes } from './notes';
import { createChats, createRequests } from './requests';
import { createTasks } from './tasks';
import { createView } from './view';

type Memory = Parameters<typeof createMemory>[0];
type Background = Parameters<typeof createBackground>[0];
type Requests = Parameters<typeof createRequests>[0];
type Labels = Parameters<typeof createNotes>[0] extends { labels(): ReadonlyMap<string, infer Read> } ? Read : never;
type Notes<Read extends Labels> = Parameters<typeof createNotes<Read>>[0];
type Index = ReturnType<ReturnType<typeof createNotes>['notes']['index']>;
type Tasks<Read extends Labels, Rows> = Parameters<typeof createTasks<Read, Index, Rows>>[0];
type View = Parameters<typeof createView>[0];

type HostInputs<Read extends Labels, Rows> =
  & Pick<Memory, 'engineDevice' | 'engineExclusions' | 'exclusionReason' | 'projectNoteWithId' | 'projectIdUndo'>
  & Pick<Background, 'chatInFlight' | 'vaultFingerprint' | 'destinations' | 'avoidNames' | 'immersiveCapture' | 'noteImmersion'
    | 'focus' | 'lastEditorChange' | 'quietMs'>
  & Pick<Notes<Read>, 'inFolder' | 'externalLinksReady' | 'indexRevision' | 'projects' | 'labels' | 'currentTaskRead'>
  & Pick<Tasks<Read, Rows>, 'manualTaskRows' | 'taskItems' | 'indexTaskLabels' | 't' | 'openEngineReview'>
  & Pick<Requests, 'dayKey' | 'cards' | 'materials' | 'yesterdayJournal' | 'canUse' | 'connectionList' | 'isAgentId' | 'isProviderPresetId'>
  & Pick<View, 'observeStatusBar' | 'notify' | 'subscribe' | 'chat' | 'composition' | 'openSettings' | 'back' | 'revealQuote' | 'openNote'>
  & {
    plugin: Plugin;
    engine(): EngineRuntime;
    reader(): ObsidianEngineHost;
    settings(): Settings;
    alive(): boolean;
    bot(): ReturnType<Memory['bot']> & ReturnType<Tasks<Read, Rows>['bot']>;
    snapshot(): Pick<Snapshot, 'tasks' | 'captures'>;
    chats: Parameters<typeof createChats>[0];
    memoryEdited(listener: (path: string) => void): void;
    config(id: Parameters<Requests['describe']>[0]): ConnectionConfig;
    serviceLabel(config: ConnectionConfig): string;
    provider(config: ConnectionConfig): Provider;
    Notice: typeof Notice;
    prepareBackgroundProposal: typeof prepareBackgroundProposal;
    pileHistory: typeof pileHistory;
    memoryWrites: typeof memoryWrites;
    taskReview: typeof taskReview;
    taskSubmissions: typeof taskSubmissions;
    isAgentConfig: typeof isAgentConfig;
    fingerprint(route: string): string;
    accessRecord(databases: () => IDBFactory | undefined, vault: () => string): {
      keep(key: string, before: unknown, now: unknown, tighter: boolean): void;
      kept(replace?: readonly string[]): Promise<void>;
    };
    accessDamaged: boolean;
  };

/**
 * Connects the adapters to each other and to the plugin. Runs once, after access starts and before the controller
 * exists: everything the plugin can replace later, the controller included, is read again on every call.
 */
export function createHost<Read extends Labels, Rows>(input: HostInputs<Read, Rows>) {
  const { plugin, engine, reader, settings, alive, bot, engineExclusions, exclusionReason, labels, currentTaskRead, chatInFlight } = input;
  const shared = {
    vault: () => plugin.app.vault, cache: () => plugin.app.metadataCache, workspace: () => plugin.app.workspace,
    engine, reader, settings, alive, bot, engineExclusions, exclusionReason
  };
  const language = () => settings().language;
  const loadLocal = (key: string): unknown => plugin.app.loadLocalStorage(key);
  const saveLocal = (key: string, value: unknown) => plugin.app.saveLocalStorage(key, value);

  const memory = createMemory({
    ...shared, engineDevice: input.engineDevice, loadLocalStorage: loadLocal, saveLocalStorage: saveLocal,
    projectNoteWithId: input.projectNoteWithId, projectIdUndo: input.projectIdUndo,
    memoryWrites: scope => input.memoryWrites(engine(), reader(), scope)
  });
  input.memoryEdited(memory.memoryEdited);
  const background = createBackground({
    ...shared, prepare: () => input.prepareBackgroundProposal, history: () => input.pileHistory(engine()), chatInFlight,
    exclusions: engineExclusions, vaultFingerprint: input.vaultFingerprint,
    settings: () => ({ cardFolder: settings().cardFolder, inboxFolder: settings().inboxFolder, taskOverviewPath: settings().taskOverviewPath }),
    destinations: input.destinations, avoidNames: input.avoidNames, language,
    immersiveCapture: input.immersiveCapture, noteImmersion: input.noteImmersion,
    focus: input.focus, lastEditorChange: input.lastEditorChange, quietMs: input.quietMs
  });
  const { botIndexReady, inspectNote, notes } = createNotes<Read>({
    ...shared, externalLinksReady: input.externalLinksReady, indexRevision: input.indexRevision,
    questionRevision: path => bot()?.questions.revision(path), established: () => bot()?.established,
    tasks: () => input.snapshot().tasks, projects: input.projects, labels, currentTaskRead,
    canReadTask: (path): boolean => tasks.canReadTask(path), inFolder: input.inFolder
  });
  // Tasks look at the index through the finished host, which does not exist until the end of this function.
  let host: typeof notes | null = null;
  const tasks = createTasks<Read, Index, Rows>({
    ...shared, botHost: () => host, botIndexReady, manualTaskRows: input.manualTaskRows, taskItems: input.taskItems,
    labels, indexTaskLabels: input.indexTaskLabels, currentTaskRead,
    taskReview: (canRead, link) => input.taskReview(engine(), reader(), canRead, link),
    taskSubmissions: (open, t, brief) => input.taskSubmissions(engine(), input.Notice, open, t, brief),
    t: input.t, openEngineReview: input.openEngineReview
  });
  engine().taskScope = tasks.review;
  const result = {
    ownerTrial: true as const,
    pile: background.pile(),
    ...tasks.host(),
    automatic: background.automatic(botIndexReady),
    memory: memory.port(inspectNote, tasks.settle),
    chats: createChats(input.chats),
    ...createView({
      plugin, workspace: shared.workspace, observeStatusBar: input.observeStatusBar, tasks: tasks.cards(),
      legacyCounts: () => engine().legacyCounts(),
      dataFile: () => (plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`) + '/data.json',
      language, notify: input.notify, subscribe: input.subscribe, chat: input.chat, composition: input.composition,
      openSettings: input.openSettings, back: input.back, revealQuote: input.revealQuote, openNote: input.openNote
    }),
    loadLocal, saveLocal,
    accessRecord: input.accessRecord(() => globalThis.indexedDB, input.vaultFingerprint), accessHold: { held: input.accessDamaged },
    vaultId: input.vaultFingerprint,
    databases: () => globalThis.indexedDB,
    ...createRequests({
      dayKey: input.dayKey, captures: () => input.snapshot().captures, engine, cards: input.cards, materials: input.materials,
      yesterdayJournal: input.yesterdayJournal, alive, chatInFlight, canUse: input.canUse, aiEnabled: () => settings().aiEnabled,
      connectionList: input.connectionList, isAgentId: input.isAgentId, isProviderPresetId: input.isProviderPresetId,
      describe: id => {
        const config = input.config(id);
        const route = input.isAgentConfig(config) ? config.workBuddyRoute ?? id : config.baseUrl;
        const destination = !input.isAgentConfig(config) && id === 'custom' ? new URL(config.baseUrl).origin : '';
        return { label: [input.serviceLabel(config), destination].filter(Boolean).join(' · '),
          model: config.model, recipient: input.fingerprint(route) };
      },
      provider: id => {
        const provider = input.provider(input.config(id));
        return {
          get id() { return provider.id; },
          generate: (request, onUsage) => provider.generate({ ...request, onUsage })
        };
      }
    }),
    ...notes
  };
  host = result;
  return result;
}
