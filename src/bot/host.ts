import type { GenerateRequest, GenerateResult } from '../engine/providers/types';
import type { ItemView, WorkspaceLeaf } from 'obsidian';
import type { AiPanel, ConversationActions } from '../ai-panel';
import type { DraftComposition } from '../draft-composition';
import type { ContextExclusions } from '../engine/context';
import type { Locale, TaskSummary } from '../types';
import type { ChangeSetRecord, EditTaskChange, MemoryRequest, Proposal, TaskRequest } from '../engine/types';
import type { TaskAction } from '../task-edit';
import type { BriefClock } from './scheduler';
import type { PlatformClock } from './clock';

export type TaskTarget = Pick<TaskRequest, 'target' | 'line' | 'before'>;
export type TaskStart = { task: TaskTarget; kind: TaskAction['kind'] };
export interface TaskOperations {
  track(): () => void;
  today(): string;
  laterTag(): string;
  target(path: string, line: number): TaskTarget | undefined;
  planTargets?(rows: TaskTarget[], day: string): Promise<(TaskTarget | undefined)[]>;
  targets(): TaskTarget[];
  preview(request: TaskRequest): EditTaskChange | null;
  submit(requests: TaskRequest[]): Promise<Proposal>;
  apply(proposal: Proposal, ids: string[]): Promise<void>;
  dismiss(id: string): Promise<void>;
  review(id: string): Promise<void>;
  undo(id: string): Promise<void>;
  pending(): { proposal: Proposal; ids: string[]; editing?: boolean }[];
  receipts(): { record: ChangeSetRecord; undoable: boolean; retryable: boolean }[];
  retry(id: string): Promise<void>;
  revision(): number;
}

export interface Connection {
  id: string;
  model: string;
  recipient: string;
  label: string;
  isDefault: boolean;
}

export interface BotIndex {
  ready: boolean;
  laterTag: string;
  tasks: readonly TaskSummary[];
  original(task: TaskSummary): string | undefined;
  projects: readonly {
    name: string;
    path: string;
    notePath: string | null;
    status: string;
    tasks: readonly (TaskSummary & { sourceKind?: 'folder' | 'linked' | 'overview' })[];
    notes: readonly { path: string }[];
  }[];
  notes: readonly {
    path: string;
    modified: number;
    fields?: Record<string, unknown> | null;
    referenceLinks?: readonly { id: string; link: string }[];
  }[];
  exclusions: ContextExclusions;
}

export interface ViewHost {
  statusBar?(): HTMLElement;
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
  openSettings(): Promise<void>;
  back(): Promise<void>;
  revealSource(path: string, quote?: string, line?: number): Promise<void>;
}

export interface BotHost {
  memory?: {
    submit(request: MemoryRequest): Promise<string | null>;
    receipts(): ReturnType<TaskOperations['receipts']>;
    undo(id: string): Promise<boolean>;
    retry(id: string): Promise<boolean>;
    folder(path: string): Promise<void>;
  };
  platform?: PlatformClock;
  changed?(): void;
  clock?: BriefClock;
  journal?(day: string): string;
  counts?(allowed: ReadonlyMap<string, number>): Promise<{ captures: number; proposals: number; materials: number; cards: number }>;
  tasks?: TaskOperations;
  ui?: ViewHost;
  chats?: {
    has(id: string): boolean;
    dispatched(id: string, question: string): { needsRetry: boolean } | undefined;
    answered(id: string): void;
  };
  request?(connection: Connection, request: GenerateRequest, dispatch: () => Promise<void>,
    options?: { background: boolean; current(): boolean; dispatched(): void }): Promise<GenerateResult>;
  loadLocal(key: string): unknown;
  saveLocal(key: string, value: unknown): void;
  vaultId(): string;
  databases(): IDBFactory | undefined;
  today(): string;
  index(): BotIndex;
  note(path: string): { revision?: string; exclusions: ContextExclusions; fields?: Record<string, unknown> | null } | null;
  connections(): Connection[];
  currentFields?(path: string): Promise<{ fields: Record<string, unknown> | null } | null>;
  read(path: string): Promise<{ fields: Record<string, unknown> | null; body: string; lineOffset?: number } | null>;
}
