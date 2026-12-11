// Local queue for AI-ENGINE 8.5. A confirmed assignment survives delays and restarts. Its completion
// is checked against the receipts in the current managed blocks, so applying and undoing share one write.
import { materialReason } from '../card-report-data';
import { inFolder } from '../model';
import type { Settings } from '../types';
import { wikiFolderPath } from '../wiki-path';
import { ContextLoader, exclusionReason, type ContextDeps, type ContextReader, type LoadedNote } from './context';
import { readManagedBlock } from './managed-block';
import type { WikiAssignment, WikiTopic } from './tasks/wiki-compile';
import { normalizePath } from './validate';
import { readWikiReceipt } from './wiki-receipt';
import type { WikiMaterialState, WikiState } from './wiki-state';

export interface WikiPage extends WikiTopic {
  revision: string;
  intact: boolean;
  revisions: Record<string, string>;
}

interface QueuedMaterial { path: string; revision: string }

export interface WikiQueue {
  folder: string;
  materials: Map<string, string>;
  topics: Map<string, WikiPage>;
  occupied: ReadonlySet<string>;
  unclassified: QueuedMaterial[];
  ready: WikiAssignment[];
  preferClassification: boolean;
  count: number;
}

export function wikiPathKey(path: string): string { return path.normalize('NFC').toLowerCase(); }

/** Advance after a previously attempted group, including after restart. */
function rotate<T extends { path: string }>(items: T[], cursor: string | undefined): T[] {
  items.sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
  if (cursor === undefined) return items;
  const afterCursor = items.findIndex(({ path }) => path > cursor);
  return afterCursor > 0 ? [...items.slice(afterCursor), ...items.slice(0, afterCursor)] : items;
}

export async function scanWikiQueue(
  paths: readonly string[], settings: Settings, deps: Pick<ContextDeps, 'index' | 'exclusions'> & { loader: Pick<ContextDeps['loader'], 'load'> },
  state: WikiState
): Promise<WikiQueue> {
  const folder = wikiFolderPath(settings.resourcesFolder, settings.wikiFolder);
  const topics = new Map<string, WikiPage>();
  const materials = new Map<string, string>();
  const occupied = new Set(paths.map(wikiPathKey));
  const savedDestinations = new Set(Object.values(state.materials).flatMap(({ destinations }) => destinations.map(({ path }) => path)));
  for (const path of paths) {
    const snapshot = deps.index.get(path);
    if (exclusionReason(path, snapshot?.fields, deps.exclusions)) continue;
    const inWiki = inFolder(path, folder);
    const metadata = { path, frontmatter: snapshot?.fields ?? undefined, tags: [...snapshot?.tags ?? []], knowledge: snapshot?.record };
    const knownTopic = snapshot?.fields?.tangrow_kind === 'wiki' || savedDestinations.has(path);
    if (!inWiki && !knownTopic && !materialReason(metadata, settings, deps.index.ready)) continue;
    const loaded = await deps.loader.load(path);
    if (!loaded.revision || exclusionReason(path, loaded.fields, deps.exclusions)) continue;
    if (loaded.fields?.tangrow_kind === 'wiki') {
      const block = readManagedBlock(loaded.body);
      topics.set(path, { path, title: deps.index.titleOf(path), revision: loaded.revision, intact: !!block?.intact,
        revisions: block?.intact ? readWikiReceipt(block.content).revisions : {} });
    } else if (!inWiki && materialReason({ ...metadata, frontmatter: loaded.fields ?? undefined }, settings, deps.index.ready)) {
      materials.set(path, loaded.revision);
    }
  }

  const pending = new Set<string>();
  const unclassified: QueuedMaterial[] = [];
  const ready = new Map<string, WikiAssignment>();
  for (const [path, revision] of materials) {
    const entry = state.materials[path];
    // The setting controls new files. Existing topics stay eligible at their original paths.
    const destinations = entry?.destinations.filter((target) => topics.has(target.path)
      || (!target.existing && inFolder(target.path, folder) && !occupied.has(wikiPathKey(target.path)))) ?? [];
    if (entry?.revision !== revision || !destinations.length || destinations.length !== entry.destinations.length) {
      pending.add(path);
      unclassified.push({ path, revision });
      continue;
    }
    for (const target of destinations) {
      const topic = topics.get(target.path);
      if (topic?.revisions[path] === revision) continue;
      pending.add(path);
      const assignment = ready.get(target.path);
      if (assignment) assignment.sources.push(path);
      else ready.set(target.path, { ...target, existing: !!topic, sources: [path] });
    }
  }
  return {
    folder, topics, materials, occupied, count: pending.size,
    unclassified: rotate(unclassified, state.classificationCursor), ready: rotate([...ready.values()], state.compileCursor),
    preferClassification: state.preferClassification === true
  };
}

/** One receipt per selected material, even when it's assigned to several pages or spills into another run. */
export function confirmedWikiAssignments(
  assignments: readonly WikiAssignment[], materials: ReadonlyMap<string, string>
): Record<string, WikiMaterialState> {
  const entries: Record<string, WikiMaterialState> = {};
  for (const { sources, ...destination } of assignments) {
    for (const path of sources) {
      const revision = materials.get(path);
      if (!revision) continue;
      const entry = entries[path] ??= { revision, destinations: [] };
      entry.destinations.push(destination);
    }
  }
  return entries;
}

/**
 * What the Wiki count needs from each note, kept between counts: a note is read again only after it changes.
 * Material text is dropped; only Wiki pages keep their body, which holds the managed block.
 */
export class WikiCountNotes {
  private notes = new Map<string, Promise<LoadedNote>>();
  constructor(private readonly reader: ContextReader) {}

  load(path: string): Promise<LoadedNote> {
    const key = normalizePath(path);
    let note = this.notes.get(key);
    if (!note) {
      note = new ContextLoader(this.reader).load(key).then((loaded) => ({
        ...loaded, content: loaded.content === null ? null : '', body: loaded.fields?.tangrow_kind === 'wiki' ? loaded.body : ''
      }));
      this.notes.set(key, note);
      note.catch(() => { if (this.notes.get(key) === note) this.notes.delete(key); });
    }
    return note;
  }

  forget(path?: string): void {
    if (path === undefined) this.notes.clear();
    else this.notes.delete(normalizePath(path));
  }
}
