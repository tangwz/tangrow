import type { GenerateRequest, GenerateResult } from '../engine/providers/types';
import type { ItemView, WorkspaceLeaf } from 'obsidian';
import type { AiPanel, ConversationActions } from '../ai-panel';
import type { DraftComposition } from '../draft-composition';
import type { ContextExclusions } from '../engine/context';
import type { Locale, TaskSummary } from '../types';

export interface Connection {
  id: string;
  model: string;
  recipient: string;
  label: string;
  isDefault: boolean;
}

export interface BotIndex {
  ready: boolean;
  projectFolder?: string;
  projectObject?(path: string): object | null;
  laterTag: string;
  tasks: readonly TaskSummary[];
  original(task: TaskSummary): string | undefined;
  duplicateRevision?(task: Pick<TaskSummary, 'path' | 'line'>): string | undefined;
  projects: readonly {
    name: string;
    path: string;
    notePath: string | null;
    status: string;
    tasks: readonly (TaskSummary & { sourceKind?: 'folder' | 'linked' | 'overview' })[];
    notes: readonly { path: string }[];
  }[];
  notes: readonly { path: string; modified: number; created?: number; referenceLinks?: readonly { id: string; link: string }[]; fields?: Record<string, unknown> | null }[];
  exclusions: ContextExclusions;
}

export type TaskEditRequest = import('../task-edit').TaskLineRef & {
  rowRevision?: string;
  path: string;
  original: string;
  edit: import('../task-edit').TaskEdit;
};

export interface TaskCards {
  planTomorrow?: import('../task-tomorrow').PlanTomorrow;
  /** Reports the saved proposal id before opening review. No write is implied. */
  completeProject?(target: string, consent: string, saved?: (id: string) => void): Promise<void>;
  manualRows(): Array<Omit<TaskEditRequest, 'edit'>>;
  /** Every task line in readable notes, finished ones included, to spot identical lines before submitting. */
  taskLines?(path?: string): Array<{ path: string; line: number; original: string }>;
  /** Compare a previously readable snapshot without exposing excluded content. Undefined while reindexing. */
  taskSnapshot?(path: string): (() => boolean | undefined) | undefined;
  manualBatch(requests: readonly TaskEditRequest[]): Promise<void>;
  submitBatch(requests: readonly TaskEditRequest[], consent: string): Promise<string>;
  discardPending(): Promise<void>;
  revision(): number;
  list(): import('../engine/task-review').TaskCard[];
  check(id: string, before: ReadonlySet<string>, selected: ReadonlySet<string>): boolean;
  conflict(id: string, changeId: string): Promise<import('../engine/task-review').PlanConflict | undefined>;
  conflictReader?(): import('../engine/task-review').ConflictReader;
  retry(id: string): Promise<void>;
  submit(request: import('../task-edit').TaskLineRef & { path: string; relaySchedule?: true; edit: import('../task-edit').TaskEdit },
    saved?: (id: string) => void): Promise<void>;
  review(id: string): Promise<void>;
  apply(id: string, selected: Set<string>): Promise<{
    changeSetId: string;
    summary: { done: string[]; paused: Array<{ id: string; reason: string }> };
  }>;
  dismiss(id: string): Promise<void>;
  undo(id: string): Promise<{ undone: string[]; skipped: string[] }>;
}

/** What the core and the view both ask of the app. The core works without a view. */
export interface AppPort {
  tasks?: TaskCards;
  language(): Locale;
  refresh?(): void;
  revealSource(path: string, quote?: string, line?: number): Promise<void>;
}

export interface ViewHost extends AppPort {
  legacyHistory?(): { pending: number; changes: number; file: string } | undefined;
  ItemView: typeof ItemView;
  composition?(input: HTMLTextAreaElement): DraftComposition;
  observeStatusBar(root: HTMLElement): ResizeObserver | undefined;
  registerIcon(id: string, svg: string): void;
  setIcon(parent: HTMLElement, id: string): void;
  registerView(type: string, make: (leaf: WorkspaceLeaf) => ItemView): void;
  leaves(type: string): WorkspaceLeaf[];
  createLeaf(type: string): Promise<WorkspaceLeaf>;
  reveal(leaf: WorkspaceLeaf): Promise<void>;
  chat(view: ItemView, extras: ConversationActions):
    Pick<AiPanel, 'mount' | 'destroy' | 'refresh' | 'startConversation' | 'showConversations'>;
  subscribe(listener: () => void): () => void;
  status?(): HTMLElement;
  menu?(event: MouseEvent, items: { label: string; run(): void }[]): void;
  openSettings(): Promise<void>;
  back(): Promise<void>;
}

export interface PendingApproval { id: string; created: number; count: number }

export type DecisionResult = {
  retryable?: boolean;
  changeSetId: string;
  summary: { done: string[]; paused: { id: string }[] };
} | null;

