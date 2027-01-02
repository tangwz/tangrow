// Core types of the organizing engine (docs/AI-ENGINE.md sections 3–7).
// Pure data: no Obsidian imports, so validation, execution and recovery stay testable.

import type { CardRelation } from '../knowledge-index';

export const CHANGE_KINDS = [
  'create-note', 'append-section', 'add-connection', 'add-task', 'update-managed-block', 'set-property', 'mark-processed'
] as const;
// The collaboration schema intentionally enumerates only the public kinds above.
export type ChangeKind = (typeof CHANGE_KINDS)[number] | 'edit-task' | 'update-bot-memory';
export type MemoryChange = ChangeBase & import('./memory-patch').MemoryEdit & {
  kind: 'update-bot-memory';
  grant: string;
};
export interface EditTaskChange extends ChangeBase {
  kind: 'edit-task';
  /** Exact raw note digest when the original task occurs more than once. */
  rowRevision?: string;
  /** Only brief suggestions expire on day or consent changes. */
  briefConsent?: string;
  /** A relay shortcut promises a scheduled list, so Later must not take precedence. */
  relaySchedule?: true;
  line: number;
  original: string;
  edit: import('../task-edit').TaskEdit;
  replacement: string;
}

export type Confidence = 'high' | 'medium' | 'low';
export type PropertyKey = `tangrow_${string}`;

interface ChangeBase {
  /** Stable id of this change inside its proposal; also the body marker id. */
  id: string;
  /** Vault path the change writes to. */
  target: string;
  reason: string;
  /** Context source paths this change is based on. */
  sources: readonly string[];
  confidence: Confidence;
  /** Id of the `create-note` change that creates this change's target, when the target is new. */
  dependsOn?: string;
  /**
   * Ids of every `create-note` change that must succeed first: the target's creator, explicit prerequisites
   * and creations this change links to. Filled in by validation.
   */
  requires?: string[];
}

export interface CreateNoteChange extends ChangeBase {
  kind: 'create-note';
  /** Object id written as `tangrow_id`. */
  objectId: string;
  fields: Record<string, unknown>;
  body: string;
}
export interface AppendSectionChange extends ChangeBase { kind: 'append-section'; heading: string; text: string }
export interface AddConnectionChange extends ChangeBase { kind: 'add-connection'; heading: string; link: string; relation: CardRelation; note: string }
export interface AddTaskChange extends ChangeBase { kind: 'add-task'; text: string }
export interface UpdateManagedBlockChange extends ChangeBase { kind: 'update-managed-block'; content: string }
export interface SetPropertyChange extends ChangeBase {
  kind: 'set-property';
  projectConsent?: string;
  key: PropertyKey;
  value: unknown;
  /** Merge into a list instead of replacing; existing items and order are kept. */
  merge?: boolean;
}
export interface MarkProcessedChange extends ChangeBase { kind: 'mark-processed'; at: string }

export type Change =
  | MemoryChange | EditTaskChange | CreateNoteChange | AppendSectionChange | AddConnectionChange | AddTaskChange
  | UpdateManagedBlockChange | SetPropertyChange | MarkProcessedChange;

export interface ContextSource {
  path: string;
  /** Revision of the content that was read (and sent) when the context was selected. */
  revision: string | null;
  /** Local heuristics found instruction-like text (section 9.4). */
  suspicious?: boolean;
  /** Why the context rule picked this note, e.g. `source`, `similar-card`, `project`, `task-target`. */
  role?: string;
  /** How much of a sent source went to the model; absent for registered targets. */
  sent?: 'full' | 'section' | 'excerpt';
}

/** A note sent by title only because an exclusion rule applies (section 9.2). */
export interface ContextTitle {
  path: string;
  title: string;
  reason: ContextExclusionReason;
  role?: string;
}
export type ContextExclusionReason = 'support-folder' | 'archive-folder' | 'report-excluded' | 'ai-excluded' | 'opt-out';

export interface ContextPlan {
  taskId: string;
  taskVersion: number;
  /** Notes whose content was sent to the model. */
  sources: readonly ContextSource[];
  /** Registered write targets that were not sent (task overview, wiki pages). */
  targets: readonly ContextSource[];
  /** Folders a `create-note` may write into. */
  createFolders: readonly string[];
  allowedChanges: readonly ChangeKind[];
  /** Excluded notes the model saw by title only; they are not valid link or write targets. */
  titleOnly?: readonly ContextTitle[];
  /** Paths the rule picked but the token budget left out (listed in the send preview). */
  trimmed?: readonly string[];
  /** Estimated input tokens of the note data. */
  estimatedTokens?: number;
}

