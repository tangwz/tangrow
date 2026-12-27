// Read-only intake. The external file supplies candidate changes, and Tangrow fixes their scope and revisions.
import { readMarkdownLinkTarget } from '../markdown-links';
import { canonicalEntityNames } from '../report-metrics';
import type { Settings } from '../types';
import { ContextLoader, optedOut, type LoadedNote } from './context';
import { looksLikeInstructions } from './injection';
import { RESULTS_FIELD, TASK_RESULTS_FIELD } from './tasks/para-file';
import { noteLink, plainLink } from './tasks/shared';
import type { ChangeHint } from './registry';
import type { Change, ContextPlan, ContextSource, DropReason, DroppedChange, EngineHost, Proposal } from './types';
import { isSafeId, linkPaths, normalizePath, readChange, validateChanges, type ValidationHost } from './validate';

export const EXTERNAL_PROPOSAL_VERSION = 1;
export const EXTERNAL_MAX_CHANGES = 50;
export const EXTERNAL_MAX_NOTES = 100;
export const EXTERNAL_MAX_SOURCES = 50;
export const EXTERNAL_CHANGE_KINDS = ['create-note', 'append-section', 'add-connection', 'add-task', 'set-property', 'mark-processed'] as const;
export const EXTERNAL_SET_PROPERTIES = ['tangrow_project', 'tangrow_sources', 'tangrow_stage'] as const;
export const EXTERNAL_CREATE_PROPERTIES = ['tangrow_kind', ...EXTERNAL_SET_PROPERTIES] as const;
export const EXTERNAL_NOTE_KINDS = ['note', 'card', 'literature', 'hub'] as const;

export type ExternalProposalScope = Pick<Settings, 'inboxFolder' | 'projectFolder' | 'areaFolder' | 'resourcesFolder' | 'cardFolder' | 'journalFolder'
  | 'supportFolder' | 'archiveFolder' | 'taskOverviewPath' | 'aiExcludedFolders' | 'reportExcludedFolders'>;

export interface ExternalProposalIntake {
  proposal: Proposal; sources: ContextSource[]; submissionId: string | null;
  /** Companions inferred locally: a capture's processing marker needs the results proposed from it. */
  hints?: Record<string, ChangeHint>;
}

type IntakeHost = Pick<EngineHost, 'read' | 'split'> & ValidationHost;
type ValueMap = Record<string, unknown>;

const STAGES = ['seed', 'growing', 'evergreen'];
const RESERVED_MARKER = /<!--\s*tangrow[:-]/iu;

function record(value: unknown): ValueMap | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ValueMap : null;
}

export function externalSubmissionId(raw: unknown): string | null {
  const id = record(raw)?.id;
  return isSafeId(id) ? id : null;
}