export interface PilePort {
  /** Pending approval identities only. Step 9 supplies other deduplicated work. */
  waiting?(): PendingApproval[];
  busy?(): boolean;
  exclusions(): ContextExclusions;
  prepare: typeof import('../engine/background-organize').prepareBackgroundProposal;
  apply(input: import('../engine/pile-approval').PileApproval): Promise<NonNullable<DecisionResult>>;
  checkpoint(id: string): { proposalId: string; result: DecisionResult; undo?: 'undone' | 'kept' } | undefined;
  canUndo(id: string): boolean;
  undo(id: string): Promise<{ undone: string[]; skipped: string[] }>;
  preparing<T>(work: () => Promise<T>): Promise<T>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  settings(): { cardFolder: string; inboxFolder: string; taskOverviewPath: string };
  destinations(): import('../engine/context-rules').ParaDestination[];
  avoidNames(folder: string): readonly string[];
  exists(path: string): boolean;
  resolveLink(link: string, from: string): string | null;
  language(): Locale;
}

export interface AssignmentPort {
  retained?(id: string): boolean;
  destination(tag: string): import('../engine/assignment').Destination;
  overviewSaved?(path: string, expected: string | null): Promise<boolean>;
  overview(path: string): Promise<string | null>;
  apply(action: import('../engine/assignment').AssignmentAction, destination: import('../engine/assignment').Destination, guard: () => boolean): Promise<void>;
}

export interface MemoryReceipt {
  id: string;
  time: string;
  saved?(): boolean;
  laterRule?: boolean;
  edit?: Pick<import('../engine/memory-patch').MemoryEdit, 'section' | 'line' | 'original' | 'replacement'>;
}

export interface Owned { section: string; line: number; raw: string; day: string; id: string }

export interface MemoryPort {
  path(day?: string): string;
  inspect?(path: string): { file: object | null; note: ReturnType<BotHost['note']> } | undefined;
  read(path: string, grant: string): Promise<string | null>;
  log(row: import('../engine/journal').JournalEvent): Promise<void>;
  batchLimit?: number;
  submit(path: string, grant: string, edit: import('../engine/memory-patch').MemoryEdit, snapshot: string | null, check?: () => boolean,
    created?: (file: object) => void): Promise<string>;
  owned?(grant: string): Owned[];
  settle?(): Promise<void>;
  fileVersion?(path: string): string | undefined;
  identify?(path: string, id: string, valid: () => boolean,
    remember: (undo: import('../engine/project-note').ProjectIdUndo) => void): Promise<boolean | 'check'>;
  device?(): string;
  persistSource?(row: import('../engine/journal').JournalEvent, body: string, valid: () => boolean): Promise<boolean>;
  sourceStamp?(path: string): string | undefined;
  source?(row: import('../engine/journal').JournalEvent): Promise<string | undefined>;
  receipts(grant: string): MemoryReceipt[];
  failures?(path: string, grant: string, current: string | null): MemoryReceipt[];
  retry?(id: string, path: string, grant: string, current: string | null, check: () => boolean): Promise<boolean>;
  undo(id: string): Promise<boolean>;
  folder(path: string): Promise<void>;
}

/** Remembers across a kill of the app which permissions and pauses the user has already replaced. */
export interface AccessRecord {
  /** Tighter: the state before this change must never apply again. */
  keep(key: string, before: unknown, now: unknown, tighter: boolean): void;
  /** Resolves once every change so far is on disk. Only a removal may name rows to replace if they are damaged. */
  kept(replace?: readonly string[]): Promise<void>;
}

export interface BotHost extends Partial<AppPort> {
  accessRecord?: AccessRecord;
  /** Held when this session started with a damaged record. Removing Candy releases it. */
  accessHold?: { held: boolean };
  followFile?(path: string): { file: object; revision: string } | undefined;
  ownerTrial?: true;
  splitPreview?(row: import('../engine/assignment').Row): Promise<void>;
  pile?: PilePort;
  handoffPreview?(row: import('../engine/assignment').Row, kind: 'relay' | 'proactive'): Promise<void>;
  assignment?: AssignmentPort;
  memory?: MemoryPort;
  ui?: ViewHost;
  /** Only resolve a recorded overview or assignment row. The main task snapshot omits completed rows. */
  checkedChild?(path: string, line: number): string | undefined;
  taskItems?(): readonly import('../task-lists').TaskItem[];
  automatic?: {
    now(): Date;
    desktop(): boolean;
    quiet(): boolean;
    online?(): boolean | undefined;
    reconnectedAt?(): number | undefined;
    watch(tick: () => void, network?: boolean): () => void;
  };
  chats?: {
    has(id: string): boolean;
    dispatched(id: string, question: string): { needsRetry: boolean } | undefined;
    answered(id: string): void;
  };
  request?(connection: Connection, request: GenerateRequest, dispatch: () => Promise<void>, background?: boolean): Promise<GenerateResult>;
  loadLocal(key: string): unknown;
  saveLocal(key: string, value: unknown): void;
  vaultId(): string;
  databases(): IDBFactory | undefined;
  today(): string;
  briefCounts?(allowed: ReadonlyMap<string, number>): { captures: number; proposals: number; cards: number; materials?: number };
  yesterdayJournal?(day: string): string;
  currentFields?(path: string): Promise<{ fields: Record<string, unknown> | null } | null>;
  indexRevision?(): string;
  index(): BotIndex;
  note(path: string): { revision?: string; exclusions: ContextExclusions; fields?: Record<string, unknown> | null } | null;
  connections(): Connection[];
  read(path: string): Promise<{ fields: Record<string, unknown> | null; body: string; lineOffset?: number } | null>;
}
