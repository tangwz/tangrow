// Context rules for the first E1a tasks (docs/AI-ENGINE.md 8.2 and 8.3). Context selection only:
// prompts, schemas and output mapping live with the task definitions.

import { exclusionReason, folderExclusion, optedOut, selectContext, sectionText, type ContextDeps, type ContextSelection, type NoteRequest, type TargetRequest } from './context';
import { looksLikeInstructions } from './injection';
import type { ChangeKind } from './types';
import { normalizePath } from './validate';

function processed(fields: Record<string, unknown> | null): boolean {
  const value = fields?.tangrow_processed_at;
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

// ---------------------------------------------------------------------------
// distill-cards (8.2)

export interface DistillCardsInput {
  taskVersion: number;
  /** The capture, literature note or plain note to distill. */
  path: string;
  /** Distill only this section (heading text) instead of the whole note. */
  section?: string;
  /** Text the user selected in the note; sent as its own block so the cards stay with it. */
  focus?: string;
  /** Card folder from settings; new cards are created there. */
  cardFolder: string;
  /** Keyword-similar existing cards to include by title and excerpt. Default 8. */
  similarLimit?: number;
  /** Excerpt length per existing card. Default 300 characters. */
  excerptChars?: number;
}

/** Characters of a selected passage sent as its own block. */
export const FOCUS_LIMIT = 6000;

/** Query text for similarity: the part of the source that will be sent, capped to keep scoring cheap. */
function queryText(title: string, body: string, section: string | undefined): string {
  const text = section ? sectionText(body, section) ?? body : body;
  return `${title}\n${text}`.slice(0, 4000);
}

/**
 * Source note in full (or one section), plus existing cards already distilled from it and keyword-similar
 * cards by title and excerpt, so the model can avoid duplicates and suggest connections.
 */
export async function distillCardsContext(input: DistillCardsInput, deps: ContextDeps): Promise<ContextSelection> {
  const path = normalizePath(input.path);
  const excerptChars = input.excerptChars ?? 300;
  const notes: NoteRequest[] = [{
    path, role: 'source', priority: 100, required: true,
    ...(input.section ? { send: 'section' as const, section: input.section } : { send: 'full' as const })
  }];
  const allowed = (candidate: string): boolean => {
    const snapshot = deps.index.get(candidate);
    return !exclusionReason(candidate, snapshot?.fields, deps.exclusions);
  };
  // Read the source now (the selection reuses this same read) unless it is excluded; selectContext reports that.
  let sourceFields: Record<string, unknown> | null = deps.index.get(path)?.fields ?? null;
  if (deps.index.ready && allowed(path)) {
    const loaded = await deps.loader.load(path);
    if (loaded.content !== null) {
      sourceFields = loaded.fields;
      const derived = deps.index.derivedFrom(path, { kind: 'card', filter: (snapshot) => allowed(snapshot.path) });
      derived.forEach((card, rank) => notes.push({ path: card, role: 'derived-card', priority: 60 - rank * 0.01, send: 'excerpt', excerptChars }));
      const similar = deps.index.similarToText(input.focus?.trim() ? `${deps.index.titleOf(path)}\n${input.focus.slice(0, 4000)}` : queryText(deps.index.titleOf(path), loaded.body, input.section), {
        kind: 'card', exclude: [path, ...derived], filter: (snapshot) => allowed(snapshot.path), limit: input.similarLimit ?? 8
      });
      similar.forEach((card, rank) => notes.push({ path: card.path, role: 'similar-card', priority: 50 - rank * 0.01, send: 'excerpt', excerptChars }));
    }
  }
  const allowedChanges: ChangeKind[] = ['create-note', 'add-connection'];
  // Distilling leaves a capture pending; the user may tick "mark processed" in the same review (ZETTELKASTEN 5.2).
  if (sourceFields?.tangrow_kind === 'capture' && !processed(sourceFields)) allowedChanges.push('mark-processed');
  const focus = input.focus?.trim();
  return selectContext({
    taskId: 'distill-cards', taskVersion: input.taskVersion, allowedChanges,
    createFolders: [input.cardFolder], notes,
    blocks: focus ? [{ id: 'selection', label: 'Selected passage', text: Array.from(focus).slice(0, FOCUS_LIMIT).join('') }] : []
  }, deps);
}

// ---------------------------------------------------------------------------
// para-file (8.3)

/** An existing filing destination, as the host's capture filing entries describe it (PARA 4.2). */
export interface ParaDestination {
  kind: 'project' | 'area' | 'resource';
  /** Display name. */
  title: string;
  /** Folder a new note for this destination goes into. */
  folder: string;
  /** Project or area note, when the destination has one; registered as a link target. */
  notePath: string | null;
  /** Optional one-line description supplied by the host. */
  description?: string;
  /**
   * A standalone area note (an area that is a single note, not a folder): a new note filed here sits next to
   * it and must carry `tangrow_area_member` linking it, or it would read as another area (PARA 4.2).
   */
  areaMember?: boolean;
}

export interface ParaFileInput {
  taskVersion: number;
  /** Pending captures and plain inbox notes, in the order the user picked them. */
  items: readonly string[];
  /** Which of `items` are plain notes rather than captures; they are sent with role `inbox-note`. */
  plainNotes?: readonly string[];
  destinations: readonly ParaDestination[];
  /** `taskOverviewPath` from settings: registered for `add-task`, never sent. */
  taskOverviewPath: string;
  /** Titles of notes linked to each project to show. Default 5. */
  memberLimit?: number;
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Destination catalogue: folder name, note title and a `tangrow_project` summary per destination. */
export function destinationCatalogue(destinations: readonly ParaDestination[], deps: Pick<ContextDeps, 'index' | 'exclusions'>, memberLimit = 5): string {
  const lines: string[] = [];
  for (const destination of destinations) {
    const parts = [`[${destination.kind}] ${oneLine(destination.title)}`, `folder: ${normalizePath(destination.folder)}`];
    if (destination.notePath) parts.push(`note: ${normalizePath(destination.notePath)}`);
    if (destination.description) parts.push(`about: ${oneLine(destination.description)}`);
    if (destination.kind === 'project' && destination.notePath) {
      const members = deps.index.projectNotes(normalizePath(destination.notePath), {
        filter: (snapshot) => !exclusionReason(snapshot.path, null, deps.exclusions)
      });
      if (members.length) {
        const shown = members.slice(0, memberLimit).map((member) => deps.index.titleOf(member));
        parts.push(`${members.length} linked notes: ${shown.join('; ')}${members.length > shown.length ? '; …' : ''}`);
      }
    }
    lines.push(`- ${parts.join(' | ')}`);
  }
  return lines.join('\n');
}

/**
 * Inbox items in full (first one required, the rest trimmed by order when the budget is short), the catalogue
 * of existing project, area and resource destinations, and the task overview registered by path and revision only.
 */
export async function paraFileContext(input: ParaFileInput, deps: ContextDeps): Promise<ContextSelection> {
  const items = [...new Set(input.items.map(normalizePath))];
  const plain = new Set((input.plainNotes ?? []).map(normalizePath));
  const notes: NoteRequest[] = items.map((path, order) => ({
    path, role: plain.has(path) ? 'inbox-note' : 'inbox-item', priority: 100 - order * 0.01, send: 'full', ...(order === 0 ? { required: true } : {})
  }));
  // Destinations in excluded folders (archive, companion, ...) are not offered.
  const destinations: ParaDestination[] = [];
  for (const destination of input.destinations) {
    if (folderExclusion(destination.folder, deps.exclusions)) continue;
    if (destination.notePath && folderExclusion(destination.notePath, deps.exclusions)) continue;
    if (destination.notePath && deps.index.ready) {
      // A note opted out with `tangrow_ai: false` (in metadata or current content) is never a link or write
      // target: the destination keeps only its folder.
      const notePath = normalizePath(destination.notePath);
      const opted = optedOut(deps.index.get(notePath)?.fields) || optedOut((await deps.loader.load(notePath)).fields);
      if (opted) { destinations.push({ ...destination, notePath: null }); continue; }
    }
    destinations.push(destination);
  }
  const targets: TargetRequest[] = [
    { path: input.taskOverviewPath, role: 'task-target' },
    ...destinations.flatMap((destination) => destination.notePath ? [{ path: destination.notePath, role: destination.kind }] : [])
  ];
  return selectContext({
    taskId: 'para-file', taskVersion: input.taskVersion,
    allowedChanges: ['create-note', 'add-task', 'set-property', 'mark-processed'],
    createFolders: destinations.map((destination) => destination.folder),
    notes, targets,
    blocks: destinations.length ? [{ id: 'destinations', label: 'Existing PARA destinations', text: destinationCatalogue(destinations, deps, input.memberLimit) }] : []
  }, deps);
}

// ---------------------------------------------------------------------------
// daily-review (8.1)

/** An open task the host found due today or earlier; sent as one line of a data block, never as a note. */
export interface ReviewTask { text: string; due: string; overdue: boolean; path: string }

export interface DailyReviewInput {
  taskVersion: number;
  /** Today's daily Journal path; `exists: false` when the review would create it. */
  journal: { path: string; exists: boolean };
  /** Yesterday's daily Journal, when it exists. */
  yesterday: string | null;
  /** Captures created today (processed or not), newest first. */
  newCaptures: readonly string[];
  /** Other pending captures, newest first. */
  pendingCaptures: readonly string[];
  tasks: readonly ReviewTask[];
  /** Today's card review queue, as persisted by `card-review.ts` (not sampled again). */
  reviewCards: readonly string[];
  /** Cards from the last 7 days without connections. */
  recentCards: readonly string[];
  /** Captures sent as excerpts past this many. Default 12. */
  pendingLimit?: number;
  /**
   * Revisions of the notes the due tasks come from, filled on the first selection and kept when the send preview
   * selects again: `tasks` is not reread, so a task note edited in between must conflict at apply.
   */
  taskRevisions?: Map<string, string | null>;
}

const TASK_BLOCK_LIMIT = 30;

/**
 * Today's and yesterday's Journal in full, today's captures in full, other pending captures, the review queue and
 * recent unconnected cards as excerpts, and due tasks as a data block. Nothing is required: the budget trims by
 * priority, due tasks alone are enough to review, and a day with neither notes nor due tasks is reported as `empty`.
 */
export async function dailyReviewContext(input: DailyReviewInput, deps: ContextDeps): Promise<ContextSelection> {
  const journal = normalizePath(input.journal.path);
  const notes: NoteRequest[] = [];
  if (input.journal.exists) notes.push({ path: journal, role: 'today-journal', priority: 95, send: 'full' });
  if (input.yesterday) notes.push({ path: input.yesterday, role: 'yesterday-journal', priority: 70, send: 'full' });
  input.newCaptures.forEach((path, rank) => notes.push({ path, role: 'new-capture', priority: 90 - rank * 0.01, send: 'full' }));
  const limit = input.pendingLimit ?? 12;
  input.pendingCaptures.slice(0, limit).forEach((path, rank) => notes.push({ path, role: 'pending-capture', priority: 60 - rank * 0.01, send: 'excerpt', excerptChars: 300 }));
  input.reviewCards.forEach((path, rank) => notes.push({ path, role: 'review-card', priority: 55 - rank * 0.01, send: 'excerpt', excerptChars: 300 }));
  input.recentCards.forEach((path, rank) => notes.push({ path, role: 'unconnected-card', priority: 50 - rank * 0.01, send: 'excerpt', excerptChars: 200 }));
  // Task lines carry note text, so the notes they come from follow the same exclusions as notes sent whole,
  // and a note the user unchecked in the send preview sends none of its tasks either.
  const allowed = new Map<string, boolean>();
  for (const path of new Set(input.tasks.map((task) => normalizePath(task.path)))) {
    const excluded = deps.omit?.has(path) || folderExclusion(path, deps.exclusions) !== null
      || optedOut(deps.index.get(path)?.fields) || optedOut((await deps.loader.load(path)).fields);
    allowed.set(path, !excluded);
  }
  const due = input.tasks.filter((task) => allowed.get(normalizePath(task.path)));
  const quoted = due.slice(0, TASK_BLOCK_LIMIT);
  const sources = [...new Set(quoted.map((task) => normalizePath(task.path)))];
  // Task lines are note text: instruction-like lines flag their note like a suspicious note sent whole.
  const suspiciousSources = sources.filter((path) => looksLikeInstructions(quoted.filter((task) => normalizePath(task.path) === path).map((task) => task.text).join('\n')));
  const omittedSources = [...allowed.keys()].filter((path) => deps.omit?.has(path));
  const revisions = input.taskRevisions ?? new Map<string, string | null>();
  for (const path of sources) if (!revisions.has(path)) revisions.set(path, (await deps.loader.load(path)).revision);
  const sourceRevisions = Object.fromEntries(sources.map((path) => [path, revisions.get(path) ?? null]));
  const tasks = due.slice(0, TASK_BLOCK_LIMIT).map((task) =>
    `- [${task.overdue ? 'overdue' : 'due today'} ${task.due}] ${oneLine(task.text)} (in ${normalizePath(task.path)})`);
  const folder = journal.includes('/') ? journal.slice(0, journal.lastIndexOf('/')) : '';
  return selectContext({
    taskId: 'daily-review', taskVersion: input.taskVersion,
    allowedChanges: input.journal.exists ? ['append-section'] : ['create-note', 'append-section'],
    // A Journal at the vault root cannot be created by the engine (create-note needs a folder).
    createFolders: !input.journal.exists && folder ? [folder] : [],
    notes,
    targets: input.journal.exists ? [{ path: journal, role: 'today-journal' }] : [],
    blocksSuffice: true,
    blocks: tasks.length || omittedSources.length ? [{ id: 'tasks', label: 'Open tasks due today or overdue', text: tasks.length ? `${tasks.join('\n')}${due.length > tasks.length ? `\n- … ${due.length - tasks.length} more` : ''}` : '',
      sources, omittedSources, sourceRevisions, ...(suspiciousSources.length ? { suspiciousSources } : {}) }] : []
  }, deps);
}