/** Check the literal submitted path before the general engine normalizes it. */
function vaultNote(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 1024 && /\.md$/iu.test(path) && !/[\u0000-\u001f\\:*?"<>|#^\[\]]/u.test(path)
    && path.split('/').every((part) => part !== '' && !part.startsWith('.') && part === part.trim() && !part.endsWith('.'));
}

function inside(path: string, folder: string): boolean {
  const root = normalizePath(folder);
  return root !== '' && path.startsWith(`${root}/`);
}

/**
 * Under the project or area root a new note goes into an existing project or area folder. A note directly at the root,
 * or one that would start a new folder there, is counted as another project or area (PARA 5.2), and external
 * proposals can create neither. A root note joins a standalone area only through `tangrow_area_member`, which
 * external proposals cannot set.
 */
function startsEntity(path: string, scope: ExternalProposalScope, host: IntakeHost): boolean {
  return [scope.projectFolder, scope.areaFolder].some((folder) => {
    const root = normalizePath(folder);
    if (!inside(path, root)) return false;
    const [first, ...rest] = path.slice(root.length + 1).split('/');
    return !rest.length || !host.exists(`${root}/${first}`);
  });
}

/**
 * Directly in a project or area folder, a note named like the folder, `README`, `index` or `overview` is that entity's
 * canonical note (PARA 5.2): it would supply the entity's status, receive report status edits, leave a project's content
 * list and could date the entity as new. Built-in filing numbers past these names; an external target is the
 * assistant's exact path, so it is rejected instead. Deeper folders and resources have no such note to take.
 */
function takesEntityNote(path: string, scope: ExternalProposalScope): boolean {
  return [scope.projectFolder, scope.areaFolder].some((folder) => {
    const root = normalizePath(folder);
    if (!inside(path, root)) return false;
    const [first, name, ...rest] = path.slice(root.length + 1).split('/');
    return !!first && !!name && !rest.length && canonicalEntityNames(`${root}/${first}`).includes(name.slice(0, -3).toLowerCase());
  });
}

function excluded(path: string, scope: ExternalProposalScope): boolean {
  return ['Records', scope.supportFolder, scope.archiveFolder, ...scope.reportExcludedFolders, ...scope.aiExcludedFolders]
    .some((folder) => inside(path.toLowerCase(), folder.toLowerCase()));
}

function changeText(change: Change): string[] {
  switch (change.kind) {
    case 'create-note': return [change.body];
    case 'append-section': return [change.text];
    case 'add-connection': return [change.link, change.note];
    case 'add-task': return [change.text];
    case 'update-managed-block': return [change.content];
    case 'set-property':
    case 'update-bot-memory':
    case 'edit-task':
    case 'mark-processed': return [];
  }
}

function singleNoteLink(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('!') && !/[\r\n]/u.test(value)
    && readMarkdownLinkTarget(value) !== null && linkPaths(value).length === 1;
}

function linkTarget(link: string, from: string, host: IntakeHost): string | null {
  const path = linkPaths(link)[0];
  const resolved = path && host.resolveLink(path, from);
  return resolved ? normalizePath(resolved) : null;
}

function propertyAllowed(key: string, value: unknown, merge: boolean, kind: unknown, change: Change, notes: ReadonlyMap<string, LoadedNote>, host: IntakeHost): boolean {
  if (key === 'tangrow_sources') {
    return (kind == null || (EXTERNAL_NOTE_KINDS as readonly unknown[]).includes(kind)) && Array.isArray(value)
      && value.length > 0 && value.length <= EXTERNAL_MAX_SOURCES && value.every(singleNoteLink)
      && value.every((link) => linkTarget(link, change.target, host) !== change.target);
  }
  if (merge) return false;
  if (key === 'tangrow_stage') return kind === 'card' && typeof value === 'string' && STAGES.includes(value);
  if (key !== 'tangrow_project' || !singleNoteLink(value)) return false;
  const project = linkTarget(value, change.target, host);
  return kind !== 'project' && kind !== 'wiki' && !!project && project !== change.target
    && notes.get(project)?.fields?.tangrow_kind === 'project';
}

function writeScope(change: Change, notes: ReadonlyMap<string, LoadedNote>, scope: ExternalProposalScope, host: IntakeHost): DropReason | null {
  if (excluded(change.target, scope)) return change.kind === 'create-note' ? 'create-outside-folder' : 'target-outside-context';
  const isTaskOverview = change.target.toLowerCase() === normalizePath(scope.taskOverviewPath).toLowerCase();
  if (isTaskOverview && change.kind !== 'add-task') return 'target-outside-context';
  const target = notes.get(change.target);
  const kind = target?.fields?.tangrow_kind;
  switch (change.kind) {
    case 'create-note': {
      const createdKind = change.fields.tangrow_kind === undefined ? 'note' : change.fields.tangrow_kind;
      if (!(EXTERNAL_NOTE_KINDS as readonly unknown[]).includes(createdKind)) return 'property-not-allowed';
      const roots = createdKind === 'card' || createdKind === 'hub' ? [scope.cardFolder]
        : [scope.inboxFolder, scope.projectFolder, scope.areaFolder, scope.resourcesFolder];
      if (!roots.some((folder) => inside(change.target, folder)) || startsEntity(change.target, scope, host)
        || takesEntityNote(change.target, scope)) return 'create-outside-folder';
      if (Object.entries(change.fields).some(([key, value]) => key !== 'tangrow_kind'
        && !propertyAllowed(key, value, false, createdKind, change, notes, host))) return 'property-not-allowed';
      return null;
    }
    case 'append-section': {
      if (!target || kind === 'capture' || kind === 'wiki') return 'target-outside-context';
      if (kind !== 'hub') return null;
      const link = /^- ([^\r\n]+)$/u.exec(change.text)?.[1];
      const card = singleNoteLink(link) && linkTarget(link, change.target, host);
      return card && notes.get(card)?.fields?.tangrow_kind === 'card' ? null : 'link-outside-context';
    }
    case 'add-connection': {
      if (kind !== 'card') return 'target-outside-context';
      const card = linkTarget(change.link, change.target, host);
      if (linkPaths(change.note).length) return 'link-outside-context';
      return card && card !== change.target && notes.get(card)?.fields?.tangrow_kind === 'card' ? null : 'link-outside-context';
    }
    case 'add-task': return isTaskOverview && target && !/[\r\n]/u.test(change.text) ? null : 'target-outside-context';
    case 'mark-processed': {
      const at = target?.fields?.tangrow_processed_at;
      return kind === 'capture' && !(typeof at === 'string' && Number.isFinite(Date.parse(at))) ? null : 'target-outside-context';
    }
    case 'set-property': return target && propertyAllowed(change.key, change.value, change.merge === true, kind, change, notes, host)
      ? null : target ? 'property-not-allowed' : 'target-outside-context';
    case 'update-bot-memory':
    case 'edit-task':
    case 'update-managed-block': return 'kind-not-allowed';
  }
}

export async function prepareExternalProposal(raw: unknown, host: IntakeHost, scope: ExternalProposalScope,
  local: { id: string; now: string; newObjectId(): string }): Promise<ExternalProposalIntake> {
  const envelope = record(raw);
  const submissionId = externalSubmissionId(raw);
  const proposal: Proposal = { id: local.id, taskId: 'external', taskVersion: EXTERNAL_PROPOSAL_VERSION,
    source: 'external', createdAt: local.now, changes: [], revisions: {}, dropped: [] };
  const invalid = (): ExternalProposalIntake => ({ proposal: { ...proposal, dropped: [{ id: '', kind: '', reason: 'malformed' }] }, sources: [], submissionId });
  if (!envelope || !submissionId || envelope.source !== 'external' || envelope.taskVersion !== EXTERNAL_PROPOSAL_VERSION
    || !Array.isArray(envelope.changes) || envelope.changes.length < 1 || envelope.changes.length > EXTERNAL_MAX_CHANGES) return invalid();
  const linkNotes = envelope.linkNotes ?? [];
  if (!Array.isArray(linkNotes) || linkNotes.length > EXTERNAL_MAX_NOTES || !linkNotes.every(vaultNote)) return invalid();

  const dropped: DroppedChange[] = [];
  const drop = (value: unknown, reason: DropReason): void => {
    const candidate = record(value);
    const id = candidate?.id;
    const kind = candidate?.kind;
    dropped.push({ id: isSafeId(id) ? id : '', kind: typeof kind === 'string' && (EXTERNAL_CHANGE_KINDS as readonly string[]).includes(kind) ? kind : '', reason });
  };
  // Sources of writes rejected before validation; a capture whose result was rejected must not be marked processed.
  const rejectedSources = new Set<string>();
  const reject = (value: unknown, reason: DropReason): void => {
    drop(value, reason);
    const candidate = record(value);
    if (candidate?.kind !== 'mark-processed' && Array.isArray(candidate?.sources)) {
      for (const source of candidate.sources) if (typeof source === 'string') rejectedSources.add(normalizePath(source));
    }
  };
  const changes: Change[] = [];
  const seen = new Set<string>();
  for (const value of envelope.changes) {
    const candidate = record(value);
    if (!candidate || !vaultNote(candidate.target) || !Array.isArray(candidate.sources)
      || candidate.sources.length > EXTERNAL_MAX_SOURCES || !candidate.sources.every(vaultNote)) { reject(candidate, 'malformed'); continue; }
    if (!(EXTERNAL_CHANGE_KINDS as readonly unknown[]).includes(candidate.kind)) { reject(candidate, 'kind-not-allowed'); continue; }
    const change = readChange({ ...candidate, ...(candidate.kind === 'create-note' ? { objectId: local.newObjectId() } : {}),
      ...(candidate.kind === 'mark-processed' ? { at: local.now } : {}) });
    if (!change || changeText(change).some((text) => RESERVED_MARKER.test(text))) { reject(candidate, 'malformed'); continue; }
    if (seen.has(change.id)) { reject(candidate, 'duplicate-id'); continue; }
    changes.push(change);
    seen.add(change.id);
  }

  const declared = new Set<string>(linkNotes);
  for (const change of changes) {
    change.sources.forEach((path) => declared.add(path));
    if (change.kind !== 'create-note') declared.add(change.target);
  }
  if (declared.size > EXTERNAL_MAX_NOTES) return invalid();
  const loader = new ContextLoader(host);
  const notes = new Map<string, LoadedNote>();
  for (const path of declared) {
    if (excluded(path, scope)) continue;
    const note = await loader.load(path);
    if (note.content !== null && !optedOut(note.fields) && !note.fields?.tangrow_derivation && !note.fields?.tangrow_capture_processing) notes.set(path, note);
  }

  const candidates: Change[] = [];
  // A task filed from a capture ends with a link back to it, as PARA filing writes it: reports read a task's
  // capture from the last link before its change marker.
  // A task line names only one capture as its source, so a task filed from several captures is rejected; the
  // captures it came from are then not marked processed either.
  const filed = new Set(changes.filter((change) => change.kind === 'mark-processed').map((change) => change.target));
  const tooMany = new Set<string>();
  for (const change of changes) {
    if (change.kind === 'add-task') {
      if (change.sources.filter((source) => filed.has(source)).length > 1) { tooMany.add(change.id); continue; }
      const capture = change.sources.find((source) => filed.has(source));
      const last = capture ? [...change.text.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/gu)].at(-1)?.[1] : undefined;
      const resolved = last ? host.resolveLink(last.trim(), change.target) : null;
      if (capture && (!resolved || normalizePath(resolved) !== capture)) change.text = `${change.text.trimEnd()} ${noteLink(capture)}`;
    }
  }
  for (const change of changes) {
    if (tooMany.has(change.id)) { drop(change, 'multiple-captures'); continue; }
    const failure = writeScope(change, notes, scope, host);
    if (failure) { drop(change, failure); continue; }
    const scoped = new Set(change.sources);
    const text = change.kind === 'create-note' ? [...changeText(change), JSON.stringify(change.fields)]
      : change.kind === 'set-property' ? [JSON.stringify(change.value)] : changeText(change);
    for (const link of text.flatMap(linkPaths)) {
      const resolved = host.resolveLink(link, change.target);
      const path = resolved && normalizePath(resolved);
      if (path && notes.has(path)) scoped.add(path);
    }
    const built = { ...change, sources: [...scoped] };
    if (built.kind === 'create-note') built.fields = { tangrow_kind: 'note', ...built.fields, created: local.now };
    candidates.push(built);
  }

  const sources: ContextSource[] = [...notes.values()].map(({ path, revision, body }) => ({ path, revision, role: 'external-source',
    ...(looksLikeInstructions(body) ? { suspicious: true } : {}) }));
  const plan: ContextPlan = { taskId: proposal.taskId, taskVersion: EXTERNAL_PROPOSAL_VERSION, sources, targets: [],
    allowedChanges: EXTERNAL_CHANGE_KINDS, createFolders: [scope.inboxFolder, scope.projectFolder, scope.areaFolder, scope.resourcesFolder, scope.cardFolder] };
  const validated = validateChanges(candidates, plan, host);
  const kept = new Set(validated.changes.map(({ id }) => id));
  const failedSources = new Set([...rejectedSources, ...changes.filter((change) => change.kind !== 'mark-processed' && !kept.has(change.id))
    .flatMap(({ sources }) => sources)]);
  proposal.changes = validated.changes.filter((change) => {
    if (change.kind !== 'mark-processed' || !failedSources.has(change.target)) return true;
    drop(change, 'target-outside-context');
    return false;
  });
  // Marking a capture processed needs the results proposed from it, as in PARA filing: unchecking a result
  // unchecks the marker, and the marker is written only with or after its results. These are hints, not
  // `requires`, so a result written in an earlier batch still counts when the marker is applied later.
  const hints: Record<string, ChangeHint> = {};
  for (const marker of proposal.changes) {
    if (marker.kind !== 'mark-processed') continue;
    const needs = proposal.changes.filter((change) => change.kind !== 'mark-processed' && change.sources.includes(marker.target)
      && !(marker.requires ?? []).includes(change.id)).map(({ id }) => id);
    if (needs.length) hints[marker.id] = { needs };
  }
  // Result receipts on the capture, as PARA filing writes them, so reports count the capture as filed: they are
  // Tangrow's own bookkeeping (not accepted from the assistant) and are written only with the result they record.
  // A note's receipt `requires` the note (settling keeps it once the note is created); a task's receipts use hints,
  // as PARA filing does, so a task applied in an earlier batch still satisfies them.
  const ids = new Set(proposal.changes.map(({ id }) => id));
  const unique = (base: string): string => {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : `-${n}`;
      const id = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      if (!ids.has(id) && isSafeId(id)) { ids.add(id); return id; }
    }
  };
  const receipts: Change[] = [];
  for (const marker of proposal.changes) {
    if (marker.kind !== 'mark-processed') continue;
    for (const result of proposal.changes) {
      if ((result.kind !== 'create-note' && result.kind !== 'add-task') || !result.sources.includes(marker.target)) continue;
      const receipt = (key: `tangrow_${string}`, prefix: string): Change => {
        const id = unique(`${prefix}-${result.id}`);
        if (result.kind === 'add-task') hints[id] = { needs: [result.id] };
        return {
          id, kind: 'set-property', target: marker.target, key, value: [plainLink(result.target)], merge: true,
          sources: [marker.target], confidence: result.confidence, reason: result.reason,
          ...(result.kind === 'create-note' ? { requires: [result.id] } : {})
        };
      };
      receipts.push(receipt(RESULTS_FIELD, 'result'));
      if (result.kind === 'add-task') receipts.push(receipt(TASK_RESULTS_FIELD, 'task-result'));
    }
  }
  proposal.changes.push(...receipts);
  proposal.dropped = [...dropped, ...validated.dropped];
  proposal.revisions = Object.fromEntries(sources.map(({ path, revision }) => [path, revision]));
  return { proposal, sources, submissionId, ...(Object.keys(hints).length ? { hints } : {}) };
}
