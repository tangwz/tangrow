import type { HabitProgress } from './habits';
import type { App, TFile, WorkspaceLeaf } from 'obsidian';
import type { ReportPreferences, ReportRange, ReportRecord, ReportResource, ReportSnapshot, ReportStatusChange } from './report-contract';
import type { CardFilter, CardReport, MaterialReportRow } from './card-report-data';
import type { CardReviewQueue } from './card-review';
import type { JournalPeriod } from './periodic-notes';
import type { WorkbenchArea, WorkbenchLinkCandidate, WorkbenchProject, WorkbenchProjectType } from './project-workbench-data';
import type { CaptureSuggestion, QuickKind } from './ai';
import type { AgentId } from './engine/providers/agent-ids';
import type { ModelTier, ProviderPresetId } from './engine/providers/presets';
import type { DraftSubmission, RecoveryDraft, RecoveryLabel } from './draft-submissions';
import type { AgentStatus, WorkflowId, WorkflowRun } from './claudian';
import type { TagNode } from './tag-index';
import type { TaskEdit, TaskEditResult, TaskLineRef } from './task-edit';
import type { TaskItem, TaskOwner } from './task-lists';

export type Locale = 'zh-CN' | 'en';
export type Section = 'tools' | 'capture' | 'pins' | 'studio' | 'focus' | 'habits' | 'ai';
export type NoteKind = 'note' | 'project' | 'draft' | 'card';
export interface CardSource {
  path: string;
  anchor?: string;
  includeLink?: boolean;
  captureFile?: TFile;
  /** The capture was pending with no unfinished action when the card editor opened. */
  capturePending?: boolean;
  /** Mark the source capture processed after the card is saved. */
  markCaptureProcessed?: boolean;
}
export type ActionId = 'copy-link' | 'copy-path' | 'file-location' | 'fold' | 'unfold' | 'page-width' | 'all-width' | 'refresh' | 'cover' | 'timestamp' | 'toggle-pin' | 'settings' | 'appearance' | 'file-list' | 'stack-tabs' | 'hide-panel' | 'random-note' | 'daily-note' | 'report' | 'title-date' | 'toggle-theme' | 'task-overview';
export type BaseId = 'notes' | 'recent' | 'projects' | 'areas' | 'resources' | 'inbox' | 'sources' | 'captures' | 'pins' | 'drafts' | 'focus' | 'habits' | 'tasks';

