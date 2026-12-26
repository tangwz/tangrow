import type { ContextExclusions } from '../engine/context';
import type { TaskSummary } from '../types';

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

export interface BotHost {
  loadLocal(key: string): unknown;
  saveLocal(key: string, value: unknown): void;
  vaultId(): string;
  databases(): IDBFactory | undefined;
  today(): string;
  index(): BotIndex;
  connections(): Connection[];
  read(path: string): Promise<{ fields: Record<string, unknown> | null; body: string } | null>;
}
