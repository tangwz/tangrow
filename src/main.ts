import { ItemView, addIcon, removeIcon, setIcon, FileView, MarkdownView, Menu, Modal, Notice, Plugin, Setting, TFile, TFolder, getAllTags, moment, parseYaml, getFrontMatterInfo, resolveSubpath, stringifyYaml, stripHeadingForLink, setTooltip, type Command, type EventRef, type WorkspaceLeaf } from 'obsidian';
import { baseDefinitions, setupReadme, managedFileTranslations, matchingGeneratedVersion, upgradedBaseContent } from './bases';
import { Platform, normalizePath, requestUrl } from 'obsidian';
import { Access, LICENSE_KEYS, LICENSE_ENDPOINT } from './access';
import { AiPanel } from './ai-panel';
import { DraftComposition, tracksComposition } from './draft-composition';
import { prepareBackgroundProposal } from './engine/background-organize';
import { openOwnerHistory, protectUnreadableEntries, readableRuns, UnreadableHistory, type LocalHistory } from './engine/local-history';
import { pileHistory } from './engine/pile-approval';
import { createBot, manualTaskRows, removalPending } from './bot/entry';
import { DEV_TASKS, OWNER_BUILD } from './build-flags';
import { accessCoordination } from './access-coordination';
import { TangrowSettings } from './settings/tab';
import { OnboardingModal } from './onboarding';
import { validateVaultStructure, VAULT_STRUCTURE_KEYS, type VaultStructurePatch, type VaultStructureValues } from './settings/vault-structure-data';
import { ONBOARDING_FOLDER_KEYS, planOnboardingVault, suggestOnboardingVault } from './settings/onboarding-vault';
import { vaultPathKind } from './settings/vault-structure';
import { randomBytes } from './license/format';
import { focusMinutes, pauseSession, remainingMs, resumeSession, startSession } from './focus';
import { dayKey, inFolder, MODEL_WINDOW_RANGE, previousDayKey, readLaterTag, readModelWindows, readSession, readSettings, recentDays, safeFolder, safeTitle, streak } from './model';
import { closeNativeSettings, openActivationSettings, openGlobalSearch, openNativeSettings, revealInFileList, runNativeCommand } from './compat';
import { TangrowSidebar, VIEW_TYPE, observeStatusBar } from './sidebar';
import { TangrowReport, REPORT_VIEW_TYPE } from './report';
import { TangrowTasks, TASKS_VIEW_TYPE } from './task-view';
import { buildTaskViewData, readTagPreferences, readTaskViewState, readTasksSince, stampedDailyDate } from './task-view-data';
import { editTaskLine, type TaskEdit, type TaskEditResult, type TaskLineRef } from './task-edit';
import { buildTagTree, type TagNode } from './tag-index';
import { TangrowCapture, CAPTURE_VIEW_TYPE, openCaptureWindow as revealCaptureWindow } from './capture-window';
import { CapturePanel } from './capture-panel';
import { FLOMO_AUTO_SYNC_MS, FLOMO_SECRET_ID, FlomoClient, FlomoError, flomoFingerprint, addDays as addFlomoDays, emptyFlomoState, flomoFileExtension, flomoFileName, isFlomoDay, readFlomoState, runFlomoSync, splitFrontmatter, type FlomoFile, type FlomoMemo, type FlomoReport, type FlomoState, type FlomoSyncHost, type FlomoVaultNote, type HttpPost } from './flomo';
import { ChatSessions, resolveExcerpt } from './chat-sessions';
import { indexedDbChatStore } from './chat-store';
import { CAPTURE_URI_ACTION, CaptureRateLimiter, parseCaptureUri, readCaptureUriIds, recordCaptureUriId, seenCaptureUriId, type CaptureUriId } from './capture-uri';
import { captureCreated, parseNoteTimestamp, sortCaptures } from './capture-data';
import { captureCanBeMarkedProcessed, captureFilingEntries, captureIsProcessed, captureProjectFiles, captureProjectNoteFolder, filedNoteNamesToAvoid, processCapturedNote } from './capture-processing';
import { AI_SECRET_ID, agentGuide, buildSuggestionPrompt, parseSuggestionValue, readAiModel, type CaptureSuggestion, type QuickKind } from './ai';
import { CLAUDIAN_OPEN_COMMAND, CLAUDIAN_TURN_ENDED, WORKFLOWS, claudianApi, skillFiles, workflowPrompt, type AgentStatus, type ClaudianAPI, type WorkflowId, type WorkflowRun } from './claudian';
import { agentModelLimits, isAgentId, type AgentId, type WorkBuddyRoute } from './engine/providers/agent-ids';
import { chatOutputTokens, effortToSend, inputLimit, type ModelChoice, type ModelLimits } from './engine/providers/models';
import type { AgentHost, LocalAgentStatus } from './engine/providers/agents';
import { createProvider, isAgentConfig, missingKeyMessage, type ConnectionConfig } from './engine/providers/factory';
import { localAgentKit } from './engine/providers/local-agents';
import { renderAgentDetail } from './settings/local-agents';
import { workBuddyRoute } from './settings/workbuddy';
import { obsidianTransport } from './engine/providers/obsidian-transport';
import { validateEndpoint } from './engine/providers/openai-compatible';
import { isProviderPresetId, PROVIDER_PRESET_IDS, PROVIDER_PRESETS, providerSecretId, readProviderModel, type ModelTier, type ProviderPresetId } from './engine/providers/presets';
import type { Provider } from './engine/providers/types';
import { ObsidianEngineHost, splitNote } from './engine/obsidian-host';
import { projectIdUndo, projectNoteWithId } from './engine/project-note';
import { EngineRuntime } from './engine/runtime';
import { taskReview } from './engine/task-review';
import { duplicateTaskRevisions } from './engine/task-patch';
import { revisionOfParts } from './engine/revision';
import { PROPOSAL_TTL_MS, proposalOpen, type StoredRuns } from './engine/runs';
import { memoryWrites } from './engine/memory-writes';
import { CHANGE_KIND_LABELS, ENGINE_REVIEW_VIEW_TYPE, TASK_LABELS, TangrowEngineReview } from './engine/review-view';
import { REPORT_SECTION_LABELS } from './engine/run-report';
import { changeSetSummary, editedLines, runResult } from './chat-runs';
import { commandAction } from './ai-commands';
import { createEchoTask, selectEchoContext } from './engine/tasks/dev-echo';
import { prepareDistill, prepareFiling, type PreparedRun } from './engine/organize';
import { dailyReviewContext, periodicReviewContext, projectContext, taskReviewContext, TASK_REVIEW_NOTES, type DailyReviewInput, type ParaDestination, type ReviewPeriod, type ReviewTask } from './engine/context-rules';
import { createPeriodicReviewTask, PERIODIC_REVIEW_BUDGETS, PERIODIC_REVIEW_VERSION } from './engine/tasks/periodic-review';
import { createTaskReviewTask, TASK_REVIEW_BUDGET, TASK_REVIEW_VERSION } from './engine/tasks/task-review';
import { createProjectBriefTask, PROJECT_BRIEF_VERSION, PROJECT_TASK_BUDGET } from './engine/tasks/project-brief';
import { createProjectPlanTask, PROJECT_PLAN_VERSION } from './engine/tasks/project-plan';
import { READ_ONLY_TASKS } from './engine/actions';
import { createDailyReviewTask, DAILY_REVIEW_BUDGET, DAILY_REVIEW_VERSION } from './engine/tasks/daily-review';
import { connectCardContext, createConnectCardTask, CONNECT_CARD_BUDGET } from './engine/tasks/connect-card';
import { AGENT_CONTRACT_PATH, agentContractPaths, buildAgentContract } from './engine/agent-contract';
import { ExternalInbox, isExternalProposalPath } from './engine/external-inbox';
import { prepareExternalProposal } from './engine/external-proposal';
import { AgentContractFile } from './engine/obsidian-agent-contract';
import { ObsidianExternalProposalFiles } from './engine/obsidian-external-proposals';
import { ContextLoader, type ContextExclusions, type ContextSelection } from './engine/context';
import { MAX_CREATED_PER_APPLY } from './engine/apply';
import { confirmContext } from './engine/launch';
import type { TaskSpec } from './engine/registry';
import { ContextError, estimateTokens, exclusionReason, selectContext, type ContextPreview } from './engine/context';
import { buildChatPrompt, CHAT_TOO_LONG, chatContextRule, estimateChatTokens, locateQuoteIn, scopeKey, sentSources, validateChatAnswer, type ChatSource, type ChatTurnOutcome, type ChatTurnRequest } from './engine/chat';
import { ObsidianKnowledgeIndex } from './engine/obsidian-knowledge';
import { SendPreviewModal, type PreviewAnswer } from './engine/send-preview';
import { checkWikiFolder, WikiWorkbench } from './engine/wiki-workbench';
import { QuickAddModal } from './quick-add';
import { appendTaskLine, completeTaskLine, indexedTaskLabel, taskLine } from './task-tools';
import { parseTaskDisplay } from './task-display';
import { findSubmittedNote, readDraftSubmissions, readRecoveryDrafts, type DraftSubmission, type DraftSubmissions, type RecoveryLabel, type StoredRecoveryDraft, type SubmissionKind } from './draft-submissions';
import { JOURNAL_PERIODS, JOURNAL_LABELS, defaultJournal, journalFormat, journalInterval, journalPath, journalTemplate, previewJournalPath, type JournalPeriod, type PeriodicSettingsPatch } from './periodic-notes';
import { ImmersiveCapture, NoteImmersion } from './immersive';
import { normalizeRecentOpened, recordRecentOpened, renameRecentOpened, removeRecentOpened } from './recent-opened';
import { stampHeadingDate } from './note-tools';
import { hasValidSupportFolder, portableCollisionKey, SupportFolderConflictError, validateFolderSettings, type FolderSettingKey } from './folders';
import { moveSupportFolder } from './support-migration';
import { addEditingActivity, createActivityState, normalizeActivityState, summarizeActivity, type EditingActivityState } from './activity';
import { isActivityNote } from './activity-data';
import { ReportSource } from './report-source';
import { captureWritingNavigation } from './writing-navigation';
import { aggregateReport } from './report-data';
import { isStandaloneAreaMember, resolveParaPropertyPath, workbenchPathIncluded } from './para-membership';
import { buildWorkbenchPara, hasProjectMetadataValue, projectMetadataOwner, readProjectType, type ProjectNoteProperty, type WorkbenchArea,
  type WorkbenchLinkCandidate, type WorkbenchParaData, type WorkbenchProject, type WorkbenchProjectRecord, type WorkbenchProjectTaskSource,
  type WorkbenchProjectType } from './project-workbench-data';
import { canonicalEntityNames, canonicalEntityNotes, reportStatusSource } from './report-metrics';
import { writeReportStatus } from './report-editing';
import { buildCardReport, buildWorkbenchCards, materialReason, type CardFilter } from './card-report-data';
import { readCardReviewQueue, type CardReviewQueue } from './card-review';
import { readKnowledgeRecord, resolvePropertyLink } from './knowledge-index';
import { newNotePropertyWikiLink, propertyWikiLink, rebaseMarkdownLinks } from './markdown-links';
import type { ReportDestination, ReportPreferences, ReportRange, ReportRecord, ReportResource, ReportSnapshot, ReportStatusChange } from './report-contract';
import { addTranslations, translate, describeError, type TranslationValues } from './i18n';
import { DEFAULT_WIKI_SUBFOLDER, wikiFolderPath } from './wiki-path';
import type { NotMaterial } from './chat-organize';
import { editTaskDialog, taskSubmissions } from './engine/task-dialog';
import * as taskDates from './task-lists';
import { DEFAULT_SETTINGS, type CaptureRequest, type CardSource, type ComposerState, type Habit, type Locale, type ActionId, type BaseId, type ConnectionEntry, type ConnectionState, type FocusSession, type NoteKind, type NoteSummary, type Settings, type SidebarHost, type Snapshot, type TagPreferences, type TaskSummary, type TaskViewData, type TaskViewState, type WritingDraft, type WritingSaveOrigin } from './types';

/** Filing is a short classification; drafting cards needs the stronger model (docs/AI-ENGINE.md section 10). */
export type OrganizeStep = { step: 'context'; notes: number; tokens: number; items?: number } | { step: 'generating'; service: string } | { step: 'waiting' };
export type OrganizeTaskId = 'para-file' | 'distill-cards' | 'daily-review' | 'connect-card' | 'wiki-compile'
  | 'weekly-review' | 'monthly-review' | 'task-review' | 'project-brief' | 'project-plan';
/** The open note for a one-click task: its kind, and the selected passage with its section when there is one. */
export interface NoteFocus extends OrganizeFocus {
  path: string; name: string; kind: string;
  /** The project the note belongs to (its project note), for the project tasks (docs/AI-ENGINE.md 8.9, 8.10). */
  project?: { path: string; name: string };
}
/** Narrows a distilling run to one section, or to a passage the user selected (with its section). */
export interface OrganizeFocus {
  section?: string;
  focus?: string;
  /** A conversation answer: a hint of what to focus on, sent as its own block, never as material (docs/AI-WORKSPACE.md 4.5). */
  hint?: string;
  /** Notes the hint may carry text of (all the conversation sent); one now excluded stops the run before it sends. */
  hintPaths?: () => readonly string[];
  /** Wiki only: compile just these materials, chosen from an answer's evidence; the rest of the queue waits. */
  scope?: readonly string[];
}
export type OrganizeOutcome = ({ state: 'proposal'; proposalId: string } | { state: 'empty' | 'cancelled'; proposalId: null }) & { deferred?: number };

/** How long after the last keystroke in a note the user still counts as typing. */
const EDITING_QUIET_MS = 5_000;
/** Local agents ship in every build; like API keys, they run only through access-checked features (docs/AI-ENGINE.md 16.6). */
const LOCAL_AGENT_KIT = { ...localAgentKit, renderAgentDetail, workBuddyRoute };
addTranslations(LOCAL_AGENT_KIT.translations);
// A paused Bot never registers its tab or its translations.
ownerBot: if (OWNER_BUILD) addTranslations(require('./locales/bot.zh-CN.json'));
const UNREADABLE_HISTORY = 'Tangrow could not read your organizing history. Organizing is paused. Your records are preserved. Chat still works without usage tracking. Update Tangrow or restore a backup, then reload Tangrow.';

const TASK_TIERS: Record<OrganizeTaskId, ModelTier> = {
  'para-file': 'fast', 'distill-cards': 'strong', 'daily-review': 'strong', 'connect-card': 'strong', 'wiki-compile': 'strong',
  // Reviewing open tasks reads many short lines and sorts them, like filing; the others write or summarize.
  'weekly-review': 'strong', 'monthly-review': 'strong', 'task-review': 'fast', 'project-brief': 'strong', 'project-plan': 'strong'
};
/** Vault-local marker of the day the review was last prepared on startup. */
const PREPARED_REVIEW_KEY = 'tangrow-daily-review-prepared';
/**
 * Inbox items sent in one filing run; the rest wait for the next. Each item creates at most one note, so the batch
 * matches the executor's creation limit and a fully checked proposal can always be applied at once.
 */
const INBOX_BATCH = MAX_CREATED_PER_APPLY;
const dateTime = moment as unknown as (input?: number | string | Date) => { format(pattern: string): string };

interface SavedData { version: number; settings: Settings; onboardingCompleted: boolean; focus: FocusSession | null; scratch: string; composer: ComposerState; submissions: DraftSubmissions; recoveryDrafts: StoredRecoveryDraft[]; captureUriIds: CaptureUriId[]; recentOpened: string[]; activity: EditingActivityState; cardReviews: CardReviewQueue[]; tasksSince?: string; tagPreferences?: TagPreferences; taskViewState?: TaskViewState; engine: StoredRuns; flomo?: FlomoState }
interface PersistenceCoordinator { owner?: symbol; tail: Promise<void> }
type WorkbenchCards = Awaited<ReturnType<SidebarHost['loadWorkbenchCards']>>;
const PERSISTENCE_COORDINATOR = Symbol.for('tangrow.persistence-coordinator');

interface TaskLabelRead { file: TFile; path: string; mtime: number; size: number; revision?: string }

class PromptModal extends Modal {
  private opened = false;

  constructor(app: Plugin['app'], private title: string, private placeholder: string, private submit: (value: string) => Promise<void>, private language: Locale, private readonly onDismiss?: () => void) { super(app); }
  onOpen(): void {
    this.opened = true;
    this.setTitle(translate(this.language, this.title));
    let value = '';
    let saving = false;
    new Setting(this.contentEl).addText((input) => {
      input.setPlaceholder(translate(this.language, this.placeholder)).onChange((text) => { value = text; });
      input.inputEl.style.width = '100%';
      input.inputEl.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        void save();
      });
      input.inputEl.ownerDocument.defaultView?.setTimeout(() => { if (this.opened) input.inputEl.focus(); }, 0);
    });
    const save = async (): Promise<void> => {
      if (saving || !this.opened) return;
      saving = true;
      try {
        await this.submit(value);
        if (this.opened) this.close();
      } catch (error) {
        if (this.opened) new Notice(describeError(this.language, error));
      } finally { saving = false; }
    };
    new Setting(this.contentEl).addButton((button) => button.setButtonText(translate(this.language, 'Save')).setCta().onClick(save));
  }
  onClose(): void { this.opened = false; this.contentEl.empty(); this.onDismiss?.(); }
}

function uid(): string { return crypto.randomUUID(); }
/** A short pause while another foreground AI request runs; stopping the waiting one ends it at once. */
function waitForTurn(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = (): void => { globalThis.clearTimeout(timer); reject(signal.reason as Error); };
    const timer = globalThis.setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 200);
    signal.addEventListener('abort', stop, { once: true });
  });
}
/** Whether a frontmatter block marks a processed capture; a block that cannot be read counts as processed. */
function processedOrUnreadable(head: string): boolean {
  if (!head) return false;
  try {
    const fields: unknown = parseYaml(head.replace(/^---\r?\n/u, '').replace(/\r?\n?---(?:\r?\n)?$/u, ''));
    return fields !== null && typeof fields === 'object' && captureIsProcessed(fields as Record<string, unknown>);
  } catch { return true; }
}
function newNoteContent(title: string, body: string, fields: Record<string, unknown>): string {
  return `---\n${stringifyYaml(fields)}---\n\n# ${title}\n\n${body.trim()}\n`;
}
type LocalSettingsPatch = Partial<Pick<Settings, 'autoOpen' | 'focusMinutes' | 'taskOverviewPath' | 'wideByDefault' | 'externalCapture'>>;
type SecretAccess = { getSecret(id: string): string | null; setSecret(id: string, value: string): void };

