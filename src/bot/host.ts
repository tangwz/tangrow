import type { ItemView, WorkspaceLeaf } from 'obsidian';
import type { AiPanel } from '../ai-panel';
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
  laterTag: string;
  tasks: readonly TaskSummary[];
  original(task: TaskSummary): string | undefined;
  projects: readonly {
    name: string;
    path: string;
    notePath: string | null;
    status: string;
    tasks: readonly TaskSummary[];
    notes: readonly { path: string }[];
  }[];
  notes: readonly { path: string; modified: number; fields?: Record<string, unknown> | null }[];
  exclusions: ContextExclusions;
}

export interface ViewHost {
  ItemView: typeof ItemView;
  observeStatusBar(root: HTMLElement): ResizeObserver | undefined;
  registerIcon(id: string, svg: string): void;
  setIcon(parent: HTMLElement, id: string): void;
  registerView(type: string, make: (leaf: WorkspaceLeaf) => ItemView): void;
  leaves(type: string): WorkspaceLeaf[];
  createLeaf(type: string): Promise<WorkspaceLeaf>;
  reveal(leaf: WorkspaceLeaf): Promise<void>;
  chat(view: ItemView, extras: { sessions(parent: HTMLElement): void; warning(): string }):
    Pick<AiPanel, 'mount' | 'destroy' | 'refresh' | 'startConversation' | 'showConversations'>;
  language(): Locale;
  subscribe(listener: () => void): () => void;
  openSettings(): Promise<void>;
  back(): Promise<void>;
}

export interface BotHost {
  ui?: ViewHost;
  loadLocal(key: string): unknown;
  saveLocal(key: string, value: unknown): void;
  vaultId(): string;
  databases(): IDBFactory | undefined;
  today(): string;
  index(): BotIndex;
  note(path: string): { revision?: string; exclusions: ContextExclusions; fields?: Record<string, unknown> | null } | null;
  connections(): Connection[];
  read(path: string): Promise<{ fields: Record<string, unknown> | null; body: string } | null>;
}
