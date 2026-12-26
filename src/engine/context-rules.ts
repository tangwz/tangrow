// Context rules for the organizing tasks (docs/AI-ENGINE.md section 8). Context selection only:
// prompts, schemas and output mapping live with the task definitions.

import { ContextError, exclusionReason, folderExclusion, optedOut, selectContext, sectionText, type ContextDeps, type ContextSelection, type DataBlock, type LoadedNote, type NoteRequest, type TargetRequest } from './context';
import { passageRange } from './chat';
import { looksLikeInstructions } from './injection';
import { TASK_TOKENS } from '../task-display';
import type { ChangeKind } from './types';
import { normalizePath, resolveRelative } from './validate';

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
  /** A conversation answer as a hint of what to distill (docs/AI-WORKSPACE.md 4.5): its own data block, never the source. */
  hint?: DataBlock[];
  /** Notes the hint may repeat: one the user leaves out of the send preview takes the hint with it. */
  hintSources?: readonly string[];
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
  let located: string | null = null;
  if (deps.index.ready && allowed(path)) {
    const loaded = await deps.loader.load(path);
    if (loaded.content !== null) {
      // A passage chosen earlier (a selection, or the one a conversation turn sent) must still be in the note, or the
      // cards would cite text the note no longer has. Checked again by the select after the send preview.
      // Located as a conversation locates it (whitespace and line endings may differ), then sent as the note has it.
      const passage = input.focus?.trim();
      if (passage) {
        const range = passageRange(loaded.body, passage, input.section ?? null);
        if (!range) throw new ContextError('section-missing', { path });
        located = loaded.body.slice(range.start, range.end);
      }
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
  const focus = located?.trim() || input.focus?.trim();
  return selectContext({
    taskId: 'distill-cards', taskVersion: input.taskVersion, allowedChanges,
    createFolders: [input.cardFolder], notes,
    blocks: [...(focus ? [{ id: 'selection', label: 'Selected passage', text: Array.from(focus).slice(0, FOCUS_LIMIT).join('') }] : []), ...(input.hint && !(input.hintSources ?? []).some((note) => deps.omit?.has(note)) ? input.hint : [])]
  }, deps);
}

// ---------------------------------------------------------------------------
// para-file (8.3)

/** An existing filing destination, as the host's capture filing entries describe it (PARA 4.2). */
export interface ParaDestination {
  kind: 'project' | 'area' | 'resource';
  /** Display name. */
  title: string;
  /**
   * Folder a new note for this destination goes into. Never the project root: for a project note there, the host
   * gives the inbox, since a new note beside it would be another project (PARA 4.3).
   */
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
  /**
   * `taskOverviewPath` from settings: registered for `add-task`; null when outside the authorized scope. When the note does not exist yet,
   * its folder is offered for `create-note` instead, so filing can create it first.
   */
  taskOverviewPath: string | null;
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
  // A task overview that does not exist yet (a fresh vault) is not a write target: its folder is offered for
  // creation instead, so the proposal can create the note before adding tasks to it, with the user's review.
  const overview = normalizePath(input.taskOverviewPath ?? '');
  const overviewFolder = overview.includes('/') ? overview.slice(0, overview.lastIndexOf('/')) : '';
  const overviewMissing = overview.endsWith('.md') && !folderExclusion(overview, deps.exclusions)
    && (await deps.loader.load(overview)).content === null;
  const targets: TargetRequest[] = [
    ...(overviewMissing || input.taskOverviewPath === null ? [] : [{ path: overview, role: 'task-target' }]),
    ...destinations.flatMap((destination) => destination.notePath ? [{ path: destination.notePath, role: destination.kind }] : [])
  ];
  return selectContext({
    taskId: 'para-file', taskVersion: input.taskVersion,
    allowedChanges: ['create-note', 'add-task', 'set-property', 'mark-processed'],
    createFolders: [...destinations.map((destination) => destination.folder), ...(overviewMissing && overviewFolder ? [overviewFolder] : [])],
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

// ---------------------------------------------------------------------------
// Task lines (8.7–8.10): a note sent as some of its task lines only

/**
 * Role of a note sent as task lines only. Each such note is its own row in the send preview, so unchecking it (or an
 * exclusion rule) keeps every one of its task lines out of the request.
 */
export const TASK_LINES_ROLE = 'task-lines';
/** Task lines sent from one note. */
export const TASK_LINES_PER_NOTE = 30;

export interface TaskLine {
  /** 1-based line number in the note body. */
  line: number;
  /** The checkbox character: ' ' or '/' open, 'x' done, anything else (e.g. '-' cancelled) neither. */
  status: string;
  /** Task text without the list marker and checkbox, comments removed. */
  text: string;
}

const TASK_ITEM = /^[ \t]*(?:>[ \t]*)*(?:[-*+]|\d{1,9}[.)])[ \t]+\[(.)\][ \t]+(.*)$/u;

/**
 * The part of `line` outside HTML (`<!-- -->`) and Obsidian (`%% %%`) comments, given the comment open at its start.
 * Returns the visible text and the comment still open at its end.
 */
function visiblePart(line: string, open: '<!--' | '%%' | null): { text: string; open: '<!--' | '%%' | null } {
  let text = '';
  let rest = line;
  for (;;) {
    if (open) {
      const close = open === '<!--' ? '-->' : '%%';
      const end = rest.indexOf(close);
      if (end < 0) return { text, open };
      rest = rest.slice(end + close.length);
      text += ' ';
      open = null;
      continue;
    }
    // Outside a comment, code spans are literal text: `<!--` or `%%` inside backticks opens nothing.
    const masked = rest.replace(/(`+)(?:(?!\1)[^`]|`(?!`))*?\1/gu, (span) => ' '.repeat(span.length));
    const html = masked.indexOf('<!--');
    const obsidian = masked.indexOf('%%');
    if (html < 0 && obsidian < 0) return { text: text + rest, open: null };
    const start = html >= 0 && (obsidian < 0 || html < obsidian) ? html : obsidian;
    open = start === html ? '<!--' : '%%';
    text += rest.slice(0, start);
    rest = rest.slice(start + open.length);
  }
}

/** Task list items outside code fences and comments (HTML or Obsidian `%%`, on one line or several), in document order. */
export function taskLines(body: string): TaskLine[] {
  const result: TaskLine[] = [];
  let fence: string | null = null;
  let comment: '<!--' | '%%' | null = null;
  // Indented code (4+ columns after a blank line, outside a list) holds examples, not tasks; nested list items,
  // indented under an open list, stay tasks.
  let blankBefore = true;
  let indentedCode = false;
  let listOpen = false;
  body.split(/\r?\n/u).forEach((raw, index) => {
    if (comment === null && fence === null) {
      if (!raw.trim()) { blankBefore = true; return; }
      const indent = (/^[ \t]*/u.exec(raw)![0]).replace(/\t/gu, '    ').length;
      const wasBlank = blankBefore;
      blankBefore = false;
      if (indent >= 4 && (indentedCode || (wasBlank && !listOpen))) { indentedCode = true; return; }
      indentedCode = false;
      if (/^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/u.test(raw)) listOpen = true;
      else if (indent === 0) listOpen = false;
    }
    if (comment === null) {
      // Fences inside blockquotes and list items count too: their container prefix is skipped first.
      const marker = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/u.exec(raw);
      if (fence !== null) {
        if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = null;
        return;
      }
      if (marker) { fence = marker[1]!; return; }
    }
    const startsInComment = comment !== null;
    const visible = visiblePart(raw, comment);
    comment = visible.open;
    // A line that begins inside a comment is not a list item even if visible text follows the comment's end.
    if (startsInComment) return;
    const match = TASK_ITEM.exec(visible.text);
    if (!match) return;
    const text = match[2]!.replace(/\s+/gu, ' ').trim();
    if (text) result.push({ line: index + 1, status: match[1]!, text });
  });
  return result;
}

export function openTask(line: Pick<TaskLine, 'status'>): boolean { return line.status === ' ' || line.status === '/'; }
export function doneTask(line: Pick<TaskLine, 'status'>): boolean { return line.status === 'x' || line.status === 'X'; }

/**
 * The `📅` due date or `✅` done date written in a task line (Tasks plugin format), as `YYYY-MM-DD`. It uses the
 * task index's tokenizer, so a date inside inline code or a link is literal text, and the last marker wins, as in
 * `parseTaskDisplay()`: selection and the task index agree on a task's dates.
 */
export function taskDate(text: string, marker: 'due' | 'done'): string | null {
  const emoji = marker === 'due' ? '📅' : '✅';
  let date: string | null = null;
  for (const { groups } of text.matchAll(TASK_TOKENS)) if (groups?.dateMarker === emoji && groups.date) date = groups.date;
  return date;
}

function checkbox(line: TaskLine): string { return `- [${line.status}] ${line.text}`; }

/**
 * A note sent as the task lines `format` keeps, capped; extraction runs on the content read for this selection. A
 * note with no matching lines is left out. It is one row in the send preview, so unchecking it sends none of its lines.
 */
function taskLinesRequest(path: string, priority: number, format: (note: LoadedNote) => string): NoteRequest {
  return { path: normalizePath(path), role: TASK_LINES_ROLE, priority, send: 'section', extractSection: format, skipEmpty: true };
}

function capLines(lines: readonly string[], limit = TASK_LINES_PER_NOTE): string {
  const shown = lines.slice(0, limit);
  return `${shown.join('\n')}${lines.length > shown.length ? `\n- … ${lines.length - shown.length} more` : ''}`;
}

// ---------------------------------------------------------------------------
// weekly-review, monthly-review (8.7)

export type ReviewPeriod = 'weekly' | 'monthly';

export interface PeriodicReviewInput {
  taskVersion: number;
  period: ReviewPeriod;
  /** First and last day of the period and today, `YYYY-MM-DD`. */
  start: string;
  end: string;
  today: string;
  /** Display title of the period, e.g. `2026-W50` or `2026-12`. */
  title: string;
  /** This period's periodic note; `exists: false` when the review would create it. */
  note: { path: string; exists: boolean };
  /** The previous period's note, when it exists. */
  previous: string | null;
  /** Daily Journals of the period that exist, newest first. */
  journals: readonly string[];
  /** Captures and cards created in the period, newest first. */
  captures: readonly string[];
  cards: readonly string[];
  /** Notes with open tasks or tasks marked done, task overview first. */
  taskNotes: readonly string[];
}

/** Task-note candidates read per place in the note limit, so notes with nothing for the period can be passed over. */
export const TASK_NOTE_CANDIDATE_FACTOR = 4;

export const PERIODIC_LIMITS = {
  weekly: { journalChars: null, captures: 20, cards: 12, taskNotes: 30 },
  monthly: { journalChars: 600, captures: 20, cards: 12, taskNotes: 30 }
} as const;

/**
 * The period's note in full, the period's daily Journals (full for a week, excerpts for a month), the previous
 * period's note, new captures and cards as excerpts, and task lines that are due by the period's end or were done in
 * it. Nothing is required; a period with no notes at all is `empty`.
 */
export async function periodicReviewContext(input: PeriodicReviewInput, deps: ContextDeps): Promise<ContextSelection> {
  const limits = PERIODIC_LIMITS[input.period];
  const note = normalizePath(input.note.path);
  const notes: NoteRequest[] = [];
  if (input.note.exists) notes.push({ path: note, role: 'period-note', priority: 95, send: 'full' });
  input.journals.forEach((path, rank) => notes.push(limits.journalChars
    ? { path, role: 'daily-journal', priority: 90 - rank * 0.01, send: 'excerpt', excerptChars: limits.journalChars }
    : { path, role: 'daily-journal', priority: 90 - rank * 0.01, send: 'full' }));
  if (input.previous) notes.push({ path: input.previous, role: 'previous-period-note', priority: 50, send: 'excerpt', excerptChars: 800 });
  input.captures.slice(0, limits.captures).forEach((path, rank) => notes.push({ path, role: 'new-capture', priority: 60 - rank * 0.01, send: 'excerpt', excerptChars: 300 }));
  input.cards.slice(0, limits.cards).forEach((path, rank) => notes.push({ path, role: 'new-card', priority: 55 - rank * 0.01, send: 'excerpt', excerptChars: 300 }));
  // A note already sent in another role keeps that role: merging would replace its excerpt with task lines only.
  const requested = new Set(notes.map((request) => normalizePath(request.path)));
  // The review looks back from today (8.7): tasks due later in the period are not yet part of it.
  const until = input.today < input.end ? input.today : input.end;
  // The note limit counts only notes that have task lines for the period: candidates are read in rank order (a
  // bounded number) and one with nothing to send does not use up a place.
  let kept = 0;
  input.taskNotes.filter((path) => !requested.has(normalizePath(path))).slice(0, limits.taskNotes * TASK_NOTE_CANDIDATE_FACTOR)
    .forEach((path, rank) => notes.push(taskLinesRequest(path, 70 - rank * 0.01, (loaded) => {
      if (kept >= limits.taskNotes) return '';
      const text = capLines(taskLines(loaded.body).filter((line) => {
        if (openTask(line)) { const due = taskDate(line.text, 'due'); return due !== null && due <= until; }
        const done = doneTask(line) ? taskDate(line.text, 'done') : null;
        return done !== null && done >= input.start && done <= until;
      }).map(checkbox));
      if (text) kept++;
      return text;
    })));
  const folder = note.includes('/') ? note.slice(0, note.lastIndexOf('/')) : '';
  return selectContext({
    taskId: input.period === 'weekly' ? 'weekly-review' : 'monthly-review', taskVersion: input.taskVersion,
    allowedChanges: input.note.exists ? ['append-section'] : ['create-note', 'append-section'],
    createFolders: !input.note.exists && folder ? [folder] : [],
    notes,
    targets: input.note.exists ? [{ path: note, role: 'period-note' }] : [],
    blocks: [{ id: 'period', label: 'Period', text: `${input.period === 'weekly' ? 'Week' : 'Month'} ${input.title}: ${input.start} to ${input.end}. Today is ${input.today}.` }]
  }, deps);
}

// ---------------------------------------------------------------------------
// task-review (8.8)

export interface TaskReviewInput {
  taskVersion: number;
  today: string;
  /** Notes with open tasks, task overview first; `modified` is the note's last edit day. */
  notes: ReadonlyArray<{ path: string; modified: string | null }>;
}

export const TASK_REVIEW_NOTES = 40;
/** Task lines sent in one task review, across all notes. */
export const TASK_REVIEW_LINES = 300;

/** Stable id of a task line in a task review: the note's place in the input and the line number. */
export function taskLineId(note: number, line: number): string { return `t${note}-${line}`; }

/**
 * Each note with open tasks is sent as its open task lines only, every line tagged with its id, plus the note's
 * last edit day. Nothing else of the note goes out.
 */
export async function taskReviewContext(input: TaskReviewInput, deps: ContextDeps): Promise<ContextSelection> {
  // Notes are read in input order; each takes its lines from what is left of the shared allowance.
  let left = TASK_REVIEW_LINES;
  const notes = input.notes.slice(0, TASK_REVIEW_NOTES).map((entry, index) => taskLinesRequest(entry.path, 100 - index * 0.01, (loaded) => {
    const lines = taskLines(loaded.body).filter(openTask).map((line) => `[${taskLineId(index + 1, line.line)}] ${checkbox(line)}`);
    const limit = Math.min(TASK_LINES_PER_NOTE, left);
    if (!lines.length || limit <= 0) return '';
    left -= Math.min(lines.length, limit);
    return `${entry.modified ? `(note last edited ${entry.modified})\n` : ''}${capLines(lines, limit)}`;
  }));
  return selectContext({
    taskId: 'task-review', taskVersion: input.taskVersion, allowedChanges: [], createFolders: [], notes,
    blocks: [{ id: 'today', label: 'Today', text: `Today is ${input.today}.` }]
  }, deps);
}

/** Task ids and texts in the task-line notes that were sent: `[t3-12] - [ ] text`. */
export function sentTaskLines(notes: ReadonlyArray<{ path: string; role: string; text: string }>): Map<string, { path: string; text: string }> {
  const found = new Map<string, { path: string; text: string }>();
  for (const note of notes) {
    if (note.role !== TASK_LINES_ROLE) continue;
    for (const match of note.text.matchAll(/^\[(t\d+-\d+)\] - \[.\] (.*)$/gmu)) found.set(match[1]!, { path: note.path, text: match[2]! });
  }
  return found;
}

// ---------------------------------------------------------------------------
// project-brief, project-plan (8.9, 8.10)

export interface ProjectInput {
  taskId: 'project-brief' | 'project-plan';
  taskVersion: number;
  /** The project note; the run cannot go ahead without it. */
  notePath: string;
  /** Other notes in the project's folder or linked to it, newest first. */
  members: readonly string[];
  /** The task overview when it exists: its lines linking the project are sent, and plans add tasks there. */
  overview: string | null;
  /** Member notes sent as excerpts. Default 12. */
  memberLimit?: number;
  /**
   * Where a link in the note at `from` points, as Obsidian resolves it (null when it resolves nowhere). Without it,
   * a link matches by path suffix, so two projects with the same note name would both claim `[[Name]]`.
   */
  resolveLink?: (link: string, from: string) => string | null;
}

/**
 * Whether a task line in the note at `from` links the note at `path`: a wikilink or Markdown link by full path,
 * partial path or name, or a `./` / `../` path relative to `from`. With `resolve`, a non-relative link counts only
 * when it resolves to `path`, as Obsidian would resolve it.
 */
export function linksTo(text: string, path: string, from = '', resolve?: (link: string, from: string) => string | null): boolean {
  const bare = normalizePath(path).replace(/\.md$/iu, '').toLowerCase();
  const matches = (target: string): boolean => {
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* keep raw */ }
    const link = decoded.split('#')[0]!.split('|')[0]!.trim();
    if (/^\.\.?\//u.test(link)) {
      const resolved = from ? resolveRelative(from, link) : null;
      return resolved !== null && normalizePath(resolved).replace(/\.md$/iu, '').toLowerCase() === bare;
    }
    const wanted = normalizePath(link).replace(/\.md$/iu, '').toLowerCase();
    if (wanted === '' || (bare !== wanted && !bare.endsWith(`/${wanted}`))) return false;
    if (!resolve) return true;
    const destination = resolve(link, from);
    return destination !== null && normalizePath(destination).replace(/\.md$/iu, '').toLowerCase() === bare;
  };
  // Links inside code spans are literal text, as in the task workbench (parseTaskDisplay keeps code literal).
  const visible = text.replace(/(`+)[^`\n]*?\1/gu, (span) => ' '.repeat(span.length));
  for (const match of visible.matchAll(/\[\[([^\]]+)\]\]/gu)) if (matches(match[1]!)) return true;
  for (const match of visible.matchAll(/\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/gu)) if (matches(match[1] ?? match[2]!)) return true;
  return false;
}

