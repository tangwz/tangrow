// PARA filing (docs/AI-ENGINE.md 8.3, PARA.md 4.3). One of four destinations per capture (role `inbox-item`):
//   note      → a new plain note in an existing project, area or resource folder, linking the capture;
//   task      → `add-task` to the task overview, optionally linking an existing project;
//   distill   → a follow-up that starts distill-cards on the capture (no write here);
//   processed → `mark-processed` only.
// Plain notes in the inbox (role `inbox-note`, E1b) are never moved or rewritten; they get one of:
//   project   → `set-property` `tangrow_project` linking an existing project note;
//   distill   → the same follow-up as for a capture;
//   keep      → nothing.
// A destination or project that is not in the context is dropped.

import { renderContextData, type ContextSelection, type TokenBudget } from '../context';
import type { ParaDestination } from '../context-rules';
import type { ChangeHint, FollowUp, TaskSpec } from '../registry';
import type { ContextPlan } from '../types';
import { normalizePath } from '../validate';
import { cleanTitle, contextResolver, keepContextLinks, noteLink, oneLine, plainLink, readConfidence, text, uniqueTarget } from './shared';

/** Receipt lists on the capture, written like manual capture processing (src/capture-processing.ts). */
export const RESULTS_FIELD = 'tangrow_capture_results';
export const TASK_RESULTS_FIELD = 'tangrow_capture_task_results';

export const PARA_FILE_VERSION = 3;
export const PARA_FILE_BUDGET: TokenBudget = { limit: 24000, reserved: 2500 };
const ACTIONS = ['note', 'task', 'distill', 'processed', 'project', 'keep'] as const;
/** Change id of the `create-note` that creates a missing task overview. */
export const OVERVIEW_CHANGE_ID = 'task-overview';
type Action = (typeof ACTIONS)[number];
const CAPTURE_ACTIONS: ReadonlySet<Action> = new Set(['note', 'task', 'distill', 'processed']);
const NOTE_ACTIONS: ReadonlySet<Action> = new Set(['project', 'distill', 'keep']);

export interface ParaFileOptions {
  selection: ContextSelection;
  /** Captures to file, as given to the context rule. */
  items: readonly string[];
  /** Every destination offered to the context rule; the task keeps only those the plan still allows. */
  destinations: readonly ParaDestination[];
  taskOverviewPath: string;
  locale: 'zh-CN' | 'en';
  now: string;
  /** New `tangrow_id` for each note. */
  id(): string;
  exists(path: string): boolean;
  /**
   * Lowercased note names a new note in `folder` must not take: in a project or area folder, the names that would make it
   * the entity's canonical note (PARA 4.1, 5.2). The host supplies them; without it every name is allowed.
   */
  avoidNames?(folder: string): readonly string[];
}

interface ItemOutput {
  path?: unknown; action?: unknown; title?: unknown; body?: unknown; destination?: unknown; project?: unknown;
  reason?: unknown; confidence?: unknown;
}
export interface ParaOutput { items?: ItemOutput[] }

/** Destinations still valid for this plan: folder allowed for `create-note`; note kept only when registered as a target. */
export function planDestinations(destinations: readonly ParaDestination[], plan: Pick<ContextPlan, 'createFolders' | 'targets'>): ParaDestination[] {
  const folders = new Set(plan.createFolders.map(normalizePath));
  const targets = new Set(plan.targets.map((target) => normalizePath(target.path)));
  return destinations.filter((destination) => folders.has(normalizePath(destination.folder)))
    .map((destination) => ({
      ...destination, folder: normalizePath(destination.folder),
      notePath: destination.notePath && targets.has(normalizePath(destination.notePath)) ? normalizePath(destination.notePath) : null
    }))
    // A standalone area is only reachable through its note; without the note there is nothing to file under.
    .filter((destination) => !destination.areaMember || destination.notePath !== null);
}

/**
 * Matches the model's reference to a destination. A note path or title must name exactly one destination. A folder
 * may be shared (several project notes in one folder): it resolves to that folder, keeping the note only when one
 * destination owns the folder. Unknown or ambiguous references are null.
 */