export interface Proposal {
  id: string;
  taskId: string;
  taskVersion: number;
  /** Origin assigned by the submission entry point. Absent on legacy and manual runs. */
  source?: 'external' | 'bot';
  createdAt: string;
  changes: Change[];
  /** Revisions of every source and target, fixed at context selection. */
  revisions: Record<string, string | null>;
  dropped: DroppedChange[];
}

export interface DroppedChange { id: string; kind: string; reason: DropReason }
export type DropReason =
  | 'malformed' | 'kind-not-allowed' | 'property-not-allowed' | 'target-outside-context' | 'create-outside-folder'
  | 'create-exists' | 'duplicate-target' | 'source-outside-context' | 'link-outside-context' | 'duplicate-id'
  /** An external task filed from more than one capture: a task line can name only one capture as its source. */
  | 'multiple-captures';

export type ItemStatus = 'pending' | 'writing' | 'done' | 'paused';
export type UndoStatus = 'pending' | 'writing' | 'done' | 'skipped';
export type PauseReason = 'conflict' | 'source-changed' | 'dependency' | 'missing' | 'chain-broken' | 'unsupported' | 'managed-block-changed' | 'error';

export interface ItemState {
  status: ItemStatus;
  pause?: PauseReason;
  /** Opening this target failed before the write could start. */
  openDenied?: true;
  /** Revision of the target right before this item was written. */
  before?: string | null;
  /** Predicted revision after a predictable write. */
  predicted?: string;
  /** Revision registered after the write completed. */
  after?: string;
  /** Previous property value for undo; `undefined` key absence is recorded as `absent`. */
  previous?: { absent: true } | { value: unknown };
  /** The target had no properties block before this item; undo removes the block again if it ends up empty. */
  bare?: true;
  /** Entries a list merge added (absent before), removed one by one on undo so later additions stay. */
  added?: unknown[];
  /** Order in which items finished writing; undo runs in reverse of it. */
  seq?: number;
  /** Fixed Markdown fragment for body changes, rendered when the change set was confirmed. */
  fragment?: string;
  /** Exact text inserted into the body for undo. */
  inserted?: string;
  /** Exact prior wiki block, including its markers, to restore on undo. */
  previousBlock?: string;
  /** Applied wiki content digest, retained in place of the new text after a completed write. */
  managedRevision?: string;
  undo?: UndoStatus;
  /** Actual memory revisions bracketing undo, including any intervening user edits. */
  undoMemory?: { from: string; to: string };
}

export type ChangeSetState = 'applying' | 'applied' | 'undoing' | 'undone';

export interface ChangeSetRecord {
  version: 1;
  /** A live click cannot be replayed. The raw file digest also covers intervening edits at undo time. */
  followUp?: { expected: string; issue?: 'changed' | 'duplicate' | 'unverified' | 'unchanged' | 'unavailable' };
  id: string;
  taskId: string;
  taskVersion: number;
  appliedAt: string;
  state: ChangeSetState;
  /** Fixed, user-confirmed changes in execution order. */
  changes: Change[];
  items: Record<string, ItemState>;
  /** Expected current revision per file; `null` means the file must not exist yet. */
  chain: Record<string, string | null>;
  /** Files whose revision chain was broken during recovery. */
  broken: string[];
  /** Revisions of every source the changes are based on, fixed at context selection. */
  sources: Record<string, string | null>;
  /**
   * Where notes this change set wrote or read were when it ran, keyed by where they are now: only notes renamed
   * since. Undo uses it to tell links Obsidian rewrote after those renames from edits (docs/AI-ENGINE.md 7, step 5).
   */
  renamedFrom?: Record<string, string>;
  /**
   * The vault's new link format at each of those renames, which decides how Obsidian wrote the links it updated.
   * Missing: unknown, any format.
   */
  renameLinkFormats?: LinkFormat[];
  /**
   * The renamed notes renamed more than once (renamed back included), by where they are now. Whether Obsidian carried
   * a link's alias or text along with a rename depends on how the link read just before it, which the record does not
   * keep for the renames in between: only links to these notes with neither are read back.
   */
  renamedAgain?: string[];
  /**
   * Where the links undo reads back led (keyed by the note holding the link and the link, joined by a line break)
   * before undo trashed anything: kept while undo runs, so that undo resumed after an interruption decides as it
   * would have, though a note it has already trashed no longer leads anywhere.
   */
  undoLinks?: Record<string, string | null>;
}