/**
 * The project note in full, other project notes as excerpts and the task overview's lines that link the project.
 * A plan may add tasks to the overview (registered as a write target) or, without one, to the project note.
 */
export async function projectContext(input: ProjectInput, deps: ContextDeps): Promise<ContextSelection> {
  const notePath = normalizePath(input.notePath);
  const overview = input.overview ? normalizePath(input.overview) : null;
  const notes: NoteRequest[] = [{ path: notePath, role: 'project-note', priority: 100, send: 'full', required: true }];
  input.members.filter((path) => normalizePath(path) !== notePath && normalizePath(path) !== overview).slice(0, input.memberLimit ?? 12)
    .forEach((path, rank) => notes.push({ path, role: 'project-member', priority: 80 - rank * 0.01, send: 'excerpt', excerptChars: 600 }));
  if (overview) {
    notes.push(taskLinesRequest(overview, 90, (loaded) => capLines(
      taskLines(loaded.body).filter((line) => linksTo(line.text, notePath, loaded.path, input.resolveLink)).map(checkbox), 60)));
  }
  const plan = input.taskId === 'project-plan';
  return selectContext({
    taskId: input.taskId, taskVersion: input.taskVersion,
    allowedChanges: plan ? ['add-task'] : [], createFolders: [], notes,
    targets: plan && overview ? [{ path: overview, role: 'task-target' }] : []
  }, deps);
}