function findDestination(destinations: readonly ParaDestination[], reference: unknown, kinds?: ReadonlySet<ParaDestination['kind']>): ParaDestination | null {
  if (typeof reference !== 'string' || !reference.trim()) return null;
  const wanted = normalizePath(reference.trim()).replace(/\.md$/iu, '').toLowerCase();
  const pool = destinations.filter((destination) => !kinds || kinds.has(destination.kind));
  const byNote = pool.filter((destination) => (destination.notePath ?? '').replace(/\.md$/iu, '').toLowerCase() === wanted);
  if (byNote.length === 1) return byNote[0]!;
  if (byNote.length > 1) return null;
  const byFolder = pool.filter((destination) => destination.folder.toLowerCase() === wanted);
  if (byFolder.length === 1) return byFolder[0]!;
  if (byFolder.length > 1) {
    // A shared folder is a valid place for a note, but no single project or area owns it. Standalone areas in it
    // need their own note named, so the folder alone stays ambiguous.
    if (byFolder.some((entry) => entry.areaMember)) return null;
    return kinds ? null : { ...byFolder[0]!, kind: byFolder.every((entry) => entry.kind === byFolder[0]!.kind) ? byFolder[0]!.kind : 'resource', notePath: null };
  }
  const byTitle = pool.filter((destination) => destination.title.trim().toLowerCase() === wanted);
  return byTitle.length === 1 ? byTitle[0]! : null;
}