/** Obsidian's "new link format" setting: how it writes a link, including the ones it updates after a rename. */
export type LinkFormat = 'shortest' | 'relative' | 'absolute';

/** Host operations the executor needs. The Obsidian adapter implements them over the vault and editors. */
export interface EngineHost {
  allowProjectCompletion?(path: string, consent: string, fields?: Record<string, unknown> | null): boolean;
  allowRelaySchedule?(original: string): boolean;
  allowBriefPlan?(consent: string, edit: EditTaskChange['edit']): boolean;
  journal?(): import('./journal').JournalDelivery | undefined;
  memoryUndoGrant?(): string | undefined;
  factUndo?(path: string, id: string, revision: string, changed?: { content: string; edit: MemoryChange }): Promise<{
    section?: string;
    valid(): boolean; committed(next: string, version: string): Promise<void>;
  } | undefined>;
  writeFact?(path: string, expected: string | null, next: string, valid: () => boolean,
    permitted: () => boolean): Promise<string | undefined>;
  factWritten?(id: string, version: string): void;
  allowFact?(edit: MemoryChange): boolean;
  allowProjectRename?(edit: MemoryChange): boolean;
  projectRenameWritten?(edit: MemoryChange, version: string): void;
  memoryReview?(changeId: string): { check(): boolean; created?(file: object): void } | undefined;
  allowMemory?(path: string, content: string | null, grant: string, journal: boolean): boolean;
  saveTaskEdit?(stage: () => void, rollback: () => void): Promise<void>;
  taskReady?(change: EditTaskChange): 'busy' | 'blocked' | 'ready';
  taskFile?(path: string): { stat: { ctime: number } } | null;
  taskNow?(): number;
  laterTag?(): string;
  allowTaskEdit?(path: string, content: string): boolean;
  /** Current content: open editor buffer when it has unsaved edits, otherwise disk. `null` when missing. */
  read(path: string): Promise<string | null>;
  /** Flush the expected buffer and check every view and disk. Recovery only verifies. */
  saveTask?(path: string, expected: string, valid: () => boolean, options?: { verifyOnly?: boolean; settle?: () => Promise<void> }): Promise<boolean>;
  /** Same current content, including whether an edit will use the editor and need a read-back revision. */
  readForWrite?(path: string): Promise<{ content: string | null; fromEditor: boolean }>;
  create(path: string, content: string, guard?: (() => boolean) & { created?(file: object): void }): Promise<void>;
  /** Replace the whole body text when the current content still equals `expected`; returns false otherwise. */
  replace(path: string, expected: string, next: string, taskGuard?: (() => boolean) & { diskOnly?: boolean; abort?(): never }): Promise<boolean>;
  /**
   * Update properties through the host's properties API in one atomic step. When `unchanged` is given, the update
   * runs only if it holds for the note's content at that moment (unsaved editor text included); returns false,
   * writing nothing, when it does not.
   */
  processFrontMatter(path: string, update: (fields: Record<string, unknown>) => void, unchanged?: (content: string) => boolean): Promise<boolean>;
  /**
   * Move to the vault trash (`.trash`), never a permanent delete, only if the file's content still equals
   * `expected` at that moment. Returns false (and leaves the file) when it changed.
   */
  trash(path: string, expected: string, valid?: () => boolean): Promise<boolean>;
  split(content: string): { fields: Record<string, unknown> | null; body: string };
  serialize(fields: Record<string, unknown>, body: string): string;
  saveRecord(record: ChangeSetRecord): Promise<void>;
  /**
   * The note a link from `from` leads to now, or null. Undo uses it, when the host offers it, to make sure a link
   * it reads back after a rename still leads to the renamed note.
   */
  resolveLink?(linkpath: string, from: string): string | null;
  /** The vault's new link format now, or undefined when unknown. Recorded with each rename for undo. */
  linkFormat?(): LinkFormat | undefined;
  /**
   * The links Obsidian indexed in the note, which are the ones it updates after a rename, or null when it has not
   * indexed the note. Undo reads back only these.
   */
  indexedLinks?(path: string): IndexedLinks | null;
}

/** Links Obsidian indexed in a note, each with its text as indexed. */
export interface IndexedLinks {
  /** Links and embeds in the text, by offset in the whole file. */
  body: Array<{ start: number; end: number; original: string }>;
  /** Properties whose value is one link, by key path joined with dots (`related.0`). */
  properties: Array<{ key: string; original: string }>;
}