export default class TangrowPlugin extends Plugin implements SidebarHost {
  access!: Access;
  settings: Settings = readSettings(DEFAULT_SETTINGS);
  private focus: FocusSession | null = null;
  private scratch = '';
  private scratchRevision = 0;
  private scratchSubmissions = new Map<number, Promise<void>>();
  private scratchEditingView: string | undefined;
  private composer: ComposerState = { capture: '', scratchTitle: '' };
  private composerListeners = new Set<() => void>();
  private captureRevision = 0;
  private captureSubmissions = new Map<number, Promise<void>>();
  private submissions: DraftSubmissions = { capture: null, writing: null };
  private recoveryDrafts = new Map<string, StoredRecoveryDraft>();
  private recoveryListeners = new Set<() => void>();
  private sourceDraftSaves = new Set<string>();
  private inlineTaskSettlements = new Set<Promise<void>>();
  private recoverySaves = new Map<StoredRecoveryDraft, Promise<void>>();
  /** External capture request IDs from the last 7 days; never their text. */
  private captureUriIds: CaptureUriId[] = [];
  private flomo: FlomoState = emptyFlomoState();
  private flomoRun: Promise<FlomoReport | null> | null = null;
  private readonly captureUriRate = new CaptureRateLimiter();
  private recentOpened: string[] = [];
  private listeners = new Set<() => void>();
  private writes: Promise<void> = Promise.resolve();
  private persistenceOwner = Symbol('tangrow-instance');
  private persistenceClaimed = false;
  private operations: Promise<unknown> = Promise.resolve();
  private scratchTimer: number | undefined;
  private refreshTimer: number | undefined;
  private cachedSnapshot: Snapshot | null = null;
  private widePages = new Set<string>();
  private finishing = false;
  private cachedDay = dayKey();
  private taskLabels = new Map<string, TaskLabelRead & { lines: Map<number, string>; duplicates?: Map<number, string> }>();
  private taskReads = new Map<string, TaskLabelRead>();
  private queuedTaskFiles: TaskLabelRead[] = [];
  private taskReadWorkers = 0;
  private taskLabelRefresh?: ReturnType<typeof setTimeout>;
  private bot: ReturnType<typeof createBot> | null = null;
  private alive = true;
  private dataLoaded = false;
  private onboardingCompleted = false;
  /** A conversation turn is waiting for its reply; with organizing runs, at most one foreground request runs. */
  private chatInFlight = false;
  /**
   * AI panel conversations (docs/AI-WORKSPACE.md 3.2, 4.4), shared by the panels of every window. Kept in this
   * device's IndexedDB per vault, never in data.json.
   */
  readonly chatSessions: ChatSessions = new ChatSessions({
    ...(OWNER_BUILD ? {
      forget: (id: string, coordinated: boolean) => this.bot?.questions.forget(id, coordinated),
      prepareDelete: (id: string, protect: () => Promise<void>) => this.bot?.questions.prepareDelete(id, protect),
      parentSaved: (id: string) => this.bot?.questions.parentSaved(id),
      retryWarning: () => {
        ownerBot: if (this.alive) new Notice(this.t('Bot lookup history could not be updated. Reopen the conversation list to try again.'));
      },
      retryChats: () => this.bot?.questions.retryChats(),
      searchQuestions: (ids: string[]) => this.bot?.questions.searchQuestions(ids)
    } : {}),
    store: () => {
      const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      return factory ? indexedDbChatStore(factory, this.vaultFingerprint(), { onRecreated: () => this.chatSessions.restore() }) : null;
    },
    askChat: (request) => this.askChat(request),
    read: (path) => this.engineHost.read(path),
    allowed: () => this.aiAllowed(),
    exists: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile,
    kind: (path) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return file instanceof TFile ? String(this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind ?? '') : '';
    },
    t: (source, values) => this.t(source, values),
    describeError: (error) => this.error(error),
    canOrganize: () => {
      if (OWNER_BUILD || this.localHistory?.readable !== false) return true;
      new Notice(this.t(UNREADABLE_HISTORY));
      return false;
    },
    organize: (task, path, options) => this.organize(task as OrganizeTaskId, path, options),
    runResult: (id) => {
      const stored = this.engine.proposal(id);
      return stored ? { result: runResult(stored), sent: [...new Set(stored.sources.map((source) => source.path))] } : null;
    },
    // Until the run records are loaded, nothing can be said about a proposal (it would read as dismissed).
    runRecord: (id) => {
      if (!this.dataLoaded || this.localHistory?.readable === false) return null;
      const stored = this.engine.proposal(id);
      const entries = this.engine.changeSets().filter((entry) => entry.proposalId === id).reverse();
      const sets = entries.map(changeSetSummary);
      const created = stored ? Date.parse(stored.proposal.createdAt) : Number.NaN;
      const edited = editedLines(stored, entries);
      return {
        open: !!stored && proposalOpen(stored), expired: !!stored && this.engine.expired(stored), pending: !!stored?.proposal.changes.length,
        ...(Number.isFinite(created) ? { expiresAt: created + PROPOSAL_TTL_MS } : {}), sets, ...(edited.length ? { edited } : {})
      };
    },
    takeFollowUp: (id, path) => this.engine.takeFollowUp(id, path),
    runLabels: {
      task: (task) => this.t(commandAction(task)?.label ?? TASK_LABELS[task] ?? task),
      change: (kind) => this.t(CHANGE_KIND_LABELS[kind as keyof typeof CHANGE_KIND_LABELS] ?? kind),
      section: (id) => this.t(REPORT_SECTION_LABELS[id as keyof typeof REPORT_SECTION_LABELS] ?? id),
      t: (source, values) => this.t(source, values)
    }
  });
  private onboardingModal?: OnboardingModal;
  private commandsRegistered = false;
  private ribbon: HTMLElement | null = null;
  private readonly reportSource = new ReportSource(this.app, resolveSubpath);
  private workbenchCards?: { records: ReportRecord[]; scope: string; cards: WorkbenchCards };
  private workbenchParaIndex?: { openTasks: TaskSummary[]; data: WorkbenchParaData };
  private readonly cardReviews = new Map<string, CardReviewQueue>();
  /** First day tasks were tracked; decides which daily notes still feed To sort. Never changes once saved. */
  private tasksSince = dayKey();
  private tagPrefs: TagPreferences = readTagPreferences(undefined);
  private taskViewPrefs: TaskViewState = readTaskViewState(undefined);
  private taskViewIndex?: { tasks: TaskSummary[]; scope: string; data: TaskViewData };
  private tagTrees = new Map<string, { source: unknown; key: string; tree: TagNode[] }>();
  private editingActivity = createActivityState();
  private lastActivityEvent: number | null = null;
  private activityTimer: number | undefined;
  private watchedWindows = new WeakSet<Window>();
  private quickAdds = new Set<QuickAddModal>();
  private readonly retryableProjectFolders = new WeakMap<TFolder, string>();
  private notePrompts = new Set<PromptModal>();
  private immersiveCapture?: ImmersiveCapture;
  private noteImmersion?: NoteImmersion;
  private noteImmersionAction?: HTMLElement;
  private noteImmersionActionView?: MarkdownView;
  /** Local agents: desktop app only, where Tangrow can start the user's own CLI (docs/AI-ENGINE.md 16.2). */
  agentKit: typeof LOCAL_AGENT_KIT | null = LOCAL_AGENT_KIT;
  localAgents = Platform.isDesktopApp;
  get localAgentIds(): readonly AgentId[] {
    return this.localAgents && this.agentKit ? this.agentKit.ids(Platform.isWin) : [];
  }
  agentHostFactory: () => AgentHost | null = () => this.agentKit?.host(this.agentShutdown.signal) ?? null;
  private agentHostCache: AgentHost | null | undefined;
  private readonly agentShutdown = new AbortController();
  private readonly agentPresence = new Map<AgentId, boolean | undefined>();
  agentHost(): AgentHost | null {
    if (!this.localAgents) return null;
    if (this.agentHostCache === undefined) this.agentHostCache = this.agentHostFactory();
    return this.agentHostCache;
  }
  /** Shared by instant suggestions, organizing tasks and the connection check. Replaceable for tests. */
  providerFactory: (config: ConnectionConfig) => Provider = (config) => createProvider(config, {
    transport: obsidianTransport,
    agentProvider: (connection) => {
      const host = this.agentHost();
      if (!host || !this.agentKit || !this.aiAgent(connection.agent)) throw new Error('Local agents are only available in the desktop app.');
      return this.agentKit.provider(connection, host);
    }
  });
  declare editTaskDialog?: (id: string, change: import('./engine/types').EditTaskChange) => void;
  declare memoryEdited?: (path: string) => void;
  declare private botIndexRevision?: number;
  /** Organizing engine host over the vault and open editors; also answers validation lookups. */
  readonly engineHost = new ObsidianEngineHost(this.app, (record) => {
    ownerBot: if (record.taskId === 'edit-task' && (record.state === 'applied' || record.state === 'undone')) {
      // Do not wait on the split lock while holding the engine queue.
      return this.engine.saveRecord(record).then(() => {
        const bot = this.bot;
        if (!bot?.taskAccess()) return;
        void bot.splits.restore().catch(() => {});
        void bot.delegate.syncSchedules().catch(() => {});
        void bot.briefs.first.restore().catch(() => {});
      });
    }
    return this.engine.saveRecord(record);
  });
  /** Organizing engine run records: pending proposals and change set credentials (docs/AI-ENGINE.md). */
  readonly engine: EngineRuntime = new EngineRuntime({
    host: this.engineHost,
    persist: target => this.persistEngine(target),
    canUse: () => this.access?.canUse() ?? false,
    device: () => this.engineDevice(),
    now: () => Date.now(),
    id: () => crypto.randomUUID(),
    locale: () => this.settings.language,
    // Run blocks in conversations follow their proposals (docs/AI-WORKSPACE.md 3.6).
    notify: () => { this.chatSessions.syncRuns(); this.notify(); },
    externalChanged: () => this.scanExternalProposals(),
    externalScope: () => this.externalProposalScope()
  });
  private readonly agentContractFile = new AgentContractFile(this.app.vault, () => this.alive);
  private readonly externalProposalFiles = new ObsidianExternalProposalFiles(this.app.vault, () => this.externalProposalFolder(), (path) => this.ensureFolder(path));
  private readonly externalInbox = new ExternalInbox({
    runtime: this.engine, folder: () => this.externalProposalFolder(), scope: () => this.externalProposalScope(),
    list: (folder) => this.externalProposalFiles.list(folder), read: (path) => this.externalProposalFiles.read(path),
    validate: (raw) => prepareExternalProposal(raw, this.engineHost, this.settings,
      { id: uid(), now: new Date().toISOString(), newObjectId: uid }),
    archive: (submission, outcome) => this.externalProposalFiles.archive(submission, outcome)
  });
  private externalInboxReady = false;
  private externalLinksReady = false;
  private lastContractPaths?: string;
  private engineDeviceId?: string;
  declare private localHistory?: LocalHistory | UnreadableHistory;
  declare private protectEntries?: ReturnType<typeof protectUnreadableEntries>;
  /** Queryable knowledge index for context selection, rebuilt lazily from the metadata cache. */
  readonly knowledge = new ObsidianKnowledgeIndex(this.app);
  private readonly wiki = new WikiWorkbench({
    app: this.app, engine: this.engine, host: this.engineHost, index: () => this.knowledge.ready(),
    settings: () => this.settings, exclusions: () => this.engineExclusions(), config: () => this.aiProviderConfig(TASK_TIERS['wiki-compile']),
    usageContext: (config) => ({ provider: isAgentConfig(config) ? config.agent : config.preset, tier: TASK_TIERS['wiki-compile'] }),
    service: (config) => this.serviceLabel(config), provider: (config) => this.providerFactory(config),
    busy: () => this.chatInFlight, editing: () => this.userEditing(), openReview: (id) => this.openEngineReview(id), refresh: () => this.notify()
  });
  /** When a note last changed in an editor; a dialog that opens mid-run waits while the user is typing. */
  private lastEditorChange = Number.NEGATIVE_INFINITY;
  private workflow: WorkflowRun | null = null;
  private workflowStarting = false;
  private workflowInterrupt?: Promise<void>;

  async onload(): Promise<void> {
    const coordinator = this.persistenceCoordinator();
    await coordinator.tail;
    if (!this.alive) return;
    const stored = (await this.loadData() ?? null) as Partial<SavedData> | null;
    if (!this.alive) return;
    coordinator.owner = this.persistenceOwner;
    this.persistenceClaimed = true;
    this.settings = readSettings(stored?.settings);
    this.onboardingCompleted = stored?.onboardingCompleted === true;
    if (Array.isArray(stored?.cardReviews)) {
      for (const entry of stored.cardReviews) {
        const queue = readCardReviewQueue(entry);
        if (queue) this.cardReviews.set(queue.day, queue);
      }
    }
    this.editingActivity = normalizeActivityState(stored?.activity);
    let engineData = stored?.engine;
    if (!OWNER_BUILD && engineData != null && !readableRuns(engineData)) {
      this.localHistory = new UnreadableHistory(stored, () => this.loadData());
      this.engine.history = this.localHistory;
      engineData = undefined;
      new Notice(this.t(UNREADABLE_HISTORY), 0);
    }
    if (!OWNER_BUILD && engineData) this.protectEntries = protectUnreadableEntries(engineData, () => this.loadData());
    ownerBot: if (OWNER_BUILD) {
      const restored = await openOwnerHistory(stored, coordinator, {
        storage: globalThis.indexedDB, instance: this.persistenceOwner, alive: () => this.alive,
        vault: () => this.vaultFingerprint(), device: () => this.engineDevice(),
        read: () => this.loadData(), write: clean => this.saveData(clean),
        removing: () => removalPending(key => this.app.loadLocalStorage(key)),
        failed: readable => new Notice(this.t(readable
          ? 'Bot is paused because its undo history could not be verified on this device. Everything else works, and the records are kept. Back up your vault and reload Tangrow. If you used Bot on another device, open the latest Tangrow there first.'
          : 'Tangrow could not read your organizing history. Organizing and Bot are paused. Your records are preserved. Reload Tangrow after syncing or updating the plugin.'), 0)
      });
      if (!restored.active()) return;
      this.localHistory = restored.history;
      this.engine.history = restored.history;
      engineData = restored.engine;
      // Without these hooks the engine never presents, resumes or undoes a Bot record, as in the release build.
      if (!restored.history.verified) break ownerBot;
      this.engine.verifyOnly = restored.history.held.bind(restored.history);
      this.engineHost.allowProjectCompletion = (path, consent, fields) => this.alive && this.access.canUse()
        && !!this.bot?.allowsCompletion(path, consent, fields);
      this.engineHost.allowRelaySchedule = original => !!this.bot?.relays.canScheduleLine(original);
      this.engineHost.allowBriefPlan = (consent, edit) => edit.kind === 'date' && edit.marker === '⏳'
        && !!edit.date && !!this.bot?.allowsPlan(edit.date, consent);
      this.engineHost.factWritten = (id, version) => this.bot?.facts.written(id, version);
      this.engineHost.factUndo = async (...args) => this.bot?.facts.undoGuard(...args);
      this.engineHost.allowFact = change => !!this.bot?.facts.allows(change);
      this.engineHost.allowProjectRename = change => !!this.bot?.renames.allows(change);
      this.engineHost.projectRenameWritten = (change, version) => this.bot?.renames.written(change, version);
      this.engineHost.memoryUndoGrant = () => this.bot?.access(false);
      this.engineHost.journal = () => this.bot?.memory.logs.capture();
      this.engineHost.allowMemory = (path, content, grant, journal) => {
        if (!this.alive || !grant || this.bot?.access(journal) !== grant || !hasValidSupportFolder(this.settings)) return false;
        const { supportFolder, ...rules } = this.engineExclusions();
        if (!supportFolder || !path.startsWith(supportFolder + '/')) return false;
        const name = path.slice(supportFolder.length + 1);
        if (!(journal ? /^Bot (?:log|日志)\/\d{4}-\d\d-\d\d\.md$/u : /^Bot (?:memory|记忆)\.md$/u).test(name)) return false;
        const { fields } = this.engineHost.split(content ?? '');
        if (content && /^---[ \t]*\r?\n/u.test(content) && (!fields || !journal)) return false;
        return !exclusionReason(path, fields, rules);
      };
      // Keep failed task drafts out of every snapshot, even the next queued unload flush.
      this.engineHost.saveTaskEdit = (stage, rollback) => {
        const queue = this.persistenceCoordinator();
        const save = queue.tail.then(async () => {
          if (!this.alive || queue.owner !== this.persistenceOwner) throw new Error('Tangrow could not complete this action.');
          stage();
          try { await this.saveSnapshot('bot'); }
          catch (error) { rollback(); throw error; }
        });
        queue.tail = save.catch(() => undefined);
        this.writes = save;
        return save;
      };
      this.editTaskDialog = (id, change) => editTaskDialog(Modal, Notice, taskDates, this.app, this.engine, id, change,
        this.settings.laterTag, key => this.t(key), { subscribe: listener => this.subscribe(listener), refresh: () => this.notify() });
      this.engineHost.laterTag = () => this.settings.laterTag;
      this.engineHost.allowTaskEdit = (path, content) => {
        if (!this.alive || !this.bot?.taskAccess()) return false;
        const { fields } = this.engineHost.split(content);
        if (fields === null && /^---[ \t]*\r?\n/u.test(content)) return false;
        return !exclusionReason(path, fields, this.engineExclusions());
      };
    }
    this.engine.load(engineData);
    if (!hasValidSupportFolder(this.settings)) {
      new Notice(this.t('The companion folder conflicts with a content folder. Update the folder settings before creating companion files.'));
    }
    this.focus = readSession(stored?.focus);
    this.scratch = typeof stored?.scratch === 'string' ? stored.scratch : '';
    this.composer = {
      capture: typeof stored?.composer?.capture === 'string' ? stored.composer.capture : '',
      scratchTitle: typeof stored?.composer?.scratchTitle === 'string' ? stored.composer.scratchTitle : ''
    };
    this.submissions = readDraftSubmissions(stored?.submissions);
    this.recoveryDrafts = readRecoveryDrafts(stored?.recoveryDrafts);
    this.captureUriIds = readCaptureUriIds(stored?.captureUriIds, Date.now());
    this.flomo = readFlomoState(stored?.flomo);
    const hasHistory = stored !== null && Object.hasOwn(stored, 'recentOpened');
    this.recentOpened = normalizeRecentOpened(hasHistory ? stored.recentOpened : this.app.workspace.getLastOpenFiles(), (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile);
    // A first run records today on its next ordinary save; loading alone never rewrites stored data.
    this.tasksSince = readTasksSince(stored?.tasksSince) ?? dayKey();
    this.tagPrefs = readTagPreferences(stored?.tagPreferences);
    this.taskViewPrefs = readTaskViewState(stored?.taskViewState);
    this.dataLoaded = true;
    try { await this.recoverSubmittedDrafts(); }
    catch (error) { new Notice(this.error(error)); }
    if (!this.alive) return;
    if (this.focus) {
      const session = this.focus;
      try {
        const recordedMinutes = await this.recordedFocusMinutes(session);
        if (!this.alive) return;
        if (recordedMinutes !== null) {
          this.focus = { ...session, remainingMs: Math.max(0, session.durationMs - recordedMinutes * 60_000), endsAt: null };
          await this.persist();
        }
      } catch (error) { new Notice(this.error(error)); }
    }
    if (!this.alive) return;
    this.access = new Access({
      storage: () => window.localStorage, coordination: accessCoordination(window),
      now: Date.now, bytes: randomBytes, jitter: Math.random, keys: LICENSE_KEYS, ownerBuild: OWNER_BUILD,
      platform: Platform.isIosApp ? 'iOS' : Platform.isAndroidApp ? 'Android' : Platform.isMacOS ? 'macOS' : Platform.isWin ? 'Windows' : 'Linux',
      version: this.manifest.version, later: (callback, delay) => window.setTimeout(callback, delay), cancel: timer => window.clearTimeout(timer),
      warn: message => console.warn(message), request: (path, body) => requestUrl({ url: LICENSE_ENDPOINT + path, method: 'POST',
        contentType: 'application/json', body: JSON.stringify(body), throw: false })
    });
    this.access.start();
    let usable = this.access.canUse();
    this.access.subscribe(event => {
      const next = this.access.canUse();
      if (event !== 'change' || (usable && !next)) {
        this.lastActivityEvent = null;
        // The write queue snapshots after all synchronous draft listeners have flushed.
        void this.persist().catch(error => new Notice(this.error(error)));
      }
      usable = next;
    });
    this.registerDomEvent(window, 'storage', event => {
      if (event.key === null || /^tangrow:(device|lease|trial):v1$/.test(event.key)) this.access.refresh(false, false);
    });
    this.registerDomEvent(window, 'online', () => this.access.onResume('online'));
    let botHost: Parameters<typeof createBot>[0] = null;
    ownerBot: if (OWNER_BUILD && this.localHistory?.verified) {
      // The editor can return to the exact same bytes before autosave.
      // Keep only a vault-local generation, never the edit or note path.
      const memoryGeneration = 'tangrow-bot-memory-generation-v1';
      let generationFailed = false;
      this.engineHost.factGeneration = () => this.app.loadLocalStorage(memoryGeneration);
      this.engineHost.factVersion = path => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (generationFailed || !(file instanceof TFile) || file.path !== path) return;
        const generation = this.engineHost.factGeneration?.();
        if (generation != null && typeof generation !== 'string') return;
        return JSON.stringify([file.stat.ctime, file.stat.mtime, file.stat.size, generation]);
      };
      this.memoryEdited = path => {
        if (!this.bot?.established || path !== this.bot.memory.path()) return;
        try { this.app.saveLocalStorage(memoryGeneration, crypto.randomUUID()); }
        catch { generationFailed = true; }
      };
      const botIndexReady = () => {
        const cache = this.app.metadataCache as typeof this.app.metadataCache & { resolved?: boolean; inProgressTaskCount?: number };
        if (!this.app.workspace.layoutReady || cache.resolved === false) return false;
        if (cache.inProgressTaskCount !== undefined) return cache.inProgressTaskCount === 0;
        return this.externalLinksReady || cache.resolved === true;
      };
      const inspectNote = (path: string) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!file) return { file: null, note: null };
        if (!(file instanceof TFile) || file.path !== path || file.extension !== 'md') return;
        const cached = this.app.metadataCache.getFileCache(file);
        if (!cached) return;
        const revision = file.stat.mtime + '/' + file.stat.size + '/' + this.bot?.questions.revision(path);
        return { file, note: { exclusions: this.engineExclusions(), revision, fields: cached.frontmatter } };
      };
      let lastInput = 0;
      const settle = async () => {
        for (let i = 0; i < 60 && this.alive && !botHost?.index().ready; i++) {
          await new Promise(resolve => window.setTimeout(resolve, 50));
        }
      };
      const canReadTask = (path: string, consent?: string) => {
        if (!this.alive || !this.bot?.taskAccess(consent)) return false;
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.path !== path) return false;
        const cached = this.app.metadataCache.getFileCache(file);
        if (!cached || exclusionReason(path, cached.frontmatter, this.engineExclusions())) return false;
        return this.app.workspace.getLeavesOfType('markdown').every(({ view }) => !(view instanceof MarkdownView)
          || view.file !== file || !!this.engineHost.allowTaskEdit?.(path, view.getViewData()));
      };
      const review = taskReview(this.engine, this.engineHost, canReadTask,
        (previous, next, change) => this.bot?.linkReplan(previous, next, change));
      this.engine.taskScope = review;
      botHost = {
        ownerTrial: true,
        pile: Platform.isDesktopApp && globalThis.navigator?.locks ? {
          prepare: prepareBackgroundProposal,
          busy: () => this.chatInFlight || this.engine.generating || this.engine.backgroundBusy,
          waiting: () => this.engine.proposals().flatMap(entry => entry.proposal.source === 'bot' && !this.engine.expired(entry)
            ? [{ id: entry.proposal.id, count: 1, created: Date.parse(entry.proposal.createdAt) }] : []),
          exclusions: () => this.engineExclusions(),
          preparing: async work => await navigator.locks.request('tangrow:prepare:' + this.vaultFingerprint(), work),
          exclusive: async work => await navigator.locks.request('tangrow:pile:' + this.vaultFingerprint(), work),
          settings: () => ({ cardFolder: this.settings.cardFolder, inboxFolder: this.settings.inboxFolder,
            taskOverviewPath: this.settings.taskOverviewPath }),
          destinations: () => this.paraDestinations(),
          avoidNames: folder => filedNoteNamesToAvoid(this.settings, folder),
          exists: path => this.engineHost.exists(path),
          resolveLink: (link, from) => this.engineHost.resolveLink(link, from),
          language: () => this.settings.language,
          apply: input => this.engine.applyPile(input),
          ...pileHistory(this.engine)
        } : undefined,
        taskItems: () => this.taskViewData().items,
        handoffPreview: async (row, kind) => { await this.bot?.tab?.delegateTask(row, kind); },
        splitPreview: async row => { await this.bot?.tab?.delegateTask(row); },
        assignment: {
          retained: id => this.engine.hasAssignment(id),
          destination: tag => ({ overview: this.settings.taskOverviewPath, inbox: this.settings.inboxFolder, tag }),
          overviewSaved: async (path, expected) => {
            if (path !== this.settings.taskOverviewPath) return false;
            const state = await this.engineHost.readForWrite(path);
            return !state.fromEditor && state.content === expected;
          },
          overview: async path => {
            if (path !== this.settings.taskOverviewPath) throw new Error('Task overview changed');
            const current = await this.engineHost.read(path);
            if (!this.engineHost.allowTaskEdit?.(path, current ?? '')) throw new Error('Access changed');
            return current;
          },
          apply: async (action, dest, guard) => {
            await this.engine.assignment(action, dest, guard, settle);
            if (action.kind !== 'verify') await settle();
          }
        },
        checkedChild: (path, line) => {
          if (!this.alive || !this.bot?.taskAccess() || !botIndexReady()) return;
          if (path !== this.settings.taskOverviewPath && !this.bot.delegate.list.some(d =>
            d.patch.path === path && d.patch.line === line && (d.state === 'returned' || d.state === 'filed'))) return;
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) return;
          const cache = this.app.metadataCache.getFileCache(file);
          if (exclusionReason(path, cache?.frontmatter, this.engineExclusions())
            || !cache?.listItems?.some(i => i.position.start.line === line && (i.task === 'x' || i.task === 'X'))) return;
          this.indexTaskLabels(file);
          const labels = this.taskLabels.get(path);
          return labels && this.currentTaskRead(labels, file) ? labels.lines.get(line) : undefined;
        },
        automatic: Platform.isDesktopApp ? {
          now: () => new Date(),
          desktop: () => this.alive && Platform.isDesktopApp && botIndexReady(),
          quiet: () => !!this.immersiveCapture || !!this.noteImmersion || !!this.focus && this.focus.endsAt !== null
            || Date.now() - Math.max(lastInput, this.lastEditorChange) < EDITING_QUIET_MS,
          watch: tick => {
            const typing = () => { lastInput = Date.now(); };
            const timer = window.setInterval(tick, 15000);
            const ready = this.app.metadataCache.on('resolved', tick);
            window.addEventListener('focus', tick);
            document.addEventListener('visibilitychange', tick);
            document.addEventListener('input', typing, true);
            return () => {
              window.clearInterval(timer);
              this.app.metadataCache.offref(ready);
              window.removeEventListener('focus', tick);
              document.removeEventListener('visibilitychange', tick);
              document.removeEventListener('input', typing, true);
            };
          }
        } : undefined,
        memory: {
          inspect: inspectNote,
          path: day => {
            const root = this.settings.supportFolder + '/';
            const names = day ? ['Bot 日志/' + day + '.md', 'Bot log/' + day + '.md'] : ['Bot 记忆.md', 'Bot memory.md'];
            if (this.settings.language === 'en') names.reverse();
            return root + (names.find(name => this.app.vault.getAbstractFileByPath(root + name)) ?? names[0]!);
          },
          read: async (path, grant) => {
            if (!this.engineHost.allowMemory?.(path, null, grant, false)) throw new Error('Access changed');
            const content = await this.engineHost.read(path);
            if (!this.engineHost.allowMemory(path, content, grant, false)) throw new Error('Access changed');
            return content;
          },
          log: row => this.engine.appendJournal(row),
          identify: async (path, id, valid, remember) => {
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile) || !valid()) return false;
            const state = await this.engineHost.readForWrite(path);
            if (state.fromEditor || state.content === null || !valid()) return false;
            const content = state.content;
            const { fields, body } = this.engineHost.split(content);
            if (exclusionReason(path, fields, this.engineExclusions()) || !fields && getFrontMatterInfo(content).exists) return false;
            const next = projectNoteWithId(content, id, fields);
            if (!next) return false;
            const checked = this.engineHost.split(next);
            if (checked.fields?.tangrow_id !== id || checked.body !== body) return false;
            if (!await this.engineHost.replace(path, content, next, () => valid() && this.app.vault.getAbstractFileByPath(path) === file)) return false;
            if (await this.app.vault.read(file) !== next) return 'check';
            const { ctime, mtime, size } = file.stat;
            remember(projectIdUndo(this.engineHost, path, id, content, next, () =>
              this.alive && file.path === path && this.app.vault.getAbstractFileByPath(path) === file
              && file.stat.ctime === ctime && file.stat.mtime === mtime && file.stat.size === size));
            for (let i = 0; i < 60 && this.alive; i++) {
              if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) return 'check';
              if (this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_id === id) return true;
              await new Promise(resolve => window.setTimeout(resolve, 50));
            }
            return 'check';
          },
          settle,
          fileVersion: this.engineHost.factVersion,
          device: () => this.engineDevice(),
          persistSource: async (row, body, valid) => {
            const { path, grant, day } = row;
            const allowed = () => valid() && !!this.engineHost.allowMemory?.(path, null, grant, true);
            if (!allowed()) return false;
            const raw = await this.engineHost.read(path);
            if (!raw) return false;
            const parts = this.engineHost.split(raw);
            if (parts.body !== body || parts.fields?.tangrow_bot_log !== day) return false;
            // A journal append may have changed only a dirty MarkdownView.
            // Flush that exact version and verify every view and the disk.
            return !!await this.engineHost.saveTask?.(path, raw, () =>
              allowed() && !!this.engineHost.allowMemory?.(path, raw, grant, true));
          },
          sourceStamp: path => {
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile) || file.path !== path) return;
            return JSON.stringify([file.stat.mtime, file.stat.size, this.bot?.questions.revision(path),
              this.engineExclusions(), this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_ai]);
          },
          source: async row => {
            if (!this.engineHost.allowMemory?.(row.path, null, row.grant, true)) return;
            const raw = await this.engineHost.read(row.path);
            if (!raw || !this.engineHost.allowMemory(row.path, raw, row.grant, true)) return;
            const { body, fields } = this.engineHost.split(raw);
            if (fields?.tangrow_bot_log === row.day) return body;
          },
          owned: grant => this.engine.changeSets().flatMap(entry => {
            const change = entry.record.changes[0];
            if (entry.source !== 'bot' || !this.engine.ownDevice(entry) || entry.record.state !== 'applied'
              || change?.kind !== 'update-bot-memory' || !change.fact || !change.replacement
              || this.bot?.access(false) !== grant || change.target !== this.bot.memory.path()
              || entry.record.items[change.id]?.status !== 'done') return [];
            return [{ section: change.section, line: change.line, raw: change.replacement, day: change.fact.day, id: change.fact.id }];
          }),
          ...memoryWrites(this.engine, this.engineHost, () => this.bot?.memory.scope()),
          undo: async id => !!(await this.engine.undo(id)).undone.length,
          folder: async path => {
            const folder = this.app.vault.getAbstractFileByPath(path);
            if (!(folder instanceof TFolder)) throw new Error('Missing log folder');
            const leaf = await this.app.workspace.ensureSideLeaf('file-explorer', 'left', { active: true });
            const explorer = leaf.view as unknown as { revealInFolder?(folder: TFolder): void };
            if (!explorer.revealInFolder) throw new Error('File explorer unavailable');
            explorer.revealInFolder(folder);
          }
        },
        chats: {
          has: id => !!this.chatSessions.get(id),
          dispatched: (id, question) => {
            const session = this.chatSessions.get(id);
            if (!session) return;
            if (!session.persisted) session.pendingParent = true;
            if (!session.stored) this.chatSessions.nameFirstQuestion(session, question);
            session.stored = true;
            this.chatSessions.touch(session);
            this.chatSessions.changed(session);
            return { needsRetry: !session.persisted };
          },
          answered: id => {
            const session = this.chatSessions.get(id);
            if (!session?.stored) return;
            this.chatSessions.touch(session);
            this.chatSessions.changed(session);
          }
        },
        ui: {
          ItemView, setIcon, observeStatusBar,
          legacyHistory: () => {
            const counts = this.engine.legacyCounts();
            const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
            return counts && { ...counts, file: dir + '/data.json' };
          },
          status: Platform.isDesktopApp ? () => this.addStatusBarItem() : undefined,
          menu: (event, items) => {
            const menu = new Menu();
            for (const item of items) menu.addItem(row => row.setTitle(item.label).onClick(item.run));
            menu.showAtMouseEvent(event);
          },
          refresh: () => this.notify(),
          composition: tracksComposition() ? input => new DraftComposition(input) : undefined,
          registerIcon: (id, svg) => { addIcon(id, svg); this.register(() => removeIcon(id)); },
          registerView: (type, make) => this.registerView(type, make),
          leaves: type => this.app.workspace.getLeavesOfType(type),
          createLeaf: type => this.app.workspace.ensureSideLeaf(type, 'right', { active: true, reveal: false }),
          reveal: leaf => this.app.workspace.revealLeaf(leaf),
          chat: (view, extras) => new AiPanel(this, view, extras),
          language: () => this.settings.language,
          subscribe: listener => this.subscribe(listener),
          tasks: {
            ...review,
            planTomorrow: this.engine.planTomorrow,
            ...taskSubmissions(this.engine, Notice, () => this.bot?.tab?.openTasks(), key => this.t(key), () => this.bot?.briefs.unreadItem),
            manualRows: () => this.bot?.taskAccess() ? manualTaskRows(botHost?.index()) : [],
            taskLines: () => {
              const index = botHost?.index();
              if (!index?.ready || !this.bot?.taskAccess()) return [];
              const allowed = new Set(index.notes.filter(n => !exclusionReason(n.path, n.fields, index.exclusions)).map(n => n.path));
              // The open-task snapshot omits completed rows that can collide with a new result.
              return [...new Set(index.tasks.map(task => task.path))].flatMap(path => allowed.has(path)
                ? [...this.taskLabels.get(path)?.lines ?? []].map(([line, original]) => ({ path, line, original })) : []);
            },
            review: id => this.openEngineReview(id)
          },
          openSettings: () => this.action('settings'),
          back: () => this.openSidebar({ reveal: true }),
          revealSource: async (path, quote, line) => {
            if (quote) await this.revealChatQuote(path, quote, null, line);
            else await this.openNote(path);
          }
        },
        loadLocal: key => this.app.loadLocalStorage(key),
        saveLocal: (key, value) => this.app.saveLocalStorage(key, value),
        vaultId: () => this.vaultFingerprint(),
        databases: () => globalThis.indexedDB,
        today: () => dayKey(),
        briefCounts: allowed => ({
          captures: this.snapshot().captures.filter(c => allowed.has(c.path) && !c.processing && !c.processed).length,
          proposals: this.engine.pendingCount(),
          cards: this.knowledge.ready().unconnected({ kind: 'card' }).filter(path => allowed.has(path)).length,
          materials: this.wiki.knownPendingCount()
        }),
        yesterdayJournal: day => journalPath(this.settings, 'daily', previousDayKey(day),
          (value, pattern) => dateTime(value).format(pattern)),
        connections: () => !this.access.canUse() || !this.settings.aiEnabled ? [] : this.connectionList().flatMap(({ id, state, isDefault }) => {
          if (state !== 'ready' || !(isAgentId(id) || isProviderPresetId(id))) return [];
          try {
            const config = this.aiProviderConfig('strong', undefined, id);
            const route = isAgentConfig(config) ? config.workBuddyRoute ?? id : config.baseUrl;
            const destination = !isAgentConfig(config) && id === 'custom' ? new URL(config.baseUrl).origin : '';
            return [{ id, label: [this.serviceLabel(config), destination].filter(Boolean).join(' · '),
              model: config.model, recipient: flomoFingerprint(route), isDefault: !!isDefault }];
          } catch { return []; }
        }),
        request: async (connection, request, dispatch, background = false) => {
          const { id } = connection;
          // A lookup takes several requests. An answer or organizing run that starts between them delays the next
          // one instead of failing the lookup; background work still gives way.
          while (!background && this.alive && (this.chatInFlight || this.engine.generating)) await waitForTurn(request.signal);
          if (!this.alive || !this.access.canUse() || !this.settings.aiEnabled || id === 'doubao-cli'
            || !(isAgentId(id) || isProviderPresetId(id))) throw new Error('Connection unavailable');
          if (this.chatInFlight || this.engine.generating) throw new Error('AI busy');
          const config = this.aiProviderConfig('strong', undefined, id);
          const provider = this.providerFactory(config);
          const reply = await this.engine.chat({ ...request, messages: [...request.messages] }, {
            id: provider.id,
            generate: async input => {
              await dispatch();
              request.signal.throwIfAborted();
              return provider.generate({ ...input, onUsage: usage => { input.onUsage?.(usage); request.onUsage?.(usage); } });
            }
          }, request.signal, { provider: id, tier: 'strong' }, 'bot', background);
          return { json: reply.json, usage: reply.usage ?? { input: 0, output: 0, inputReported: false, outputReported: false } };
        },
        indexRevision: () => JSON.stringify([this.botIndexRevision, this.settings.projectFolder, this.engineExclusions()]),
        index: () => {
          let ready = botIndexReady();
          const notes = this.app.vault.getMarkdownFiles().map(file => {
            const cached = this.app.metadataCache.getFileCache(file);
            if (!cached || file.parent && inFolder(file.parent.path, this.settings.projectFolder)
              && !inFolder(file.path, file.parent.path)) ready = false;
            return { path: file.path, modified: file.stat.mtime, created: file.stat.ctime, fields: cached?.frontmatter, referenceLinks: cached?.referenceLinks };
          });
          const tasks = this.snapshot().tasks;
          const hidden = new Set<string>();
          if (this.bot?.established) for (const { view } of this.app.workspace.getLeavesOfType('markdown')) {
            if (view instanceof MarkdownView && view.file && this.taskLabels.has(view.file.path)
              && !canReadTask(view.file.path)) hidden.add(view.file.path);
          }
          return {
            ready, laterTag: this.settings.laterTag, projectFolder: this.settings.projectFolder,
            projectObject: path => this.app.vault.getAbstractFileByPath(path),
            tasks: hidden.size ? tasks.filter(task => !hidden.has(task.path)) : tasks, projects: this.workbenchProjects(), exclusions: this.engineExclusions(), notes,
            duplicateRevision: task => this.taskLabels.get(task.path)?.duplicates?.get(task.line),
            original: task => this.taskLabels.get(task.path)?.lines.get(task.line)
          };
        },
        note: path => botIndexReady() ? inspectNote(path)?.note ?? null : null,
        followFile: path => {
          const file = inspectNote(path)?.file;
          const read = this.taskLabels.get(path);
          if (file && read?.revision && this.currentTaskRead(read, file)) return { file, revision: read.revision };
        },
        currentFields: async path => {
          const text = await this.engineHost.read(path);
          if (text === null) return null;
          const { fields } = this.engineHost.split(text);
          return !fields && /^---[ \t]*\r?\n/u.test(text) ? null : { fields };
        },
        read: async path => {
          const text = await this.engineHost.read(path);
          if (text === null) return null;
          const parts = this.engineHost.split(text);
          if (parts.fields === null && /^---[ \t]*\r?\n/u.test(text)) return null;
          const header = text.slice(0, text.length - parts.body.length);
          return { ...parts, lineOffset: header.split('\n').length - 1 };
        }
      };
    }
    this.bot = createBot(botHost);
    void this.chatSessions.load();
    this.registerView(VIEW_TYPE, (leaf: WorkspaceLeaf) => new TangrowSidebar(leaf, this));
    this.registerView(REPORT_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TangrowReport(leaf, this));
    this.registerView(CAPTURE_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TangrowCapture(leaf, this));
    this.registerView(TASKS_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TangrowTasks(leaf, this));
    this.registerView(ENGINE_REVIEW_VIEW_TYPE, (leaf: WorkspaceLeaf) => new TangrowEngineReview(leaf, this));
    // Obsidian runs registered cleanups in reverse order before calling onunload.
    this.register(() => CapturePanel.flushPendingCompositions(this));
    if (stored?.version !== 5 || !hasHistory || JSON.stringify(stored.recentOpened) !== JSON.stringify(this.recentOpened)) {
      try { await this.persist(); } catch (error) { new Notice(this.error(error)); }
    }
    if (!this.alive) return;
    this.ribbon = this.addRibbonIcon('sprout', this.t('Open Tangrow'), () => { void this.openSidebar({ reveal: true }).catch((error) => new Notice(this.error(error))); });
    this.registerCommands();
    this.registerObsidianProtocolHandler(CAPTURE_URI_ACTION, params => { void this.captureFromUri(params).catch(error => new Notice(this.error(error))); });
    this.addSettingTab(new TangrowSettings(this));
    const refresh = (): void => this.scheduleRefresh();
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      if (file instanceof TFile) this.updateRecentOpened(recordRecentOpened(this.recentOpened, file.path, (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile));
      refresh();
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
      this.noteImmersion?.close();
      this.bindNoteImmersionAction();
      this.lastActivityEvent = null;
      refresh();
    }));
    this.registerEvent(this.app.workspace.on('editor-change', (_editor, info) => {
      ownerBot: {
        if (info?.file) this.memoryEdited?.(info.file.path);
        this.bot?.questions.invalidate(info?.file?.path);
        if (info?.file && this.engine.taskScope?.changed(info.file.path)) this.notify();
      }
      this.lastEditorChange = Date.now(); this.recordEditingActivity(info);
    }));
    this.registerEvent(this.app.workspace.on('editor-menu', (menu: Menu, editor, info) => {
      const selection = editor.getSelection().trim();
      const add = (title: string, iconName: string, run: () => void): void => {
        menu.addItem((item) => item.setTitle(this.t(title)).setIcon(iconName).onClick(() => { if (this.requireAccess()) run(); }));
      };
      // Asking about the selection, or the whole note without one (docs/AI-WORKSPACE.md 3.3).
      if (info?.file?.extension === 'md' && this.aiReady()) {
        const file = info.file;
        const heading = selection ? this.headingAbove(file, editor.getCursor('from').line) : undefined;
        const source: ChatSource = { path: file.path, name: file.basename, ...(selection ? { focus: selection } : {}), ...(heading ? { section: heading.heading } : {}) };
        add('Tangrow: ask AI', 'message-circle', () => { void this.askAi(source).catch((error) => new Notice(this.error(error))); });
      }
      if (!selection) return;
      add('Tangrow: add selection as task', 'square-check-big', () => this.openQuickAdd('task', selection));
      add('Tangrow: capture selection', 'inbox', () => this.openQuickAdd('capture', selection));
      if (this.settings.knowledgeEnabled && info?.file?.extension === 'md') {
        const file = info.file;
        const heading = this.headingAbove(file, editor.getCursor('from').line);
        // Raw heading text can contain `|`, `#` or `]]`, which would split or end the generated link.
        const anchor = heading ? stripHeadingForLink(heading.heading) : '';
        const source: CardSource = { path: file.path, anchor: anchor ? `#${anchor}` : undefined };
        add('Tangrow: extract selection to card', 'sticky-note', () => this.openQuickAdd('card', `${file.basename}\n\n${selection}`, source));
        // Distilling a passage sends it with its section (docs/AI-ENGINE.md 8.2); the review decides what is written.
        if (this.aiReady()) add('Tangrow: distill selection into cards with AI', 'layers', () => {
          void this.runOrganizeTask('distill-cards', file.path, { focus: selection, ...(heading ? { section: heading.heading } : {}) })
            .catch((error) => new Notice(this.error(error)));
        });
      }
    }));
    // Claudian announces every finished turn; only the session a workflow was sent to matters here.
    this.registerEvent((this.app.workspace as unknown as { on(name: string, callback: (event: { sessionId?: string }) => void): EventRef })
      .on(CLAUDIAN_TURN_ENDED, (event) => { void this.finishWorkflow(event?.sessionId); }));
    ownerBot: if (this.bot?.established && this.engine.changeSets().some(e => e.record.taskId === 'edit-task' && ['applying', 'undoing'].includes(e.record.state))) {
      const wake = () => this.engine.wakeTasks?.();
      this.registerEvent(this.app.metadataCache.on('resolved', wake));
      this.registerEvent(this.app.metadataCache.on('changed', wake));
      this.registerEvent(this.app.workspace.on('layout-change', wake));
    }
    this.registerEvent(this.app.workspace.on('window-open', (_workspaceWindow, win) => this.watchWindow(win)));
    if (typeof window !== 'undefined' && window.document) this.watchWindow(window);
    this.registerEvent(this.app.metadataCache.on('changed', (file) => {
      this.knowledge.invalidate(); this.invalidateNoteData(file.path); this.reportSource.markLinksDirty();
      ownerBot: if (this.engine.taskScope?.changed(file.path)) { this.notify(); return; }
      refresh();
    }));
    this.registerEvent(this.app.metadataCache.on('resolved', () => {
      this.knowledge.invalidate(); this.wiki.indexChanged(); this.reportSource.markLinksResolved(); refresh();
      this.externalLinksReady = true;
      const flomo = this.flomoAfterIndex;
      this.flomoAfterIndex = undefined;
      flomo?.();
      this.scanExternalProposals();
    }));
    this.registerEvent(this.app.vault.on('modify', (file) => {
      ownerBot: if (file instanceof TFile && file.extension === 'md') this.bot?.proactive.modified(file.path);
      if (file instanceof TFile && file.extension === 'md') { this.invalidateNoteData(file.path); refresh(); }
      this.scanExternalProposals(file.path);
    }));
    this.registerEvent(this.app.vault.on('create', (file) => {
      if (file instanceof TFile && file.extension === 'md') { this.invalidateNoteData(file.path); this.reportSource.markLinksDirty(); }
      this.scanExternalProposals(file.path);
      refresh();
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      ownerBot: this.bot?.projectDeleted(this.settings.projectFolder, file.path, file instanceof TFolder);
      this.invalidateNoteData(file instanceof TFolder ? undefined : file.path);
      if (file instanceof TFile && file.extension === 'md') this.reportSource.markLinksDirty();
      this.updateRecentOpened(removeRecentOpened(this.recentOpened, file.path));
      this.chatSessions.deleted(file.path);
      refresh();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      this.invalidateNoteData(file instanceof TFolder ? undefined : oldPath);
      if (file instanceof TFile) this.invalidateNoteData(file.path);
      if ((file instanceof TFile && (file.extension === 'md' || oldPath.endsWith('.md'))) || (file instanceof TFolder && this.app.vault.getMarkdownFiles().some((note) => inFolder(note.path, file.path)))) this.reportSource.markLinksDirty();
      if (this.widePages.delete(oldPath)) this.widePages.add(file.path);
      this.updateRecentOpened(renameRecentOpened(this.recentOpened, oldPath, file.path, (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile));
      this.scanExternalProposals(file.path);
      this.chatSessions.renamed(oldPath, file.path);
      ownerBot: {
        this.bot?.followUps?.renamed(oldPath, file.path);
        const path = file.path;
        void this.bot?.projectRenamed(this.settings.projectFolder, oldPath, path, file instanceof TFolder,
          () => this.alive && file.path === path && this.app.vault.getAbstractFileByPath(path) === file)
          .catch((error: unknown) => { if (this.alive) new Notice(this.error(error)); });
        void this.bot?.piles?.renamed(oldPath, file.path).catch((error: unknown) => { if (this.alive) new Notice(this.error(error)); });
      }
      void this.engine.renamed(oldPath, file.path).catch((error: unknown) => { if (this.alive) new Notice(this.error(error)); });
      refresh();
    }));
    this.registerMarkdownPostProcessor((element, context) => {
      const file = this.app.vault.getAbstractFileByPath(context.sourcePath);
      if (!(file instanceof TFile)) return;
      const cover = this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_cover;
      if (typeof cover !== 'string' || element.parentElement?.querySelector('.tangrow-note-cover')) return;
      if (!element.querySelector('h1')) return;
      const image = this.app.metadataCache.getFirstLinkpathDest(cover, file.path);
      if (!image || !['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(image.extension.toLowerCase())) return;
      const banner = element.createEl('img', { cls: 'tangrow-note-cover', attr: { src: this.app.vault.getResourcePath(image), alt: this.t('Note cover') } });
      element.prepend(banner);
    });
    this.registerInterval(window.setInterval(() => {
      if (this.cachedDay !== dayKey()) { this.cachedDay = dayKey(); this.notify(); this.scanExternalProposals(); }
      if (this.focus?.endsAt !== null && this.focus && remainingMs(this.focus, Date.now()) <= 0 && !this.finishing && hasValidSupportFolder(this.settings)) {
        void this.finishFocus().catch((error) => new Notice(this.t('Could not save focus session: {error}', { error: this.error(error) })));
      }
    }, 1000));
    this.app.workspace.onLayoutReady(() => {
      if (!this.alive) return;
      // Interrupted change sets finish from their fixed content once the vault is indexed, whatever the access state.
      void this.recoverEngine();
      this.externalInboxReady = true;
      const metadata = this.app.metadataCache;
      this.externalLinksReady ||= (metadata as typeof metadata & { resolved?: boolean }).resolved === true;
      this.scanExternalProposals();
      this.refreshAgentContract();
      this.bindNoteImmersionAction();
      this.applyWidths();
      if (!this.onboardingCompleted) {
        this.discoverLocalAgents();
        this.openOnboarding(true);
      } else if (this.settings.autoOpen) void this.openSidebar().catch((error) => new Notice(this.error(error)));
      ownerBot: {
        // A restored Bot can open before the ordinary chat panel ever looks up local tools.
        const connection = this.bot?.grants?.connection;
        if (this.settings.aiEnabled && connection && isAgentId(connection)) this.discoverLocalAgents();
        this.bot?.start();
      }
      this.prepareTodaysReview();
      this.scheduleFlomoSync();
    });
  }

  onunload(): void {
    this.bot?.tab?.dispose();
    this.bot?.stop();
    this.bot = null;
    this.agentShutdown.abort();
    this.chatSessions.dispose();
    this.wiki.dispose();
    this.externalInbox.dispose();
    const onboarding = this.onboardingModal;
    this.onboardingModal = undefined;
    onboarding?.closeForUnload();
    this.access?.refresh();
    const quickAddSettlements: Promise<void>[] = [];
    for (const modal of this.quickAdds) {
      const pending = modal.closeForUnload();
      if (pending) quickAddSettlements.push(pending.then(({ id, text }) => {
        const draft = this.recoveryDrafts.get(id);
        if (draft && text) draft.text = text;
        else this.recoveryDrafts.delete(id);
      }));
    }
    for (const modal of this.notePrompts) modal.close();
    this.access?.dispose();
    this.immersiveCapture?.close();
    this.noteImmersion?.close();
    this.noteImmersionAction?.remove();
    if (this.dataLoaded) {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
        if (leaf.view instanceof TangrowSidebar) leaf.view.flushWritingDraft();
      }
    }
    this.alive = false;
    this.queuedTaskFiles.length = 0;
    this.taskReads.clear();
    clearTimeout(this.taskLabelRefresh);
    if (this.dataLoaded) {
      this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.detach());
      this.app.workspace.getLeavesOfType(REPORT_VIEW_TYPE).forEach((leaf) => leaf.detach());
      this.app.workspace.getLeavesOfType(CAPTURE_VIEW_TYPE).forEach((leaf) => leaf.detach());
      this.app.workspace.getLeavesOfType(TASKS_VIEW_TYPE).forEach((leaf) => leaf.detach());
      this.app.workspace.getLeavesOfType(ENGINE_REVIEW_VIEW_TYPE).forEach((leaf) => leaf.detach());
      void this.persist(true).catch((error) => console.error('Tangrow save failed', error));
      const pending = [...quickAddSettlements, ...this.inlineTaskSettlements];
      if (pending.length) {
        // Checkpoint now and reconcile in-flight submissions before the next instance reads data.json.
        void this.persist(true, Promise.all(pending))
          .catch((error) => console.error('Tangrow save failed', error));
      }
      this.app.workspace.iterateAllLeaves((leaf) => leaf.view.containerEl.removeClass('tangrow-wide'));
    }
    window.clearTimeout(this.scratchTimer);
    window.clearTimeout(this.refreshTimer);
    window.clearTimeout(this.activityTimer);
    this.lastActivityEvent = null;
    this.listeners.clear();
    this.composerListeners.clear();
    this.recoveryListeners.clear();
  }

  t(source: string, values?: TranslationValues): string { return translate(this.settings.language, source, values); }
  error(error: unknown): string {
    if (error instanceof SupportFolderConflictError) return this.t('The companion folder {support} must not equal or contain the content folder {content}.', { support: error.supportFolder, content: error.contentFolder });
    return describeError(this.settings.language, error);
  }

  openActivationSettings(): void {
    if (!openActivationSettings(this.app, this.manifest.id)) {
      new Notice(this.t('Open Settings → Tangrow → Activation and updates.'));
    }
  }

  requireAccess(): boolean {
    if (this.access.canUse()) return true;
    this.access.refresh();
    new Notice(this.t('Activate Tangrow to use this feature.'));
    this.openActivationSettings();
    return false;
  }

  private registerAccessCommand(command: Pick<Command, 'id' | 'name' | 'callback' | 'checkCallback'>): void {
    const { callback, checkCallback, id } = command;
    if (checkCallback) {
      this.addCommand({ ...command, checkCallback: checking => {
        if (id === 'toggle-note-immersion' && this.noteImmersion) {
          if (!checking) this.toggleNoteImmersion();
          return true;
        }
        if (this.access.canUse()) return checkCallback(checking);
        // Stay listed only where the command would otherwise run, then ask for activation instead of running it.
        if (!checkCallback(true)) return false;
        if (!checking) this.requireAccess();
        return true;
      } });
    } else {
      // The task view opens read-only without activation, like browsing the sidebar. Opening the companion or the
      // proposal review stays available too: the review hosts undo and results, which are always allowed.
      this.addCommand({ ...command, callback: () => { if (id === 'open-companion' || id === 'open-tasks' || id === 'open-engine-review' || this.requireAccess()) callback?.(); } });
    }
  }

  private registerCommands(): void {
    if (this.commandsRegistered) {
      for (const id of ['quick-add', 'new-note', 'new-task', 'new-project', 'new-card', 'open-assistant', 'open-companion', 'open-report', 'open-tasks', 'open-capture-window', 'open-immersive-capture', 'toggle-note-immersion', ...JOURNAL_PERIODS.map((period) => `open-${period}-note`), 'setup-bases', 'migrate-companion-folder', 'quick-capture', 'pin-note', 'open-engine-review', 'export-agent-contract', 'ai-ask', 'ai-daily-review', 'ai-sort-inbox', 'ai-distill-note', 'ai-weekly-review', 'ai-monthly-review', 'ai-task-review', 'ai-project-brief', 'ai-project-plan', 'engine-wiki-compile', 'engine-wiki-pause', 'engine-dev-echo', 'flomo-sync']) this.removeCommand(id);
    }
    this.registerAccessCommand({ id: 'open-companion', name: this.t('Open companion'), callback: () => { void this.openSidebar({ reveal: true }).catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'quick-add', name: this.t('Quick add'), callback: () => this.openQuickAdd() });
    for (const [id, name, kind] of [['new-note', 'New note', 'note'], ['new-task', 'New task', 'task'], ['new-project', 'New project', 'project']] as const) {
      this.registerAccessCommand({ id, name: this.t(name), callback: () => this.openQuickAdd(kind) });
    }
    this.registerAccessCommand({ id: 'new-card', name: this.t('New card'), checkCallback: (checking) => {
      if (!this.settings.knowledgeEnabled) return false;
      if (!checking) this.openQuickAdd('card');
      return true;
    } });
    this.registerAccessCommand({ id: 'open-assistant', name: this.bot?.tab?.command ?? this.t('Open assistant'), callback: () => { void this.openAssistant().catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'open-report', name: this.t('Open report'), callback: () => { void this.openReport().catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'open-tasks', name: this.t('Open tasks'), callback: () => { void this.openTasks().catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'setup-bases', name: this.t('Set up companion Bases'), callback: () => { void this.setup().catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'migrate-companion-folder', name: this.t('Move companion folder to 99-Tangrow'), callback: () => { void this.migrateCompanionFolder().catch((error) => new Notice(this.error(error))); } });
    const captureWindow = (): void => { void this.openCaptureWindow().catch((error) => new Notice(this.error(error))); };
    this.registerAccessCommand({ id: 'quick-capture', name: this.t('Quick capture'), callback: captureWindow });
    this.registerAccessCommand({ id: 'open-capture-window', name: this.t('Open capture window'), callback: captureWindow });
    this.registerAccessCommand({ id: 'open-immersive-capture', name: this.t('Immersive capture'), callback: () => this.openImmersiveCapture() });
    this.registerAccessCommand({ id: 'toggle-note-immersion', name: this.t('Toggle immersive writing'), checkCallback: (checking) => {
      if (!this.app.workspace.getActiveViewOfType(MarkdownView)) return false;
      if (!checking) this.toggleNoteImmersion();
      return true;
    } });
    for (const period of JOURNAL_PERIODS) {
      this.registerAccessCommand({ id: `open-${period}-note`, name: this.t(JOURNAL_LABELS[period]), callback: () => {
        void this.openPeriodicNote(period).catch((error) => new Notice(this.error(error)));
      } });
    }
    this.registerAccessCommand({ id: 'pin-note', name: this.t('Pin or unpin current note'), checkCallback: (checking) => {
      if (!this.activeMarkdown()) return false;
      if (!checking) void this.action('toggle-pin').catch((error) => new Notice(this.error(error)));
      return true;
    } });
    this.registerAccessCommand({ id: 'flomo-sync', name: this.t('Sync from flomo'), callback: () => { void this.syncFlomo().catch((error) => new Notice(this.error(error))); } });
    this.registerAccessCommand({ id: 'open-engine-review', name: this.t('Open proposals to confirm'), callback: () => { void this.openEngineReview().catch((error) => new Notice(this.error(error))); } });
    this.addCommand({ id: 'export-agent-contract', name: this.t('Export collaboration contract'), callback: () => {
      void this.exportAgentContract().then((path) => new Notice(this.t('Collaboration contract exported to {path}.', { path })))
        .catch((error) => new Notice(this.error(error)));
    } });
    const organizing = (task: OrganizeTaskId, path: () => string | null | undefined) => (checking: boolean): boolean => {
      if (!this.settings.aiEnabled) return false;
      const target = path();
      if (target === undefined) return false;
      if (!checking) void this.runOrganizeTask(task, target).catch((error) => new Notice(this.error(error)));
      return true;
    };
    this.registerAccessCommand({ id: 'ai-daily-review', name: this.t('Start today\'s review with AI'), checkCallback: organizing('daily-review', () => null) });
    this.registerAccessCommand({ id: 'ai-sort-inbox', name: this.t('Sort the inbox with AI'), checkCallback: organizing('para-file', () => null) });
    this.registerAccessCommand({ id: 'ai-ask', name: this.t('Ask AI about this note or selection'), checkCallback: (checking) => {
      const source = this.chatSourceFromEditor();
      if (!source || !this.aiReady()) return false;
      if (!checking) void this.askAi(source).catch((error) => new Notice(this.error(error)));
      return true;
    } });
    this.registerAccessCommand({ id: 'ai-distill-note', name: this.t('Distill cards from this note with AI'), checkCallback: organizing('distill-cards', () => this.activeMarkdown()?.path) });
    this.registerAccessCommand({ id: 'ai-weekly-review', name: this.t('Write this week\'s review with AI'), checkCallback: organizing('weekly-review', () => null) });
    this.registerAccessCommand({ id: 'ai-monthly-review', name: this.t('Write this month\'s review with AI'), checkCallback: organizing('monthly-review', () => null) });
    this.registerAccessCommand({ id: 'ai-task-review', name: this.t('Review open tasks with AI'), checkCallback: organizing('task-review', () => null) });
    const projectNote = (): string | undefined => {
      const file = this.activeMarkdown();
      return file && this.projectFor(file.path)?.notePath ? file.path : undefined;
    };
    this.registerAccessCommand({ id: 'ai-project-brief', name: this.t('Brief me on this project with AI'), checkCallback: organizing('project-brief', projectNote) });
    this.registerAccessCommand({ id: 'ai-project-plan', name: this.t('Break this project down with AI'), checkCallback: organizing('project-plan', projectNote) });
    this.registerAccessCommand({ id: 'engine-wiki-compile', name: this.t('Compile Wiki'), callback: () => { void this.runWikiCompile().catch((error) => new Notice(this.error(error))); } });
    this.addCommand({ id: 'engine-wiki-pause', name: this.t('Pause Wiki compilation'), checkCallback: (checking) => {
      if (!this.wiki.running) return false;
      if (!checking) this.stopWikiCompile();
      return true;
    } });
    if (DEV_TASKS) {
      this.registerAccessCommand({ id: 'engine-dev-echo', name: this.t('Run organizing echo test on current note'), checkCallback: (checking) => {
        if (!this.activeMarkdown()) return false;
        if (!checking) void this.runDevEcho().catch((error) => new Notice(this.error(error)));
        return true;
      } });
    }
    this.commandsRegistered = true;
  }

  private async localizeManagedFiles(previousLanguage: Locale): Promise<number> {
    if (!this.alive || !hasValidSupportFolder(this.settings)) return 0;
    let updated = 0;
    for (const change of managedFileTranslations(this.settings, previousLanguage)) {
      const file = this.app.vault.getAbstractFileByPath(`${this.settings.supportFolder}/${change.filename}`);
      if (!(file instanceof TFile) || change.previous === change.next) continue;
      // An untouched earlier release is generated output too; it moves straight to the current version.
      const known = [change.previous, ...change.legacy];
      if (matchingGeneratedVersion(change.filename, await this.app.vault.cachedRead(file), known, parseYaml) === undefined) continue;
      if (!this.alive) break;
      await this.app.vault.process(file, (content) => {
        if (!this.alive) return content;
        if (matchingGeneratedVersion(change.filename, content, known, parseYaml) === undefined) return content;
        updated++;
        return change.next;
      });
    }
    return updated;
  }

  async setLanguage(language: Locale, options?: { localizeManagedFiles?: boolean }): Promise<void> {
    if (language !== 'zh-CN' && language !== 'en') throw new Error('Unsupported language.');
    await this.exclusive(async () => {
      const previous = this.settings.language;
      if (previous === language) return;
      this.settings.language = language;
      try { await this.persist(); } catch (error) { this.settings.language = previous; this.notifyAfterRollback(); throw error; }
      if (!this.alive) return;
      try { if (options?.localizeManagedFiles !== false) await this.localizeManagedFiles(previous); }
      finally {
        if (this.alive) {
          if (this.commandsRegistered) this.registerCommands();
          if (this.ribbon) setTooltip(this.ribbon, this.t('Open Tangrow'));
          this.bindNoteImmersionAction();
          for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            if (leaf.view instanceof TangrowSidebar) leaf.view.refreshLanguage();
          }
          for (const leaf of this.app.workspace.getLeavesOfType(REPORT_VIEW_TYPE)) {
            if (leaf.view instanceof TangrowReport) leaf.view.refreshLanguage();
          }
          for (const leaf of this.app.workspace.getLeavesOfType(CAPTURE_VIEW_TYPE)) {
            if (leaf.view instanceof TangrowCapture) leaf.view.refreshLanguage();
          }
          for (const leaf of this.app.workspace.getLeavesOfType(TASKS_VIEW_TYPE)) {
            if (leaf.view instanceof TangrowTasks) leaf.view.refreshLanguage();
          }
          this.notify();
        }
      }
    });
  }

  async openSidebar({ reveal = false }: { reveal?: boolean } = {}): Promise<void> {
    const { workspace } = this.app;
    const mobile = Platform.isMobileApp;
    const leaf = await workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: false, reveal: !mobile });
    if (this.alive && mobile && reveal) await workspace.revealLeaf(leaf);
  }
  openOnboarding(onStartup = false): void {
    if (!this.alive || this.onboardingModal) return;
    const modal = new OnboardingModal(this, () => {
      if (this.onboardingModal !== modal) return;
      this.onboardingModal = undefined;
      if (onStartup && !this.onboardingCompleted && this.settings.autoOpen) {
        void this.openSidebar().catch((error) => new Notice(this.error(error)));
      }
    });
    this.onboardingModal = modal;
    modal.open();
  }
  async finishOnboarding(): Promise<void> {
    const modal = this.onboardingModal;
    await this.exclusive(async () => {
      if (!this.alive || this.onboardingCompleted) return;
      this.onboardingCompleted = true;
      try { await this.persist(); }
      catch (error) { this.onboardingCompleted = false; throw error; }
    });
    if (!this.alive || this.onboardingModal !== modal) return;
    const leaf = await this.app.workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: false });
    if (!this.alive || this.onboardingModal !== modal) return;
    if (leaf.view instanceof TangrowSidebar) leaf.view.showSection('captures');
    // The first-run guide can be hosted in Obsidian's separate Settings window.
    modal?.close();
    closeNativeSettings(this.app);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }
  assistantEntry() { return this.bot?.tab ?? undefined; }
  async openAssistant(): Promise<void> {
    if (this.bot?.tab) return this.bot.tab.open();
    const leaf = await this.app.workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: true });
    if (leaf.view instanceof TangrowSidebar) leaf.view.showSection('ai');
  }
  /** Opens the AI panel with a new conversation about a note or a selected passage (docs/AI-WORKSPACE.md 3.3). */
  async askAi(source: ChatSource): Promise<void> {
    if (this.bot?.tab) return this.bot.tab.open(source);
    const leaf = await this.app.workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: true });
    if (leaf.view instanceof TangrowSidebar) leaf.view.askAi(source);
  }
  /** The open Markdown note, or the passage selected in it, as a conversation source. */
  private chatSourceFromEditor(): ChatSource | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file;
    if (!view || !file || file.extension !== 'md') return null;
    const selection = view.getMode() === 'source' ? view.editor.getSelection().trim() : '';
    const heading = selection ? this.headingAbove(file, view.editor.getCursor('from').line) : undefined;
    return { path: file.path, name: file.basename, ...(selection ? { focus: selection } : {}), ...(heading ? { section: heading.heading } : {}) };
  }
  openQuickAdd(kind: QuickKind = 'capture', text = '', source?: CardSource): void {
    const modal = new QuickAddModal(this, kind, text, source, () => this.quickAdds.delete(modal));
    this.quickAdds.add(modal);
    modal.open();
  }
  async openCardFromCapture(path: string, beforeOpen?: () => boolean): Promise<boolean> {
    if (!this.alive || !this.requireAccess()) return false;
    if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
    const { file, body, fields } = await this.readCaptureSource(path);
    if (!this.alive || !this.requireAccess()) return false;
    if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
    const heading = /^# ([^\r\n]+)(?:\r?\n|$)/.exec(body);
    const duplicateTitle = heading && (heading[1] === file.basename || heading[1] === file.basename.replace(/ \(\d+\)$/, ''));
    const text = duplicateTitle ? body.slice(heading[0].length).replace(/^(?:\r?\n)+/, '') : body;
    if (beforeOpen && !beforeOpen()) return false;
    this.openQuickAdd('card', `${file.basename}\n\n${text}`, { path, captureFile: file, capturePending: captureCanBeMarkedProcessed(fields) });
    return true;
  }
  openNewHub(): void {
    if (!this.alive || !this.requireAccess()) return;
    if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
    this.openNotePrompt('New hub', 'Hub title', (title) => this.createHub(title));
  }
  private openNotePrompt(title: string, placeholder: string, submit: (value: string) => Promise<void>): void {
    const modal = new PromptModal(this.app, title, placeholder, submit, this.settings.language, () => this.notePrompts.delete(modal));
    this.notePrompts.add(modal);
    modal.open();
  }
  openCaptureWindow(): Promise<void> { return revealCaptureWindow(this.app, this); }
  openImmersiveCapture(): void {
    if (this.immersiveCapture) { this.immersiveCapture.contentEl.querySelector('textarea')?.focus(); return; }
    this.noteImmersion?.close();
    this.immersiveCapture = new ImmersiveCapture(this, () => { this.immersiveCapture = undefined; });
    this.immersiveCapture.open();
  }

  toggleNoteImmersion(view = this.app.workspace.getActiveViewOfType(MarkdownView)): void {
    if (this.noteImmersion) { this.noteImmersion.close(); return; }
    if (!view || !this.requireAccess()) return;
    this.noteImmersion = new NoteImmersion(view, this, () => { this.noteImmersion = undefined; });
  }

  private bindNoteImmersionAction(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView)
      ?? this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit)?.view;
    if (view === this.noteImmersionActionView && this.noteImmersionAction) {
      setTooltip(this.noteImmersionAction, this.t('Toggle immersive writing'));
      return;
    }
    this.noteImmersionAction?.remove();
    this.noteImmersionAction = undefined;
    this.noteImmersionActionView = undefined;
    if (view instanceof MarkdownView && typeof view.addAction === 'function') {
      this.noteImmersionAction = view.addAction('expand', this.t('Toggle immersive writing'), () => this.toggleNoteImmersion(view));
      this.noteImmersionActionView = view;
    }
  }

  async openPeriodicNote(period: JournalPeriod, date = dayKey(), immersive = false): Promise<void> {
    const path = await this.ensurePeriodicNote(period, date);
    if (!this.alive) return;
    await this.openNote(path);
    this.bindNoteImmersionAction();
    if (immersive && !this.noteImmersion) this.toggleNoteImmersion();
  }

  private async ensurePeriodicNote(period: JournalPeriod, date: string): Promise<string> {
    const path = journalPath(this.settings, period, date, (value, pattern) => dateTime(value).format(pattern));
    const templatePath = this.settings.journalTemplates[period];
    const interval = journalInterval(period, date);
    await this.exclusive(async () => {
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing) {
        if (!(existing instanceof TFile)) throw new Error('The journal path is occupied by a folder.');
        return;
      }
      let content = defaultJournal(interval);
      if (templatePath) {
        const template = this.app.vault.getAbstractFileByPath(templatePath);
        if (!(template instanceof TFile) || template.extension !== 'md') throw new Error('Choose an existing Markdown journal template.');
        content = journalTemplate(await this.app.vault.read(template), interval);
      }
      await this.ensureFolder(path.slice(0, path.lastIndexOf('/')));
      const latest = this.app.vault.getAbstractFileByPath(path);
      if (!latest) await this.app.vault.create(path, content);
      else if (!(latest instanceof TFile)) throw new Error('The journal path is occupied by a folder.');
    });
    return path;
  }

  async updateJournalSettings(period: JournalPeriod, format?: string, template?: string): Promise<void> {
    await this.exclusive(async () => {
      if (!JOURNAL_PERIODS.includes(period)) throw new Error('Unknown journal period.');
      await this.applyPeriodicSettings({
        formats: { [period]: format ?? journalFormat(this.settings, period) },
        templates: { [period]: template ?? this.settings.journalTemplates[period] }
      });
    });
  }

  async updatePeriodicSettings(patch: PeriodicSettingsPatch): Promise<void> {
    await this.exclusive(() => this.applyPeriodicSettings(patch));
  }

  private async applyPeriodicSettings(patch: PeriodicSettingsPatch): Promise<void> {
    const previous = this.settings;
    const next = { ...previous, journalFormats: { ...previous.journalFormats }, journalTemplates: { ...previous.journalTemplates } };
    if (patch.journalFolder !== undefined) next.journalFolder = safeFolder(patch.journalFolder);
    const folderChanged = next.journalFolder !== previous.journalFolder;
    if (folderChanged) {
      if (!(this.app.vault.getAbstractFileByPath(next.journalFolder) instanceof TFolder)) throw new Error('Choose an existing folder.');
      validateFolderSettings(next);
    }

    const date = dayKey();
    for (const period of JOURNAL_PERIODS) {
      const format = patch.formats?.[period];
      if (format !== undefined) {
        if (period === 'daily') next.journalFormat = format;
        else next.journalFormats[period] = format;
      }
      if (folderChanged || format !== undefined) {
        previewJournalPath(next, period, date, (value, pattern) => dateTime(value).format(pattern));
      }
      const template = patch.templates?.[period];
      if (template !== undefined) {
        const path = template.trim() ? safeFolder(template) : '';
        if (path) {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile) || file.extension !== 'md') throw new Error('Choose an existing Markdown journal template.');
        }
        next.journalTemplates[period] = path;
      }
    }

    this.settings = next;
    try { await this.persist(); }
    catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
    this.notify();
  }
  async openReport(): Promise<void> { await this.revealReport({ page: 'overview' }); }
  async openCardReport(filter?: CardFilter): Promise<void> {
    await this.revealReport(this.settings.knowledgeEnabled ? { page: 'cards', filter } : { page: 'overview' });
  }
  private async revealReport(destination: ReportDestination): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(REPORT_VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getLeaf('tab');
    if (!existing) await leaf.setViewState({ type: REPORT_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof TangrowReport) leaf.view.navigate(destination);
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  subscribeComposer(listener: () => void): () => void { this.composerListeners.add(listener); return () => this.composerListeners.delete(listener); }
  subscribeRecoveryDrafts(listener: () => void): () => void { this.recoveryListeners.add(listener); return () => this.recoveryListeners.delete(listener); }
  private updateRecentOpened(paths: string[]): void {
    if (JSON.stringify(paths) === JSON.stringify(this.recentOpened)) return;
    this.recentOpened = paths;
    this.cachedSnapshot = null;
    this.scheduleComposerSave();
  }
  private notify(): void {
    if (!this.alive) return;
    this.refreshAgentContract();
    ownerBot: this.bot?.followUps?.observeScope(this.settings);
    this.cachedSnapshot = null;
    this.applyWidths();
    // One view failing to refresh must not leave the others showing stale state.
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.error('Tangrow view refresh failed', error); }
    }
  }
  /** After a failed write is undone, views that rendered the unsaved value must show the restored one. */
  private notifyAfterRollback(): void {
    // The caller rethrows the write error, which must not be replaced by a refresh error.
    try { this.notify(); } catch (error) { console.error('Tangrow view refresh failed', error); }
  }
  private scheduleRefresh(): void {
    window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => this.notify(), 180);
  }
  private persistenceCoordinator(): PersistenceCoordinator {
    const app = this.app as unknown as Record<symbol, PersistenceCoordinator | undefined>;
    return app[PERSISTENCE_COORDINATOR] ??= { tail: Promise.resolve() };
  }
  private persistenceSnapshot(): SavedData {
    return structuredClone({ version: 5, settings: this.settings, onboardingCompleted: this.onboardingCompleted, focus: this.focus, scratch: this.scratch, composer: this.composer, submissions: this.submissions, recoveryDrafts: [...this.recoveryDrafts.values()], captureUriIds: this.captureUriIds, recentOpened: this.recentOpened, activity: this.editingActivity, cardReviews: [...this.cardReviews.values()], tasksSince: this.tasksSince, tagPreferences: this.tagPrefs, taskViewState: this.taskViewPrefs, engine: this.engine.toJSON(), flomo: this.flomo });
  }
  private saveSnapshot(target?: 'bot' | 'both', engineWrite = false): Promise<void> {
    const snapshot = this.persistenceSnapshot();
    if (this.localHistory) return this.localHistory.save(snapshot, target, clean => this.saveData(clean));
    if (this.protectEntries) return this.protectEntries(snapshot, engineWrite, clean => this.saveData(clean));
    return this.saveData(snapshot);
  }
  /** Persists engine records; rejects unless this instance actually wrote them, so no file is touched unrecorded. */
  private async persistEngine(target?: 'bot' | 'both'): Promise<void> {
    this.localHistory?.requireReadable();
    await this.persist(false, undefined, { target });
    if (!this.alive || this.persistenceCoordinator().owner !== this.persistenceOwner) throw new Error('Tangrow could not complete this action.');
  }
  /** Identifies this device for change set ownership; shared by every vault on the device. */
  private engineDevice(): string {
    if (this.engineDeviceId) return this.engineDeviceId;
    const key = 'tangrow:engine-device:v1';
    try {
      const storage = window.localStorage;
      let id = storage.getItem(key);
      if (!id) { id = crypto.randomUUID(); storage.setItem(key, id); }
      this.engineDeviceId = id;
    } catch { this.engineDeviceId = 'local'; }
    return this.engineDeviceId;
  }
  private async recoverEngine(): Promise<void> {
    try {
      const resumed = await this.engine.recover();
      if (resumed.length && this.alive) new Notice(this.t('Finished {count} interrupted organizing changes.', { count: resumed.length }));
    } catch (error) { if (this.alive) new Notice(this.error(error)); }
  }
  async openEngineReview(proposalId?: string): Promise<void> {
    const workspace = this.app.workspace;
    const existing = workspace.getLeavesOfType(ENGINE_REVIEW_VIEW_TYPE)[0];
    const leaf = existing ?? workspace.getRightLeaf(false) ?? workspace.getLeaf('tab');
    await leaf.setViewState({ type: ENGINE_REVIEW_VIEW_TYPE, active: true, state: proposalId ? { proposal: proposalId } : {} });
    await workspace.revealLeaf(leaf);
  }
  /** Development-only echo task: one note in, one append to today's Journal out, through the full review flow. */
  async runDevEcho(): Promise<void> {
    this.localHistory?.requireReadable();
    if (!DEV_TASKS || !this.requireAccess()) return;
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    const note = this.activeMarkdown();
    if (!note) throw new Error('Open a Markdown note first.');
    const day = dayKey();
    const journal = journalPath(this.settings, 'daily', day, (value, pattern) => dateTime(value).format(pattern));
    let context: Awaited<ReturnType<typeof selectEchoContext>>;
    try {
      context = await selectEchoContext(this.engineHost, note.path, journal, () => {
        const parts = splitNote(defaultJournal(journalInterval('daily', day)));
        return { fields: parts.fields ?? {}, body: parts.body };
      }, {
        index: this.knowledge.ready(),
        exclusions: this.engineExclusions()
      });
    } catch (error) {
      if (!(error instanceof ContextError)) throw error;
      if (error.code === 'source-excluded') throw new Error('This note is excluded from AI features.');
      if (error.code === 'over-budget') {
        new Notice(this.t('The note data is too large for this run: about {needed} tokens, limit {available}.',
          { needed: error.detail.needed ?? 0, available: error.detail.available ?? 0 }));
        return;
      }
      throw error;
    }
    const config = this.aiProviderConfig('fast');
    const service = this.serviceLabel(config);
    // Section 9.1: nothing leaves the vault until the user has seen what goes where.
    if (!(await new SendPreviewModal(this.app, context.selection.preview, service, this.settings.language).ask()).send) return;
    if (!this.alive || !this.requireAccess()) return;
    const provider = this.providerFactory(config);
    new Notice(this.t('Running the echo test…'));
    const stored = await this.engine.run({
      task: createEchoTask(context), plan: context.plan, provider, todayJournal: journal,
      usageContext: { provider: isAgentConfig(config) ? config.agent : config.preset, tier: 'fast' }
    });
    if (!this.alive) return;
    if (!stored) { new Notice(this.t('The model suggested no changes.')); return; }
    await this.openEngineReview(stored.proposal.id);
  }
  /** Section 9.2: companion, archive, report exclusions and the folders excluded from AI in settings. */
  private engineExclusions(): ContextExclusions {
    return {
      supportFolder: this.settings.supportFolder, archiveFolder: this.settings.archiveFolder,
      reportExcludedFolders: this.settings.reportExcludedFolders, aiExcludedFolders: this.settings.aiExcludedFolders
    };
  }
  wikiPendingCount(): Promise<number> { return this.wiki.pendingCount(); }
  wikiStatus(): { running: boolean; tokens: number } { return this.wiki.status(); }
  stopWikiCompile(): void { this.wiki.stop(); }
  async runWikiCompile(): Promise<void> {
    this.localHistory?.requireReadable();
    if (this.alive && this.requireAccess()) await this.wiki.run();
  }
  /** Current collaboration description, with no side effects or connection details. */
  getAgentContract(): ReturnType<typeof buildAgentContract> { return buildAgentContract(this.settings); }

  private externalProposalScope(): string {
    return JSON.stringify([agentContractPaths(this.settings), this.settings.reportExcludedFolders, this.settings.aiExcludedFolders]);
  }

  private externalProposalFolder(): string | null {
    return this.alive && hasValidSupportFolder(this.settings) ? `${this.settings.supportFolder}/proposals` : null;
  }

  private scanExternalProposals(path?: string): void {
    if (this.localHistory?.readable === false) return;
    if (!this.externalInboxReady || !this.externalLinksReady || !this.alive) return;
    const folder = this.externalProposalFolder();
    if (!folder || (path && path !== folder && !isExternalProposalPath(folder, path))) return;
    void this.externalInbox.scan().catch(() => console.warn('Tangrow could not scan external proposals.'));
  }

  private refreshAgentContract(): void {
    const paths = JSON.stringify(agentContractPaths(this.settings));
    if (paths === this.lastContractPaths) return;
    this.lastContractPaths = paths;
    if (this.app.vault.getAbstractFileByPath(AGENT_CONTRACT_PATH) && hasValidSupportFolder(this.settings)) {
      void this.agentContractFile.sync(this.settings).then(async (published) => {
        const folder = this.externalProposalFolder();
        if (published && folder && this.lastContractPaths === paths) await this.ensureFolder(folder);
        this.scanExternalProposals();
      }).catch(() => {
        if (this.lastContractPaths === paths) this.lastContractPaths = undefined;
        console.warn('Tangrow could not update the collaboration contract.');
      });
    }
    this.scanExternalProposals();
  }

  private async publishAgentContract(): Promise<boolean> {
    validateFolderSettings(this.settings);
    const published = await this.agentContractFile.sync(this.settings, true);
    if (published && this.alive) {
      const folder = this.externalProposalFolder();
      if (folder) await this.ensureFolder(folder);
      this.scanExternalProposals();
    }
    return published;
  }

  async exportAgentContract(): Promise<string> {
    return this.exclusive(async () => {
      if (!(await this.publishAgentContract())) throw new Error('The collaboration contract path is occupied by a file Tangrow did not generate.');
      return AGENT_CONTRACT_PATH;
    });
  }
  /**
   * Existing projects, areas and resources for PARA filing (PARA 4.2, 4.3): only folders and notes that exist. A note filed
   * with a project note at the project root goes to the inbox, as in manual processing: beside it, it would be another project.
   */
  private paraDestinations(): ParaDestination[] {
    const projects = captureProjectFiles(this.app, this.settings).map((file): ParaDestination => ({
      kind: 'project', title: file.basename, folder: captureProjectNoteFolder(this.settings, file.path) ?? this.settings.inboxFolder, notePath: file.path
    }));
    const filing = captureFilingEntries(this.app, this.settings).map((entry): ParaDestination => ({
      kind: entry.kind, title: entry.path.replace(/^.*\//u, '').replace(/\.md$/iu, ''), folder: entry.folder, notePath: entry.notePath,
      ...(entry.kind === 'area' && entry.entryType === 'note' ? { areaMember: true } : {})
    }));
    return [...projects, ...filing];
  }
  /**
   * Runs an organizing task (docs/AI-ENGINE.md 8.1–8.4): context, send preview (or a trusted run), model, proposal,
   * review. Needs access and AI settings; never writes notes before the user applies. `path` is the capture or note
   * to work on; filing without one sorts the inbox, and the daily review takes none.
   */
  async runOrganizeTask(taskId: OrganizeTaskId, path: string | null, target: OrganizeFocus = {}): Promise<boolean> {
    const working: Record<OrganizeTaskId, string> = {
      'para-file': path ? 'Filing the capture…' : 'Sorting the inbox…', 'distill-cards': 'Distilling cards…',
      'daily-review': 'Drafting today\'s review…', 'connect-card': 'Finding card connections…',
      'wiki-compile': 'Compiling the Wiki…', 'weekly-review': 'Drafting this week\'s review…', 'monthly-review': 'Drafting this month\'s review…',
      'task-review': 'Reviewing open tasks…', 'project-brief': 'Briefing you on the project…', 'project-plan': 'Breaking the project down…'
    };
    const outcome = await this.organize(taskId, path, { ...target, onStep: (step) => { if (step.step === 'generating') new Notice(this.t(working[taskId])); } });
    if (outcome.state === 'cancelled') return false;
    if (!this.alive) return true;
    if (outcome.state === 'empty') { new Notice(this.t(READ_ONLY_TASKS.has(taskId) ? 'The model found nothing to report.' : 'The model suggested no changes.')); return true; }
    await this.openEngineReview(outcome.proposalId ?? undefined);
    return true;
  }
  /**
   * The steps of an organizing run without opening the review, for the AI panel (docs/AI-ENGINE.md 16.4): context
   * and send preview, then the model. `cancelled` means nothing was sent (no access, preview declined, over budget,
   * or stopped before the request); a stop during the request rejects with the provider's `aborted` error.
   */
  async organize(taskId: OrganizeTaskId, path: string | null, options: OrganizeFocus & { signal?: AbortSignal; onStep?: (step: OrganizeStep) => void } = {}): Promise<OrganizeOutcome> {
    this.localHistory?.requireReadable();
    const cancelled: OrganizeOutcome = { state: 'cancelled', proposalId: null };
    if (!this.alive || !this.requireAccess()) return cancelled;
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    if (this.chatInFlight) throw new Error('Another AI request is still running. Try again when it finishes.');
    // Text of an excluded note must not go out through an answer that drew on it (docs/AI-WORKSPACE.md 4.4).
    // Read as written now, unsaved editor text included: an opt-out typed but not saved counts (section 9).
    const focusCheck = async (): Promise<void> => {
      if (!options.hint) return;
      if (!(await this.allowedAsWritten(options.hintPaths?.() ?? []))) throw new Error('A note this answer drew on is now excluded from AI, so the answer cannot be sent as a hint.');
    };
    await focusCheck();
    if (taskId === 'wiki-compile') {
      // The Wiki runs its own batch (queue, topic confirmation, several requests); the panel follows its steps.
      const outcome = await this.wiki.run({
        ...(options.signal ? { signal: options.signal } : {}), ...(options.onStep ? { onStep: options.onStep } : {}), openReview: false,
        ...(options.scope ? { scope: options.scope } : {}), ...(options.hint ? { focus: options.hint, focusCheck } : {})
      });
      if (outcome.state === 'nothing') throw new Error('No materials are waiting for the Wiki.');
      const deferred = outcome.deferred ? { deferred: outcome.deferred } : {};
      return outcome.state === 'proposal' && outcome.proposalId ? { state: 'proposal', proposalId: outcome.proposalId, ...deferred } : { state: outcome.state === 'empty' ? 'empty' : 'cancelled', proposalId: null, ...deferred };
    }
    const tier = TASK_TIERS[taskId];
    const config = this.aiProviderConfig(tier);
    const run = taskId === 'daily-review' ? await this.prepareReviewRun()
      : taskId === 'para-file' ? await this.prepareFiling(path)
      : taskId === 'connect-card' ? this.prepareConnectCard(path)
      : taskId === 'weekly-review' || taskId === 'monthly-review' ? await this.preparePeriodicReview(taskId === 'weekly-review' ? 'weekly' : 'monthly')
      : taskId === 'task-review' ? this.prepareTaskReview()
      : taskId === 'project-brief' || taskId === 'project-plan' ? this.prepareProject(taskId, path)
      : await this.prepareDistill(path, options);
    const service = this.serviceLabel(config);
    let selection: ContextSelection | null;
    try {
      selection = await confirmContext({
        select: (omit) => run.select({ loader: new ContextLoader(this.engineHost), index: this.knowledge.ready(), exclusions: this.engineExclusions(), omit }),
        preview: (preview) => new SendPreviewModal(this.app, preview, service, this.settings.language).ask(options.signal),
        // A run from a conversation answer always shows the full preview: the scope dialog names no service.
        trusted: this.settings.engineTrustedRuns && !options.hint,
        previewed: this.settings.enginePreviewedTasks.includes(taskId) && !options.hint,
        markPreviewed: () => this.markTaskPreviewed(taskId)
      });
    } catch (error) {
      if (!(error instanceof ContextError)) throw error;
      if (error.code === 'source-excluded') throw new Error('This note is excluded from AI features.');
      if (error.code === 'source-missing' && (taskId === 'connect-card' || taskId === 'project-brief' || taskId === 'project-plan')) throw new Error('The note no longer exists.');
      if (error.code === 'index-not-ready') throw new Error('The note index is still loading. Try again in a moment.');
      if (error.code === 'section-missing') throw new Error('The selected passage is no longer in this note.');
      if (error.code === 'empty') {
        throw new Error(taskId === 'connect-card' ? 'No related cards or hubs are available for this card.'
          : taskId === 'task-review' ? 'There are no open tasks to review.'
          : taskId === 'weekly-review' || taskId === 'monthly-review' ? 'There is nothing to review for this period yet.'
          : 'There is nothing to send for this task yet.');
      }
      if (error.code === 'over-budget') {
        new Notice(this.t('The note data is too large for this run: about {needed} tokens, limit {available}.',
          { needed: error.detail.needed ?? 0, available: error.detail.available ?? 0 }));
        return cancelled;
      }
      throw error;
    }
    if (!selection || !this.alive || !this.requireAccess() || options.signal?.aborted) return cancelled;
    // Before the checks below, so nothing changes between this read and the send.
    await focusCheck();
    if (!this.alive || !this.requireAccess() || options.signal?.aborted) return cancelled;
    // The preview may have stayed open while AI features were turned off; exclusions are rechecked by the last select.
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    // A conversation may have started in another window while the preview was open: one foreground request at a time.
    if (this.chatInFlight) throw new Error('Another AI request is still running. Try again when it finishes.');
    options.onStep?.({ step: 'context', notes: selection.notes.length, tokens: selection.preview.estimatedTokens, ...(run.items !== undefined ? { items: selection.notes.filter((note) => run.items!.includes(note.path)).length } : {}) });
    const task = run.task({ selection, locale: this.settings.language, now: new Date().toISOString(), id: uid, exists: (file: string) => this.engineHost.exists(file) });
    options.onStep?.({ step: 'generating', service });
    const stored = await this.engine.run({
      task, plan: selection.plan, provider: this.providerFactory(config),
      ...(run.todayJournal ? { todayJournal: run.todayJournal } : {}), ...(options.signal ? { signal: options.signal } : {}),
      usageContext: { provider: isAgentConfig(config) ? config.agent : config.preset, tier }
    });
    return stored ? { state: 'proposal', proposalId: stored.proposal.id } : { state: 'empty', proposalId: null };
  }
  /**
   * One conversation turn (docs/AI-WORKSPACE.md 4.1–4.3). Sources are read again from their current content and
   * pass the same exclusions as organizing tasks. The send preview shows when the conversation first sends notes,
   * when its sources or the connection change, or when a source newly looks like it contains instructions; a
   * follow-up over the same sources and connection goes without it. Without sources it is a plain question and no
   * note is read. Never writes notes.
   */
  async askChat(request: ChatTurnRequest): Promise<ChatTurnOutcome> {
    if (!this.alive || !this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    // Text of an excluded note must not go out again through earlier answers that drew on it (section 4.4).
    const allowed = this.aiAllowed();
    if (request.earlierPaths.some((path) => !allowed(path))) return { state: 'locked' };
    const { config, limits } = this.chatConfig(request.choice ?? null);
    const service = this.serviceLabel(config);
    const connection = JSON.stringify(isAgentConfig(config) ? [config.agent, config.model, config.workBuddyRoute ?? null] : [config.preset, config.baseUrl, config.model]);
    const bodies = new Map<string, string>();
    let selection: ContextSelection | null = null;
    let approval = request.approval;
    // Earlier turns may hold private text or repeat note text, so they are disclosed whenever a preview shows, and
    // moving them to another connection needs one even when no note is attached now.
    const history = request.history.length ? request.earlierPaths.map((path) => path.replace(/^.*\//u, '').replace(/\.md$/iu, '')) : undefined;
    const ask = (preview: ContextPreview): Promise<PreviewAnswer> => new SendPreviewModal(this.app, preview, service, this.settings.language, history).ask();
    if (request.sources.length) {
      const rule = chatContextRule(request.sources, bodies);
      const select = (omit: ReadonlySet<string>): Promise<ContextSelection> => {
        bodies.clear();
        // Nothing is trimmed (decision 5): a turn over the model's window is refused below with the estimate,
        // or gets the provider's own error, instead of a silently shortened context.
        return selectContext(rule, { loader: new ContextLoader(this.engineHost), index: this.knowledge.ready(), exclusions: this.engineExclusions(), budget: { limit: Number.POSITIVE_INFINITY }, omit });
      };
      const scope = scopeKey(request.sources);
      try {
        const first = await select(new Set());
        const flagged = first.notes.filter((note) => note.suspicious).map((note) => note.path);
        const same = approval?.scope === scope && approval.connection === connection && flagged.every((path) => approval!.suspicious.includes(path));
        selection = same ? first : await confirmContext({
          select, preview: ask,
          trusted: false, previewed: false, markPreviewed: async () => undefined
        });
      } catch (error) {
        if (!(error instanceof ContextError)) throw error;
        // Only a note that already went out locks the conversation; one just added can simply be removed.
        if (error.code === 'source-excluded') {
          if (error.detail.path && request.earlierPaths.includes(error.detail.path)) return { state: 'locked' };
          throw new Error('A source is excluded from AI features. Remove it and ask again.');
        }
        if (error.code === 'source-missing') throw new Error('A source no longer exists. Remove it and ask again.');
        if (error.code === 'section-missing') throw new Error('The selected passage is no longer in this note. Remove it or add the whole note.');
        if (error.code === 'index-not-ready') throw new Error('The note index is still loading. Try again in a moment.');
        throw error;
      }
      if (!selection) return { state: 'cancelled' };
      approval = { scope, connection, service, suspicious: selection.notes.filter((note) => note.suspicious).map((note) => note.path) };
    } else if (history && approval?.connection !== connection) {
      const tokens = estimateTokens(request.history.map((entry) => `${entry.question}\n${entry.answer}`).join('\n'));
      const answer = await ask({ notes: [], blocks: [], titleOnly: [], trimmed: [], missing: [], omitted: [], targets: [], estimatedTokens: tokens, available: Number.POSITIVE_INFINITY });
      if (!answer.send) return { state: 'cancelled' };
      approval = { scope: scopeKey([]), connection, service, suspicious: [] };
    }
    // A plain question needs no preview, but its connection is remembered: the turn goes out again with follow-ups.
    approval ??= { scope: scopeKey([]), connection, service, suspicious: [] };
    if (!this.alive || !this.access.canUse() || request.signal.aborted) return { state: 'cancelled' };
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    // An earlier source left the source list, so it is not read again this turn; its answers still go out with the
    // history. Its opt-out is read from the text as it is now, unsaved edits included, as the context reader does.
    if (!(await this.allowedAsWritten(request.currentEarlierPaths?.() ?? request.earlierPaths))) return { state: 'locked' };
    if (!this.alive || request.signal.aborted) return { state: 'cancelled' };
    // Exclusions may have changed while the preview was open: neither earlier answers nor the notes read for this
    // turn may carry an excluded note out.
    const current = this.aiAllowed();
    if ((request.currentEarlierPaths?.() ?? request.earlierPaths).some((path) => !current(path))) return { state: 'locked' };
    if (selection?.notes.some((note) => !current(note.path))) throw new Error('A source is excluded from AI features. Remove it and ask again.');
    // A note read for this turn that moved while the preview was open may now be excluded, and another note may hold
    // its old path; the turn is not sent, and the next one reads the sources where they are now.
    const moved = (request.currentSources && scopeKey(request.currentSources()) !== scopeKey(request.sources))
      || selection?.notes.some((note) => !(this.app.vault.getAbstractFileByPath(note.path) instanceof TFile));
    if (moved) throw new Error('A source moved while the preview was open. Ask again.');
    // One foreground request at a time across every panel and the command palette (docs/AI-WORKSPACE.md 4.3).
    if (this.chatInFlight || this.engine.generating) throw new Error('Another AI request is still running. Try again when it finishes.');
    const sent = selection ? sentSources(selection, request.sources, bodies) : [];
    const built = buildChatPrompt({ question: request.question, history: request.history, selection, firstTurn: request.firstTurn, locale: this.settings.language });
    // Over the window nothing is sent: the question goes back to the composer (docs/AI-WORKSPACE.md 4.6).
    const input = estimateChatTokens(built);
    const limit = inputLimit(limits);
    if (limit !== null && input > limit) throw new Error(CHAT_TOO_LONG);
    const prompt = { ...built, maxTokens: chatOutputTokens(limits, input) };
    request.onGenerating?.(service);
    this.chatInFlight = true;
    let reply: { json: unknown; usage: { input: number; output: number } | null };
    try {
      reply = await this.engine.chat(prompt, this.providerFactory(config), request.signal,
        { provider: isAgentConfig(config) ? config.agent : config.preset, tier: 'strong' });
    } finally { this.chatInFlight = false; }
    const answer = validateChatAnswer(reply.json, sent, request.firstTurn);
    return {
      state: 'answered', answer, approval, ...(reply.usage ? { usage: { input: reply.usage.input, output: reply.usage.output } } : {}),
      sent: sent.map((source) => ({ letter: source.letter, path: source.path, title: source.title, passage: source.passage })),
      sourceTokens: selection?.preview.estimatedTokens ?? 0
    };
  }
  private readonly sourceTokenCache = new Map<string, Promise<number | null>>();
  /**
   * The conversation's sources as the send preview would read them now, in estimated tokens (the same estimate as
   * the preview); for the composer's context ring (docs/AI-WORKSPACE.md 4.6). Null when they cannot be read now.
   * Cached per sources and saved note versions for the ring. The notes are read as open in the editor, whose unsaved
   * edits do not change the saved version, so the check before sending passes `fresh` to read them again.
   */
  chatSourceTokens(sources: readonly ChatSource[], fresh = false): Promise<number | null> {
    if (!sources.length) return Promise.resolve(0);
    const versions = sources.map((source) => {
      const file = this.app.vault.getAbstractFileByPath(source.path);
      return file instanceof TFile ? file.stat.mtime : -1;
    });
    const key = JSON.stringify([scopeKey(sources), sources.map((source) => source.excerpt?.digest ?? null), versions]);
    const cached = fresh ? undefined : this.sourceTokenCache.get(key);
    if (cached) return cached;
    this.sourceTokenCache.delete(key);
    const estimate = (async (): Promise<number | null> => {
      // A saved long passage keeps only its ends; it is found in the note again, as before a turn.
      const current: ChatSource[] = [];
      for (const source of sources) {
        if (!source.excerpt || source.focus !== undefined) { current.push(source); continue; }
        const content = await this.engineHost.read(source.path);
        const focus = content === null ? null : resolveExcerpt(content, source.excerpt, source.section);
        if (focus === null) return null;
        const { excerpt: _excerpt, ...rest } = source;
        current.push({ ...rest, focus });
      }
      const selection = await selectContext(chatContextRule(current, new Map()), {
        loader: new ContextLoader(this.engineHost), index: this.knowledge.ready(), exclusions: this.engineExclusions(),
        budget: { limit: Number.POSITIVE_INFINITY }, omit: new Set()
      });
      return selection.preview.estimatedTokens;
    })().catch(() => null).then((tokens) => {
      // A failure (the index still loading, say) is tried again on the next look.
      if (tokens === null) this.sourceTokenCache.delete(key);
      return tokens;
    });
    if (this.sourceTokenCache.size >= 20) this.sourceTokenCache.delete(this.sourceTokenCache.keys().next().value!);
    this.sourceTokenCache.set(key, estimate);
    return estimate;
  }
  /** A `[[link]]` in an answer, resolved from the note it was sent with; null when it points nowhere. */
  resolveChatLink(link: string, from: string): string | null {
    return this.engineHost.resolveLink(link, from);
  }
  /**
   * Opens a piece of evidence (docs/AI-WORKSPACE.md 4.2): the quote is looked up again in the note's current text,
   * then scrolled to and selected. Nothing is written to the note. False when the note changed and the quote is
   * gone; the note then opens at the section, or at the top.
   */
  async revealChatQuote(path: string, quote: string, section: string | null, preferredLine?: number): Promise<boolean> {
    const content = await this.engineHost.read(path);
    if (content === null) throw new Error('This note no longer exists.');
    const at = locateQuoteIn(content, quote, section, preferredLine);
    if (!at) {
      const anchor = section ? stripHeadingForLink(section) : '';
      await this.openNote(path, undefined, anchor ? `#${anchor}` : undefined);
      return false;
    }
    const line = content.slice(0, at.start).split('\n').length - 1;
    await this.openNote(path, line);
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file?.path === path && view.getMode() === 'preview') {
      // Reading view has no editor selection; the same match highlight Obsidian's search uses marks the quote there.
      view.setEphemeralState({ match: { content, matches: [[at.start, at.end]] } });
    } else if (view?.file?.path === path && view.getMode() === 'source') {
      const editor = view.editor;
      // Only if the editor holds the text the quote was found in; otherwise the offsets would point elsewhere.
      if (editor.getValue() === content) {
        const from = editor.offsetToPos(at.start);
        const to = editor.offsetToPos(at.end);
        editor.setSelection(from, to);
        editor.scrollIntoView({ from, to }, true);
      }
    }
    return true;
  }
  /** Markdown notes whose name or path contains the query, for adding conversation sources with @. */
  searchNotes(query: string, limit = 8): Array<{ path: string; name: string }> {
    const needle = query.trim().toLowerCase();
    const allowed = this.aiAllowed();
    return this.app.vault.getMarkdownFiles()
      .filter((file) => (!needle || file.basename.toLowerCase().includes(needle) || file.path.toLowerCase().includes(needle)) && allowed(file.path))
      .sort((a, b) => Number(b.basename.toLowerCase().startsWith(needle)) - Number(a.basename.toLowerCase().startsWith(needle)) || b.stat.mtime - a.stat.mtime)
      .slice(0, limit)
      .map((file) => ({ path: file.path, name: file.basename }));
  }
  searchTaskTargets(target: 'note' | 'card' | 'project', query: string, limit = 6): Array<{ path: string; name: string }> {
    const needle = query.trim().toLowerCase();
    if (target === 'note') return this.searchNotes(query, limit);
    if (target === 'project') {
      const allowed = this.aiAllowed();
      return this.workbenchProjects().flatMap((project) => project.notePath && allowed(project.notePath) && (!needle || project.name.toLowerCase().includes(needle)) ? [{ path: project.notePath, name: project.name }] : [])
        .slice(0, limit);
    }
    const allowed = this.aiAllowed();
    return this.app.vault.getMarkdownFiles()
      .filter((file) => this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind === 'card' && allowed(file.path)
        && (!needle || file.basename.toLowerCase().includes(needle)))
      .sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, limit)
      .map((file) => ({ path: file.path, name: file.basename }));
  }
  /**
   * Why a note is not Wiki material, or null when it is (docs/AI-WORKSPACE.md 4.5, 6.1): topic pages and other files
   * in the Wiki folder, hubs and cards never are; neither are notes excluded from AI. Local only, no model.
   */
  wikiMaterialCheck(path: string): NotMaterial | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'md') return 'missing';
    if (!this.aiAllowed()(path)) return 'excluded';
    const fields = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const kind = fields?.tangrow_kind;
    if (kind === 'wiki' || inFolder(path, wikiFolderPath(safeFolder(this.settings.resourcesFolder), this.settings.wikiFolder))) return 'wiki';
    if (kind === 'hub') return 'hub';
    if (kind === 'card') return 'card';
    const index = this.knowledge.ready();
    const snapshot = index.get(path);
    return materialReason({ path, frontmatter: snapshot?.fields ?? fields ?? undefined, tags: [...snapshot?.tags ?? []], knowledge: snapshot?.record }, this.settings, index.ready) ? null : 'other';
  }
  /** Wiki materials matching the query, for choosing what to compile when an answer rests on none. */
  searchWikiMaterials(query: string, limit = 8): Array<{ path: string; name: string }> {
    const needle = query.trim().toLowerCase();
    const found: Array<{ path: string; name: string }> = [];
    for (const file of [...this.app.vault.getMarkdownFiles()].sort((a, b) => b.stat.mtime - a.stat.mtime)) {
      if (found.length >= limit) break;
      if (needle && !file.path.toLowerCase().includes(needle)) continue;
      if (this.wikiMaterialCheck(file.path) === null) found.push({ path: file.path, name: file.basename });
    }
    return found;
  }
  /** A capture that an organizing task may still work on, or an error naming why not. */
  private async readCaptureFields(path: string, filing: boolean): Promise<Record<string, unknown>> {
    const content = await this.engineHost.read(path);
    const fields = content === null ? null : this.engineHost.split(content).fields;
    if (fields?.tangrow_kind !== 'capture') throw new Error('This capture no longer exists.');
    if (fields.tangrow_capture_processing) throw new Error('Continue the unfinished capture action first.');
    if (filing && captureIsProcessed(fields)) throw new Error('This capture is already processed.');
    return fields;
  }
  private markdownFile(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'md') throw new Error('This note no longer exists.');
    return file;
  }
  private inInbox(path: string): boolean {
    const inbox = this.settings.inboxFolder.replace(/^\/+|\/+$/gu, '');
    return inbox !== '' && path.startsWith(`${inbox}/`);
  }
  /** PARA filing (8.3): one capture or plain inbox note, or the whole inbox (newest first, up to a batch). */
  private async prepareFiling(path: string | null): Promise<PreparedRun> {
    const items: string[] = [];
    const plainNotes: string[] = [];
    if (path) {
      const file = this.markdownFile(path);
      if (this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind === 'capture') await this.readCaptureFields(file.path, true);
      else if (this.inInbox(file.path)) plainNotes.push(file.path);
      else throw new Error('Only captures and notes in the inbox can be filed.');
      items.push(file.path);
    } else {
      const state = this.snapshot();
      // Notes excluded from AI are left out before the batch is cut, so they neither fail the run nor take its places.
      const exclusions = this.engineExclusions();
      const allowed = (path: string): boolean => {
        const file = this.app.vault.getAbstractFileByPath(path);
        return exclusionReason(path, file instanceof TFile ? this.app.metadataCache.getFileCache(file)?.frontmatter : null, exclusions) === null;
      };
      const captures = state.captures.filter((capture) => !capture.processed && !capture.processing).sort((a, b) => b.created - a.created)
        .map((capture) => capture.path).filter(allowed);
      const captureSet = new Set(state.captures.map((capture) => capture.path));
      // Plain notes: no kind, or an ordinary note Tangrow created in the inbox (`tangrow_kind: note`); specialized kinds stay out.
      const plain = this.app.vault.getMarkdownFiles().filter((file) => {
        if (!this.inInbox(file.path) || captureSet.has(file.path)) return false;
        const kind: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind;
        return kind === undefined || kind === 'note';
      })
        .sort((a, b) => b.stat.mtime - a.stat.mtime).map((file) => file.path).filter(allowed);
      items.push(...captures, ...plain);
      items.splice(INBOX_BATCH);
      plainNotes.push(...plain.filter((file) => items.includes(file)));
      if (!items.length) throw new Error('The inbox has nothing to sort.');
    }
    const destinations = this.paraDestinations();
    const taskOverviewPath = this.settings.taskOverviewPath;
    const { projectFolder, areaFolder } = this.settings;
    const avoidNames = (folder: string) => filedNoteNamesToAvoid({ projectFolder, areaFolder }, folder);
    return prepareFiling({ items, plainNotes, destinations, taskOverviewPath, avoidNames });
  }
  /** Card distilling (8.2): any Markdown note, one section of it, or a selected passage with its section. */
  private async prepareDistill(path: string | null, focus: OrganizeFocus): Promise<PreparedRun> {
    if (!path) throw new Error('Open a Markdown note first.');
    const file = this.markdownFile(path);
    if (this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind === 'capture') await this.readCaptureFields(file.path, false);
    return prepareDistill(() => file.path, this.settings.cardFolder, focus, () => this.settings.language);
  }
  private prepareConnectCard(path: string | null): PreparedRun {
    if (!path) throw new Error('Open a card first.');
    const source = this.markdownFile(path).path;
    return {
      select: (deps) => connectCardContext({ path: source, resolveLink: (link, from) => this.engineHost.resolveLink(link, from) }, { ...deps, budget: CONNECT_CARD_BUDGET }),
      task: ({ selection, locale }) => createConnectCardTask({ selection, source, locale }) as TaskSpec
    };
  }
  /** Daily review (8.1): today's material, the persisted card review queue and due tasks; writes only into today's Journal. */
  private async prepareReviewRun(): Promise<PreparedRun> {
    const day = dayKey();
    const format = (value: Date, pattern: string): string => dateTime(value).format(pattern);
    const journal = journalPath(this.settings, 'daily', day, format);
    const yesterdayKey = previousDayKey(day);
    const yesterday = journalPath(this.settings, 'daily', yesterdayKey, format);
    const existing = this.app.vault.getAbstractFileByPath(journal);
    if (existing && !(existing instanceof TFile)) throw new Error('The journal path is occupied by a folder.');
    const create = existing ? null : await this.newJournal(day);
    const state = this.snapshot();
    const start = new Date(`${day}T00:00:00`).getTime();
    const open = state.captures.filter((capture) => !capture.processing).sort((a, b) => b.created - a.created);
    const newCaptures = open.filter((capture) => capture.created >= start).map((capture) => capture.path);
    const pending = open.filter((capture) => !capture.processed).map((capture) => capture.path);
    const pendingCaptures = pending.filter((capture) => !newCaptures.includes(capture));
    const today = new Date(`${day}T00:00:00Z`).getTime();
    // Task labels load in the background; a task whose label is not read yet is read here so it is not lost.
    const contents = new Map<string, string[]>();
    const tasks: ReviewTask[] = [];
    for (const task of state.tasks) {
      if (task.done) continue;
      let text: string | null = task.text;
      if (task.labelPending) {
        let lines = contents.get(task.path);
        if (!lines) {
          const file = this.app.vault.getAbstractFileByPath(task.path);
          lines = file instanceof TFile ? (await this.app.vault.cachedRead(file).catch(() => '')).split(/\r?\n/u) : [];
          contents.set(task.path, lines);
        }
        text = indexedTaskLabel(lines[task.line] ?? '');
      }
      if (text === null) continue;
      const due = parseTaskDisplay(text).due;
      if (!due || due.getTime() > today) continue;
      // Links keep their readable label ("Call Alice about Launch"); the title alone would drop them.
      const readable = text.replace(/\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/gu, (_, target: string, alias?: string) => alias?.trim() || target.split('/').at(-1)!.trim());
      tasks.push({ text: parseTaskDisplay(readable).title || text, due: due.toISOString().slice(0, 10), overdue: due.getTime() < today, path: task.path });
    }
    const queue = this.loadCardReview(day);
    const reviewCards = queue ? queue.entries.map((entry) => entry.path).filter((card) => !queue.completed.includes(card)) : [];
    const index = this.knowledge.ready();
    const week = Date.now() - 7 * 86_400_000;
    const recentCards = index.ready ? index.unconnected({ kind: 'card' }).filter((card) => {
      const created = parseNoteTimestamp(index.get(card)?.fields?.created);
      return created !== null && created >= week;
    }).slice(0, 8) : [];
    const input: DailyReviewInput = {
      taskVersion: DAILY_REVIEW_VERSION, journal: { path: journal, exists: Boolean(existing) },
      yesterday: this.app.vault.getAbstractFileByPath(yesterday) instanceof TFile ? yesterday : null,
      newCaptures, pendingCaptures, tasks, reviewCards, recentCards,
      // Kept across the preview's reselections, so the quoted tasks and their recorded revisions stay together.
      taskRevisions: new Map()
    };
    return {
      select: (deps) => dailyReviewContext(input, { ...deps, budget: DAILY_REVIEW_BUDGET }),
      task: (common) => createDailyReviewTask({ selection: common.selection, journal: { path: journal, create }, pending, locale: common.locale }) as TaskSpec,
      todayJournal: journal
    };
  }
  /**
   * Weekly or monthly review (8.7): the period's notes, captures, cards and task lines; writes only into this period's
   * note, proposing to create it (from the period's template) when it does not exist yet.
   */
  private async preparePeriodicReview(period: ReviewPeriod): Promise<PreparedRun> {
    const today = dayKey();
    const format = (value: Date, pattern: string): string => dateTime(value).format(pattern);
    const interval = journalInterval(period, today);
    const note = journalPath(this.settings, period, today, format);
    const existing = this.app.vault.getAbstractFileByPath(note);
    if (existing && !(existing instanceof TFile)) throw new Error('The journal path is occupied by a folder.');
    // The engine creates notes only inside a folder; a periodic note at the vault root has to exist already.
    if (!existing && !note.includes('/')) throw new Error('Open this period\'s note in Tangrow first.');
    const create = existing ? null : await this.newJournal(today, period);
    const startMs = new Date(`${interval.start}T00:00:00`).getTime();
    const previousKey = dayKey(startMs - 43_200_000);
    const previousPath = journalPath(this.settings, period, previousKey, format);
    const journals: string[] = [];
    for (let at = new Date(`${today}T12:00:00`).getTime(); dayKey(at) >= interval.start; at -= 86_400_000) {
      const path = journalPath(this.settings, 'daily', dayKey(at), format);
      if (path !== note && this.app.vault.getAbstractFileByPath(path) instanceof TFile) journals.push(path);
    }
    const state = this.snapshot();
    // Notes excluded from AI are dropped before the capture and card limits, so they do not crowd out the rest.
    const allowed = this.aiAllowed();
    const captures = state.captures.filter((capture) => capture.created >= startMs).sort((a, b) => b.created - a.created).map((capture) => capture.path).filter(allowed);
    const index = this.knowledge.ready();
    const cards = index.ready ? index.byKind('card').map((path) => ({ path, created: parseNoteTimestamp(index.get(path)?.fields?.created) }))
      .filter((card): card is { path: string; created: number } => card.created !== null && card.created >= startMs)
      .sort((a, b) => b.created - a.created).map((card) => card.path).filter(allowed) : [];
    const input = {
      taskVersion: PERIODIC_REVIEW_VERSION, period, start: interval.start, end: interval.end, today, title: interval.title,
      note: { path: note, exists: Boolean(existing) },
      previous: previousPath !== note && this.app.vault.getAbstractFileByPath(previousPath) instanceof TFile ? previousPath : null,
      // Paths and the period stay the calendar ones; tasks are looked at only up to today (8.7).
      journals, captures, cards, taskNotes: this.taskNotePaths({ dueBy: today < interval.end ? today : interval.end, doneSince: startMs })
    };
    return {
      select: (deps) => periodicReviewContext(input, { ...deps, budget: PERIODIC_REVIEW_BUDGETS[period] }),
      task: (common) => createPeriodicReviewTask({ period, selection: common.selection, note: { path: note, create }, locale: common.locale }) as TaskSpec,
      // The review's own periodic note ranks like today's Journal for the daily review (low risk).
      todayJournal: note
    };
  }
  /**
   * Notes with open tasks (from the task index), the task overview first, then by how many tasks they hold. For a
   * periodic review only open tasks due by `dueBy` count, plus checked tasks in notes edited since `doneSince` (a task
   * marked done in the period changed its note); the context sends only the lines that fall in the period.
   */
  assignmentTag() {
    ownerBot: if (this.bot?.established) return this.bot.delegate.tag;
    return '';
  }

  private taskNotePaths(period?: { dueBy: string; doneSince: number }): string[] {
    const counts = new Map<string, number>();
    for (const task of this.snapshot().tasks) {
      if (task.done) continue;
      // A label still being read may hold a due date; the context reads the note and keeps only the lines in the period.
      const due = period && !task.labelPending ? parseTaskDisplay(task.text).due : null;
      if (period && !task.labelPending && (!due || due.toISOString().slice(0, 10) > period.dueBy)) continue;
      counts.set(task.path, (counts.get(task.path) ?? 0) + 1);
    }
    if (period) {
      for (const file of this.app.vault.getMarkdownFiles()) {
        if (file.stat.mtime < period.doneSince) continue;
        const checked = (this.app.metadataCache.getFileCache(file)?.listItems ?? []).filter((item) => item.task === 'x' || item.task === 'X').length;
        if (checked) counts.set(file.path, (counts.get(file.path) ?? 0) + checked);
      }
    }
    // Notes excluded from AI are dropped here, so they do not use up the note limit of the run.
    const allowed = this.aiAllowed();
    for (const path of [...counts.keys()]) if (!allowed(path)) counts.delete(path);
    const overview = this.settings.taskOverviewPath;
    return [...counts.keys()].sort((a, b) => Number(b === overview) - Number(a === overview) || counts.get(b)! - counts.get(a)! || a.localeCompare(b));
  }
  /** Whether a note may be sent to the model, by folder exclusions and its own `tangrow_ai` opt-out. */
  /** Whether every note at `paths` is allowed, its opt-out read from the current text (an open editor's unsaved
   * buffer first), not only from the metadata cache, which follows the saved file. */
  private async allowedAsWritten(paths: readonly string[]): Promise<boolean> {
    const exclusions = this.engineExclusions();
    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      const cached = file instanceof TFile ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
      if (exclusionReason(path, cached, exclusions) !== null) return false;
      const text = await this.engineHost.read(path);
      if (text === null) continue;
      const info = getFrontMatterInfo(text);
      let fields: unknown = null;
      try { fields = info.exists ? parseYaml(info.frontmatter) : null; } catch { fields = null; }
      if (fields && typeof fields === 'object' && exclusionReason(path, fields as Record<string, unknown>, exclusions) !== null) return false;
    }
    return true;
  }
  private aiAllowed(): (path: string) => boolean {
    const exclusions = this.engineExclusions();
    return (path) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return exclusionReason(path, file instanceof TFile ? this.app.metadataCache.getFileCache(file)?.frontmatter : null, exclusions) === null;
    };
  }
  /** Review open tasks (8.8): each note with open tasks sends only those lines and its last edit day. */
  private prepareTaskReview(): PreparedRun {
    const paths = this.taskNotePaths().slice(0, TASK_REVIEW_NOTES);
    if (!paths.length) throw new Error('There are no open tasks to review.');
    const notes = paths.map((path) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return { path, modified: file instanceof TFile ? dayKey(file.stat.mtime) : null };
    });
    const input = { taskVersion: TASK_REVIEW_VERSION, today: dayKey(), notes };
    return {
      select: (deps) => taskReviewContext(input, { ...deps, budget: TASK_REVIEW_BUDGET }),
      task: ({ selection }) => createTaskReviewTask({ selection }) as TaskSpec
    };
  }
  /** The project a note belongs to: its project note, a note in its folder, or a note linked to it with `tangrow_project`. */
  projectFor(path: string): WorkbenchProject | null {
    const projects = this.workbenchProjects();
    return projects.find((project) => project.notePath === path)
      ?? projects.find((project) => [...project.notes, ...project.linkedCaptures, ...project.references].some((note) => note.path === path))
      ?? projects.find((project) => inFolder(path, project.path))
      ?? null;
  }
  /** Project brief or plan (8.9, 8.10) for the project the note at `path` belongs to. */
  private prepareProject(taskId: 'project-brief' | 'project-plan', path: string | null): PreparedRun {
    if (!path) throw new Error('Open a note in a project first.');
    const file = this.markdownFile(path);
    const project = this.projectFor(file.path);
    if (!project) throw new Error('This note does not belong to a project.');
    const notePath = project.notePath;
    if (!notePath) throw new Error('This project has no project note.');
    const overviewFile = this.app.vault.getAbstractFileByPath(this.settings.taskOverviewPath);
    const overview = overviewFile instanceof TFile && overviewFile.extension === 'md' ? overviewFile.path : null;
    // Captures linked with `tangrow_project`, and cards or source material kept in the project folder without a
    // link, are project material too and may hold the latest decisions and tasks.
    const listed = new Set([...project.notes, ...project.linkedCaptures, ...project.references].map((note) => note.path));
    const contained = this.app.vault.getMarkdownFiles().filter((note) => note.path !== notePath && !listed.has(note.path) && inFolder(note.path, project.path)
      && !inFolder(note.path, this.settings.archiveFolder) && !inFolder(note.path, this.settings.supportFolder))
      .map((note) => ({ path: note.path, modified: note.stat.mtime }));
    // Linked cards and material are sorted with the rest, so a recent decision in one is not cut by the member limit.
    const modified = (path: string): number => {
      const note = this.app.vault.getAbstractFileByPath(path);
      return note instanceof TFile ? note.stat.mtime : 0;
    };
    const references = project.references.map((note) => ({ path: note.path, modified: modified(note.path) }));
    // Members excluded from AI are dropped before the member limit, so they do not crowd out the ones that can be sent.
    const allowed = this.aiAllowed();
    const members = [...project.notes, ...project.linkedCaptures, ...contained, ...references].sort((a, b) => b.modified - a.modified)
      .map((note) => note.path).filter(allowed);
    const input = {
      taskId, taskVersion: taskId === 'project-brief' ? PROJECT_BRIEF_VERSION : PROJECT_PLAN_VERSION, notePath, members: [...new Set(members)], overview,
      resolveLink: (link: string, from: string) => this.app.metadataCache.getFirstLinkpathDest(link, from)?.path ?? null
    };
    return {
      select: (deps) => projectContext(input, { ...deps, budget: PROJECT_TASK_BUDGET }),
      task: ({ selection }) => (taskId === 'project-brief' ? createProjectBriefTask({ selection })
        : createProjectPlanTask({ selection, project: { path: notePath, name: project.name }, overview })) as TaskSpec
    };
  }
  /**
   * "Prepare today's review" (docs/AI-ENGINE.md 8.1): once a day, on the first start after the vault is indexed,
   * drafts the review proposal. It only generates; the send preview still shows unless the user trusts the task.
   */
  private prepareTodaysReview(): void {
    if (this.localHistory?.readable === false) return;
    if (!this.settings.prepareDailyReview || !this.onboardingCompleted || !this.aiReady() || !this.access.canUse()) return;
    const day = dayKey();
    if (this.app.loadLocalStorage(PREPARED_REVIEW_KEY) === day) return;
    const start = (): void => {
      if (!this.alive || this.app.loadLocalStorage(PREPARED_REVIEW_KEY) === day) return;
      this.app.saveLocalStorage(PREPARED_REVIEW_KEY, day);
      void this.organize('daily-review', null).then((outcome) => {
        if (outcome.state === 'proposal' && this.alive) new Notice(this.t('Today\'s review is ready to confirm.'));
      }).catch((error) => { if (this.alive) new Notice(this.error(error)); });
    };
    const metadata = this.app.metadataCache as typeof this.app.metadataCache & { resolved?: boolean };
    if (metadata.resolved) { start(); return; }
    const ref = metadata.on('resolved', () => { metadata.offref(ref); start(); });
    this.registerEvent(ref);
  }
  /** Properties and body for a periodic note that does not exist yet, from the user's template when one is set. */
  private async newJournal(day: string, period: JournalPeriod = 'daily'): Promise<{ fields: Record<string, unknown>; body: string }> {
    const interval = journalInterval(period, day);
    let content = defaultJournal(interval);
    const templatePath = this.settings.journalTemplates[period];
    if (templatePath) {
      const template = this.app.vault.getAbstractFileByPath(templatePath);
      if (template instanceof TFile && template.extension === 'md') content = journalTemplate(await this.app.vault.read(template), interval);
    }
    const parts = splitNote(content);
    return { fields: parts.fields ?? {}, body: parts.body };
  }
  /** Starts a follow-up a proposal suggested (para-file handing a capture to distill-cards). */
  async startFollowUp(proposalId: string, path: string): Promise<void> {
    const followUp = this.engine.proposal(proposalId)?.followUps?.find((entry) => entry.path === path);
    if (!followUp) return;
    // The suggestion stays until the run actually went to the model, so a cancelled preview keeps it.
    if (await this.runOrganizeTask(followUp.task, followUp.path)) await this.engine.takeFollowUp(proposalId, path);
  }
  private persist(finalFlush = false, settle?: Promise<unknown>, engineWrite?: { target?: 'bot' | 'both' }): Promise<void> {
    if (!this.alive && !finalFlush) return Promise.resolve();
    const coordinator = this.persistenceCoordinator();
    if (!this.persistenceClaimed) {
      coordinator.owner = this.persistenceOwner;
      this.persistenceClaimed = true;
    }
    const next = coordinator.tail.then(async () => {
      if (settle) await settle;
      if (coordinator.owner !== this.persistenceOwner || (!this.alive && !finalFlush)) return;
      // Earlier failed transactions must roll back before the final reload flush reads state.
      await this.saveSnapshot(engineWrite?.target, !!engineWrite);
    });
    coordinator.tail = next.then(() => undefined, () => undefined);
    this.writes = next;
    return this.writes;
  }
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.operations.catch(() => undefined).then(operation);
    this.operations = next;
    return next;
  }
  private async replaceFocus(next: FocusSession | null): Promise<void> {
    const previous = this.focus;
    this.focus = next;
    try { await this.persist(); } catch (error) { this.focus = previous; this.notifyAfterRollback(); throw error; }
    this.notify();
  }
  async saveSettings(patch: LocalSettingsPatch | ((current: Settings) => LocalSettingsPatch) = {}): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      const changes = typeof patch === 'function' ? patch(previous) : patch;
      this.settings = { ...previous, ...changes };
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      if (changes.wideByDefault !== undefined) this.widePages.clear();
      this.notify();
    });
  }
  async loadReport(range: ReportRange, forceRead = false): Promise<ReportSnapshot> {
    if (forceRead) { this.invalidateNoteData(); this.notify(); }
    const settings = structuredClone(this.settings);
    const source = await this.reportSource.collect(settings);
    const now = Date.now();
    const data = aggregateReport(source.records, settings, now, { range, folders: source.folders });
    return {
      data,
      records: source.records,
      cards: settings.knowledgeEnabled ? buildCardReport(source.records, data.notes, source.linksReady, now) : undefined,
      activity: summarizeActivity(this.editingActivity, range, now),
      generatedAt: now,
      quality: { unreadable: source.unreadable, linksReady: source.linksReady }
    };
  }
  async loadWorkbenchCards(): Promise<WorkbenchCards> {
    const settings = { ...this.settings };
    const source = await this.reportSource.collectKnowledge(settings);
    const now = Date.now();
    const scope = JSON.stringify([dayKey(now), settings.resourcesFolder, settings.journalFolder, settings.journalFormat]);
    if (this.workbenchCards?.records === source.records && this.workbenchCards.scope === scope) return this.workbenchCards.cards;
    const { workspace: knowledge, report, materials, hubs } = buildWorkbenchCards(source.records, settings, source.linksReady, now);
    const cards = { knowledge, report, materials, hubs };
    this.workbenchCards = { records: source.records, scope, cards };
    return cards;
  }
  workbenchProjects(): WorkbenchProject[] { return this.workbenchPara().projects; }
  workbenchProjectTypes(): WorkbenchProjectType[] { return this.workbenchPara().types; }
  workbenchDrafts(): NoteSummary[] { return this.workbenchPara().drafts; }
  workbenchAreas(): WorkbenchArea[] { return this.workbenchPara().areas; }
  workbenchResources(): ReportResource[] { return this.workbenchPara().resources; }
  workbenchLinkCandidates(): WorkbenchLinkCandidate[] { return this.workbenchPara().candidates; }
  private workbenchPara(): WorkbenchParaData {
    const state = this.snapshot();
    if (this.workbenchParaIndex?.openTasks === state.tasks) return this.workbenchParaIndex.data;
    const metadata = this.app.metadataCache;
    const overviewPath = this.settings.taskOverviewPath;
    const included = workbenchPathIncluded(this.settings);
    const records: WorkbenchProjectRecord[] = [];
    const completed: WorkbenchProjectTaskSource[] = [];
    const overviewLinks = new Map<number, Array<{ raw: string; path: string }>>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!included(file.path)) continue;
      const cache = metadata.getFileCache(file);
      const frontmatter = cache?.frontmatter;
      const kind = frontmatter?.tangrow_kind;
      const knowledge = cache && (kind === undefined || kind === 'note') && (frontmatter?.tangrow_sources || frontmatter?.tangrow_capture_action_id)
        ? readKnowledgeRecord(metadata, file, cache) : undefined;
      records.push({ path: file.path, name: file.basename, created: file.stat.ctime, modified: file.stat.mtime, frontmatter, knowledge,
        tags: cache?.tags?.map((entry) => entry.tag), linkedProjectPath: resolveParaPropertyPath(metadata, file, frontmatter?.tangrow_project),
        linkedAreaPath: resolveParaPropertyPath(metadata, file, frontmatter?.tangrow_area),
        areaMemberOf: resolveParaPropertyPath(metadata, file, frontmatter?.tangrow_area_member) });
      for (const item of cache?.listItems ?? []) {
        if (item.task !== 'x' && item.task !== 'X') continue;
        const line = item.position.start.line;
        if (file.path === overviewPath) this.indexTaskLabels(file);
        completed.push({ path: file.path, line, text: this.indexedTaskText(file, line) ?? '', done: true });
      }
      if (file.path === overviewPath) for (const link of cache?.links ?? []) {
        const line = link.position.start.line;
        if (link.position.end.line !== line || link.original.startsWith('!')) continue;
        const paths = overviewLinks.get(line) ?? [];
        const resolved = resolvePropertyLink(metadata, file, link.original)?.path;
        if (resolved) { paths.push({ raw: link.original, path: resolved }); overviewLinks.set(line, paths); }
      }
    }
    const overview = this.app.vault.getAbstractFileByPath(overviewPath);
    const tasks = [...state.tasks, ...completed].map((task): WorkbenchProjectTaskSource => {
      if (!(overview instanceof TFile) || task.path !== overviewPath) return task;
      const original = this.indexedTaskText(overview, task.line);
      const rawLinks = original === undefined ? [] : parseTaskDisplay(original).links.flatMap((link) => resolvePropertyLink(metadata, overview, link)?.path ?? []);
      // When the exact line is available, parse its wikilinks. The host cache can still contain the previous line.
      const cachedLinks = (overviewLinks.get(task.line) ?? []).flatMap((link) =>
        original === undefined || (!link.raw.startsWith('[[') && original.includes(link.raw)) ? [link.path] : []);
      return { ...task, overviewLinks: [...cachedLinks, ...rawLinks] };
    });
    const folders = this.app.vault.getAllFolders().map((folder) => folder.path);
    const data = buildWorkbenchPara(records, tasks, folders, this.settings);
    this.workbenchParaIndex = { openTasks: state.tasks, data };
    return data;
  }
  async updateKnowledgeEnabled(enabled: boolean): Promise<void> {
    await this.exclusive(async () => {
      if (this.settings.knowledgeEnabled === enabled) return;
      const previous = this.settings;
      this.settings = { ...previous, knowledgeEnabled: enabled };
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      if (!enabled) this.workbenchCards = undefined;
      this.notify();
    });
  }
  loadCardReview(day: string): CardReviewQueue | null {
    const queue = this.cardReviews.get(day);
    return queue ? structuredClone(queue) : null;
  }
  async saveCardReview(queue: CardReviewQueue, rebuild = false): Promise<CardReviewQueue> {
    const candidate = readCardReviewQueue(queue);
    if (!candidate) throw new Error('Invalid card review queue.');
    return this.exclusive(async () => {
      if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
      if (candidate.day !== dayKey()) throw new Error('The review day has changed. Open today’s review again.');
      const existing = this.loadCardReview(candidate.day);
      if (existing && !rebuild) return existing;
      if (existing) {
        const completed = new Set(existing.completed);
        candidate.completed = candidate.entries.filter((entry) => {
          const atPath = existing.entries.find((previous) => previous.path === entry.path);
          if (atPath && atPath.id === entry.id) return completed.has(atPath.path);
          if (!entry.id) return false;

          const byId = existing.entries.filter((previous) => previous.id === entry.id);
          if (!byId.length) return !!atPath && !atPath.id && completed.has(atPath.path);
          if (byId.length !== 1 || !completed.has(byId[0]!.path)) return false;
          return !candidate.entries.some((other) => other !== entry && other.id === entry.id);
        }).map((entry) => entry.path);
      }
      await this.replaceCardReview(candidate);
      this.notify();
      return structuredClone(candidate);
    });
  }
  async markCardReviewed(path: string, day: string, entryPath: string): Promise<void> {
    await this.exclusive(async () => {
      if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
      const now = new Date(Date.now());
      if (day !== dayKey(now.getTime())) throw new Error('The review day has changed. Open today’s review again.');
      const queue = this.loadCardReview(day);
      const entry = queue?.entries.find((item) => item.path === entryPath);
      if (!queue || !entry || (path !== entry.path && !entry.id)) throw new Error('The review queue has changed.');
      if (queue.completed.includes(entryPath)) return;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.extension !== 'md') throw new Error('This note no longer exists.');
      await this.app.fileManager.processFrontMatter(file, (fields) => {
        const id = typeof fields.tangrow_id === 'string' ? fields.tangrow_id.trim() : '';
        if (fields.tangrow_kind !== 'card' || (entry.id && id !== entry.id)) throw new Error('The selected file is no longer the queued card.');
        const previous = parseNoteTimestamp(fields.tangrow_reviewed_at);
        if (previous === null || dayKey(previous) !== day) fields.tangrow_reviewed_at = now.toISOString();
      });
      try { await this.replaceCardReview({ ...queue, completed: [...queue.completed, entryPath] }); }
      finally { this.notify(); }
    });
  }
  private async replaceCardReview(queue: CardReviewQueue): Promise<void> {
    const previous = this.cardReviews.get(queue.day);
    this.cardReviews.set(queue.day, queue);
    try { await this.persist(); }
    catch (error) {
      if (previous) this.cardReviews.set(queue.day, previous);
      else this.cardReviews.delete(queue.day);
      throw error;
    }
  }
  async updateReportSettings(patch: Partial<ReportPreferences>): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      const next = { ...previous };
      if (patch.reportExcludedFolders !== undefined) {
        if (!Array.isArray(patch.reportExcludedFolders) || patch.reportExcludedFolders.length > 100 || patch.reportExcludedFolders.some((path) => typeof path !== 'string')) throw new Error('Use at most 100 relative folder exclusions.');
        next.reportExcludedFolders = [...new Set(patch.reportExcludedFolders.map(safeFolder))];
      }
      if (patch.activityGoalMinutes !== undefined) {
        if (!Number.isInteger(patch.activityGoalMinutes) || patch.activityGoalMinutes < 1 || patch.activityGoalMinutes > 1440) throw new Error('Use an activity goal from 1 to 1440 whole minutes.');
        next.activityGoalMinutes = patch.activityGoalMinutes;
      }
      if (patch.trackEditingActivity !== undefined) {
        if (typeof patch.trackEditingActivity !== 'boolean') throw new Error('Choose whether editing activity is enabled.');
        next.trackEditingActivity = patch.trackEditingActivity;
      }
      this.settings = next;
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.lastActivityEvent = null;
      this.reportSource.invalidate();
      this.notify();
      new Notice(this.t('Report preferences saved. Existing notes and Bases were preserved.'));
    });
  }
  private watchWindow(win: Window): void {
    if (this.watchedWindows.has(win) || typeof this.registerDomEvent !== 'function') return;
    this.watchedWindows.add(win);
    ownerBot: if (this.bot?.established) this.registerDomEvent(win.document, 'compositionend', () => queueMicrotask(() => this.engine.wakeTasks?.()));
    this.registerDomEvent(win, 'focus', () => this.access.onResume('foreground'));
    this.registerDomEvent(win, 'blur', () => { this.lastActivityEvent = null; });
    this.registerDomEvent(win.document, 'visibilitychange', () => {
      this.lastActivityEvent = null;
      if (win.document.visibilityState === 'visible') this.access.onResume('foreground');
    });
  }
  /** Typing now: a note changed in an editor within the last few seconds, or an editor or text field has focus. */
  private userEditing(): boolean {
    if (Date.now() - this.lastEditorChange < EDITING_QUIET_MS) return true;
    const doc = typeof activeDocument === 'undefined' ? (typeof document === 'undefined' ? null : document) : activeDocument;
    const focused = doc?.activeElement as HTMLElement | null | undefined;
    return !!focused?.closest?.('.cm-editor, textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]), [contenteditable="true"]');
  }

  private recordEditingActivity(info: unknown): void {
    if (!this.alive || !this.settings.trackEditingActivity || !this.access.canUse() || !(info instanceof MarkdownView) || !info.file) { this.lastActivityEvent = null; return; }
    const doc = info.containerEl.ownerDocument;
    const path = info.file.path;
    if (!doc || doc.hidden || !doc.hasFocus() || this.activeFile()?.path !== path || !isActivityNote(path, this.settings)) { this.lastActivityEvent = null; return; }
    this.watchWindow(doc.defaultView ?? window);
    const now = Date.now();
    if (this.lastActivityEvent !== null && now >= this.lastActivityEvent && now - this.lastActivityEvent < 1000) return;
    const result = addEditingActivity(this.editingActivity, now, this.lastActivityEvent);
    this.editingActivity = result.state;
    this.lastActivityEvent = result.lastEventMs;
    if (this.activityTimer !== undefined) return;
    this.activityTimer = window.setTimeout(() => {
      this.activityTimer = undefined;
      void this.persist().catch((error) => { if (this.alive) new Notice(this.error(error)); });
    }, 2000);
  }
  async updateFolderSetting(key: FolderSettingKey, path: string): Promise<void> {
    const folder = safeFolder(path);
    await this.exclusive(async () => {
      validateFolderSettings({ ...this.settings, [key]: folder });
      const previous = this.settings[key];
      this.settings[key] = folder;
      try { await this.persist(); }
      catch (error) { this.settings[key] = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  async updateWikiFolder(path: string): Promise<void> {
    const wikiFolder = path.trim() ? safeFolder(path) : DEFAULT_WIKI_SUBFOLDER;
    await this.exclusive(async () => {
      if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      checkWikiFolder(this.app, { ...this.settings, wikiFolder }, this.engineExclusions());
      const previous = this.settings.wikiFolder;
      if (previous === wikiFolder) return;
      this.settings.wikiFolder = wikiFolder;
      try { await this.persist(); }
      catch (error) { this.settings.wikiFolder = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  async updateVaultStructure(patch: VaultStructurePatch): Promise<void> {
    const requested = { ...patch };
    await this.exclusive(async () => {
      const previous = this.settings;
      const next = validateVaultStructure(previous, requested, (path) => vaultPathKind(this.app, path));
      if (VAULT_STRUCTURE_KEYS.every((key) => next[key] === previous[key])) return;
      this.settings = next;
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  onboardingVaultStructure(): VaultStructureValues {
    return suggestOnboardingVault(this.settings, this.app.vault.getAllFolders().map((folder) => folder.path));
  }
  async setupOnboardingVault(patch: VaultStructurePatch, createBases: boolean): Promise<void> {
    const requested = { ...patch };
    await this.exclusive(async () => {
      if (!this.requireAccess()) throw new Error('Activate Tangrow to use this feature.');
      const previous = this.settings;
      const { settings, folders } = planOnboardingVault(previous, requested, (path) => vaultPathKind(this.app, path), createBases);
      for (const folder of folders) await this.ensureFolder(folder);
      if (ONBOARDING_FOLDER_KEYS.some((key) => settings[key] !== previous[key])) {
        this.settings = settings;
        try { await this.persist(); }
        catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      }
      try { if (createBases) await this.createMissingBases(settings); }
      finally { this.notify(); }
    });
  }
  async migrateCompanionFolder(): Promise<void> {
    await this.exclusive(async () => {
      const previousFolder = this.settings.supportFolder;
      const sourcePath = this.focus?.filePath;
      try {
        const result = await moveSupportFolder(this.app, this.settings, DEFAULT_SETTINGS.supportFolder, () => {
          if (this.focus && sourcePath?.startsWith(`${previousFolder}/`)) this.focus = { ...this.focus, filePath: this.settings.supportFolder + sourcePath.slice(previousFolder.length) };
          return this.persist();
        });
        new Notice(this.t('The companion folder now uses {folder}.', { folder: this.settings.supportFolder }));
        if (result.preservedFiles.length) new Notice(this.t('{count} customized companion files were preserved. Review their folder filters manually.', { count: result.preservedFiles.length }));
      } finally { this.notify(); }
    });
  }
  loadScratch(): string { return this.scratch; }
  loadComposer(): ComposerState { return { ...this.composer }; }
  loadCaptureRevision(): number { return this.captureRevision; }
  loadRecoveryDrafts(): ReturnType<SidebarHost['loadRecoveryDrafts']> {
    return Array.from(this.recoveryDrafts.values(), draft => ({
      id: draft.id, label: draft.label, text: draft.text, saving: this.sourceDraftSaves.has(draft.id) || this.recoverySaves.has(draft)
    }));
  }
  preserveRecoveryDraft(id: string, label: RecoveryLabel, text: string, saving = false, submission?: DraftSubmission | null, noteSubmission?: DraftSubmission, source?: string): void | Promise<void> {
    if (!this.alive) return;
    const previous = this.recoveryDrafts.get(id);
    const receiptChanged = !!text && ((submission !== undefined && previous?.submission !== submission) || previous?.noteSubmission !== noteSubmission);
    const changed = (previous?.text ?? '') !== text || receiptChanged;
    const wasSaving = this.sourceDraftSaves.has(id);
    if (!changed && saving === wasSaving) return;
    if (saving) this.sourceDraftSaves.add(id);
    else this.sourceDraftSaves.delete(id);
    const persistNow = saving || wasSaving || receiptChanged || (submission != null && !text);
    if (changed) {
      const kept = source ?? previous?.source;
      if (text) this.recoveryDrafts.set(id, { id, label, text, submission: submission ?? null, ...(noteSubmission && { noteSubmission }), ...(kept && { source: kept }) });
      else this.recoveryDrafts.delete(id);
      if (!persistNow) this.scheduleComposerSave();
    }
    for (const listener of this.recoveryListeners) listener();
    // A source can close before the expiry timer runs. Also commit partial task progress and completed saves.
    if (changed && persistNow) return this.persist().catch(error => {
      new Notice(this.error(error));
      this.scheduleComposerSave();
    });
  }
  preserveInlineTaskDraft(text: string, pending?: Promise<unknown>): void {
    const id = uid();
    if (pending) {
      const settlement = pending.then(
        () => {
          if (this.alive) void this.preserveRecoveryDraft(id, 'New task', '');
          else this.recoveryDrafts.delete(id);
        },
        () => {
          if (this.alive) void this.preserveRecoveryDraft(id, 'New task', text);
        }
      ).catch(error => console.error('Tangrow recovery update failed', error))
        .finally(() => { this.inlineTaskSettlements.delete(settlement); });
      this.inlineTaskSettlements.add(settlement);
    }
    void this.preserveRecoveryDraft(id, 'New task', text, pending !== undefined);
  }
  loadWritingDraft(): WritingDraft {
    const receipt = this.submissions.writing;
    return {
      text: this.scratch, title: this.composer.scratchTitle, revision: this.scratchRevision,
      ...(this.scratchEditingView ? { editingView: this.scratchEditingView } : {}),
      ...(receipt?.path ? { preparedProjectPath: receipt.project?.path ?? null } : {})
    };
  }
  beginWritingDraftComposition(viewId: string, expectedRevision: number): boolean {
    if (!this.alive) return false;
    if (!viewId || expectedRevision !== this.scratchRevision || (this.scratchEditingView !== undefined && this.scratchEditingView !== viewId)) return false;
    if (this.scratchEditingView === viewId) return true;
    this.scratchEditingView = viewId;
    for (const listener of this.composerListeners) listener();
    return true;
  }
  endWritingDraftComposition(viewId: string): void {
    if (this.scratchEditingView !== viewId) return;
    this.scratchEditingView = undefined;
    for (const listener of this.composerListeners) listener();
  }
  updateWritingDraft(patch: Partial<Pick<WritingDraft, 'text' | 'title'>>, expectedRevision: number, viewId?: string): boolean {
    if (!this.alive) return false;
    if (expectedRevision !== this.scratchRevision || (this.scratchEditingView !== undefined && this.scratchEditingView !== viewId)) return false;
    const text = patch.text ?? this.scratch;
    const title = patch.title ?? this.composer.scratchTitle;
    if (text === this.scratch && title === this.composer.scratchTitle) return true;
    this.scratch = text;
    this.composer.scratchTitle = title;
    this.submissions.writing = null;
    this.scratchRevision++;
    this.scheduleComposerSave();
    for (const listener of this.composerListeners) listener();
    return true;
  }
  saveComposer(patch: Partial<ComposerState>): void {
    if (!this.alive) return;
    let changed = false;
    if (typeof patch.capture === 'string' && patch.capture !== this.composer.capture) {
      this.composer.capture = patch.capture;
      this.submissions.capture = null;
      this.captureRevision++;
      changed = true;
    }
    if (this.scratchEditingView === undefined && typeof patch.scratchTitle === 'string' && patch.scratchTitle !== this.composer.scratchTitle) {
      this.composer.scratchTitle = patch.scratchTitle;
      this.submissions.writing = null;
      this.scratchRevision++;
      changed = true;
    }
    this.scheduleComposerSave();
    if (changed) for (const listener of this.composerListeners) listener();
  }
  saveScratch(value: string): void {
    this.updateWritingDraft({ text: value }, this.scratchRevision);
  }
  private scheduleComposerSave(): void {
    if (!this.alive) { void this.persist().catch((error) => console.error('Tangrow save failed', error)); return; }
    window.clearTimeout(this.scratchTimer);
    this.scratchTimer = window.setTimeout(() => { void this.persist().catch((error) => new Notice(this.error(error))); }, 350);
  }

  private activeFile(origin?: WorkspaceLeaf): TFile | null {
    if (origin) return this.fileViewInWindow(origin)?.file ?? null;
    const view = this.app.workspace.getMostRecentLeaf()?.view;
    return view instanceof FileView ? view.file : null;
  }
  private fileViewInWindow(origin: WorkspaceLeaf): FileView | null {
    const workspace = this.app.workspace;
    try {
      const container = origin.getContainer();
      const document = origin.view.containerEl.ownerDocument;
      if (!container || !document) return null;
      const inWindow = (leaf: WorkspaceLeaf): boolean =>
        leaf.getContainer() === container && leaf.view.containerEl.ownerDocument === document;
      const recent = workspace.getMostRecentLeaf(container);
      if (recent && inWindow(recent)) {
        if (recent.view instanceof FileView) return recent.view.file ? recent.view : null;
        if (recent !== origin) return null;
      }
      // A window's recent leaf can be the sidebar itself; only use an unambiguous local fallback.
      const candidates: FileView[] = [];
      workspace.iterateAllLeaves((leaf) => {
        if (leaf.view instanceof FileView && leaf.view.file && inWindow(leaf)) candidates.push(leaf.view);
      });
      return candidates.length === 1 ? candidates[0] ?? null : null;
    } catch {
      // A detached or unavailable window has no current note for this sidebar.
      return null;
    }
  }
  /** The nearest heading at or above a line, for sending a selected passage with its section. */
  private headingAbove(file: TFile, line: number): { heading: string } | undefined {
    return this.app.metadataCache.getFileCache(file)?.headings?.filter((entry) => entry.position.start.line <= line).at(-1);
  }
  /** Organizing tasks this build can run; the AI panel's one-click buttons light up for these (docs/AI-ENGINE.md 16.7). */
  organizeTasks(): ReadonlySet<string> {
    return new Set(Object.keys(TASK_TIERS));
  }
  /**
   * The open Markdown note in the sidebar's window, with the text selected in it and that text's section, for a
   * one-click task to work on.
   */
  noteFocus(origin?: WorkspaceLeaf): NoteFocus | null {
    const view = origin ? this.fileViewInWindow(origin) : this.app.workspace.getMostRecentLeaf()?.view;
    const file = view instanceof FileView ? view.file : null;
    if (!file || file.extension !== 'md') return null;
    const kind = String(this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind ?? '');
    const owner = this.projectFor(file.path);
    const project = owner?.notePath ? { project: { path: owner.notePath, name: owner.name } } : {};
    const editor = view instanceof MarkdownView && view.getMode() === 'source' ? view.editor : null;
    const focus = editor?.getSelection().trim() ?? '';
    if (!editor || !focus) return { path: file.path, name: file.basename, kind, ...project };
    const heading = this.headingAbove(file, editor.getCursor('from').line);
    return { path: file.path, name: file.basename, kind, focus, ...(heading ? { section: heading.heading } : {}), ...project };
  }
  private activeMarkdown(origin?: WorkspaceLeaf): TFile | null {
    const file = this.activeFile(origin);
    return file?.extension === 'md' ? file : null;
  }
  private summary(file: TFile): NoteSummary {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return { path: file.path, name: file.basename, folder: file.parent?.path ?? '', modified: file.stat.mtime, kind: String(frontmatter?.tangrow_kind ?? ''), status: String(frontmatter?.tangrow_status ?? '') };
  }
  private invalidateNoteData(path?: string): void {
    ownerBot: {
      this.botIndexRevision = (this.botIndexRevision ?? 0) + 1;
      this.bot?.questions.invalidate(path);
      this.bot?.followUps?.invalidate();
    }
    this.wiki.invalidate(path);
    this.reportSource.invalidate(path);
    this.cachedSnapshot = null;
    if (path === undefined) {
      this.taskReads.clear();
      this.queuedTaskFiles.length = 0;
      this.taskLabels.clear();
    } else {
      this.taskReads.delete(path);
      this.taskLabels.delete(path);
    }
  }
  private currentTaskRead(read: TaskLabelRead | undefined, file: TFile): boolean {
    return read?.file === file && read.mtime === file.stat.mtime && read.size === file.stat.size;
  }
  private indexTaskLabels(file: TFile): void {
    if (!this.alive || this.currentTaskRead(this.taskReads.get(file.path), file) || this.currentTaskRead(this.taskLabels.get(file.path), file)) return;
    const read = { file, path: file.path, mtime: file.stat.mtime, size: file.stat.size };
    this.taskReads.set(file.path, read);
    this.queuedTaskFiles.push(read);
    if (this.taskReadWorkers < 4) void this.readQueuedTaskLabels();
  }
  private async readQueuedTaskLabels(): Promise<void> {
    this.taskReadWorkers++;
    let read: TaskLabelRead | undefined;
    while ((read = this.queuedTaskFiles.pop())) {
      const { file, path } = read;
      if (this.taskReads.get(path) !== read) continue;
      const lines = new Map<number, string>();
      let duplicates: Map<number, string> | undefined;
      try {
        const content = await this.app.vault.read(file);
        content.split(/\r?\n/).forEach((line, index) => {
          const label = indexedTaskLabel(line);
          if (label !== null) lines.set(index, line);
        });
        ownerBot: duplicates = duplicateTaskRevisions(lines, content);
        ownerBot: read.revision = duplicates?.values().next().value ?? revisionOfParts(null, content, content);
      } catch { /* Keep the location label when the source cannot be read. */ }
      if (!this.alive) break;
      if (this.taskReads.get(path) !== read) continue;
      this.taskReads.delete(path);
      if (this.app.vault.getAbstractFileByPath(path) === file && this.currentTaskRead(read, file)) this.taskLabels.set(path, { ...read, lines, duplicates });
      // Show partial results on slow storage without rebuilding the vault snapshot after each read.
      this.taskLabelRefresh ??= setTimeout(() => {
        this.taskLabelRefresh = undefined;
        this.notify();
      }, 180);
    }
    if (--this.taskReadWorkers === 0 && this.alive) {
      clearTimeout(this.taskLabelRefresh);
      this.taskLabelRefresh = undefined;
      this.notify();
      ownerBot: this.bot?.followUps?.labelsReady();
    }
  }
  private indexedTaskText(file: TFile, line: number): string | undefined {
    const index = this.taskLabels.get(file.path);
    const raw = index && this.currentTaskRead(index, file) ? index.lines.get(line) : undefined;
    return raw === undefined ? undefined : indexedTaskLabel(raw) ?? undefined;
  }
  snapshot(origin?: WorkspaceLeaf): Snapshot {
    const active = this.activeFile(origin);
    if (this.cachedSnapshot) return {
      ...this.cachedSnapshot,
      active: active ? this.summary(active) : null,
      activePinned: active ? this.app.metadataCache.getFileCache(active)?.frontmatter?.tangrow_pin === true : false,
      widePage: active?.extension === 'md' ? this.isWide(active.path) : false,
      focus: this.focus,
      focusRemainingMs: remainingMs(this.focus, Date.now())
    };
    const files = this.app.vault.getMarkdownFiles();
    const excludeSupport = hasValidSupportFolder(this.settings);
    const notes = files.filter((file) => !excludeSupport || !inFolder(file.path, this.settings.supportFolder));
    const recent = [...notes].sort((a, b) => b.stat.mtime - a.stat.mtime);
    const taskNotes: TaskSummary[] = [];
    const habitDays = new Map<string, Set<string>>();
    const focusSessions = new Set<string>();
    let totalMinutes = 0;
    const byKind = (file: TFile, kind: string): boolean => this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind === kind;
    for (const file of files) {
      const cache = this.app.metadataCache.getFileCache(file);
      const fm = cache?.frontmatter;
      if (fm?.tangrow_kind === 'focus' && typeof fm.tangrow_minutes === 'number' && Number.isFinite(fm.tangrow_minutes) && fm.tangrow_minutes >= 0) {
        const identity = typeof fm.tangrow_session_id === 'string' && fm.tangrow_session_id.trim() ? `session:${fm.tangrow_session_id}` : `path:${file.path}`;
        if (!focusSessions.has(identity)) { totalMinutes += fm.tangrow_minutes; focusSessions.add(identity); }
      }
      if (fm?.tangrow_kind === 'habit' && typeof fm.tangrow_habit_id === 'string' && typeof fm.tangrow_day === 'string') {
        const days = habitDays.get(fm.tangrow_habit_id) ?? new Set<string>();
        days.add(fm.tangrow_day);
        habitDays.set(fm.tangrow_habit_id, days);
      }
      if ((excludeSupport && inFolder(file.path, this.settings.supportFolder)) || inFolder(file.path, this.settings.archiveFolder)) continue;
      if (cache?.listItems?.some((item) => item.task === ' ' || item.task === '/')) this.indexTaskLabels(file);
      for (const item of cache?.listItems ?? []) {
        if (item.task !== ' ' && item.task !== '/') continue;
        const line = item.position.start.line;
        const indexed = this.indexedTaskText(file, line);
        taskNotes.push({ path: file.path, line, done: false, status: item.task,
          text: indexed ?? this.t('{name} · line {line}', { name: file.basename, line: line + 1 }),
          ...(indexed === undefined ? { labelPending: true } : {}) });
      }
    }
    const supportFiles = [...baseDefinitions(this.settings).map((definition) => definition.filename), 'README.md'];
    const included = workbenchPathIncluded(this.settings);
    this.cachedSnapshot = {
      active: active ? this.summary(active) : null,
      activePinned: active ? this.app.metadataCache.getFileCache(active)?.frontmatter?.tangrow_pin === true : false,
      counts: { notes: notes.length, projects: notes.filter((file) => inFolder(file.path, this.settings.projectFolder)).length, captures: notes.filter((file) => byKind(file, 'capture')).length, drafts: notes.filter((file) => byKind(file, 'draft')).length, focusMinutes: Math.round(totalMinutes * 100) / 100, tasks: taskNotes.length },
      recent: recent.slice(0, 8).map((file) => this.summary(file)),
      recentOpened: this.recentOpened.flatMap((path) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        return file instanceof TFile ? [this.summary(file)] : [];
      }),
      pins: files.filter((file) => this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_pin === true).sort((left, right) => right.stat.mtime - left.stat.mtime || left.path.localeCompare(right.path)).map((file) => this.summary(file)),
      captures: sortCaptures(notes.filter((file) => byKind(file, 'capture')).map((file) => {
        const cache = this.app.metadataCache.getFileCache(file);
        const fields = cache?.frontmatter ?? {};
        return { ...this.summary(file), created: captureCreated(fields.created, file.stat.ctime, file.stat.mtime),
          processed: captureIsProcessed(fields), processing: Boolean(fields.tangrow_capture_processing), tags: cache ? getAllTags(cache) ?? [] : [] };
      })),
      drafts: recent.filter((file) => byKind(file, 'draft')).map((file) => this.summary(file)),
      tasks: taskNotes,
      habits: this.settings.habits.map((habit) => {
        const days = habitDays.get(habit.id) ?? new Set<string>();
        return { ...habit, completedToday: days.has(dayKey()), streak: streak(days), days: recentDays(14).map((day) => days.has(day)) };
      }),
      focus: this.focus,
      focusRemainingMs: remainingMs(this.focus, Date.now()),
      supportReady: excludeSupport && supportFiles.every((filename) => this.app.vault.getAbstractFileByPath(`${this.settings.supportFolder}/${filename}`) instanceof TFile),
      projectFolders: this.app.vault.getAllFolders().filter((folder) => inFolder(folder.path, this.settings.projectFolder) && included(folder.path))
        .map((folder) => folder.path).sort((left, right) => left.localeCompare(right)),
      widePage: active?.extension === 'md' ? this.isWide(active.path) : false
    };
    return this.cachedSnapshot;
  }

  private async ensureFolder(folder: string): Promise<void> {
    const path = safeFolder(folder);
    let current = '';
    for (const segment of path.split('/')) {
      current = current ? `${current}/${segment}` : segment;
      const found = this.app.vault.getAbstractFileByPath(current);
      if (found && !(found instanceof TFolder)) throw new Error(this.t('A file already exists at {path}.', { path: current }));
      if (!found) await this.app.vault.createFolder(current);
    }
  }
  private reservedCapturePaths(): Set<string> {
    const paths = new Set<string>();
    if (this.submissions.capture?.path) paths.add(this.submissions.capture.path);
    for (const draft of this.recoveryDrafts.values()) {
      if (draft.submission?.path) paths.add(draft.submission.path);
    }
    return paths;
  }
  private async createUnique(folder: string, title: string, body: string, fields: Record<string, unknown>,
    { source, noteSubmission, avoidNames = [] }: { source?: CardSource; noteSubmission?: DraftSubmission; avoidNames?: readonly string[] } = {}): Promise<TFile> {
    folder = safeFolder(folder);
    title = safeTitle(title);
    await this.ensureFolder(folder);
    let path = `${folder}/${title}.md`;
    let suffix = 2;
    const reserved = fields.tangrow_kind === 'capture' ? this.reservedCapturePaths() : undefined;
    const avoided = (candidate: string) => avoidNames.includes(candidate.slice(folder.length + 1, -3).toLowerCase());
    while (reserved?.has(path) || this.app.vault.getAbstractFileByPath(path) || avoided(path)) path = `${folder}/${title} (${suffix++}).md`;
    if (noteSubmission) {
      noteSubmission.path = path;
      fields.tangrow_submission_id = noteSubmission.id;
    }
    if (source) {
      if (source.captureFile || source.includeLink !== false) {
        const file = source.captureFile ? this.captureFile(source.path) : this.app.vault.getAbstractFileByPath(source.path);
        if (source.captureFile && file !== source.captureFile) throw new Error('This capture no longer exists.');
        if (!(file instanceof TFile) || file.extension !== 'md') throw new Error('The card source no longer exists.');
        fields.tangrow_sources = [newNotePropertyWikiLink(this.app.metadataCache, file, path, source.anchor)];
      }
      body = rebaseMarkdownLinks(body, source.path, path,
        (link, from) => this.app.metadataCache.getFirstLinkpathDest(link, from)?.path ?? null, { sourceLocalAnchors: true });
    }
    const content = newNoteContent(title, body, fields);
    try { return await this.app.vault.create(path, content); }
    catch (error) {
      if (noteSubmission) {
        const saved = await findSubmittedNote(this.app, noteSubmission, 'note', false);
        if (saved) return saved;
      }
      if (fields.tangrow_kind !== 'card') throw error;
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) {
        const saved = await this.app.vault.read(existing);
        const info = getFrontMatterInfo(saved);
        const actual = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> | null : null;
        if (actual?.tangrow_kind === 'card' && actual.tangrow_id === fields.tangrow_id) return existing;
      }
      throw error;
    }
  }
  private async recoverSubmittedDrafts(): Promise<void> {
    let recovered = false;
    for (const key of ['capture', 'writing'] as const) {
      const submission = this.submissions[key];
      if (!submission) continue;
      const file = await findSubmittedNote(this.app, submission, key === 'capture' ? 'capture' : 'draft');
      if (!this.alive) return;
      if (!file || this.submissions[key] !== submission) continue;
      this.submissions[key] = null;
      if (key === 'capture') { this.composer.capture = ''; this.captureRevision++; }
      else { this.scratch = ''; this.composer.scratchTitle = ''; this.scratchRevision++; }
      recovered = true;
    }
    for (const draft of this.recoveryDrafts.values()) {
      const file = (draft.noteSubmission?.path && await findSubmittedNote(this.app, draft.noteSubmission, 'note'))
        || (draft.submission?.path && await findSubmittedNote(this.app, draft.submission, 'capture'));
      if (!this.alive) return;
      if (file && this.recoveryDrafts.get(draft.id) === draft) {
        this.recoveryDrafts.delete(draft.id);
        recovered = true;
      }
    }
    if (recovered) {
      try { await this.persist(); }
      catch (error) { this.scheduleComposerSave(); throw error; }
    }
  }
  private async createSubmittedNote(submission: DraftSubmission, kind: SubmissionKind, title: string, body: string, fields: Record<string, unknown>, projectPath?: string): Promise<TFile> {
    if (submission.path !== null) {
      const saved = await findSubmittedNote(this.app, submission, kind);
      if (saved) return saved;
    } else {
      let project: DraftSubmission['project'];
      if (kind === 'draft' && projectPath) {
        const note = this.workbenchProjectNote(projectPath);
        project = { path: safeFolder(projectPath), notePath: safeFolder(note.path) };
      }
      // A folder project keeps its manuscripts; a root-level project note would turn a sibling file into another project.
      const projectFolder = project && this.app.vault.getAbstractFileByPath(project.path);
      const folder = projectFolder instanceof TFolder ? projectFolder.path : safeFolder(this.settings.inboxFolder);
      // Beside the project note, a case or Unicode variant of its name is the same file on common desktop disks.
      const siblings = projectFolder instanceof TFolder ? new Set(projectFolder.children.map((child) => portableCollisionKey(child.path))) : undefined;
      // A manuscript named like the project's canonical note would be read as the project note and leave its content list.
      const canonical = projectFolder instanceof TFolder ? canonicalEntityNames(projectFolder.path) : [];
      title = safeTitle(title);
      let path = `${folder}/${title}.md`;
      let suffix = 2;
      const reserved = kind === 'capture' ? this.reservedCapturePaths() : undefined;
      const taken = (candidate: string) => reserved?.has(candidate) || this.app.vault.getAbstractFileByPath(candidate)
        || siblings?.has(portableCollisionKey(candidate)) || canonical.includes(candidate.slice(folder.length + 1, -3).toLowerCase());
      while (taken(path)) path = `${folder}/${title} (${suffix++}).md`;
      if (project) submission.project = project;
      submission.path = path;
    }
    // Persist the receipt before creating Markdown. A failed barrier must not write a note.
    await this.persist();
    if (!this.alive || this.persistenceCoordinator().owner !== this.persistenceOwner) throw new Error('Tangrow could not complete this action.');
    const path = submission.path;
    await this.ensureFolder(path.slice(0, path.lastIndexOf('/')));
    const projectLink = submission.project ? await this.submittedDraftProjectLink(submission, path) : undefined;
    const heading = path.slice(path.lastIndexOf('/') + 1, -3);
    const content = `---\n${stringifyYaml({ ...fields, ...(projectLink ? { tangrow_project: projectLink } : {}), tangrow_submission_id: submission.id })}---\n\n# ${heading}\n\n${body}\n`;
    try { return await this.app.vault.create(path, content); }
    catch (error) {
      // A create can report failure after writing; retry only if no matching receipt exists.
      const saved = await findSubmittedNote(this.app, submission, kind, false);
      if (saved) return saved;
      throw error;
    }
  }
  private async submittedDraftProjectLink(submission: DraftSubmission, path: string): Promise<string | undefined> {
    const project = submission.project;
    if (!project) return;
    try {
      const entity = this.workbenchEntity(project.path, this.settings.projectFolder, 'Choose an existing project.');
      const note = entity instanceof TFile && entity.path === project.notePath ? entity
        : this.workbenchLinkedNote(project.notePath, entity.path, 'Choose an existing project note.');
      const link = newNotePropertyWikiLink(this.app.metadataCache, note, path);
      if (/^\[\[[^\[\]\r\n|]+\]\]$/.test(link)) return link;
    } catch { /* the project or its saved note is no longer usable */ }
    submission.path = null;
    delete submission.project;
    await this.persist();
    throw new Error('The saved project is unavailable. Choose a project again or save as a draft.');
  }
  async setup(): Promise<void> {
    await this.exclusive(async () => {
      validateFolderSettings(this.settings);
      await this.ensureFolder(this.settings.supportFolder);
      const created = await this.createMissingBases(this.settings);
      const upgraded = await this.upgradeGeneratedBases();
      this.notify();
      new Notice(upgraded
        ? this.t('Tangrow: created {created} Bases and updated {updated} unmodified Bases to the current version. Customized Bases were left unchanged.', { created, updated: upgraded })
        : this.t('Tangrow: created {count} Bases. Existing files were preserved.', { count: created }));
    });
  }
  /**
   * Replaces Bases that still match an earlier generated version with the current one.
   * Runs only from setup and openBase, never on load: a startup write could race sync and
   * overwrite a customization another device made, and writing waits for a valid companion folder.
   * The match is checked again inside Vault.process, so repeated or concurrent runs write the same bytes once.
   */
  private async upgradeGeneratedBases(ids?: readonly BaseId[]): Promise<number> {
    const settings = this.settings;
    if (!this.alive || !hasValidSupportFolder(settings)) return 0;
    let upgraded = 0;
    for (const definition of baseDefinitions(settings)) {
      if (!definition.legacyContents.length || (ids && !ids.includes(definition.id))) continue;
      const file = this.app.vault.getAbstractFileByPath(`${settings.supportFolder}/${definition.filename}`);
      if (!(file instanceof TFile) || file.extension !== 'base') continue;
      if (upgradedBaseContent(definition, await this.app.vault.cachedRead(file), parseYaml) === undefined) continue;
      if (!this.alive) break;
      await this.app.vault.process(file, (content) => {
        const next = this.alive ? upgradedBaseContent(definition, content, parseYaml) : undefined;
        if (next === undefined) return content;
        upgraded++;
        return next;
      });
    }
    return upgraded;
  }
  private async createMissingBases(settings: Settings): Promise<number> {
    let created = 0;
    for (const definition of baseDefinitions(settings)) {
      const path = `${settings.supportFolder}/${definition.filename}`;
      if (this.app.vault.getAbstractFileByPath(path)) continue;
      await this.app.vault.create(path, definition.content);
      created++;
    }
    const readmePath = `${settings.supportFolder}/README.md`;
    if (!this.app.vault.getAbstractFileByPath(readmePath)) await this.app.vault.create(readmePath, setupReadme(settings));
    return created;
  }
  async openBase(id: BaseId): Promise<void> {
    const definition = baseDefinitions(this.settings).find((item) => item.id === id);
    if (!definition) throw new Error('Unknown Base.');
    const path = `${this.settings.supportFolder}/${definition.filename}`;
    if (!this.app.vault.getAbstractFileByPath(path)) await this.setup();
    else {
      // A failed upgrade still opens the Base as it is.
      try { await this.exclusive(() => this.upgradeGeneratedBases([id])); }
      catch (error) { new Notice(this.error(error)); }
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'base') throw new Error('The Base path is occupied by another file.');
    await this.app.workspace.getLeaf('tab').openFile(file);
  }
  async openNote(path: string, line?: number, anchor?: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error('This note no longer exists.');
    const candidate = this.app.workspace.getLeaf(false);
    const candidateType = candidate.view.getViewType();
    const useNewTab = candidateType === CAPTURE_VIEW_TYPE || candidateType === REPORT_VIEW_TYPE || candidateType === TASKS_VIEW_TYPE;
    if (anchor) {
      await this.app.workspace.openLinkText(`${file.path}${anchor}`, '', useNewTab ? 'tab' : false);
      return;
    }
    const leaf = useNewTab ? this.app.workspace.getLeaf('tab') : candidate;
    await leaf.openFile(file, { active: true, eState: line === undefined ? undefined : { line } });
  }
  private async openCreatedNote(file: TFile): Promise<void> {
    try { await this.openNote(file.path); }
    catch (error) { new Notice(this.t('Note saved at {path}. Could not open it. {error}', { path: file.path, error: this.error(error) })); }
  }
  private projectFilingFolder(folder: string): string {
    if (!workbenchPathIncluded(this.settings)(folder)) throw new Error('Choose a project folder outside the archive and companion folders.');
    return folder;
  }
  private async createNewProject(title: string, body: string, projectType?: string): Promise<TFile> {
    title = safeTitle(title);
    const root = safeFolder(this.settings.projectFolder);
    const folderPath = this.projectFilingFolder(`${root}/${title}`);
    const existing = this.app.vault.getAbstractFileByPath(folderPath);
    if (existing && (!(existing instanceof TFolder) || this.retryableProjectFolders.get(existing) !== folderPath)) {
      throw new Error('This project folder already exists. Choose it from the existing project list.');
    }
    if (!existing) await this.ensureFolder(root);
    const folder = existing ?? await this.app.vault.createFolder(folderPath);
    this.retryableProjectFolders.delete(folder);
    if (this.app.vault.getAbstractFileByPath(folderPath) !== folder || folder.children.length) {
      throw new Error('This project folder already exists. Choose it from the existing project list.');
    }

    const path = `${folderPath}/${title}.md`;
    const type = readProjectType(projectType);
    const content = newNoteContent(title, body, {
      tangrow_kind: 'project', tangrow_status: 'open', created: dateTime().format('YYYY-MM-DDTHH:mm:ssZ'),
      ...(OWNER_BUILD ? { tangrow_id: uid() } : {}),
      ...(type ? { tangrow_project_type: type } : {})
    });
    try { return await this.app.vault.create(path, content); }
    catch (error) {
      const written = this.app.vault.getAbstractFileByPath(path);
      if (written instanceof TFile && written.parent === folder && await this.app.vault.read(written).catch(() => null) === content) return written;
      // A failed write may leave a newly created directory for this project.
      if (this.app.vault.getAbstractFileByPath(folderPath) === folder && !folder.children.length) this.retryableProjectFolders.set(folder, folderPath);
      throw error;
    }
  }
  async createNote(kind: NoteKind, title: string, projectFolder?: string, body = '', projectType?: string): Promise<void> {
    if (kind === 'card') return this.createCard(title, body);
    const file = await this.exclusive(() => {
      let folder = this.settings.inboxFolder;
      if (kind === 'project') {
        if (!projectFolder) return this.createNewProject(title, body, projectType);
        const root = safeFolder(this.settings.projectFolder);
        folder = this.projectFilingFolder(safeFolder(projectFolder));
        if (!inFolder(folder, root) || !(this.app.vault.getAbstractFileByPath(folder) instanceof TFolder)) throw new Error('Choose an existing project subfolder.');
      }
      return this.createUnique(folder, title, body, { tangrow_kind: kind, tangrow_status: 'open', created: dateTime().format('YYYY-MM-DDTHH:mm:ssZ') });
    });
    if (kind === 'project' && this.alive) this.notify();
    await this.openCreatedNote(file);
  }
  async createCard(title: string, body: string, source?: CardSource): Promise<void> {
    const finishCapture = !!source?.captureFile && source.markCaptureProcessed === true;
    let finishError: unknown;
    const file = await this.exclusive(async () => {
      if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
      validateFolderSettings(this.settings);
      if (source?.captureFile) await this.readCaptureSource(source.path, source.captureFile);
      const fields = { tangrow_kind: 'card', tangrow_id: uid(), tangrow_stage: 'seed', created: new Date().toISOString() };
      const card = await this.createUnique(this.settings.cardFolder, title, body, fields, { source });
      if (finishCapture) {
        // The card is already saved: a failure here must not make a retry create a second card.
        try {
          if (this.app.vault.getAbstractFileByPath(source!.path) !== source!.captureFile) throw new Error('This capture no longer exists.');
          await processCapturedNote(this.app, this.settings, source!.path, { action: 'done' });
        } catch (error) { finishError = error; }
      }
      return card;
    });
    if (finishCapture) {
      this.reportSource.invalidate();
      this.notify();
      if (finishError !== undefined) new Notice(this.t('Card saved, but the capture could not be marked processed: {error}', { error: this.error(finishError) }));
    }
    try { await this.openNote(file.path); }
    catch (error) { new Notice(this.error(error)); }
  }
  private async createHub(title: string): Promise<void> {
    const file = await this.exclusive(async () => {
      if (!this.alive || !this.requireAccess()) return null;
      if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
      validateFolderSettings(this.settings);
      return this.createUnique(this.settings.cardFolder, title, '', { tangrow_kind: 'hub', created: new Date().toISOString() });
    });
    if (!file || !this.alive) return;
    try { await this.openNote(file.path); }
    catch (error) { new Notice(this.error(error)); }
  }
  async addWritingMaterial(draftPath: string, sourcePath: string): Promise<void> {
    await this.exclusive(async () => {
      if (!this.settings.knowledgeEnabled) throw new Error('Knowledge features are disabled.');
      const draft = this.app.vault.getAbstractFileByPath(draftPath);
      const source = this.app.vault.getAbstractFileByPath(sourcePath);
      if (!(draft instanceof TFile) || draft.extension !== 'md') throw new Error('The selected manuscript no longer exists.');
      if (!(source instanceof TFile) || source.extension !== 'md') throw new Error('The selected material no longer exists.');
      if (draft === source) throw new Error('Choose material from a different note.');
      await this.app.fileManager.processFrontMatter(draft, (fields) => {
        if (fields.tangrow_kind !== 'draft') throw new Error('The selected file is no longer a manuscript.');
        const previous: unknown = fields.tangrow_materials;
        const materials = Array.isArray(previous) ? previous : previous == null ? [] : [previous];
        const link = propertyWikiLink(this.app.metadataCache, source, draft.path);
        if (materials.some((entry) => {
          if (entry === link) return true;
          const parsed = resolvePropertyLink(this.app.metadataCache, draft, entry);
          return parsed?.path === source.path && !parsed.anchor;
        })) return;
        fields.tangrow_materials = [...materials, link];
      });
    });
    this.notify();
  }
  async createNoteWithBody(title: string, body: string, submission?: DraftSubmission): Promise<void> {
    const file = await this.exclusive(async () => {
      if (submission?.path) {
        const saved = await findSubmittedNote(this.app, submission, 'note');
        if (saved) return saved;
      }
      const fields = { tangrow_kind: 'note', tangrow_status: 'open', created: dateTime().format('YYYY-MM-DDTHH:mm:ssZ') };
      return this.createUnique(this.settings.inboxFolder, title, body, fields, { noteSubmission: submission });
    });
    await this.openCreatedNote(file);
  }
  private workbenchEntity(path: string, root: string, error: string): TFile | TFolder {
    const entry = this.app.vault.getAbstractFileByPath(path);
    const isEntity = entry instanceof TFolder || (entry instanceof TFile && entry.extension === 'md');
    if (!isEntity || path.slice(0, path.lastIndexOf('/')) !== root || !workbenchPathIncluded(this.settings)(path)) throw new Error(error);
    return entry;
  }
  private workbenchLinkedNote(path: string | null | undefined, root: string, error: string): TFile {
    const entry = path ? this.app.vault.getAbstractFileByPath(path) : null;
    if (!(entry instanceof TFile) || entry.extension !== 'md' || !inFolder(entry.path, root) || !workbenchPathIncluded(this.settings)(entry.path)) throw new Error(error);
    return entry;
  }
  private canonicalWorkbenchNotes(folder: TFolder): TFile[] {
    const included = workbenchPathIncluded(this.settings);
    return canonicalEntityNotes(this.app.vault.getMarkdownFiles().filter((file) => file.parent?.path === folder.path && included(file.path)), folder.path);
  }
  private workbenchProjectNote(path: string): TFile {
    const project = this.workbenchEntity(path, this.settings.projectFolder, 'Choose an existing project.');
    if (project instanceof TFile) return project;
    const notePath = this.workbenchProjects().find((entry) => entry.path === path)?.notePath;
    return this.workbenchLinkedNote(notePath, project.path, 'Choose an existing project note.');
  }
  private workbenchArea(path: string): TFile | TFolder {
    const area = this.workbenchEntity(path, this.settings.areaFolder, 'Choose an existing area.');
    if (area instanceof TFile && isStandaloneAreaMember(area.path, this.app.metadataCache.getFileCache(area)?.frontmatter, this.settings.areaFolder)) {
      throw new Error('Choose an existing area.');
    }
    return area;
  }
  private workbenchAreaNote(path: string): TFile {
    const area = this.workbenchArea(path);
    const notePath = area instanceof TFile ? area.path : this.workbenchAreas().find((entry) => entry.path === path)?.notePath;
    return this.workbenchLinkedNote(notePath, area.path === notePath ? this.settings.areaFolder : area.path, 'This area has no note to link.');
  }
  private async setWorkbenchProjectMetadata(
    projectPath: string, property: ProjectNoteProperty, valueAt: (ownerPath: string) => string | null
  ): Promise<void> {
    const project = this.workbenchEntity(projectPath, this.settings.projectFolder, 'Choose an existing project.');
    const canonical = project instanceof TFile ? [project] : this.canonicalWorkbenchNotes(project);
    const notes = await Promise.all(canonical.map(async (file) => {
      const path = file.path;
      const info = getFrontMatterInfo(await this.app.vault.read(file));
      const parsed: unknown = info.exists ? parseYaml(info.frontmatter) : null;
      const frontmatter = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      return { file, path, frontmatter };
    }));
    const owner = projectMetadataOwner(notes, property);
    if (!owner || this.app.vault.getAbstractFileByPath(owner.path) !== owner.file) throw new Error('Choose an existing project note.');
    const value = valueAt(owner.path);
    const hasFallback = value === null && notes.some((note) => note !== owner && hasProjectMetadataValue(note.frontmatter?.[property]));
    await this.app.fileManager.processFrontMatter(owner.file, (fields) => {
      if (value === null && !hasFallback) delete fields[property];
      else fields[property] = value;
    });
  }
  async setWorkbenchProjectArea(projectPath: string, areaPath: string | null): Promise<void> {
    await this.exclusive(() => this.setWorkbenchProjectMetadata(projectPath, 'tangrow_area',
      (path) => areaPath === null ? null : propertyWikiLink(this.app.metadataCache, this.workbenchAreaNote(areaPath), path)));
    this.notify();
  }
  async setWorkbenchProjectType(projectPath: string, type: string | null): Promise<void> {
    const value = readProjectType(type);
    await this.exclusive(() => this.setWorkbenchProjectMetadata(projectPath, 'tangrow_project_type', () => value));
    this.notify();
  }
  async linkWorkbenchNote(notePath: string, projectPath: string): Promise<void> {
    await this.exclusive(async () => {
      const file = this.app.vault.getAbstractFileByPath(notePath);
      const project = this.workbenchProjectNote(projectPath);
      if (!(file instanceof TFile) || file.extension !== 'md' || !workbenchPathIncluded(this.settings)(notePath)
        || !this.workbenchLinkCandidates().some((candidate) => candidate.path === notePath)) throw new Error('Choose an existing note to link.');
      if (file === project) throw new Error('Choose a note outside the project note itself.');
      const link = propertyWikiLink(this.app.metadataCache, project, notePath);
      await this.app.fileManager.processFrontMatter(file, (fields) => { fields.tangrow_project = link; });
    });
    this.notify();
  }
  openNewAreaNote(areaPath: string): void {
    if (!this.alive || !this.requireAccess()) return;
    this.workbenchArea(areaPath);
    this.openNotePrompt('New note in this area', 'Note title', (title) => this.createAreaNote(areaPath, title));
  }
  private async createAreaNote(areaPath: string, title: string): Promise<void> {
    const file = await this.exclusive(async () => {
      if (!this.alive || !this.requireAccess()) return null;
      const area = this.workbenchArea(areaPath);
      const folder = area instanceof TFolder ? area.path : this.settings.areaFolder;
      const link = area instanceof TFile ? newNotePropertyWikiLink(this.app.metadataCache, area, `${folder}/${safeTitle(title)}.md`) : '';
      // A typed title is still an ordinary member note: as the area's canonical note its `tangrow_status: open` would
      // become the area's status, and its creation date could count the area as new (PARA 4.1).
      return this.createUnique(folder, title, link, { tangrow_kind: 'note', tangrow_status: 'open', created: dateTime().format('YYYY-MM-DDTHH:mm:ssZ'),
        ...(link ? { tangrow_area_member: link } : {}) }, { avoidNames: filedNoteNamesToAvoid(this.settings, folder) });
    });
    if (!file || !this.alive) return;
    try { await this.openNote(file.path); }
    catch (error) { new Notice(this.error(error)); }
  }
  async setWorkbenchProjectStatus(projectPath: string, status: 'open' | 'done'): Promise<void> {
    let affected: string[] = [];
    try {
      await this.exclusive(async () => {
        const project = this.workbenchEntity(projectPath, this.settings.projectFolder, 'Choose an existing project.');
        const statusSource = (file: TFile) => reportStatusSource({ path: file.path, frontmatter: this.app.metadataCache.getFileCache(file)?.frontmatter });
        const files = project instanceof TFile ? [project] : this.canonicalWorkbenchNotes(project);
        const change: ReportStatusChange = project instanceof TFile
          ? { kind: 'note', source: statusSource(project), status }
          : { kind: 'entity', collection: 'projects', path: project.path, sources: files.map(statusSource), status };
        affected = files.length ? files.map((file) => file.path) : [`${project.path}/README.md`];
        // Reporting exclusions do not remove a project from the sidebar.
        await writeReportStatus(this.app, { ...this.settings, reportExcludedFolders: [] }, change);
      });
    } finally {
      for (const path of affected) this.invalidateNoteData(path);
      if (affected.length) this.notify();
    }
  }
  async revealWorkbenchPath(path: string): Promise<void> {
    const entry = this.app.vault.getAbstractFileByPath(path);
    if (!entry) throw new Error('This file or folder no longer exists.');
    if (!await revealInFileList(this.app, entry)) new Notice(this.t('Open the file explorer and locate: {path}', { path }));
  }
  async addTask(text: string, options: { due?: string; target?: 'overview' | 'daily'; projectNotePath?: string; areaPath?: string } = {}): Promise<string> {
    const line = taskLine(text, options.due);
    const path = options.target === 'daily' ? await this.ensurePeriodicNote('daily', dayKey()) : this.settings.taskOverviewPath;
    await this.exclusive(async () => {
      const note = this.app.vault.getAbstractFileByPath(path);
      if (!(note instanceof TFile) || note.extension !== 'md') throw new Error('Set an existing Tasks note path in Tangrow settings.');
      let entry = line;
      if (options.projectNotePath !== undefined) {
        const project = this.app.vault.getAbstractFileByPath(options.projectNotePath);
        if (!(project instanceof TFile) || project.extension !== 'md' || !inFolder(project.path, this.settings.projectFolder)
          || inFolder(project.path, this.settings.archiveFolder) || (hasValidSupportFolder(this.settings) && inFolder(project.path, this.settings.supportFolder))) {
          throw new Error('Choose an existing project note.');
        }
        entry += ` ${propertyWikiLink(this.app.metadataCache, project, note.path)}`;
      }
      if (options.areaPath !== undefined) entry += ` ${propertyWikiLink(this.app.metadataCache, this.workbenchAreaNote(options.areaPath), note.path)}`;
      await this.app.vault.process(note, (content) => appendTaskLine(content, entry));
      this.invalidateNoteData(path);
    });
    if (!this.alive) return path;
    this.notify();
    new Notice(this.t('Task added to {path}.', { path }));
    return path;
  }
  async addProjectTask(projectNotePath: string, title: string): Promise<void> {
    await this.addTask(title, { projectNotePath });
  }
  async addAreaTask(areaPath: string, title: string): Promise<void> {
    await this.addTask(title, { areaPath });
  }
  async completeTask(path: string, line: number, expectedLabel?: string): Promise<void> {
    await this.exclusive(async () => {
      const note = this.app.vault.getAbstractFileByPath(path);
      if (!(note instanceof TFile) || note.extension !== 'md') throw new Error('This note no longer exists.');
      // The indexed label, when known, proves the line is still the task the user saw.
      const label = expectedLabel ?? indexedTaskLabel(this.taskLabels.get(path)?.lines.get(line) ?? '') ?? undefined;
      await this.app.vault.process(note, (content) => completeTaskLine(content, line, label));
      this.invalidateNoteData(path);
    });
    if (this.alive) this.notify();
  }

  taskViewData(): TaskViewData {
    const state = this.snapshot();
    const { taskOverviewPath, inboxFolder, journalFolder, journalFormat } = this.settings;
    const scope = JSON.stringify([this.tasksSince, taskOverviewPath, inboxFolder, journalFolder, journalFormat]);
    if (this.taskViewIndex?.tasks === state.tasks && this.taskViewIndex.scope === scope) return this.taskViewIndex.data;
    const data = buildTaskViewData(state.tasks, this.workbenchPara(), (path) => {
      const file = this.app.vault.getAbstractFileByPath(path);
      return file instanceof TFile ? { name: file.basename, modified: file.stat.mtime, daily: this.dailyNoteDate(file) } : undefined;
    }, this.settings, this.tasksSince);
    this.taskViewIndex = { tasks: state.tasks, scope, data };
    return data;
  }
  private dailyNoteDate(file: TFile): string | null {
    const fields = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const stamped = stampedDailyDate(fields);
    if (stamped) return stamped;
    if (!inFolder(file.path, this.settings.journalFolder)) return null;
    const relative = file.path.slice(this.settings.journalFolder.length + 1).replace(/\.md$/i, '');
    const parse = moment as unknown as (input: string, format: string, strict: boolean) => { isValid(): boolean; format(pattern: string): string };
    const date = parse(relative, this.settings.journalFormat, true);
    return date.isValid() ? date.format('YYYY-MM-DD') : null;
  }
  taskActions(parent: HTMLElement, item: TaskLineRef & { path: string }) {
    ownerBot: this.bot?.tab?.taskActions(parent, item, this.settings.laterTag);
  }
  async editTask(path: string, ref: TaskLineRef, edit: TaskEdit): Promise<TaskEditResult> {
    if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
    try {
      return await this.exclusive(async () => {
        const note = this.app.vault.getAbstractFileByPath(path);
        if (!(note instanceof TFile) || note.extension !== 'md') throw new Error('This note no longer exists.');
        let result: TaskEditResult | undefined;
        await this.app.vault.process(note, (content) => {
          result = editTaskLine(content, ref, edit);
          return result.content;
        });
        this.invalidateNoteData(path);
        if (!result) throw new Error('This task changed in its note. Open the note to review it.');
        return result;
      });
    } finally { if (this.alive) this.notify(); }
  }
  async openTasks(options: { tag?: string } = {}): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(TASKS_VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getLeaf('tab');
    if (!existing) await leaf.setViewState({ type: TASKS_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
    if (options.tag !== undefined && leaf.view instanceof TangrowTasks) leaf.view.filterTag(options.tag);
  }
  tagTree(scope: 'captures' | 'all'): TagNode[] {
    const state = this.snapshot();
    const hidden = [this.settings.laterTag];
    ownerBot: if (this.bot?.established) hidden.push(this.bot.delegate.tag);
    const key = JSON.stringify([...hidden, this.settings.archiveFolder, this.settings.supportFolder]);
    const cached = this.tagTrees.get(scope);
    if (cached?.source === state.captures && cached.key === key) return cached.tree;
    const included = workbenchPathIncluded(this.settings);
    const sets = scope === 'captures' ? state.captures.map((capture) => capture.tags ?? [])
      : this.app.vault.getMarkdownFiles().filter((file) => included(file.path)).map((file) => {
        const cache = this.app.metadataCache.getFileCache(file);
        return cache ? getAllTags(cache) ?? [] : [];
      });
    const tree = buildTagTree(sets, hidden);
    this.tagTrees.set(scope, { source: state.captures, key, tree });
    return tree;
  }
  tagPreferences(): TagPreferences { return this.tagPrefs; }
  updateTagPreferences(patch: Partial<TagPreferences>): void {
    this.tagPrefs = readTagPreferences({ ...this.tagPrefs, ...patch });
    this.scheduleComposerSave();
    this.notify();
  }
  loadTaskViewState(): TaskViewState { return this.taskViewPrefs; }
  saveTaskViewState(state: TaskViewState): void {
    const next = readTaskViewState(state);
    if (JSON.stringify(next) === JSON.stringify(this.taskViewPrefs)) return;
    this.taskViewPrefs = next;
    this.scheduleComposerSave();
  }
  async searchTag(tag: string): Promise<void> {
    const query = `tag:#${tag.replace(/^#/, '')}`;
    if (openGlobalSearch(this.app, query)) return;
    try {
      await window.navigator.clipboard.writeText(query);
      new Notice(this.t('Search is not available here. Copied {query}; paste it into the search panel.', { query }));
    } catch { new Notice(this.t('Search for {query} in the search panel.', { query })); }
  }
  async updateLaterTag(value: string): Promise<void> {
    const laterTag = readLaterTag(value);
    if (!laterTag) throw new Error('Use a tag made of letters, numbers, _, - or /.');
    await this.exclusive(async () => {
      const previous = this.settings;
      if (previous.laterTag === laterTag) return;
      this.settings = { ...previous, laterTag };
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }

  async updateReportStatus(change: ReportStatusChange): Promise<void> {
    const paths = change.kind === 'task' ? [change.task.path] : change.kind === 'note' ? [change.source.path]
      : [...change.sources.map((source) => source.path), `${change.path}/README.md`];
    try { await this.exclusive(() => writeReportStatus(this.app, this.settings, change)); }
    finally {
      for (const path of paths) this.invalidateNoteData(path);
      this.notify();
    }
  }

  private secrets(): SecretAccess | null {
    const storage = (this.app as unknown as { secretStorage?: Partial<SecretAccess> }).secretStorage;
    return typeof storage?.getSecret === 'function' && typeof storage.setSecret === 'function' ? storage as SecretAccess : null;
  }
  private keyFallback(id: ProviderPresetId, settings = this.settings): string {
    return id === 'anthropic' ? settings.aiApiKey : settings.aiProviderKeys[id] ?? '';
  }
  private withKeyFallback(settings: Settings, id: ProviderPresetId, key: string): Settings {
    if (id === 'anthropic') return { ...settings, aiApiKey: key };
    const keys = { ...settings.aiProviderKeys };
    if (key) keys[id] = key;
    else delete keys[id];
    return { ...settings, aiProviderKeys: keys };
  }
  /** Secret storage protects the key only when no plaintext fallback remains in data.json. */
  aiKeyProtected(id: ProviderPresetId = this.settings.aiProvider): boolean { return this.secrets() !== null && !this.keyFallback(id); }
  private aiKey(id: ProviderPresetId = this.settings.aiProvider): string {
    try { return this.secrets()?.getSecret(providerSecretId(id, AI_SECRET_ID))?.trim() || this.keyFallback(id); }
    catch { return this.keyFallback(id); }
  }
  hasAiKey(id: ProviderPresetId = this.settings.aiProvider): boolean { return Boolean(this.aiKey(id)); }
  /** Saves the key of one service, by default the selected one. Other services' keys are never touched. */
  async setAiKey(value: string, id: ProviderPresetId = this.settings.aiProvider): Promise<void> {
    const key = value.trim();
    if (key.length > 400 || /\s/.test(key)) throw new Error('This does not look like an API key.');
    const secretId = providerSecretId(id, AI_SECRET_ID);
    await this.exclusive(async () => {
      const secrets = this.secrets();
      const previous = this.keyFallback(id);
      const next = secrets ? '' : key;
      // Only a legacy plaintext key requires a write to both stores.
      const previousSecret = secrets && previous ? secrets.getSecret(secretId) ?? '' : undefined;
      if (secrets && key !== previousSecret) secrets.setSecret(secretId, key);
      if (next !== previous) {
        const previousSettings = this.settings;
        this.settings = this.withKeyFallback(previousSettings, id, next);
        try { await this.persist(); }
        catch (error) {
          this.settings = this.withKeyFallback(this.settings, id, previous);
          try {
            // Preserve any key changed independently while the plugin data write was pending.
            if (secrets && previousSecret !== undefined && previousSecret !== key && (secrets.getSecret(secretId) ?? '') === key) {
              secrets.setSecret(secretId, previousSecret);
            }
          } finally { this.notifyAfterRollback(); }
          throw error;
        }
      }
      this.notify();
    });
  }
  // ── flomo sync (docs/FLOMO.md) ──
  /**
   * Secret storage can be shared by every vault on a device, so the flomo token is kept per vault: another vault
   * never syncs with it, replaces it or removes it.
   */
  private flomoSecretId(): string {
    return `${FLOMO_SECRET_ID}-${this.vaultFingerprint()}`;
  }
  /** A short fingerprint of this vault (its app id, else its folder or name); never the path itself. */
  private vaultFingerprint(): string {
    const app = this.app as unknown as { appId?: unknown; vault: { getName?(): string; adapter?: { basePath?: unknown } } };
    const base = app.vault.adapter?.basePath;
    const vault = typeof app.appId === 'string' && app.appId ? app.appId : typeof base === 'string' && base ? base : app.vault.getName?.() ?? '';
    return flomoFingerprint(vault);
  }
  private flomoToken(): string {
    try {
      const secrets = this.secrets();
      const id = this.flomoSecretId();
      const own = secrets?.getSecret(id)?.trim();
      if (own) return own;
      // A token saved under the shared id before tokens were kept per vault moves to the first vault that set up
      // flomo and reads it; the shared id is cleared so no other vault picks it up. A vault that has saved a token of
      // its own since (its fingerprint is recorded) never adopts it, also after removing that token.
      const legacy = secrets && this.settings.flomoStartDate && this.flomo.token === null ? secrets.getSecret(FLOMO_SECRET_ID)?.trim() : '';
      if (secrets && legacy) {
        secrets.setSecret(id, legacy);
        secrets.setSecret(FLOMO_SECRET_ID, '');
        return legacy;
      }
      return this.settings.flomoToken;
    } catch { return this.settings.flomoToken; }
  }
  hasFlomoToken(): boolean { return Boolean(this.flomoToken()); }
  /** Secret storage protects the token only when no plaintext fallback remains in data.json. */
  flomoTokenProtected(): boolean { return this.secrets() !== null && !this.settings.flomoToken; }
  /** Saves or, with an empty value, removes the token. The first token sets the day syncing starts from. */
  async setFlomoToken(value: string): Promise<void> {
    const token = value.trim();
    if (token.length > 400 || /\s/.test(token)) throw new Error('This does not look like a flomo token.');
    await this.exclusive(async () => {
      // Removing a credential is always allowed, also after the trial ends.
      if (token && !this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      // Removing stays possible during a sync; the run in progress finishes with the token it started with.
      if (token && this.flomoRun) throw new Error('A flomo sync is already running.');
      const previousFlomo = this.flomo;
      this.flomoSaving = true;
      try {
        const secrets = this.secrets();
        const secretId = this.flomoSecretId();
        const previousSecret = secrets ? secrets.getSecret(secretId) ?? '' : undefined;
        if (secrets && token !== previousSecret) secrets.setSecret(secretId, token);
        // The next sync scans from the start day again; retries and the last result belonged to the old token.
        // Compared with the token the records were synced with, not with this device's secret: the same token
        // entered again, or on another device, is not a switch. A different one may belong to another account.
        const fingerprint = token ? flomoFingerprint(token) : null;
        if (fingerprint && this.flomo.token !== fingerprint) {
          // With no fingerprint yet, only state nothing was synced into is safe to adopt as this token's.
          this.flomo = this.flomo.token === null && !Object.keys(this.flomo.synced).length
            ? { ...this.flomo, token: fingerprint }
            : { ...this.flomo, token: fingerprint, cursor: null, synced: {}, retired: { ...this.flomo.retired, ...this.flomo.synced }, retry: {}, retryDays: {}, last: null };
        }
        const previous = this.settings;
        const next = { ...previous, flomoToken: secrets ? '' : token, flomoStartDate: previous.flomoStartDate || (token ? dayKey() : '') };
        if (JSON.stringify(next) !== JSON.stringify(previous) || this.flomo !== previousFlomo) {
          this.settings = next;
          try { await this.persist(); }
          catch (error) {
            this.settings = previous;
            this.flomo = previousFlomo;
            // A failed save leaves the token as it was, so automatic syncs do not start with a token the user saw fail.
            if (secrets && previousSecret !== undefined && previousSecret !== token && (secrets.getSecret(secretId) ?? '') === token) {
              secrets.setSecret(secretId, previousSecret);
            }
            this.notifyAfterRollback();
            throw error;
          }
        }
        this.notify();
      } finally { this.flomoSaving = false; }
    });
  }
  async updateFlomoSettings(patch: { flomoStartDate?: string; flomoAutoSync?: boolean }): Promise<void> {
    if (patch.flomoStartDate !== undefined && !isFlomoDay(patch.flomoStartDate)) throw new Error('Enter a date as YYYY-MM-DD.');
    await this.exclusive(async () => {
      if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      // A running sync saves its own cursor when it finishes, which would undo a rewind made meanwhile.
      if (this.flomoRun && patch.flomoStartDate !== undefined && patch.flomoStartDate !== this.settings.flomoStartDate) {
        throw new Error('Wait for the flomo sync to finish, then change the start date.');
      }
      const previous = this.settings;
      const next = { ...previous, flomoStartDate: patch.flomoStartDate ?? previous.flomoStartDate, flomoAutoSync: patch.flomoAutoSync ?? previous.flomoAutoSync };
      if (JSON.stringify(next) === JSON.stringify(previous)) return;
      // An earlier start day brings in older memos: the next sync scans from it again instead of from the cursor.
      const cursor = this.flomo.cursor;
      const rewind = cursor !== null && next.flomoStartDate !== '' && (previous.flomoStartDate === '' || next.flomoStartDate < previous.flomoStartDate);
      this.settings = next;
      if (rewind) this.flomo = { ...this.flomo, cursor: null };
      this.flomoSaving = true;
      try { await this.persist(); }
      catch (error) { this.settings = previous; if (rewind) this.flomo = { ...this.flomo, cursor }; this.notifyAfterRollback(); throw error; }
      finally { this.flomoSaving = false; }
      this.notify();
    });
  }
  /** The last finished sync, for the settings page. */
  flomoReport(): FlomoReport | null { return this.flomo.last; }
  flomoSyncing(): boolean { return this.flomoRun !== null; }
  /** A flomo token or start day is being saved: no sync starts until it is written or rolled back. */
  private flomoSaving = false;
  /** The startup flomo sync, when it came due before the metadata cache was resolved. */
  private flomoAfterIndex?: () => void;
  private readonly flomoPost: HttpPost = async (url, headers, body) => {
    this.flomoAlive();
    const response = await requestUrl({ url, method: 'POST', headers, body, throw: false });
    return { status: response.status, headers: response.headers ?? {}, text: response.text };
  };
  async testFlomoConnection(): Promise<void> {
    const token = this.flomoToken();
    if (!token) throw new Error('Save a flomo token first.');
    const fingerprint = flomoFingerprint(token);
    const ticket = ++this.flomoRequests;
    try { await new FlomoClient(token, this.flomoPost).check(); }
    catch (error) { this.flomoChecked(fingerprint, ticket, error); throw error; }
    this.flomoChecked(fingerprint, ticket, null);
  }
  /**
   * What flomo last said about the saved token, for the connection test in settings: a test, a sync that worked, or a
   * sync flomo refused the token for (#124). Network trouble and rate limits in a sync say nothing about the token.
   * Kept per token, so an answer for a token replaced meanwhile is never shown for the new one. Requests are ordered
   * by when they were sent, so an older request that answers late never replaces a newer one's answer (#127).
   */
  flomoConnection(): { seq: number; error: unknown } | null {
    const token = this.flomoToken();
    const last = this.flomoLastCheck;
    return token && last && last.token === flomoFingerprint(token) ? { seq: last.seq, error: last.error } : null;
  }
  private flomoLastCheck: { token: string; seq: number; error: unknown } | null = null;
  /** Numbers flomo requests as they are sent. */
  private flomoRequests = 0;
  private flomoChecked(token: string, ticket: number, error: unknown): void {
    // A request for a token replaced meanwhile never overwrites what is known about the saved one.
    const saved = this.flomoToken();
    if (!saved || flomoFingerprint(saved) !== token) return;
    const last = this.flomoLastCheck;
    if (last && last.token === token && last.seq > ticket) return;
    this.flomoLastCheck = { token, seq: ticket, error };
  }
  /** One sync pass; manual runs report problems, automatic ones only record them for the settings page. */
  async syncFlomo(mode: 'incremental' | 'full' = 'incremental', manual = true): Promise<FlomoReport | null> {
    if (this.flomoRun || this.flomoSaving) {
      // The run in progress reports its own result, and its failure only to the caller that started it.
      if (manual) new Notice(this.t(this.flomoRun ? 'A flomo sync is already running.' : 'flomo settings are being saved. Sync again in a moment.'));
      return null;
    }
    const token = this.flomoToken();
    if (!token) {
      if (manual) throw new Error('Save a flomo token in Settings → Tangrow → flomo sync first.');
      return null;
    }
    // Another device may have saved a different token: its records are not this token's to update or judge.
    const fingerprint = flomoFingerprint(token);
    if (this.flomo.token !== null && this.flomo.token !== fingerprint) {
      if (manual) throw new Error('flomo is set up with another token in this vault. Save your token again here to sync with it.');
      return null;
    }
    if (this.flomo.token === null) this.flomo = { ...this.flomo, token: fingerprint };
    if (!this.flomoIndexReady()) {
      // Synced memos are recognized by note properties, which are not all known before indexing finishes.
      if (manual) throw new Error('Obsidian is still indexing notes. Sync from flomo again in a moment.');
      return null;
    }
    if (!this.access.canUse()) {
      if (manual) this.requireAccess();
      return null;
    }
    const ticket = ++this.flomoRequests;
    const run = runFlomoSync(new FlomoClient(token, this.flomoPost), this.flomoHost(), this.flomo, {
      mode, startDate: this.settings.flomoStartDate || dayKey(), endDate: addFlomoDays(dayKey(), 1), now: Date.now,
      labels: {
        open: this.t('Open in flomo'),
        missingAttachments: this.t('Some flomo attachments could not be downloaded.'),
        truncated: this.t('flomo returned only part of this memo because it is very long.')
      }
    }).then((report) => { this.flomoChecked(fingerprint, ticket, null); return report; }, (error: unknown) => {
      if (error instanceof FlomoError && error.kind === 'auth') this.flomoChecked(fingerprint, ticket, error);
      if (manual) throw error;
      console.warn('Tangrow flomo sync failed', error);
      return null;
    });
    this.flomoRun = run;
    this.notify();
    try {
      const report = await run;
      if (!report || !this.alive) return report;
      const written = report.created + report.updated;
      if (manual || written) new Notice(this.flomoSummary(report));
      // Overflow days are part of the summary, which the settings page also shows after automatic runs.
      return report;
    } finally {
      this.flomoRun = null;
      this.notify();
    }
  }
  flomoSummary(report: FlomoReport): string {
    const parts = [this.t('flomo: {created} new, {updated} updated', { created: report.created, updated: report.updated })];
    if (report.changed) parts.push(this.t('{count} edited in both places, marked only', { count: report.changed }));
    if (report.deleted) parts.push(this.t('{count} deleted in flomo, marked only', { count: report.deleted }));
    if (report.pending) parts.push(this.t('{count} waiting for the next sync', { count: report.pending }));
    if (report.overflowDays.length) parts.push(this.t('Some days have more than 50 flomo memos, and only 50 were synced for each: {days}.', { days: report.overflowDays.join(', ') }));
    if (report.error) parts.push(this.error(new Error(report.error)));
    return parts.join(this.settings.language === 'zh-CN' ? '；' : '; ');
  }
  /**
   * Whether the metadata cache can be trusted to list every synced note. Its 'resolved' event may have fired before
   * Tangrow loaded, so a minute after layout is ready counts as resolved too.
   */
  private flomoIndexReady(): boolean {
    if (this.externalLinksReady) return true;
    const cache = this.app.metadataCache as unknown as { resolved?: unknown; inProgressTaskCount?: unknown };
    if (cache.resolved === true || cache.inProgressTaskCount === 0) return true;
    // Neither is known on this version: only then does waiting long enough stand in for them.
    const known = typeof cache.resolved === 'boolean' || typeof cache.inProgressTaskCount === 'number';
    return !known && this.flomoLayoutAt !== undefined && Date.now() - this.flomoLayoutAt >= 60_000;
  }
  private flomoLayoutAt?: number;
  private scheduleFlomoSync(): void {
    this.flomoLayoutAt = Date.now();
    const auto = (): void => {
      if (this.alive && this.settings.flomoAutoSync && this.hasFlomoToken() && this.access.canUse()) void this.syncFlomo('incremental', false);
    };
    this.registerInterval(window.setInterval(auto, FLOMO_AUTO_SYNC_MS));
    // Startup is busy indexing; the first sync waits a little, or for the index if that takes longer.
    const timer = window.setTimeout(() => {
      if (this.flomoIndexReady()) { auto(); return; }
      this.flomoAfterIndex = auto;
      // No 'resolved' event may come if indexing finished before Tangrow loaded.
      // A 'resolved' event may never come if indexing finished before Tangrow loaded: check again later.
      const fallback = window.setTimeout(() => {
        if (!this.flomoIndexReady()) return;
        const run = this.flomoAfterIndex;
        this.flomoAfterIndex = undefined;
        run?.();
      }, 46_000);
      this.register(() => window.clearTimeout(fallback));
    }, 15_000);
    this.register(() => window.clearTimeout(timer));
  }
  /** A sync still running when the plugin unloads stops at its next request or write. */
  private flomoAlive(): void {
    if (!this.alive) throw new Error('Tangrow was turned off while syncing from flomo.');
  }
  /** Checked before every vault write: access may end while a long sync waits for flomo. */
  private flomoWritable(): void {
    this.flomoAlive();
    if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
  }
  private flomoHost(): FlomoSyncHost {
    const vault = this.app.vault;
    const live = <T>(write: () => Promise<T>): Promise<T> => this.exclusive(async () => { this.flomoWritable(); return write(); });
    const fileAt = (path: string): TFile => {
      const file = vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error('This file or folder no longer exists.');
      return file;
    };
    return {
      notes: () => {
        const notes = new Map<string, FlomoVaultNote[]>();
        for (const file of vault.getMarkdownFiles()) {
          const fields = this.app.metadataCache.getFileCache(file)?.frontmatter;
          const id = fields?.tangrow_flomo_id;
          if (typeof id === 'string') notes.set(id, [...notes.get(id) ?? [], { path: file.path, fields: { ...fields } }]);
        }
        return notes;
      },
      read: (path) => vault.read(fileAt(path)),
      create: (memo, body) => live(async () => {
        const time = dateTime(memo.createdAt);
        const title = this.t('Capture {date}', { date: time.format('YYYY-MM-DD HHmmss') });
        const fields = { tangrow_kind: 'capture', created: time.format('YYYY-MM-DDTHH:mm:ssZ'), tangrow_flomo_id: memo.id, tangrow_flomo_updated: memo.updatedAt };
        const file = await this.createUnique(this.settings.inboxFolder, title, body, { ...fields });
        // The same text createUnique writes (no source, so the body is not rebased), not a later read of the file.
        return { path: file.path, tail: splitFrontmatter(newNoteContent(safeTitle(title), body, fields)).tail };
      }),
      rewrite: (path, expected, next, updatedAt) => live(async () => {
        const file = fileAt(path);
        let written = false;
        // Checked against the file as it is now: the user may have edited or processed it while flomo answered.
        await vault.process(file, (content) => {
          const parts = splitFrontmatter(content);
          if (parts.tail !== expected || processedOrUnreadable(parts.head)) return content;
          written = true;
          return parts.head + next;
        });
        if (!written) return false;
        await this.app.fileManager.processFrontMatter(file, (fields: Record<string, unknown>) => {
          fields.tangrow_flomo_updated = updatedAt;
          delete fields.tangrow_flomo_changed;
        });
        return true;
      }),
      mark: (path, fields) => live(() => this.app.fileManager.processFrontMatter(fileAt(path), (current: Record<string, unknown>) => { Object.assign(current, fields); })),
      fatal: () => !this.alive || !this.access.canUse(),
      download: async (memo, file, index) => { this.flomoWritable(); return this.downloadFlomoFile(memo, file, index); },
      save: async (state) => {
        this.flomoAlive();
        this.flomo = state;
        await this.persist();
      }
    };
  }
  private async downloadFlomoFile(memo: FlomoMemo, file: FlomoFile, index: number): Promise<string> {
    const existing = (extension: string | null): TFile | null =>
      extension ? this.app.metadataCache.getFirstLinkpathDest(flomoFileName(memo, index, extension, file), '') : null;
    const known = existing(flomoFileExtension(file));
    if (known) return known.path;
    // Signed addresses expire soon, so the file is saved now; no token is sent with it.
    const response = await requestUrl({ url: file.url, method: 'GET', throw: false });
    if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
    const contentType = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1] ?? '';
    const extension = flomoFileExtension(file, contentType) ?? 'bin';
    const saved = existing(extension);
    if (saved) return saved.path;
    return this.exclusive(async () => {
      this.flomoWritable();
      const name = flomoFileName(memo, index, extension, file);
      const inbox = safeFolder(this.settings.inboxFolder);
      // The capture does not exist yet, so a folder relative to the current file ("./…") is resolved against the inbox.
      const configured = (this.app.vault as unknown as { getConfig?(key: string): unknown }).getConfig?.('attachmentFolderPath');
      const relative = (): string | null => {
        if (typeof configured !== 'string' || (configured !== '.' && !configured.startsWith('./'))) return null;
        const target = normalizePath([inbox, configured.slice(2)].filter(Boolean).join('/'));
        if (target.split('/').includes('..')) return null;
        const stem = name.slice(0, name.lastIndexOf('.'));
        let candidate = `${target}/${name}`;
        for (let n = 1; this.app.vault.getAbstractFileByPath(candidate); n++) candidate = `${target}/${stem} ${n}.${extension}`;
        return candidate;
      };
      const path = relative() ?? await this.app.fileManager.getAvailablePathForAttachment(name, `${inbox}/flomo.md`);
      const folder = path.split('/').slice(0, -1).join('/');
      if (folder) await this.ensureFolder(folder);
      await this.app.vault.createBinary(path, response.arrayBuffer);
      return path;
    });
  }

  /** A saved choice may come from a different build or platform. */
  aiAgent(connection = this.settings.aiConnection): AgentId | null {
    return connection !== 'api' && this.localAgentIds.includes(connection) ? connection : null;
  }
  /** Model of a local agent for one tier; '' leaves the choice to the app. */
  aiAgentModel(agent: AgentId, tier: ModelTier = 'strong'): string {
    const preset = this.agentKit!.presets[agent];
    const saved = this.settings.aiAgentModels[agent]?.[tier];
    if (saved !== undefined) return saved;
    return tier === 'fast' ? preset.fastModel : preset.defaultModel;
  }
  /** The model list belongs to the active connection, for both tiers. */
  aiModelChoices(): { id: string; models: readonly string[]; defaultModel: string; fastModel: string; modelExample: string } {
    const agent = this.aiAgent();
    return agent ? this.agentKit!.presets[agent] : PROVIDER_PRESETS[this.settings.aiProvider];
  }
  /** Model of the current connection for one tier. */
  aiTierModel(tier: ModelTier): string {
    const agent = this.aiAgent();
    return agent ? this.aiAgentModel(agent, tier) : this.aiProviderModel(this.settings.aiProvider, tier);
  }
  /** Prime the picker once per session without launching a CLI or persisting machine-specific paths. */
  discoverLocalAgents(): void {
    const host = this.agentHost();
    if (!host || this.agentShutdown.signal.aborted) return;
    for (const id of this.localAgentIds) {
      if (this.agentPresence.has(id)) continue;
      this.agentPresence.set(id, undefined);
      void host.locate(id).then((launch) => {
        // A full settings check takes precedence over an earlier file lookup. The picker and the toolbar read the
        // result, so they are redrawn (a tool found now is no longer shown as needing attention).
        if (!this.agentShutdown.signal.aborted && this.agentPresence.get(id) === undefined) {
          this.agentPresence.set(id, !!launch);
          this.notify();
        }
      }).catch(() => undefined);
    }
  }
  hasLocalAgent(id: AgentId): boolean {
    return this.agentPresence.get(id) === true;
  }
  /** A slow or unavailable CLI must not block any other connection in settings. */
  async detectAgent(id: AgentId, signal?: AbortSignal): Promise<LocalAgentStatus | undefined> {
    const host = this.agentHost();
    const kit = this.agentKit;
    if (!host || !kit || !this.localAgentIds.includes(id)) return;
    const status = await kit.detect(id, host, signal).catch(() => undefined);
    if (status && !signal?.aborted && !this.agentShutdown.signal.aborted) {
      this.agentPresence.set(id, status.state !== 'missing');
      this.agentStatuses.set(id, status);
      this.notify();
    }
    return status;
  }
  /** The last full check of each local tool in this session; the connection list reads its state from it. */
  private readonly agentStatuses = new Map<AgentId, LocalAgentStatus>();
  agentDetails(id: AgentId): LocalAgentStatus | undefined { return this.agentStatuses.get(id); }
  /**
   * A tool's state in the four words of the connection list (docs/AI-WORKSPACE.md 4.7). Without a full check (the AI
   * panel only looks the program up, never starts it) an installed tool counts as ready.
   */
  agentState(id: AgentId): ConnectionState {
    const status = this.agentStatuses.get(id);
    if (!status) return this.hasLocalAgent(id) ? 'ready' : 'unknown';
    switch (status.state) {
      case 'missing': return 'unknown';
      case 'outdated': return 'update';
      case 'unavailable': case 'signed-out': return 'sign-in';
      case 'installed': return status.outdated ? 'update' : id === 'workbuddy' ? this.workBuddyRouteProblem() ?? 'ready' : 'ready';
      // Works now; the update it recommends is shown in its details.
      case 'ready': return 'ready';
    }
  }
  /**
   * The WorkBuddy installation to run: always the run mode chosen in AI settings. The desktop app and the standalone
   * CLI sign in separately, so a check never moves requests to the other one; the connection shows that the chosen
   * one needs attention and settings offer the switch.
   */
  workBuddyRoute(): WorkBuddyRoute { return this.agentKit!.workBuddyRoute(this.app); }
  /** Whether the chosen WorkBuddy installation is missing ('unknown') or present but not working ('update'). */
  workBuddyRouteProblem(): 'unknown' | 'update' | null {
    const status = this.agentStatuses.get('workbuddy');
    if (status?.state !== 'installed') return null;
    const route = this.workBuddyRoute();
    if (status.unavailable === route) return 'update';
    return status.source !== 'both' && status.source !== route ? 'unknown' : null;
  }
  /** The default connection (organizing, instant suggestions, filing); null until one is set up. */
  defaultConnection(): string | null {
    const agent = this.aiAgent();
    if (agent) return agent;
    return this.hasAiKey(this.settings.aiProvider) ? this.settings.aiProvider : null;
  }
  /**
   * The connection list of AI settings and the model picker (docs/AI-WORKSPACE.md 4.7): installed local tools and
   * API services with a saved key, plus the default connection even when its tool is gone. Each lists its preset
   * models and the models chosen for organizing.
   */
  connectionList(): ConnectionEntry[] {
    const unique = (models: readonly string[]): string[] => [...new Set(models)];
    const current = this.defaultConnection();
    const agents = this.agentKit ? this.localAgentIds
      .filter((id) => id === current || this.hasLocalAgent(id) || (this.agentStatuses.get(id)?.state ?? 'missing') !== 'missing')
      .map((id): ConnectionEntry => ({ id, label: this.t(this.agentKit!.presets[id].label), agent: true, state: this.agentState(id), isDefault: id === current,
        models: unique([...this.agentKit!.presets[id].models, this.aiAgentModel(id, 'strong'), this.aiAgentModel(id, 'fast')]) })) : [];
    const services = PROVIDER_PRESET_IDS.filter((id) => this.hasAiKey(id)).map((id): ConnectionEntry => {
      const models = unique([...PROVIDER_PRESETS[id].models, this.aiProviderModel(id, 'strong'), this.aiProviderModel(id, 'fast')].filter(Boolean));
      // A custom service is usable in conversations once it has an address and a model; organizing also needs its
      // strong model, which "Set as default" checks.
      const ready = id !== 'custom' || (!!this.aiProviderBaseUrl(id) && models.length > 0);
      return { id, label: this.t(PROVIDER_PRESETS[id].label), agent: false, state: ready ? 'ready' : 'unknown', isDefault: id === current, models };
    });
    return [...agents, ...services];
  }
  /** The model a connection uses for organizing in one tier. */
  connectionModel(id: AgentId | ProviderPresetId, tier: ModelTier): string {
    return isAgentId(id) ? this.aiAgentModel(id, tier) : this.aiProviderModel(id, tier);
  }
  /** Sets the organizing model of one tier for any connection, not only the default one. */
  async setConnectionModel(id: AgentId | ProviderPresetId, tier: ModelTier, value: string): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      const model = value.trim();
      const next = { ...previous, aiProviderModels: { ...previous.aiProviderModels }, aiFastModels: { ...previous.aiFastModels }, aiAgentModels: { ...previous.aiAgentModels } };
      if (isAgentId(id)) {
        if (model && readProviderModel(model) !== model) throw new Error('Enter a model ID without spaces, such as qwen3:8b.');
        next.aiAgentModels[id] = { ...next.aiAgentModels[id], [tier]: model };
      } else if (id === 'anthropic') {
        if (readAiModel(model) !== model) throw new Error('Use a model name such as claude-opus-5-5.');
        if (tier === 'strong') next.aiModel = model; else next.aiFastModels.anthropic = model;
      } else {
        if (readProviderModel(model) !== model) throw new Error('Enter a model ID without spaces, such as qwen3:8b.');
        if (tier === 'strong') next.aiProviderModels[id] = model; else next.aiFastModels[id] = model;
      }
      if (JSON.stringify(next) === JSON.stringify(previous)) return;
      this.settings = next;
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  /** Makes a connection the default for organizing; conversations keep their own models. */
  async setDefaultConnection(id: AgentId | ProviderPresetId): Promise<void> {
    if (isAgentId(id)) await this.updateAiSettings({ aiConnection: id });
    else await this.updateAiSettings({ ...(this.agentKit ? { aiConnection: 'api' as const } : {}), aiProvider: id });
  }
  /**
   * The connection list for the model picker (docs/AI-WORKSPACE.md 4.6, 4.7); empty while AI features are off.
   */
  chatConnections(): ConnectionEntry[] {
    return this.settings.aiEnabled ? this.connectionList() : [];
  }
  /** Window, maximum output and thinking levels of a model: the documented ones, or the window typed in settings. */
  chatModelLimits(connection: string, model: string): ModelLimits {
    const documented = isAgentId(connection) ? agentModelLimits(connection, model, PROVIDER_PRESETS.anthropic.limits)
      : isProviderPresetId(connection) ? PROVIDER_PRESETS[connection].limits[model] ?? {} : {};
    const typed = this.settings.aiModelWindows[`${connection} ${model}`];
    return documented.context || !typed ? documented : { ...documented, context: typed };
  }
  /**
   * The model a conversation uses: its own choice while that connection is still set up, else the last choice made
   * in any conversation, else the strong model of the default connection, even while that one needs attention (it
   * is not swapped for another service the user did not choose; docs/AI-WORKSPACE.md 4.6). Null: AI is off, or
   * there is neither an earlier choice nor a default connection; no service is picked for the user then, not even
   * one with a saved key.
   */
  resolveChatChoice(saved: ModelChoice | null, last: ModelChoice | null): ModelChoice | null {
    const connections = this.chatConnections();
    const usable = (choice: ModelChoice | null): choice is ModelChoice => !!choice
      && connections.some((connection) => connection.id === choice.connection && (connection.state ?? 'ready') === 'ready' && (connection.agent || choice.model !== ''));
    if (usable(saved)) return saved;
    if (usable(last)) return last;
    if (this.defaultConnection() && connections.length) {
      // A custom service with only a fast model is still the default: its configured model is used.
      const fallback = this.defaultChoice();
      const entry = connections.find((connection) => connection.id === fallback.connection);
      return entry && !entry.agent && !fallback.model && entry.models[0] ? { ...fallback, model: entry.models[0] } : fallback;
    }
    return null;
  }
  /** "Service · model" of a conversation's model, as the send preview names it; null when it cannot be used. */
  chatServiceLabel(choice: ModelChoice | null): string | null {
    try { return this.serviceLabel(this.chatConfig(choice).config); } catch { return null; }
  }
  /** Saves the context window of a model without documented limits; null removes it. */
  async setModelWindow(connection: string, model: string, tokens: number | null): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      const windows = { ...previous.aiModelWindows };
      const key = `${connection} ${model}`;
      if (tokens === null) delete windows[key];
      else {
        if (!Number.isInteger(tokens) || tokens < MODEL_WINDOW_RANGE.min || tokens > MODEL_WINDOW_RANGE.max) throw new Error('Enter the context window as a whole number of tokens, such as 128000.');
        windows[key] = tokens;
      }
      const next = { ...previous, aiModelWindows: readModelWindows(windows) };
      if (JSON.stringify(next.aiModelWindows) === JSON.stringify(previous.aiModelWindows)) return;
      this.settings = next;
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  /**
   * The connection, model and limits a conversation turn uses. The thinking level goes out only if the model
   * accepts it; the reply may use the model's whole maximum output (docs/AI-WORKSPACE.md 4.6).
   */
  /** The default connection with its strong model, as organizing uses it. */
  private defaultChoice(): ModelChoice {
    const agent = this.aiAgent();
    return agent ? { connection: agent, model: this.aiAgentModel(agent, 'strong'), effort: null }
      : { connection: this.settings.aiProvider, model: this.aiProviderModel(this.settings.aiProvider, 'strong'), effort: null };
  }
  private chatConfig(choice: ModelChoice | null): { config: ConnectionConfig; limits: ModelLimits } {
    // Without a conversation's own choice the same rule as the picker applies: the default connection as set.
    const resolved = choice ?? this.resolveChatChoice(null, null);
    if (!resolved) {
      this.aiProviderConfig('strong');
      throw new Error('Choose a model in Tangrow settings first.');
    }
    const { connection, model } = resolved;
    const limits = this.chatModelLimits(connection, model);
    const effort = effortToSend(limits, resolved.effort);
    if (isAgentId(connection)) {
      if (!this.agentKit || !this.localAgentIds.includes(connection)) throw new Error('This connection is not available here. Choose another model.');
      const base: ConnectionConfig = connection === 'workbuddy' ? { agent: connection, model, workBuddyRoute: this.workBuddyRoute() } : { agent: connection, model };
      return { config: { ...base, ...(effort ? { effort } : {}) }, limits };
    }
    if (!isProviderPresetId(connection)) throw new Error('This connection is not available here. Choose another model.');
    const baseUrl = this.aiProviderBaseUrl(connection);
    if (connection === 'custom' && !baseUrl) throw new Error('Enter the address of the model service in Tangrow settings first.');
    if (!model) throw new Error('Choose a model in Tangrow settings first.');
    const apiKey = this.aiKey(connection);
    if (!apiKey) throw new Error(missingKeyMessage(connection));
    return { config: { preset: connection, baseUrl, model, apiKey, chat: { effort, ...(limits.maxOutput ? { maxOutput: limits.maxOutput } : {}) } }, limits };
  }
  /** "Service · model" for the send preview. */
  private serviceLabel(config: ConnectionConfig): string {
    if (!isAgentConfig(config)) return `${this.t(PROVIDER_PRESETS[config.preset].label)} · ${config.model}`;
    const preset = this.agentKit?.presets[config.agent];
    const detail = config.model || this.t('default model');
    const label = this.t(preset?.label ?? config.agent);
    return `${label}${config.workBuddyRoute === 'cli' ? ' CLI' : ''} · ${detail}`;
  }
  /**
   * The model ID used with a service for one tier (docs/AI-ENGINE.md 16.3). The strong tier is the original model
   * setting; the fast tier falls back to the service's recommended fast model, then to the strong model.
   */
  aiProviderModel(id: ProviderPresetId = this.settings.aiProvider, tier: ModelTier = 'strong'): string {
    const strong = id === 'anthropic' ? this.settings.aiModel : this.settings.aiProviderModels[id] ?? PROVIDER_PRESETS[id].defaultModel;
    if (tier === 'strong') return strong;
    return this.settings.aiFastModels[id] ?? (PROVIDER_PRESETS[id].fastModel || strong);
  }
  /** The base URL used with the selected service; empty when the custom address has not been set. */
  aiProviderBaseUrl(id: ProviderPresetId = this.settings.aiProvider): string {
    return id === 'custom' ? this.settings.aiCustomBaseUrl : PROVIDER_PRESETS[id].baseUrl;
  }
  async updateAiSettings(patch: { aiEnabled?: boolean; aiConnection?: 'api' | AgentId; aiModel?: string; aiProvider?: ProviderPresetId; aiProviderModel?: string; aiFastModel?: string; aiCustomBaseUrl?: string }): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      const next = { ...previous, aiProviderModels: { ...previous.aiProviderModels }, aiFastModels: { ...previous.aiFastModels }, aiAgentModels: { ...previous.aiAgentModels } };
      if (patch.aiConnection !== undefined) {
        if (patch.aiConnection !== 'api' && !this.aiAgent(patch.aiConnection)) throw new Error('Local agents are not available in this version.');
        next.aiConnection = patch.aiConnection;
      }
      // Model patches apply to the connection in use after this patch: a local agent, or the selected service.
      const agent = this.aiAgent(next.aiConnection);
      if (agent && (patch.aiProviderModel !== undefined || patch.aiFastModel !== undefined)) {
        const tiers = { ...next.aiAgentModels[agent] };
        for (const [tier, value] of [['strong', patch.aiProviderModel], ['fast', patch.aiFastModel]] as const) {
          if (value === undefined) continue;
          const model = value.trim();
          if (model && readProviderModel(model) !== model) throw new Error('Enter a model ID without spaces, such as qwen3:8b.');
          tiers[tier] = model;
        }
        next.aiAgentModels[agent] = tiers;
      }
      if (patch.aiEnabled !== undefined) next.aiEnabled = patch.aiEnabled;
      if (patch.aiProvider !== undefined) {
        if (!isProviderPresetId(patch.aiProvider)) throw new Error('Choose a model service from the list.');
        next.aiProvider = patch.aiProvider;
      }
      if (patch.aiModel !== undefined) {
        if (readAiModel(patch.aiModel) !== patch.aiModel.trim()) throw new Error('Use a model name such as claude-opus-5-5.');
        next.aiModel = patch.aiModel.trim();
      }
      if (patch.aiProviderModel !== undefined && !agent) {
        const model = patch.aiProviderModel.trim();
        if (next.aiProvider === 'anthropic') {
          if (readAiModel(model) !== model) throw new Error('Use a model name such as claude-opus-5-5.');
          next.aiModel = model;
        } else {
          if (readProviderModel(model) !== model) throw new Error('Enter a model ID without spaces, such as qwen3:8b.');
          next.aiProviderModels[next.aiProvider] = model;
        }
      }
      if (patch.aiFastModel !== undefined && !agent) {
        const model = patch.aiFastModel.trim();
        const valid = next.aiProvider === 'anthropic' ? readAiModel(model) === model : readProviderModel(model) === model;
        if (!valid) throw new Error(next.aiProvider === 'anthropic' ? 'Use a model name such as claude-opus-5-5.' : 'Enter a model ID without spaces, such as qwen3:8b.');
        next.aiFastModels[next.aiProvider] = model;
      }
      if (patch.aiCustomBaseUrl !== undefined) {
        const address = patch.aiCustomBaseUrl.trim();
        next.aiCustomBaseUrl = address ? validateEndpoint(address) : '';
      }
      this.settings = next;
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  async updateOrganizingPreferences(patch: { showComingSoon?: boolean; prepareDailyReview?: boolean; engineTrustedRuns?: boolean; aiExcludedFolders?: string[] }): Promise<void> {
    await this.exclusive(async () => {
      if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      const previous = this.settings;
      let aiExcludedFolders = previous.aiExcludedFolders;
      if (patch.aiExcludedFolders !== undefined) {
        if (!Array.isArray(patch.aiExcludedFolders) || patch.aiExcludedFolders.length > 100 || patch.aiExcludedFolders.some((path) => typeof path !== 'string')) throw new Error('Use at most 100 relative folder exclusions.');
        aiExcludedFolders = [...new Set(patch.aiExcludedFolders.map(safeFolder))];
      }
      const next = {
        ...previous,
        showComingSoon: patch.showComingSoon ?? previous.showComingSoon,
        prepareDailyReview: patch.prepareDailyReview ?? previous.prepareDailyReview,
        engineTrustedRuns: patch.engineTrustedRuns ?? previous.engineTrustedRuns,
        aiExcludedFolders
      };
      if (JSON.stringify(next) === JSON.stringify(previous)) return;
      this.settings = next;
      ownerBot: if (patch.aiExcludedFolders !== undefined) this.bot?.followUps?.invalidate();
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
      this.notify();
    });
  }
  /** Records that a task's send preview was shown and confirmed (section 9.1); trusted runs need it once per task. */
  private async markTaskPreviewed(taskId: string): Promise<void> {
    await this.exclusive(async () => {
      const previous = this.settings;
      if (previous.enginePreviewedTasks.includes(taskId)) return;
      this.settings = { ...previous, enginePreviewedTasks: [...previous.enginePreviewedTasks, taskId] };
      try { await this.persist(); }
      catch (error) { this.settings = previous; this.notifyAfterRollback(); throw error; }
    });
  }
  aiReady(): boolean {
    if (!this.settings.aiEnabled) return false;
    try { this.aiProviderConfig(); return true; } catch { return false; }
  }
  private aiProviderConfig(tier: ModelTier = 'strong', effort?: 'low' | 'medium', connection?: AgentId | ProviderPresetId): ConnectionConfig {
    const agent = connection === undefined ? this.aiAgent() : isAgentId(connection) ? this.aiAgent(connection) : null;
    if (connection !== undefined && isAgentId(connection) && !agent) throw new Error('This connection is not available here. Choose another model.');
    if (agent) {
      const model = this.aiAgentModel(agent, tier);
      // Pin the sign-in before preview, even if the settings change while the user is reviewing a request.
      return agent === 'workbuddy' ? { agent, model, workBuddyRoute: this.workBuddyRoute() } : { agent, model };
    }
    const preset = connection !== undefined && !isAgentId(connection) ? connection : this.settings.aiProvider;
    const baseUrl = this.aiProviderBaseUrl(preset);
    const model = this.aiProviderModel(preset, tier);
    if (preset === 'custom' && !baseUrl) throw new Error('Enter the address of the model service in Tangrow settings first.');
    if (!model) throw new Error('Choose a model in Tangrow settings first.');
    const apiKey = this.aiKey(preset);
    if (!apiKey) throw new Error(missingKeyMessage(preset));
    return { preset, baseUrl, model, apiKey, ...(effort ? { effort } : {}) };
  }
  /**
   * Sends one tiny structured request with the fast and strong models of the selected service (docs/AI-ENGINE.md
   * 16.3), so a wrong key, model or address shows up in settings rather than on the first real run. No note content
   * is sent. Works while AI features are off, because the user asked for this one request.
   */
  async testAiConnection(signal?: AbortSignal, connection?: AgentId | ProviderPresetId): Promise<{ models: string[]; ms: number }> {
    const started = Date.now();
    const models: string[] = [];
    // A custom service set up only for conversations (one model) is tested with the model it has. As the default it
    // also organizes, which needs both models, so a missing one fails the test instead of being skipped.
    const service = connection ?? (this.aiAgent() ? null : this.settings.aiProvider);
    const organizes = service === 'custom' && this.defaultConnection() === 'custom';
    const tiers = (['fast', 'strong'] as const).filter((tier) => service !== 'custom' || organizes || !!this.aiProviderModel('custom', tier));
    for (const tier of tiers.length ? tiers : (['strong'] as const)) {
      const config = this.aiProviderConfig(tier, 'low', connection);
      if (models.includes(config.model)) continue;
      const result = await this.providerFactory(config).generate({
        system: 'You check that a connection works. Reply with the JSON object {"ok": true} and nothing else.',
        messages: [{ role: 'user', content: 'Connection check.' }],
        schema: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
        maxTokens: 1024,
        signal: signal ?? new AbortController().signal
      });
      const sample = result.json as { ok?: unknown } | null;
      if (sample?.ok !== true || Object.keys(sample).length !== 1) {
        throw new Error('The model answered, but not in the expected format. Choose another model.');
      }
      models.push(config.model);
    }
    return { models, ms: Date.now() - started };
  }
  /**
   * `sourcePath` is the note the text was read from, if any. A note in an AI-excluded folder or marked
   * `tangrow_ai: false` is never sent, the same rule as the organizing engine's context.
   */
  async suggestCapture(text: string, signal?: AbortSignal, sourcePath?: string): Promise<CaptureSuggestion> {
    if (!this.settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
    if (sourcePath !== undefined) {
      const info = getFrontMatterInfo(text);
      let fields: Record<string, unknown> | null = null;
      try { fields = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> | null : null; } catch { fields = null; }
      if (exclusionReason(sourcePath, fields, { aiExcludedFolders: this.settings.aiExcludedFolders })) throw new Error('This note is excluded from AI features.');
    }
    const provider = this.providerFactory(this.aiProviderConfig('fast', 'low'));
    const projects = captureProjectFiles(this.app, this.settings).map((file) => file.path);
    const prompt = buildSuggestionPrompt(text, projects, this.settings.language, dayKey());
    const result = await provider.generate({
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }],
      schema: prompt.schema ?? {},
      maxTokens: prompt.maxTokens,
      signal: signal ?? new AbortController().signal
    });
    return parseSuggestionValue(result.json, projects);
  }
  agentStatus(): AgentStatus {
    const api = claudianApi(this.app);
    if (typeof api === 'string') return api;
    try { return api.getActiveSessionId() ? 'ready' : 'idle'; }
    catch { return 'incompatible'; }
  }
  agentBusy(): boolean { return this.workflowStarting || !!this.workflowInterrupt || this.workflow?.state === 'running'; }
  agentRun(): WorkflowRun | null { return this.workflow ? { ...this.workflow } : null; }
  private agentApi(): ClaudianAPI {
    const api = claudianApi(this.app);
    if (api === 'missing') throw new Error('Install and enable the Claudian plugin first.');
    if (typeof api === 'string') throw new Error('This Claudian version is not compatible with Tangrow workflows. Update both plugins.');
    return api;
  }
  /** Reveals Claudian's chat view through its own command. */
  async openAgent(): Promise<void> {
    this.agentApi();
    const commands = (this.app as unknown as { commands?: { executeCommandById?(id: string): boolean } }).commands;
    if (!commands?.executeCommandById?.(CLAUDIAN_OPEN_COMMAND)) throw new Error('Claudian could not be opened. Open it from the ribbon or the command palette.');
  }
  /** Sends one workflow to the focused Claudian session; the agent reads the vault itself. */
  async runWorkflow(id: WorkflowId, origin?: WorkspaceLeaf): Promise<void> {
    const item = WORKFLOWS.find((entry) => entry.id === id);
    if (!item) throw new Error('Unknown workflow.');
    if (!this.alive) return;
    if (this.agentBusy()) throw new Error('A workflow is already running in Claudian. Stop it or wait for it to finish.');
    const api = this.agentApi();
    const note = this.activeMarkdown(origin);
    if (item.needsNote && !note) throw new Error('Open a Markdown note first.');
    this.workflowStarting = true;
    try {
      this.notify();
      let sessionId = api.getActiveSessionId();
      if (!sessionId) {
        await this.openAgent();
        if (!this.alive) return;
        sessionId = api.getActiveSessionId();
        if (!sessionId) throw new Error('Open a chat in Claudian, then run this again.');
      }
      await this.ensureAiGuide();
      if (!this.alive) return;
      const today = dayKey();
      const weeklyNote = journalPath(this.settings, 'weekly', today, (value, pattern) => dateTime(value).format(pattern));
      const text = workflowPrompt(id, this.settings, { today, weeklyNote, ...(note ? { activeNote: note.path } : {}) });
      const status = await api.send(sessionId, { text });
      if (!this.alive) return;
      // Session-only turn events cannot identify a queued request behind other user inputs.
      // Track replies only when this send starts a new turn; otherwise follow it in Claudian.
      this.workflow = { workflow: id, sessionId, state: status === 'started' ? 'running' : 'delegated', reply: '' };
      new Notice(this.t(status === 'queued' ? 'Queued in Claudian. It starts when the current work finishes.' : 'Sent to Claudian.'));
    } finally {
      this.workflowStarting = false;
      this.notify();
    }
    try { await this.openAgent(); } catch { /* The job is already running; the chat can be opened by hand. */ }
  }
  private async finishWorkflow(sessionId?: string): Promise<void> {
    const run = this.workflow;
    if (!run || run.state !== 'running' || run.sessionId !== sessionId) return;
    let reply = '';
    try {
      const api = claudianApi(this.app);
      if (typeof api !== 'string') reply = (await api.read(sessionId)).trim();
    } catch { /* The reply stays readable in Claudian's own chat. */ }
    if (!this.alive || this.workflow !== run) return;
    this.workflow = { ...run, state: 'done', reply };
    this.reportSource.invalidate();
    this.notify();
  }
  /** Stops the running job like Claudian's Stop button, or dismisses a finished one. */
  async stopWorkflow(): Promise<void> {
    const run = this.workflow;
    if (!run || !this.alive) return;
    if (run.state !== 'running') {
      this.workflow = null;
      this.notify();
      return;
    }
    // Interrupts target a session, so finish this one before another workflow can start in it.
    this.workflowInterrupt ??= Promise.resolve().then(async () => {
      if (!this.alive || this.workflow !== run) return;
      const status = await this.agentApi().send(run.sessionId, { mode: 'interrupt' });
      if (!this.alive || this.workflow !== run) return;
      if (status !== 'interrupted' && status !== 'idle') throw new Error('Claudian did not confirm the stop. Try stopping the workflow again.');
      this.workflow = null;
    }).finally(() => {
      this.workflowInterrupt = undefined;
      this.notify();
    });
    return this.workflowInterrupt;
  }
  /** Writes the workflows as vault skills. A skill file that already exists is never overwritten. */
  async installAgentSkills(): Promise<void> {
    const adapter = this.app.vault.adapter;
    await this.ensureAiGuide(true);
    if (!this.alive) return;
    let created = 0;
    let kept = 0;
    for (const file of skillFiles(this.settings)) {
      if (await adapter.exists(file.path)) { kept++; continue; }
      const folders = file.path.split('/').slice(0, -1);
      for (let depth = 1; depth <= folders.length; depth++) {
        const folder = folders.slice(0, depth).join('/');
        if (!(await adapter.exists(folder))) await adapter.mkdir(folder);
      }
      await adapter.write(file.path, file.content);
      created++;
    }
    new Notice(this.t(kept ? 'Installed {created} skills; {kept} already existed and were left unchanged.' : 'Installed {created} skills. Type / in Claudian to use them.', { created, kept }));
  }
  private async ensureAiGuide(requireContract = false): Promise<string> {
    return this.exclusive(async () => {
      const path = `${this.settings.supportFolder}/AGENTS.md`;
      if (!this.alive) return path;
      validateFolderSettings(this.settings);
      const published = await this.publishAgentContract();
      if (this.alive && requireContract && !published) throw new Error('The collaboration contract path is occupied by a file Tangrow did not generate.');
      if (!this.alive || this.app.vault.getAbstractFileByPath(path)) return path;
      await this.ensureFolder(this.settings.supportFolder);
      if (!this.alive) return path;
      await this.app.vault.create(path, agentGuide(this.settings));
      new Notice(this.t('Agent guide created at {path}.', { path }));
      return path;
    });
  }
  async openAiGuide(): Promise<void> { await this.openNote(await this.ensureAiGuide()); }

  private writeCaptureNote(body: string, submission?: DraftSubmission, source?: string): Promise<TFile> {
    if (!body) throw new Error('Write something before saving.');
    const now = dateTime();
    const title = this.t('Capture {date}', { date: now.format('YYYY-MM-DD HHmmss') });
    const fields: Record<string, unknown> = { tangrow_kind: 'capture', created: now.format('YYYY-MM-DDTHH:mm:ssZ') };
    if (source) fields.source = source;
    return submission ? this.createSubmittedNote(submission, 'capture', title, body, fields) : this.createUnique(this.settings.inboxFolder, title, body, fields);
  }

  async capture(text: string, submission?: DraftSubmission, rescue = false, source?: string): Promise<void> {
    // Only a rescue keeps surrounding whitespace; ordinary saves match createUnique and trim it.
    await this.exclusive(() => this.writeCaptureNote(rescue ? text : text.trim(), submission, source));
    if (!this.alive) return;
    this.notify();
    new Notice(this.t('Captured in your inbox.'));
  }

  /** Saves a capture from the AI panel's composer and returns its path, so the panel can file it right away. */
  async captureText(text: string): Promise<string> {
    this.localHistory?.requireReadable();
    if (!text.trim()) throw new Error('Write something first.');
    const file = await this.exclusive(() => {
      if (!this.alive) throw new Error('Tangrow could not complete this action.');
      if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      return this.writeCaptureNote(text.trim());
    });
    this.notify();
    await this.whenCaptureIndexed(file);
    return file.path;
  }

  /** A run on a capture written a moment ago finds it only once Obsidian has indexed its frontmatter. */
  private whenCaptureIndexed(file: TFile): Promise<void> {
    const ready = (): boolean => this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind === 'capture';
    if (ready()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = (): void => { this.app.metadataCache.offref(ref); window.clearTimeout(timer); resolve(); };
      const ref = this.app.metadataCache.on('changed', (changed) => { if (changed === file && ready()) finish(); });
      // A slow index must not hold the composer; the run then reports the capture as missing, which is retryable.
      const timer = window.setTimeout(finish, 3000);
    });
  }

  async captureOnboardingText(text: string, receipt: DraftSubmission): Promise<string> {
    const file = await this.exclusive(() => {
      if (!this.alive) throw new Error('Tangrow could not complete this action.');
      if (!this.access.canUse()) throw new Error('Activate Tangrow to use this feature.');
      return this.writeCaptureNote(text.trim(), receipt);
    });
    this.notify();
    return file.path;
  }

  /**
   * `obsidian://tangrow-capture` (docs/CAPTURE-URI.md). The text is staged as a recovery draft with a submission
   * receipt before any Markdown is written, so a disabled gate, a failed write, or a crash never loses it.
   */
  async captureFromUri(params: Readonly<Record<string, unknown>>, now = Date.now()): Promise<void> {
    if (!this.alive) return;
    const rate = this.captureUriRate.take(now);
    if (rate !== 'accept') {
      if (rate === 'warn') new Notice(this.t('Too many external captures in a minute. Later requests were ignored.'));
      return;
    }
    if (!this.settings.externalCapture) {
      new Notice(this.t('External capture is off. Turn on Settings → Tangrow → Sidebar modules → Allow captures from system links.'));
      return;
    }
    const parsed = parseCaptureUri(params);
    if (!parsed.ok) {
      new Notice(this.t(parsed.reason === 'empty' ? 'The external capture was empty, so nothing was saved.' : 'The external capture is longer than 20,000 characters, so nothing was saved.'));
      return;
    }
    const { text, source, id, open } = parsed.request;
    if (id && seenCaptureUriId(this.captureUriIds, id, now)) {
      new Notice(this.t('This capture was already recorded.'));
      return;
    }
    if (parsed.sourceIgnored) new Notice(this.t('The source was not an http or https address and was ignored.'));
    if (id) this.captureUriIds = recordCaptureUriId(this.captureUriIds, id, now);
    const draftId = uid();
    if (!this.access.canUse()) {
      this.access.refresh();
      await this.preserveRecoveryDraft(draftId, 'External capture', text, false, null, undefined, source);
      if (!this.alive) return;
      try { await this.persist(); } catch (error) { new Notice(this.error(error)); this.scheduleComposerSave(); }
      new Notice(this.t('Activate Tangrow to use this feature. The external capture was kept as an unsaved draft.'));
      await this.openSidebar({ reveal: true });
      return;
    }
    const submission: DraftSubmission = { id: uid(), path: null };
    let file: TFile;
    try {
      await this.preserveRecoveryDraft(draftId, 'External capture', text, true, submission, undefined, source);
      if (!this.alive || !this.recoveryDrafts.has(draftId)) throw new Error('Tangrow could not complete this action.');
      file = await this.exclusive(() => this.writeCaptureNote(text, submission, source));
    } catch (error) {
      if (this.alive) {
        void this.preserveRecoveryDraft(draftId, 'External capture', text, false, submission);
        new Notice(this.t('{error} The external capture was kept as an unsaved draft on the captures page.', { error: this.error(error) }));
      }
      return;
    }
    if (!this.alive) return;
    await this.preserveRecoveryDraft(draftId, 'External capture', '');
    this.notify();
    const notice = new Notice(this.t('Capture saved.'), 8000);
    // The test host's Notice has no message element.
    const button = notice.messageEl?.createEl('button', { text: this.t('Open capture'), cls: 'tangrow-notice-action' });
    if (button) button.onclick = () => { notice.hide(); void this.openNote(file.path).catch(error => new Notice(this.error(error))); };
    if (open) await this.showCaptures();
  }
  private async showCaptures(): Promise<void> {
    const leaf = await this.app.workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: true, reveal: true });
    if (!this.alive) return;
    if (leaf.view instanceof TangrowSidebar) leaf.view.showSection('captures');
    if (Platform.isMobileApp) await this.app.workspace.revealLeaf(leaf);
  }

  submitCaptureDraft(rescue = false): Promise<void> {
    const source = this.composer.capture;
    if (!(rescue ? source : source.trim())) return Promise.reject(new Error('Write something before saving.'));
    const revision = this.captureRevision;
    const pending = this.captureSubmissions.get(revision);
    if (pending) return pending;
    const receipt = this.submissions.capture ??= { id: uid(), path: null };
    const submission = this.capture(source, receipt, rescue).then(async () => {
      if (!this.alive) return;
      if (this.captureRevision === revision && this.composer.capture === source) this.saveComposer({ capture: '' });
      try { await this.persist(); }
      catch {
        new Notice(this.t('Capture saved, but draft state could not be saved. It will be retried.'));
        this.scheduleComposerSave();
      }
    }).finally(() => { this.captureSubmissions.delete(revision); });
    this.captureSubmissions.set(revision, submission);
    return submission;
  }
  submitRecoveryDraft(id: string): Promise<void> {
    const draft = this.recoveryDrafts.get(id);
    if (!draft || this.sourceDraftSaves.has(id)) return Promise.resolve();
    const pending = this.recoverySaves.get(draft);
    if (pending) return pending;
    const save = async (): Promise<void> => {
      // Startup verification may have failed while the vault was unreadable.
      if (draft.noteSubmission && await findSubmittedNote(this.app, draft.noteSubmission, 'note')) return;
      if (!this.alive || this.recoveryDrafts.get(id) !== draft) return;
      await this.capture(draft.text, draft.submission ??= { id: uid(), path: null }, true, draft.source);
    };
    const saving = save().then(async () => {
      if (!this.alive || this.recoveryDrafts.get(id) !== draft) return;
      this.preserveRecoveryDraft(id, draft.label, '');
      try { await this.persist(); }
      catch {
        new Notice(this.t('Capture saved, but draft state could not be saved. It will be retried.'));
        this.scheduleComposerSave();
      }
    }).finally(() => {
      this.recoverySaves.delete(draft);
      for (const listener of this.recoveryListeners) listener();
    });
    this.recoverySaves.set(draft, saving);
    for (const listener of this.recoveryListeners) listener();
    return saving;
  }
  discardRecoveryDraft(id: string): void | Promise<void> {
    const draft = this.recoveryDrafts.get(id);
    // A draft that is being saved may already have become a note; let that save finish instead.
    if (!draft || this.sourceDraftSaves.has(id) || this.recoverySaves.has(draft)) return;
    return this.preserveRecoveryDraft(id, draft.label, '', false, draft.submission);
  }
  private captureFile(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'md' || this.app.metadataCache.getFileCache(file)?.frontmatter?.tangrow_kind !== 'capture') throw new Error('This capture no longer exists.');
    return file;
  }
  private async readCaptureSource(path: string, expectedFile?: TFile): Promise<{ file: TFile; body: string; fields: Record<string, unknown> }> {
    const file = this.captureFile(path);
    if (expectedFile && expectedFile !== file) throw new Error('This capture no longer exists.');
    const content = await this.app.vault.read(file);
    const info = getFrontMatterInfo(content);
    const fields = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> | null : null;
    if (fields?.tangrow_kind !== 'capture' || this.app.vault.getAbstractFileByPath(path) !== file) throw new Error('This capture no longer exists.');
    return { file, body: content.slice(info.contentStart).replace(/^(?:\r?\n)+/, ''), fields };
  }
  async readCapture(path: string): Promise<string> {
    return this.app.vault.cachedRead(this.captureFile(path));
  }
  async processCapture(path: string, request: CaptureRequest): Promise<string | null> {
    try {
      const result = await this.exclusive(() => processCapturedNote(this.app, this.settings, path, request));
      new Notice(this.t(request.action === 'pending' ? 'Capture moved back to pending.' : 'Capture processed.'));
      return result;
    } finally {
      this.reportSource.invalidate();
      this.notify();
    }
  }
  async saveDraft(text: string, title: string, origin?: WritingSaveOrigin, submission?: DraftSubmission, rescue = false, projectPath?: string): Promise<void> {
    if (!(rescue ? text : text.trim())) throw new Error('Write a draft before saving.');
    const revision = this.scratchRevision;
    const navigation = captureWritingNavigation(this.app.workspace, origin);
    try {
      const file = await this.exclusive(() => {
        const name = title || this.t('Draft {date}', { date: dateTime().format('YYYY-MM-DD HHmmss') });
        const fields = { tangrow_kind: 'draft', tangrow_status: 'draft', created: dateTime().format('YYYY-MM-DDTHH:mm:ssZ') };
        return submission ? this.createSubmittedNote(submission, 'draft', name, rescue ? text : text.trim(), fields, projectPath) : this.createUnique(this.settings.inboxFolder, name, text, fields);
      });
      if (!this.alive || this.scratchRevision !== revision || this.scratchEditingView !== undefined) return;
      const target = navigation.destination();
      navigation.dispose();
      if (!target) return;
      try { await target.openFile(file, { active: true }); }
      catch (error) { new Notice(this.t('Draft saved, but it could not be opened: {error}', { error: this.error(error) })); }
    } finally { navigation.dispose(); }
  }
  submitWritingDraft(expectedRevision: number, origin?: WritingSaveOrigin, rescue = false, projectPath?: string): Promise<void> {
    const draft = this.loadWritingDraft();
    if (draft.editingView !== undefined) return Promise.reject(new Error('Finish typing before saving this draft.'));
    if (draft.revision !== expectedRevision) return Promise.reject(new Error('The writing draft changed in another view. Review the latest text before saving.'));
    if (!(rescue ? draft.text || draft.title : draft.text.trim())) return Promise.reject(new Error('Write a draft before saving.'));
    const pending = this.scratchSubmissions.get(draft.revision);
    if (pending) return pending;
    const receipt = this.submissions.writing ??= { id: uid(), path: null };
    // A working title may be empty or contain characters forbidden in a filename.
    const body = rescue ? [draft.title, draft.text].filter(Boolean).join('\n\n') : draft.text;
    const submission = this.saveDraft(body, rescue ? '' : draft.title, origin, receipt, rescue, rescue ? undefined : projectPath).then(async () => {
      if (!this.alive) return;
      this.updateWritingDraft({ text: '', title: '' }, draft.revision);
      try { await this.persist(); }
      catch {
        new Notice(this.t('Draft saved, but scratchpad state could not be saved. It will be retried.'));
        this.scheduleComposerSave();
      }
    }, (error: unknown) => {
      if (this.alive && this.submissions.writing === receipt) {
        for (const listener of this.composerListeners) listener();
      }
      throw error;
    }).finally(() => { this.scratchSubmissions.delete(draft.revision); });
    this.scratchSubmissions.set(draft.revision, submission);
    return submission;
  }

  private isWide(path: string): boolean { return this.settings.wideByDefault !== this.widePages.has(path); }
  private applyWidths(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      view.containerEl.toggleClass('tangrow-wide', view instanceof MarkdownView && !!view.file && this.isWide(view.file.path));
    });
  }
  private editor(): MarkdownView | null {
    const active = this.activeMarkdown();
    if (!active) return null;
    const currentView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (currentView?.file?.path === active.path) return currentView;
    const recentView = this.app.workspace.getMostRecentLeaf()?.view;
    if (recentView instanceof MarkdownView && recentView.file?.path === active.path) return recentView;
    let found: MarkdownView | null = null;
    this.app.workspace.iterateRootLeaves((leaf) => {
      if (!found && leaf.view instanceof MarkdownView && leaf.view.file?.path === active.path) found = leaf.view;
    });
    return found;
  }
  private instructions(title: string, text: string): void {
    const modal = new Modal(this.app);
    modal.setTitle(this.t(title));
    modal.contentEl.createEl('p', { text: this.t(text) });
    new Setting(modal.contentEl).addButton((button) => button.setButtonText(this.t('Done')).onClick(() => modal.close()));
    modal.open();
  }
  async action(id: ActionId, origin?: WorkspaceLeaf): Promise<void> {
    const scopedView = origin ? this.fileViewInWindow(origin) : null;
    const file = origin ? scopedView?.file ?? null : this.activeFile();
    const editorView = (): MarkdownView | null => origin ? (scopedView instanceof MarkdownView ? scopedView : null) : this.editor();
    const requireFile = (): TFile => { if (!file) throw new Error('Open a file first.'); return file; };
    const requireMarkdown = (): TFile => {
      if (file?.extension !== 'md') throw new Error('Open a Markdown note first.');
      return file;
    };
    switch (id) {
      case 'copy-link': {
        const note = requireFile();
        await navigator.clipboard.writeText(this.app.fileManager.generateMarkdownLink(note, ''));
        new Notice(this.t('Internal link copied.')); break;
      }
      case 'copy-path': await navigator.clipboard.writeText(requireFile().path); new Notice(this.t('Vault path copied.')); break;
      case 'file-location': if (!await revealInFileList(this.app, requireFile())) this.instructions('Find this file', this.t('Open the file explorer and locate: {path}', { path: requireFile().path })); break;
      case 'fold': case 'unfold': {
        requireMarkdown();
        const view = editorView();
        if (!view) throw new Error('Open a note in the editor first.');
        view.editor.exec(id === 'fold' ? 'foldAll' : 'unfoldAll'); break;
      }
      case 'page-width': {
        const path = requireMarkdown().path;
        if (!this.widePages.delete(path)) this.widePages.add(path);
        this.notify(); break;
      }
      case 'all-width': await this.saveSettings((settings) => ({ wideByDefault: !settings.wideByDefault })); break;
      case 'refresh': this.invalidateNoteData(); this.notify(); new Notice(this.t('Tangrow index refreshed.')); break;
      case 'cover': {
        if (!this.alive || !this.requireAccess()) return;
        const note = requireMarkdown();
        this.openNotePrompt('Set a local note cover', 'Vault image path, or empty to remove', async (value) => {
          if (!this.alive || !this.requireAccess()) return;
          await this.exclusive(async () => {
            if (!this.alive || !this.requireAccess()) return;
            const path = value.trim();
            const image = path ? this.app.metadataCache.getFirstLinkpathDest(path, note.path) : null;
            if (path && (!image || !['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif'].includes(image.extension.toLowerCase()))) throw new Error('Choose an existing PNG, JPG, WebP, GIF or AVIF image in this vault.');
            await this.app.fileManager.processFrontMatter(note, (fm) => {
              if (image) fm.tangrow_cover = image.path;
              else delete fm.tangrow_cover;
            });
            if (this.alive) new Notice(this.t('Cover saved. It appears above a heading in reading view.'));
          });
        }); break;
      }
      case 'timestamp': {
        requireMarkdown();
        const editor = editorView()?.editor;
        if (!editor) throw new Error('Open a note in the editor first.');
        editor.replaceSelection(dateTime().format('YYYY-MM-DD HH:mm')); break;
      }
      case 'title-date': {
        const note = requireMarkdown();
        const date = dateTime().format('YYYY-MM-DD');
        const editor = editorView()?.editor;
        if (editor) {
          const content = editor.getValue();
          const next = stampHeadingDate(content, note.basename, date);
          if (content !== next) {
            let from = 0;
            while (from < content.length && from < next.length && content[from] === next[from]) from++;
            let oldEnd = content.length;
            let newEnd = next.length;
            while (oldEnd > from && newEnd > from && content[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
            const delta = newEnd - oldEnd;
            const position = (offset: number): { line: number; ch: number } => {
              const mapped = offset < from ? offset : offset >= oldEnd ? offset + delta : newEnd;
              const before = next.slice(0, mapped);
              return { line: before.split('\n').length - 1, ch: before.length - before.lastIndexOf('\n') - 1 };
            };
            const selections = editor.listSelections().map(({ anchor, head }) => ({ anchor: position(editor.posToOffset(anchor)), head: position(editor.posToOffset(head)) }));
            const start = editor.offsetToPos(from);
            const end = editor.offsetToPos(oldEnd);
            editor.replaceRange(next.slice(from, newEnd), start, end);
            editor.setSelections(selections);
          }
        } else await this.app.vault.process(note, (content) => stampHeadingDate(content, note.basename, date));
        new Notice(this.t('Date added to the first heading.'));
        break;
      }
      case 'toggle-pin': await this.app.fileManager.processFrontMatter(requireMarkdown(), (fm) => {
        if (fm.tangrow_pin === true) {
          delete fm.tangrow_pin;
          delete fm.tangrow_pinned_at;
        } else {
          fm.tangrow_pin = true;
          fm.tangrow_pinned_at = new Date(Date.now()).toISOString();
        }
      }); this.notify(); break;
      case 'settings': if (!openNativeSettings(this.app, this.manifest.id)) this.instructions('Tangrow settings', 'Open Obsidian Settings, then select Tangrow under Community plugins.'); break;
      case 'appearance': if (!openNativeSettings(this.app, 'appearance')) this.instructions('Appearance', 'Open Obsidian Settings > Appearance to change the theme and accent color.'); break;
      case 'toggle-theme': if (!runNativeCommand(this.app, ['theme:toggle-light-dark'])) this.instructions('Appearance', 'Open Obsidian Settings > Appearance to change the theme and accent color.'); break;
      case 'report': await this.openReport(); break;
      case 'task-overview': {
        const note = this.app.vault.getAbstractFileByPath(this.settings.taskOverviewPath);
        if (!(note instanceof TFile) || note.extension !== 'md') throw new Error('Set an existing Tasks note path in Tangrow settings.');
        await this.openNote(note.path);
        break;
      }
      case 'file-list': await this.app.workspace.ensureSideLeaf('file-explorer', 'left', { active: true }); break;
      case 'stack-tabs': {
        const target = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit);
        if (target) this.app.workspace.setActiveLeaf(target, { focus: false });
        if (!target || !runNativeCommand(this.app, ['workspace:toggle-stacked-tabs'])) this.instructions('Stack tabs', 'Use the tab group menu > Stack tabs. This option depends on your Obsidian version.');
        break;
      }
      case 'hide-panel': this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((leaf) => leaf.detach()); break;
      case 'random-note': {
        const excludeSupport = hasValidSupportFolder(this.settings);
        const candidates = this.app.vault.getMarkdownFiles().filter((note) => (!excludeSupport || !inFolder(note.path, this.settings.supportFolder)) && !inFolder(note.path, this.settings.archiveFolder));
        const note = candidates[Math.floor(Math.random() * candidates.length)];
        if (note) await this.openNote(note.path); else new Notice(this.t('There are no notes to revisit yet.')); break;
      }
      case 'daily-note': await this.openPeriodicNote('daily'); break;
    }
  }

  async startFocus(minutes: number, origin?: WorkspaceLeaf): Promise<void> {
    const filePath = this.activeMarkdown(origin)?.path ?? null;
    await this.exclusive(async () => {
      validateFolderSettings(this.settings);
      if (this.focus) throw new Error('Finish or discard the current session first.');
      await this.replaceFocus(startSession(minutes, Date.now(), uid(), filePath));
    });
  }
  async pauseFocus(): Promise<void> {
    await this.exclusive(async () => { if (this.focus) await this.replaceFocus(pauseSession(this.focus, Date.now())); });
  }
  async resumeFocus(): Promise<void> {
    await this.exclusive(async () => {
      if (!this.focus) return;
      if (await this.recordedFocusMinutes(this.focus) !== null) throw new Error('This session has already been recorded. Finish it before starting another session.');
      await this.replaceFocus(resumeSession(this.focus, Date.now()));
    });
  }
  private async recordedFocusMinutes(session: FocusSession): Promise<number | null> {
    validateFolderSettings(this.settings);
    const path = `${this.settings.supportFolder}/Records/Focus/${session.id}.md`;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (!existing) return null;
    if (!(existing instanceof TFile)) throw new Error('A folder occupies this focus record path. The session was retained.');
    const info = getFrontMatterInfo(await this.app.vault.cachedRead(existing));
    const fields = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> : null;
    if (fields?.tangrow_kind !== 'focus' || fields.tangrow_session_id !== session.id) throw new Error('An unrelated file occupies this focus record path. The session was retained.');
    if (fields.tangrow_day !== dayKey(session.startedAt) || typeof fields.tangrow_minutes !== 'number' || !Number.isFinite(fields.tangrow_minutes) || fields.tangrow_minutes < 0 || fields.tangrow_minutes > session.durationMs / 60_000) throw new Error('This focus record has invalid values. The session was retained.');
    return fields.tangrow_minutes;
  }
  async finishFocus(): Promise<void> {
    if (this.finishing) return;
    this.finishing = true;
    try {
      await this.exclusive(async () => {
        const session = this.focus;
        if (!session) return;
        validateFolderSettings(this.settings);
        const stopped = pauseSession(session, Date.now());
        let elapsed = Math.round(focusMinutes(stopped, Date.now()) * 100) / 100;
        const folder = `${this.settings.supportFolder}/Records/Focus`;
        await this.ensureFolder(folder);
        const path = `${folder}/${session.id}.md`;
        const recordedMinutes = await this.recordedFocusMinutes(session);
        if (recordedMinutes !== null) elapsed = recordedMinutes;
        else {
          const fields = { tangrow_kind: 'focus', tangrow_session_id: session.id, tangrow_day: dayKey(session.startedAt), tangrow_minutes: elapsed, tangrow_source: session.filePath ? `[[${session.filePath.replace(/\.md$/, '')}]]` : null, created: new Date(session.startedAt).toISOString(), finished: new Date().toISOString() };
          await this.app.vault.create(path, `---\n${stringifyYaml(fields)}---\n\n# ${this.t('Focus session')}\n\n${this.t('{minutes} active minutes.', { minutes: elapsed })}\n`);
        }
        this.focus = null;
        try { await this.persist(); }
        catch (error) {
          this.focus = { ...stopped, remainingMs: Math.max(0, session.durationMs - elapsed * 60_000) };
          this.notify();
          throw error;
        }
        this.notify();
        new Notice(this.t('Focus saved: {minutes} minutes.', { minutes: elapsed }));
      });
    } finally { this.finishing = false; }
  }
  async cancelFocus(): Promise<void> {
    await this.exclusive(async () => { await this.replaceFocus(null); });
  }
  async addHabit(name: string): Promise<void> {
    name = name.trim();
    if (!name || name.length > 100) throw new Error('Use a habit name of 1-100 characters.');
    await this.exclusive(async () => {
      if (this.settings.habits.some((habit) => habit.name.toLowerCase() === name.toLowerCase())) throw new Error('This habit already exists.');
      await this.replaceHabits([...this.settings.habits, { id: uid(), name }]);
    });
  }
  async checkHabit(id: string): Promise<void> {
    await this.exclusive(async () => {
      validateFolderSettings(this.settings);
      const habit = this.settings.habits.find((item) => item.id === id);
      if (!habit) throw new Error('This habit was archived.');
      const folder = `${this.settings.supportFolder}/Records/Habits`;
      await this.ensureFolder(folder);
      const day = dayKey();
      const path = `${folder}/${day}-${habit.id}.md`;
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing) {
        if (!(existing instanceof TFile)) throw new Error('An unrelated file occupies this habit record path. Existing content was preserved.');
        const info = getFrontMatterInfo(await this.app.vault.cachedRead(existing));
        const fields = info.exists ? parseYaml(info.frontmatter) as Record<string, unknown> : null;
        if (fields?.tangrow_kind !== 'habit' || fields.tangrow_habit_id !== habit.id || fields.tangrow_day !== day) throw new Error('An unrelated file occupies this habit record path. Existing content was preserved.');
        new Notice(this.t('Already checked in today.'));
        return;
      }
      const fields = { tangrow_kind: 'habit', tangrow_day: day, tangrow_habit_id: habit.id, tangrow_habit: habit.name, created: new Date().toISOString() };
      await this.app.vault.create(path, `---\n${stringifyYaml(fields)}---\n\n# ${this.t('Habit check-in')}\n\n${habit.name}\n`);
      this.notify();
    });
  }
  async archiveHabit(id: string): Promise<void> {
    await this.exclusive(async () => { await this.replaceHabits(this.settings.habits.filter((habit) => habit.id !== id)); });
  }
  private async replaceHabits(habits: Habit[]): Promise<void> {
    const previous = this.settings.habits;
    this.settings.habits = habits;
    try { await this.persist(); }
    catch (error) { this.settings.habits = previous; this.notifyAfterRollback(); throw error; }
    this.notify();
  }
}