export type HabitPeriod = 'week' | 'month' | 'year';
/** Check-ins wanted in each calendar period, at most one a day. */
export interface HabitGoal { period: HabitPeriod; count: number }
export const HABIT_GOAL_MAX: Record<HabitPeriod, number> = { week: 7, month: 31, year: 366 };
/** Without a goal the habit is daily. */
export interface Habit { id: string; name: string; goal?: HabitGoal }
export interface Settings extends ReportPreferences {
  language: Locale;
  supportFolder: string;
  inboxFolder: string;
  projectFolder: string;
  areaFolder: string;
  resourcesFolder: string;
  wikiFolder?: string;
  archiveFolder: string;
  journalFolder: string;
  cardFolder: string;
  knowledgeEnabled: boolean;
  journalFormat: string;
  journalFormats: Record<Exclude<JournalPeriod, 'daily'>, string>;
  journalTemplates: Record<JournalPeriod, string>;
  taskOverviewPath: string;
  focusMinutes: number;
  autoOpen: boolean;
  wideByDefault: boolean;
  habits: Habit[];
  aiEnabled: boolean;
  aiModel: string;
  /** Model service for AI features; Anthropic keeps using aiModel and the original key ID. */
  aiProvider: ProviderPresetId;
  /** Model per OpenAI-compatible service, kept when switching services. */
  aiProviderModels: Partial<Record<Exclude<ProviderPresetId, 'anthropic'>, string>>;
  /** API key service or local agent (docs/AI-ENGINE.md 16.2); agents apply only in the desktop owner build. */
  aiConnection: 'api' | AgentId;
  /** Model per tier for each local agent; unset means the agent's recommended model. */
  aiAgentModels: Partial<Record<AgentId, Partial<Record<ModelTier, string>>>>;
  /** Fast-tier model per service (docs/AI-ENGINE.md 16.3); unset means the service's recommended fast model. */
  aiFastModels: Partial<Record<ProviderPresetId, string>>;
  /** Base URL for the custom OpenAI-compatible service. */
  aiCustomBaseUrl: string;
  /**
   * Context windows the user entered for models without documented limits (docs/AI-WORKSPACE.md 4.6), keyed by
   * `<connection> <model>` (a service preset or local agent ID, a space, the model ID).
   */
  aiModelWindows: Record<string, number>;
  showComingSoon: boolean;
  prepareDailyReview: boolean;
  /** Tag (without #) that sends a task to Later. Only recognition depends on it; tasks are never rewritten. */
  laterTag: string;
  /** Skip the send preview for tasks whose preview was shown once (docs/AI-ENGINE.md 9.1). */
  engineTrustedRuns: boolean;
  /** Organizing tasks whose send preview has been shown and confirmed at least once. */
  enginePreviewedTasks: string[];
  /** Folders never sent to the model; notes there go by title only, like `tangrow_ai: false`. */
  aiExcludedFolders: string[];
  /** Accept `obsidian://tangrow-capture` requests. Off by default because any page or app can open the URI. */
  externalCapture: boolean;
  /** Used only when the host has no secret storage. */
  aiApiKey: string;
  /** Keys for other services, used only when the host has no secret storage. */
  aiProviderKeys: Partial<Record<Exclude<ProviderPresetId, 'anthropic'>, string>>;
  /** flomo personal token, used only when the host has no secret storage (docs/FLOMO.md). */
  flomoToken: string;
  /** `YYYY-MM-DD`: memos created earlier are not synced. Set to the day a token is first saved. */
  flomoStartDate: string;
  /** Sync from flomo on startup and every 30 minutes while a token is saved. */
  flomoAutoSync: boolean;
}
export const DEFAULT_SETTINGS: Settings = {
  language: 'zh-CN',
  supportFolder: '99-Tangrow',
  inboxFolder: '00-Inbox',
  projectFolder: '20-Project',
  areaFolder: '30-Area',
  resourcesFolder: '40-Resources',
  wikiFolder: 'Wiki',
  archiveFolder: '90-Archive',
  journalFolder: '10-Life(Meta)/13-Journal',
  cardFolder: '50-Zettel',
  knowledgeEnabled: true,
  journalFormat: 'YYYY/[Daily]/YYYY-MM-DD',
  journalFormats: {
    weekly: 'GGGG/[Weekly]/GGGG-[W]WW', monthly: 'YYYY/[Monthly]/YYYY-MM',
    quarterly: 'YYYY/[Quarterly]/YYYY-[Q]Q', yearly: 'YYYY/[Yearly]/YYYY'
  },
  journalTemplates: { daily: '', weekly: '', monthly: '', quarterly: '', yearly: '' },
  taskOverviewPath: '10-Life(Meta)/12-Tasks.md',
  focusMinutes: 25,
  autoOpen: true,
  wideByDefault: false,
  habits: [],
  aiEnabled: false,
  aiModel: 'claude-opus-5-5',
  aiProvider: 'anthropic',
  aiProviderModels: {},
  aiFastModels: {},
  aiConnection: 'api',
  aiAgentModels: {},
  aiCustomBaseUrl: '',
  aiModelWindows: {},
  showComingSoon: true,
  prepareDailyReview: false,
  laterTag: '以后',
  engineTrustedRuns: false,
  enginePreviewedTasks: [],
  aiExcludedFolders: [],
  externalCapture: false,
  aiApiKey: '',
  aiProviderKeys: {},
  flomoToken: '',
  flomoStartDate: '',
  flomoAutoSync: true,
  reportExcludedFolders: [],
  trackEditingActivity: true,
  activityGoalMinutes: 60
};
export interface ComposerState { capture: string; scratchTitle: string }
export interface WritingDraft { text: string; title: string; revision: number; editingView?: string; preparedProjectPath?: string | null }
export interface WritingSaveOrigin {
  leaf: WorkspaceLeaf;
  editor: HTMLTextAreaElement;
}
export interface NoteSummary { path: string; name: string; folder: string; modified: number; kind?: string; status?: string }
export interface CaptureSummary extends NoteSummary { created: number; processed?: boolean; processing?: boolean; tags?: string[] }
export interface CaptureFilingDestination { kind: 'area' | 'resource'; path: string }
export type CaptureRequest =
  | { action: 'note'; title: string; projectPath?: string; destination?: CaptureFilingDestination }
  | { action: 'task'; title: string; projectPath?: string; areaPath?: string }
  | { action: 'project'; projectPath: string }
  | { action: 'done' }
  | { action: 'pending' }
  | { action: 'resume' };
