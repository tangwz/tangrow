// Context rules for the first E1a tasks (docs/AI-ENGINE.md 8.2 and 8.3). Context selection only:
// prompts, schemas and output mapping live with the task definitions.

import { exclusionReason, folderExclusion, optedOut, selectContext, sectionText, type ContextDeps, type ContextSelection, type NoteRequest, type TargetRequest } from './context';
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
  /** Card folder from settings; new cards are created there. */
  cardFolder: string;
  /** Keyword-similar existing cards to include by title and excerpt. Default 8. */
  similarLimit?: number;
  /** Excerpt length per existing card. Default 300 characters. */
  excerptChars?: number;
}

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
      const similar = deps.index.similarToText(queryText(deps.index.titleOf(path), loaded.body, input.section), {
        kind: 'card', exclude: [path, ...derived], filter: (snapshot) => allowed(snapshot.path), limit: input.similarLimit ?? 8
      });
      similar.forEach((card, rank) => notes.push({ path: card.path, role: 'similar-card', priority: 50 - rank * 0.01, send: 'excerpt', excerptChars }));
    }
  }
  const allowedChanges: ChangeKind[] = ['create-note', 'add-connection'];
  // Distilling leaves a capture pending; the user may tick "mark processed" in the same review (ZETTELKASTEN 5.2).
  if (sourceFields?.tangrow_kind === 'capture' && !processed(sourceFields)) allowedChanges.push('mark-processed');
  return selectContext({
    taskId: 'distill-cards', taskVersion: input.taskVersion, allowedChanges,
    createFolders: [input.cardFolder], notes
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
  const notes: NoteRequest[] = items.map((path, order) => ({
    path, role: 'inbox-item', priority: 100 - order * 0.01, send: 'full', ...(order === 0 ? { required: true } : {})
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