export function createParaFileTask(options: ParaFileOptions): TaskSpec<ParaOutput> {
  const titles = new Map(options.selection.notes.map((note) => [note.path, note.title]));
  /** Inbox paths with the actions their kind allows. */
  const inbox = (plan: ContextPlan): Map<string, ReadonlySet<Action>> => new Map(plan.sources.flatMap((source) =>
    source.role === 'inbox-item' ? [[source.path, CAPTURE_ACTIONS] as const] : source.role === 'inbox-note' ? [[source.path, NOTE_ACTIONS] as const] : []));
  const overview = normalizePath(options.taskOverviewPath);
  const overviewExists = (plan: Pick<ContextPlan, 'targets'>): boolean =>
    plan.targets.some((target) => normalizePath(target.path) === overview && !!target.revision);
  /**
   * A task overview that does not exist yet (a fresh vault) can be created by the proposal when the context rule
   * offered its folder for new notes; an excluded folder or a note at the vault root is never offered. An existing
   * note is never recreated.
   */
  const overviewCreatable = (plan: Pick<ContextPlan, 'targets' | 'createFolders'>): boolean => {
    const folder = overview.includes('/') ? overview.slice(0, overview.lastIndexOf('/')) : '';
    return !overviewExists(plan) && folder !== '' && overview.endsWith('.md')
      && plan.createFolders.map(normalizePath).includes(folder) && !options.exists(overview);
  };

  /** One decision per capture, first one wins; shared by `toChanges` and `annotate`. */
  const decisions = (output: ParaOutput, plan: ContextPlan): Array<{ path: string; action: Action; item: ItemOutput }> => {
    const allowed = inbox(plan);
    const seen = new Set<string>();
    const resolve = contextResolver(plan, titles);
    const result: Array<{ path: string; action: Action; item: ItemOutput }> = [];
    for (const item of Array.isArray(output?.items) ? output.items : []) {
      if (!item || typeof item !== 'object' || typeof item.path !== 'string') continue;
      const path = resolve(item.path);
      const action = ACTIONS.find((value) => value === item.action);
      if (!path || !action || !allowed.get(path)?.has(action) || seen.has(path)) continue;
      seen.add(path);
      result.push({ path, action, item });
    }
    return result;
  };

  return {
    id: 'para-file',
    version: PARA_FILE_VERSION,
    allowedChanges: ['create-note', 'add-task', 'set-property', 'mark-processed'],
    buildPrompt(plan, locale) {
      const language = locale === 'zh-CN' ? 'Simplified Chinese' : 'English';
      const data = renderContextData(options.selection, locale);
      return {
        system: [
          'You help the user file quick captures from the inbox of their Obsidian vault, organized with PARA (projects, areas, resources).',
          'Notes with role "inbox-item" are captures. Notes with role "inbox-note" are plain notes that sit in the inbox. The block "Existing PARA destinations" lists every destination that exists; nothing else exists.',
          'For each capture choose exactly one of "note", "task", "distill" or "processed":',
          '- "note": the capture is reference material or a thought that belongs to a project, area or resource. Give a title and a body for a new note; keep the capture\'s own wording in the body, lightly tidied, without links. Set destination to the folder of one listed destination, or to its note path when several destinations share that folder.',
          ...(overviewExists(plan) || overviewCreatable(plan)
            ? ['- "task": the capture is something to do. Give the task text as title, one line. Set project to the note path of a listed project when the task clearly belongs to it, otherwise "".']
            : ['- "task" is not available: the vault has no task overview note yet. Choose "note" or leave the capture for later instead.']),
          '- "distill": the capture holds an idea worth turning into permanent cards. Nothing else is needed.',
          '- "processed": the capture needs nothing more (already done, obsolete, or a duplicate).',
          'Plain notes are never moved or rewritten. For each plain note choose exactly one of "project", "distill" or "keep":',
          '- "project": the note belongs to a listed project. Set project to that project\'s note path.',
          '- "distill": the note holds ideas worth turning into permanent cards.',
          '- "keep": none of the above fits, or the note already says where it belongs.',
          'Write links only as [[wikilinks]] to notes in the data region. Never write reference-style links ([label]: target) or lines that start with a bracketed label followed by a colon, such as [Note]: …; footnotes like [^1]: are fine.',
          'Never invent a destination or project; if none fits a note, prefer "distill" or "processed". Fields that do not apply are "".',
          'confidence is high when the choice is clear, medium when the user should judge, low when it is a guess.',
          data.notice,
          `Write titles, bodies and reasons in ${language}. Reply with JSON only.`
        ].join('\n'),
        messages: [{ role: 'user', content: data.data }],
        schema: {
          type: 'object', additionalProperties: false, required: ['items'],
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false,
                required: ['path', 'action', 'title', 'body', 'destination', 'project', 'reason', 'confidence'],
                properties: {
                  path: { type: 'string', description: 'Path of the capture or plain inbox note' },
                  action: { type: 'string', enum: [...ACTIONS] },
                  title: { type: 'string', description: 'Note title or task text; "" otherwise' },
                  body: { type: 'string', description: 'Body of the new note; "" otherwise' },
                  destination: { type: 'string', description: 'Folder (or note path, when the folder is shared) of a listed destination for "note"; "" otherwise' },
                  project: { type: 'string', description: 'Note path of a listed project for "task" or "project", or ""' },
                  reason: { type: 'string', description: 'One sentence on why' },
                  confidence: { type: 'string', enum: ['high', 'medium', 'low'] }
                }
              }
            }
          }
        },
        maxTokens: 3000
      };
    },
    toChanges(output, plan) {
      const destinations = planDestinations(options.destinations, plan);
      const projects = new Set<ParaDestination['kind']>(['project']);
      const taken = new Set<string>();
      const changes: unknown[] = [];
      let index = 0;
      // A missing task overview (fresh vault) is created once, by the first task; every task then waits for it.
      const creatable = overviewCreatable(plan);
      // The configured path belongs to the overview: a new note with the same name in that folder gets a numbered name.
      if (creatable) taken.add(overview.toLowerCase());
      let overviewCreated = false;
      for (const { path, action, item } of decisions(output, plan)) {
        const n = ++index;
        const confidence = readConfidence(item.confidence);
        const reason = oneLine(item.reason, 400);
        const capture = noteLink(path, titles.get(path));
        /** List-merge receipt on the capture, so reports and the timeline see the result like a manual one. */
        const receipt = (key: string, suffix: string, link: string, requires?: string): Record<string, unknown> => ({
          id: `${suffix}-${n}`, kind: 'set-property', target: path, key, value: [link], merge: true, sources: [path], confidence, reason,
          ...(requires ? { requires: [requires] } : {})
        });
        const processed = (requires?: string): Record<string, unknown> => ({
          id: `processed-${n}`, kind: 'mark-processed', target: path, at: options.now, sources: [path], confidence, reason,
          ...(requires ? { requires: [requires] } : {})
        });
        if (action === 'note') {
          const destination = findDestination(destinations, item.destination);
          const title = cleanTitle(item.title) || cleanTitle(titles.get(path));
          if (!destination || !title) continue;
          const draft = keepContextLinks(text(item.body).trim(), () => null);
          const project = destination.kind === 'project' && destination.notePath ? destination.notePath : null;
          const id = `note-${n}`;
          const target = uniqueTarget(destination.folder, title, taken, options.exists, options.avoidNames?.(destination.folder));
          changes.push({
            id, kind: 'create-note', target, objectId: options.id(),
            fields: {
              tangrow_kind: 'note', created: options.now, tangrow_source: capture,
              ...(project ? { tangrow_project: noteLink(project) } : {}),
              ...(destination.areaMember && destination.notePath ? { tangrow_area_member: noteLink(destination.notePath) } : {})
            },
            body: `${[`# ${title}`, ...(draft ? [draft] : [])].join('\n\n')}\n`, reason, sources: [path], confidence
          });
          changes.push(receipt(RESULTS_FIELD, 'result', plainLink(target), id));
          changes.push(processed(id));
        } else if (action === 'task') {
          const title = oneLine(item.title).replace(/\[\[|\]\]|<!--|-->/gu, ' ').replace(/\s+/gu, ' ').trim();
          const wantsProject = typeof item.project === 'string' && item.project.trim() !== '';
          const project = wantsProject ? findDestination(destinations, item.project, projects) : null;
          // A project that does not exist (or is not a link target) drops the suggestion, like instant suggestions.
          // The capture link comes last: reports take the last link before the change marker as the task's source.
          // A task needs the overview: an existing note, or a missing one this proposal may create first.
          if (!title || !(overviewExists(plan) || creatable) || (wantsProject && !project?.notePath)) continue;
          const links = [...(project?.notePath ? [noteLink(project.notePath, project.title)] : []), capture].join(' ');
          if (creatable && !overviewCreated) {
            overviewCreated = true;
            const heading = overview.slice(overview.lastIndexOf('/') + 1).replace(/\.md$/u, '');
            changes.push({
              id: OVERVIEW_CHANGE_ID, kind: 'create-note', target: overview, objectId: options.id(), fields: {},
              body: `# ${heading}\n`, sources: [path], confidence: 'high',
              reason: options.locale === 'zh-CN'
                ? '设置中的任务总览笔记还不存在，先新建它，任务再追加到这里。'
                : 'The task overview note set in Tangrow settings does not exist yet. Create it first, then add the task to it.'
            });
          }
          changes.push({ id: `task-${n}`, kind: 'add-task', target: overview, text: `${title} ${links}`, reason, sources: [path], confidence });
          changes.push(receipt(RESULTS_FIELD, 'result', plainLink(overview)));
          changes.push(receipt(TASK_RESULTS_FIELD, 'task-result', plainLink(overview)));
          changes.push(processed());
        } else if (action === 'processed') changes.push(processed());
        else if (action === 'project') {
          // Only a link to an existing project note; the plain note stays where it is.
          const project = findDestination(destinations, item.project, projects);
          if (!project?.notePath) continue;
          changes.push({
            id: `project-${n}`, kind: 'set-property', target: path, key: 'tangrow_project', value: noteLink(project.notePath, project.title),
            sources: [path], confidence, reason
          });
        }
      }
      return changes;
    },
    annotate(output, plan) {
      const entries = decisions(output, plan);
      const followUps: FollowUp[] = entries.filter((entry) => entry.action === 'distill')
        .map((entry) => ({ task: 'distill-cards', path: entry.path, reason: oneLine(entry.item.reason, 400) }));
      // A task's receipts and "processed" only make sense with the task itself (same numbering as toChanges).
      const hints: Record<string, ChangeHint> = {};
      entries.forEach((entry, index) => {
        if (entry.action !== 'task') return;
        const n = index + 1;
        for (const id of [`result-${n}`, `task-result-${n}`, `processed-${n}`]) hints[id] = { needs: [`task-${n}`] };
      });
      return { hints, followUps };
    }
  };
}
