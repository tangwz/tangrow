// Owner host seam only. No scheduler, modal, runtime persistence or vault writer.
import { OWNER_BUILD } from '../build-flags';
import type { Locale } from '../types';
import { MAX_CREATED_PER_APPLY } from './apply';
import { exclusionReason, type ContextExclusions, type LoadedNote } from './context';
import type { ParaDestination } from './context-rules';
import { looksLikeInstructions } from './injection';
import { KnowledgeIndex } from './knowledge-query';
import { prepareDistill, prepareFiling } from './organize';
import { buildProposal, pruneNeeds, scopeNotes, type EnginePrompt } from './registry';
import type { ValidationHost } from './validate';

type Job =
  | { task: 'distill-cards'; source: string; cardFolder: string }
  | { task: 'para-file'; candidates: readonly string[]; inboxFolder: string; destinations: readonly ParaDestination[];
      taskOverviewPath: string; avoidNames(folder: string): readonly string[] };

interface Grant {
  /** Change on every revoke/regrant, even if the user restores the same settings. */
  epoch: string;
  /** Stable identity of the confirmed route, model and recipient. */
  connection: string;
  folders: readonly string[];
  exclusions: ContextExclusions;
  enabled: boolean;
  tasksAndProjects: boolean;
  tasks: readonly Job['task'][];
}

export interface BackgroundHost extends ValidationHost {
  /** Null when removed, access lost, AI off or the selected connection is no longer usable. */
  current(): Grant | null;
  /** Bind to LookupAccess: null for denied/missing, body with forbidden links removed,
   * current fields and the ORIGINAL revision for conflicts. Track every returned note. */
  open(path: string): Promise<(Pick<LoadedNote, 'path' | 'revision' | 'fields'> & { filteredBody: string }) | null>;
  verify(): Promise<void>;
  verifyNow(): void;
  /** Scheduler must invoke check immediately before dispatch, including retries. */
  request(connection: string, prompt: EnginePrompt, signal: AbortSignal, check: () => void): Promise<unknown>;
  id(): string;
  locale: Locale;
}

function valid(path: string) {
  return !!path && !path.includes('\\') && path.split('/').every(part => !!part && part !== '.' && part !== '..');
}

export async function prepareBackgroundProposal(job: Job, host: BackgroundHost, signal: AbortSignal) {
  if (job.task !== 'distill-cards' && job.task !== 'para-file') throw new Error('Unsupported background task.');
  const grant = OWNER_BUILD && host.current();
  if (!grant || !grant.epoch || grant.enabled !== true || !grant.connection.trim() || !grant.tasks.includes(job.task)
    || !grant.folders.some(valid)) throw new Error('No background organizing grant.');
  const key = JSON.stringify(grant);
  const check = () => {
    signal.throwIfAborted();
    if (JSON.stringify(host.current()) !== key) throw new Error('Background organizing grant changed.');
    host.verifyNow();
  };
  check();
  const allowed = (path: string) => valid(path) && grant.folders.some(folder => valid(folder)
    && (path === folder || path.startsWith(folder + '/'))) && !exclusionReason(path, null, grant.exclusions);
  // Construct a closed context. The foreground index can expose excluded card and project member titles.
  const notes = new Map<string, LoadedNote>();
  const include = async (path: string) => {
    if (!allowed(path) || !path.endsWith('.md')) return null;
    if (notes.has(path)) return notes.get(path)!;
    check();
    const opened = await host.open(path);
    check();
    if (!opened || opened.path !== path || !opened.revision || typeof opened.filteredBody !== 'string'
      || exclusionReason(path, opened.fields, grant.exclusions)) return null;
    const { fields, revision, filteredBody } = opened;
    const note = { path, fields, revision, content: filteredBody, body: filteredBody };
    notes.set(path, note);
    return note;
  };
  const prepare = async () => {
    if (job.task === 'distill-cards') {
      const { source, cardFolder } = job;
      const note = await include(source);
      const kind = note?.fields?.tangrow_kind;
      if ((kind !== 'capture' && kind !== 'literature') || note?.fields?.tangrow_capture_processing != null) {
        throw new Error('No eligible distillation source.');
      }
      return prepareDistill(() => source, cardFolder, {}, () => host.locale);
    }
    const items: string[] = [];
    const plainNotes: string[] = [];
    for (const path of new Set(job.candidates)) {
      const note = await include(path);
      if (!note) continue;
      const kind = note.fields?.tangrow_kind;
      if (kind === 'capture') {
        if (note.fields?.tangrow_processed_at || note.fields?.tangrow_capture_processing != null) continue;
      } else if ((kind === undefined || kind === 'note') && valid(job.inboxFolder) && path.startsWith(job.inboxFolder + '/')) {
        plainNotes.push(path);
      } else continue;
      items.push(path);
      if (items.length === MAX_CREATED_PER_APPLY) break;
    }
    if (!items.length) throw new Error('No eligible filing sources.');
    const destinations: ParaDestination[] = [];
    for (const { kind, folder, notePath, areaMember } of job.destinations) {
      if (kind === 'project' && grant.tasksAndProjects !== true) continue;
      if (!allowed(folder) || (notePath !== null && !await include(notePath))) continue;
      const title = (notePath ?? folder).split('/').pop()!.replace(/\.md$/iu, '');
      destinations.push({ kind, folder, notePath, areaMember, title });
    }
    const taskOverviewPath = grant.tasksAndProjects === true ? (await include(job.taskOverviewPath))?.path ?? null : null;
    return prepareFiling({ items, plainNotes, destinations, taskOverviewPath, avoidNames: job.avoidNames });
  };
  const run = await prepare();
  const index = new KnowledgeIndex();
  index.build([...notes.values()].map(({ path, fields }) => ({
    path, fields, title: path.split('/').pop()!.slice(0, -3), links: [], excerpt: ''
  })));
  const selection = await run.select({
    index, exclusions: grant.exclusions,
    loader: { async load(path) {
      const note = notes.get(path);
      if (!note) throw new Error('Unexpected background source.');
      return note;
    } }
  });
  if (selection.titleOnly.length) throw new Error('Unexpected title-only context.');
  const { plan } = selection;
  // AI-WORKSPACE §5.2: the scheduler must pause for user confirmation. The catalogue
  // and target paths are sent as data too, but are not flagged as note bodies.
  if (plan.sources.some(source => source.suspicious)
    || selection.blocks.some(block => looksLikeInstructions(block.text))
    || [...plan.sources, ...plan.targets].some(entry => looksLikeInstructions(entry.path))) {
    throw new Error('Background organizing requires confirmation for instruction-like content.');
  }
  const task = run.task({ selection, locale: host.locale, now: new Date().toISOString(), id: () => host.id(), exists: path => host.exists(path) });
  const prompt = task.buildPrompt(plan, host.locale);
  await host.verify();
  check();
  const output = await host.request(grant.connection, prompt, signal, check);
  check();
  await host.verify();
  check();
  const proposal = buildProposal(task, output, plan, host, { id: host.id(), now: new Date().toISOString() });
  const annotations = scopeNotes(task.annotate?.(output, plan, proposal.changes) ?? {}, plan, proposal.changes);
  proposal.changes = pruneNeeds(proposal.changes, annotations.hints);
  return { proposal, plan, ...annotations, readPaths: [...notes.keys()] };
}