export interface TaskSummary { path: string; line: number; text: string; done: boolean; labelPending?: true; /** Checkbox character, when indexed. */ status?: string }
export interface FocusSession {
  id: string;
  startedAt: number;
  durationMs: number;
  remainingMs: number;
  endsAt: number | null;
  filePath: string | null;
}
/** Interface preferences kept in data.json, never in notes. Keys are lowercase full tags. */
export interface TagPreferences { pinned: string[]; expanded: string[]; collapsed: boolean }
export interface TaskViewState { list: string; collapsed: string[] }
export interface TaskViewArea extends TaskOwner { projects: TaskOwner[] }
export interface TaskViewData {
  items: TaskItem[];
  areas: TaskViewArea[];
  /** Open projects that serve no area. */
  projects: TaskOwner[];
  /** Tasks whose text is still being read. */
  pending: number;
}
/** `streak` counts days, or periods that met the goal when `progress` is set. */
export interface HabitSummary extends Habit { completedToday: boolean; streak: number; progress?: HabitProgress; days: boolean[] }
export interface Snapshot {
  active: NoteSummary | null;
  activePinned: boolean;
  counts: { notes: number; projects: number; captures: number; drafts: number; focusMinutes: number; tasks: number };
  recent: NoteSummary[];
  recentOpened: NoteSummary[];
  pins: NoteSummary[];
  captures: CaptureSummary[];
  drafts: NoteSummary[];
  tasks: TaskSummary[];
  habits: HabitSummary[];
  focus: FocusSession | null;
  focusRemainingMs: number;
  supportReady: boolean;
  projectFolders: string[];
  widePage: boolean;
}
export interface SidebarHost {
  assignmentTag?(): string;
  assistantEntry?(): { taskHints?(expanded?: Pick<TaskItem, 'path' | 'line'>): Map<string, string>; today?(): { label: string; open(): Promise<void> } | undefined; label: string; detail: string; icon: string; open(): Promise<void> } | undefined;
  app: App;
  access: import('./access').Access;
  requireAccess(): boolean;
  openActivationSettings(): void;
  setLanguage(language: Locale): Promise<void>;
  settings: Settings;
  snapshot(origin?: WorkspaceLeaf): Snapshot;
  workbenchProjects(): WorkbenchProject[];
  workbenchProjectTypes(): WorkbenchProjectType[];
  setWorkbenchProjectType(projectPath: string, type: string | null): Promise<void>;
  workbenchDrafts(): NoteSummary[];
  workbenchAreas(): WorkbenchArea[];
  workbenchResources(): ReportResource[];
  workbenchLinkCandidates(): WorkbenchLinkCandidate[];
  setWorkbenchProjectArea(projectPath: string, areaPath: string | null): Promise<void>;
  linkWorkbenchNote(notePath: string, projectPath: string): Promise<void>;
  addAreaTask(areaPath: string, title: string): Promise<void>;
  openNewAreaNote(areaPath: string): void;
  setWorkbenchProjectStatus(projectPath: string, status: 'open' | 'done'): Promise<void>;
  revealWorkbenchPath(path: string): Promise<void>;
  loadReport(range: ReportRange, forceRead?: boolean): Promise<ReportSnapshot>;
  openCardReport(filter?: CardFilter): Promise<void>;
  loadWorkbenchCards(): Promise<{ knowledge: CardReport; report: CardReport; materials: MaterialReportRow[]; hubs: ReportRecord[] }>;
  loadCardReview(day: string): CardReviewQueue | null;
  saveCardReview(queue: CardReviewQueue, rebuild?: boolean): Promise<CardReviewQueue>;
  markCardReviewed(path: string, day: string, entryPath: string): Promise<void>;
  addWritingMaterial(draftPath: string, sourcePath: string): Promise<void>;
  updateReportSettings(patch: Partial<ReportPreferences>): Promise<void>;
  updateReportStatus(change: ReportStatusChange): Promise<void>;
  subscribe(listener: () => void): () => void;
  action(id: ActionId, origin?: WorkspaceLeaf): Promise<void>;
  openNote(path: string, line?: number, anchor?: string): Promise<void>;
  openBase(id: BaseId): Promise<void>;
  createNote(kind: NoteKind, title: string, projectFolder?: string, body?: string, projectType?: string): Promise<void>;
  createCard(title: string, body: string, source?: CardSource): Promise<void>;
  addTask(text: string, options?: { due?: string; target?: 'overview' | 'daily' }): Promise<string>;
  addProjectTask(projectNotePath: string, title: string): Promise<void>;
  completeTask(path: string, line: number, expectedLabel?: string): Promise<void>;
  taskViewData(): TaskViewData;
  taskActions?(parent: HTMLElement, item: TaskLineRef & { path: string }): void;
  editTask(path: string, ref: TaskLineRef, edit: TaskEdit): Promise<TaskEditResult>;
  openTasks(options?: { tag?: string }): Promise<void>;
  /** Tags of capture notes (`captures`) or of all included notes (`all`). */
  tagTree(scope: 'captures' | 'all'): TagNode[];
  tagPreferences(): TagPreferences;
  updateTagPreferences(patch: Partial<TagPreferences>): void;
  loadTaskViewState(): TaskViewState;
  saveTaskViewState(state: TaskViewState): void;
  searchTag(tag: string): Promise<void>;
  openQuickAdd(kind?: QuickKind, text?: string): void;
  openCardFromCapture(path: string, beforeOpen?: () => boolean): Promise<boolean>;
  openNewHub(): void;
  aiReady(): boolean;
  discoverLocalAgents?(): void;
  organizeTasks(): ReadonlySet<string>;
  noteFocus(origin?: import('obsidian').WorkspaceLeaf): import('./main').NoteFocus | null;
  aiExcluded(path: string): boolean;
  /** Organizing engine run records (proposals, change sets) and its vault host. */
  engine: import('./engine/runtime').EngineRuntime;
  engineHost: Pick<import('./engine/types').EngineHost, 'read' | 'split'>;
  openEngineReview(proposalId?: string): Promise<void>;
  /**
   * Runs an organizing task and opens its review; resolves true once the model was asked. `path` is the capture or
   * note; filing without one sorts the inbox, and the daily review takes none.
   */
  runOrganizeTask(taskId: import('./main').OrganizeTaskId, path: string | null, focus?: import('./main').OrganizeFocus): Promise<boolean>;
  /** The same run for the AI panel: reports its steps, can be stopped, and leaves the review to the caller. */
  organize(taskId: import('./main').OrganizeTaskId, path: string | null, options?: import('./main').OrganizeFocus & { signal?: AbortSignal; onStep?: (step: import('./main').OrganizeStep) => void }): Promise<import('./main').OrganizeOutcome>;
  /** Saves a capture and returns its path. */
  captureText(text: string): Promise<string>;
  /** Conversations of the AI panel, shared by every window (docs/AI-WORKSPACE.md 3.2, 4.4). */
  readonly chatSessions: import('./chat-sessions').ChatSessions;
  /** One conversation turn in the AI panel: sources, preview when needed, the model, and the checked answer. */
  askChat(request: import('./engine/chat').ChatTurnRequest): Promise<import('./engine/chat').ChatTurnOutcome>;
  /**
   * The connection list of AI settings (docs/AI-WORKSPACE.md 4.7) with each connection's models, for the model
   * picker; empty while AI features are off. Only connections in the "ready" state can be chosen.
   */
  chatConnections(): ConnectionEntry[];
  chatModelLimits(connection: string, model: string): import('./engine/providers/models').ModelLimits;
  resolveChatChoice(saved: import('./engine/providers/models').ModelChoice | null, last: import('./engine/providers/models').ModelChoice | null): import('./engine/providers/models').ModelChoice | null;
  chatServiceLabel(choice: import('./engine/providers/models').ModelChoice | null): string | null;
  /** `fresh`: read the sources again (unsaved edits included) instead of using the cached count. */
  chatSourceTokens(sources: readonly import('./engine/chat').ChatSource[], fresh?: boolean): Promise<number | null>;
  /** Resolves a `[[link]]` in an answer from the note it was sent with. */
  resolveChatLink(link: string, from: string): string | null;
  /** Opens a note at a piece of evidence; false when the quote is no longer in the note. */
  revealChatQuote(path: string, quote: string, section: string | null): Promise<boolean>;
  /** Why a note is not Wiki material; null when it is (docs/AI-WORKSPACE.md 4.5). */
  wikiMaterialCheck?(path: string): import('./chat-organize').NotMaterial | null;
  /** Wiki materials matching a query, for choosing one when an answer rests on none. */
  searchWikiMaterials?(query: string, limit?: number): Array<{ path: string; name: string }>;
  /** Notes that may be added to a conversation, by name or path. */
  searchNotes(query: string, limit?: number): Array<{ path: string; name: string }>;
  /**
   * What a `/` task can work on when nothing fitting is open (docs/AI-WORKSPACE.md 3.5): notes, cards, or projects
   * (by their project note), matching the query; never a note excluded from AI.
   */
  searchTaskTargets?(target: 'note' | 'card' | 'project', query: string, limit?: number): Array<{ path: string; name: string }>;
  wikiPendingCount(): Promise<number>;
  wikiStatus(): { running: boolean; tokens: number };
  runWikiCompile(): Promise<void>;
  stopWikiCompile(): void;
  startFollowUp(proposalId: string, path: string): Promise<void>;
  suggestCapture(text: string, signal?: AbortSignal, sourcePath?: string): Promise<CaptureSuggestion>;
  agentStatus(): AgentStatus;
  agentBusy(): boolean;
  agentRun(): WorkflowRun | null;
  runWorkflow(id: WorkflowId, origin?: WorkspaceLeaf): Promise<void>;
  stopWorkflow(): Promise<void>;
  openAgent(): Promise<void>;
  installAgentSkills(): Promise<void>;
  createNoteWithBody(title: string, body: string, submission?: DraftSubmission): Promise<void>;
  openAiGuide(): Promise<void>;
  capture(text: string, submission?: DraftSubmission): Promise<void>;
  submitCaptureDraft(rescue?: boolean): Promise<void>;
  loadRecoveryDrafts(): (RecoveryDraft & { saving: boolean })[];
  subscribeRecoveryDrafts(listener: () => void): () => void;
  preserveRecoveryDraft(id: string, label: RecoveryLabel, text: string, saving?: boolean, submission?: DraftSubmission | null, noteSubmission?: DraftSubmission): void | Promise<void>;
  preserveInlineTaskDraft(text: string, pending?: Promise<unknown>): void;
  submitRecoveryDraft(id: string): Promise<void>;
  discardRecoveryDraft(id: string): void;
  openCaptureWindow(): Promise<void>;
  openImmersiveCapture(): void;
  openPeriodicNote(period: JournalPeriod, date?: string, immersive?: boolean): Promise<void>;
  readCapture(path: string): Promise<string>;
  processCapture(path: string, request: CaptureRequest): Promise<string | null>;
  saveDraft(text: string, title: string, origin?: WritingSaveOrigin): Promise<void>;
  loadWritingDraft(): WritingDraft;
  updateWritingDraft(patch: Partial<Pick<WritingDraft, 'text' | 'title'>>, expectedRevision: number, viewId?: string): boolean;
  beginWritingDraftComposition(viewId: string, expectedRevision: number): boolean;
  endWritingDraftComposition(viewId: string): void;
  submitWritingDraft(expectedRevision: number, origin?: WritingSaveOrigin, rescue?: boolean, projectPath?: string): Promise<void>;
  setup(): Promise<void>;
  startFocus(minutes: number, origin?: WorkspaceLeaf): Promise<void>;
  pauseFocus(): Promise<void>;
  resumeFocus(): Promise<void>;
  finishFocus(): Promise<void>;
  cancelFocus(): Promise<void>;
  addHabit(name: string): Promise<void>;
  checkHabit(id: string): Promise<void>;
  setHabitGoal(id: string, goal: HabitGoal | null): Promise<void>;
  archiveHabit(id: string): Promise<void>;
  loadComposer(): ComposerState;
  loadCaptureRevision(): number;
  saveComposer(patch: Partial<ComposerState>): void;
  subscribeComposer(listener: () => void): () => void;
  loadScratch(): string;
  saveScratch(value: string): void;
}

/**
 * One connection of AI settings (docs/AI-WORKSPACE.md 4.7): an API service with a saved key, a local tool that is
 * installed, or the default connection. Four states only: ready (可用), sign-in (需要登录), update (需要更新) and
 * unknown (未检测).
 */
export type ConnectionState = 'ready' | 'sign-in' | 'update' | 'unknown';
export interface ConnectionEntry {
  /** A service preset ID or a local agent ID. */
  id: string;
  label: string;
  agent: boolean;
  /** Absent means ready (test stand-ins). */
  state?: ConnectionState;
  /** Instant suggestions, filing and organizing use it. */
  isDefault?: boolean;
  /** Preset models and the models chosen for organizing; '' lets a local tool choose. */
  models: string[];
}
