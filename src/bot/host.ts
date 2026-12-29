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
  /** Returns a stored proposal id. No approval or write is implied. */
  completeProject?(target: string, consent: string): Promise<void>;
  manualRows(): Array<Omit<TaskEditRequest, 'edit'>>;
  /** Every task line in readable notes, finished ones included, to spot identical lines before submitting. */
  taskLines?(): Array<{ path: string; line: number; original: string }>;
  manualBatch(requests: readonly TaskEditRequest[]): Promise<void>;
  submitBatch(requests: readonly TaskEditRequest[], consent: string): Promise<string>;
  discardPending(): Promise<void>;
  revision(): number;
  list(): import('../engine/task-review').TaskCard[];
  check(id: string, before: ReadonlySet<string>, selected: ReadonlySet<string>): boolean;
  conflict(id: string, changeId: string): Promise<import('../engine/task-review').PlanConflict | undefined>;
  conflictReader?(): import('../engine/task-review').ConflictReader;
  retry(id: string): Promise<void>;
  submit(request: import('../task-edit').TaskLineRef & { path: string; relaySchedule?: true; edit: import('../task-edit').TaskEdit }): Promise<void>;
  review(id: string): Promise<void>;
  apply(id: string, selected: Set<string>): Promise<unknown>;
  dismiss(id: string): Promise<void>;
  undo(id: string): Promise<unknown>;
}

export interface ViewHost {
  legacyHistory?(): { pending: number; changes: number; file: string } | undefined;
  tasks?: TaskCards;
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
  language(): Locale;
  subscribe(listener: () => void): () => void;
  status?(): HTMLElement;
  menu?(event: MouseEvent, items: { label: string; run(): void }[]): void;
  refresh?(): void;
  openSettings(): Promise<void>;
  back(): Promise<void>;
  revealSource(path: string, quote?: string, line?: number): Promise<void>;
}

export interface PilePort {
  /** Pending approval identities only. Step 9 supplies other deduplicated work. */
  waiting?(): import('./pile-queue').Waiting[];
  busy?(): boolean;
  exclusions(): ContextExclusions;
  prepare: typeof import('../engine/background-organize').prepareBackgroundProposal;
  apply(input: import('../engine/pile-approval').PileApproval): Promise<NonNullable<import('./pile').DecisionResult>>;
  checkpoint(id: string): { proposalId: string; result: import('./pile').DecisionResult; undo?: 'undone' | 'kept' } | undefined;
  canUndo(id: string): boolean;
  undo: import('./pile').PileHost['undo'];
  preparing<T>(work: () => Promise<T>): Promise<T>;
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  settings(): { cardFolder: string; inboxFolder: string; taskOverviewPath: string };
  destinations(): import('../engine/context-rules').ParaDestination[];
  avoidNames(folder: string): readonly string[];
  exists(path: string): boolean;
  resolveLink(link: string, from: string): string | null;
  language(): Locale;
}

export interface BotHost {
  followFile?(path: string): { file: object; revision: string } | undefined;
  ownerTrial?: true;
  splitPreview?(row: import('../engine/assignment').Row): Promise<void>;
  pile?: PilePort;
  handoffPreview?(row: import('../engine/assignment').Row, kind: 'relay' | 'proactive'): Promise<void>;
  assignment?: import('./delegate').AssignmentPort;
  memory?: import('./memory').MemoryPort;
  ui?: ViewHost;
  /** Only resolve a recorded overview or assignment row. The main task snapshot omits completed rows. */
  checkedChild?(path: string, line: number): string | undefined;
  taskItems?(): readonly import('../task-lists').TaskItem[];
  automatic?: {
    now(): Date;
    desktop(): boolean;
    quiet(): boolean;
    watch(tick: () => void): () => void;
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
