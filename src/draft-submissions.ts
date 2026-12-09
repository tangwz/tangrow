import { getFrontMatterInfo, parseYaml, TFile, type App } from 'obsidian';
import { captureSourceUrl } from './capture-uri';
import { safeFolder } from './model';

export interface DraftSubmission { id: string; path: string | null; project?: { path: string; notePath: string } }
export interface DraftSubmissions { capture: DraftSubmission | null; writing: DraftSubmission | null }
export type SubmissionKind = 'capture' | 'draft' | 'note';
const recoveryLabels = ['Quick capture', 'Quick add', 'Welcome guide', 'New task', 'External capture'] as const;
export type RecoveryLabel = typeof recoveryLabels[number];
export interface RecoveryDraft { id: string; label: RecoveryLabel; text: string }
export interface StoredRecoveryDraft extends RecoveryDraft {
  submission: DraftSubmission | null;
  /** The original Quick Add note can already exist before a recovery capture is requested. */
  noteSubmission?: DraftSubmission;
  /** The http(s) address an external capture came with; written as the capture's `source`. */
  source?: string;
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function readSubmission(entry: unknown, allowProject = false): DraftSubmission | null {
  if (entry === null || entry === undefined) return null;
  if (typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Saved submission state is invalid.');
  const { id, path, project } = entry as Partial<DraftSubmission>;
  if (typeof id !== 'string' || !uuid.test(id)
    || (path !== null && (typeof path !== 'string' || !path.endsWith('.md') || safeFolder(path) !== path))) throw new Error('Saved submission state is invalid.');
  if (project !== undefined && (!allowProject || path === null || !project || typeof project !== 'object'
    || typeof project.path !== 'string' || safeFolder(project.path) !== project.path
    || typeof project.notePath !== 'string' || !project.notePath.endsWith('.md') || safeFolder(project.notePath) !== project.notePath)) throw new Error('Saved submission state is invalid.');
  return project ? { id, path, project: { path: project.path, notePath: project.notePath } } : { id, path };
}

export function readDraftSubmissions(value: unknown): DraftSubmissions {
  if (value === undefined) return { capture: null, writing: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Saved submission state is invalid.');
  const data = value as Partial<DraftSubmissions>;
  return { capture: readSubmission(data.capture), writing: readSubmission(data.writing, true) };
}

export function readRecoveryDrafts(value: unknown): Map<string, StoredRecoveryDraft> {
  const drafts = new Map<string, StoredRecoveryDraft>();
  if (value === undefined) return drafts;
  if (!Array.isArray(value)) throw new Error('Saved recovery drafts are invalid.');
  for (const entry of value) {
    const { id, label, text, submission } = entry ?? {};
    if (typeof id !== 'string' || !uuid.test(id) || drafts.has(id)
      || !recoveryLabels.some(value => value === label)
      || typeof text !== 'string' || !text) throw new Error('Saved recovery drafts are invalid.');
    const noteSubmission = readSubmission(entry.noteSubmission);
    if (entry.source !== undefined && captureSourceUrl(entry.source) !== entry.source) throw new Error('Saved recovery drafts are invalid.');
    const source = entry.source as string | undefined;
    drafts.set(id, { id, label, text, submission: readSubmission(submission), ...(noteSubmission && { noteSubmission }), ...(source && { source }) });
  }
  return drafts;
}

async function matchesSubmission(app: App, file: TFile, submission: DraftSubmission, kind: SubmissionKind): Promise<boolean> {
  // Read the actual file: the host metadata index can lag a create or rename.
  const info = getFrontMatterInfo(await app.vault.read(file));
  if (!info.exists || !info.frontmatter.includes(submission.id)) return false;
  const fields = parseYaml(info.frontmatter) as Record<string, unknown> | null;
  return fields?.tangrow_submission_id === submission.id && fields.tangrow_kind === kind;
}

export async function findSubmittedNote(app: App, submission: DraftSubmission, kind: SubmissionKind, searchMoved = true): Promise<TFile | null> {
  if (submission.path === null) return null;
  const target = app.vault.getAbstractFileByPath(submission.path);
  if (target instanceof TFile && target.extension === 'md' && await matchesSubmission(app, target, submission, kind)) return target;
  if (!searchMoved) return null;
  // Recovery also handles notes moved after saving, without relying on a ready index.
  for (const file of app.vault.getMarkdownFiles()) {
    if (file !== target && await matchesSubmission(app, file, submission, kind)) return file;
  }
  return null;
}
