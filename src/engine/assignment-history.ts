import { revisionOfParts } from './revision';
import type { AssignmentAction } from './assignment';
import { WriteConflict } from './apply';
import { pruneRuns, type EngineRuns } from './runs';

type OverviewFile = { stat: { ctime: number } };
const overviewFiles = new WeakMap<AssignmentReceipt, OverviewFile>();

// Only the credential travels with engine data. Text and task identity stay on this device.
export interface AssignmentReceipt {
  id: string;
  device: string;
  at: number;
  digest: string;
  /** null while creation has not returned a file; absent on legacy receipts. */
  overviewCreated?: number | null;
  reverting?: true;
  /** A spent inverse is ordinary bounded history, never a second approval. */
  reverted?: true;
}

export function receipt(value: unknown): value is AssignmentReceipt {
  const r = value as AssignmentReceipt;
  return !!r && typeof r.id === 'string' && /^[a-f0-9-]{36}$/u.test(r.id)
    && typeof r.device === 'string' && Number.isSafeInteger(r.at)
    && typeof r.digest === 'string' && /^r:[a-f0-9]{64}$/u.test(r.digest)
    && (r.overviewCreated == null || Number.isFinite(r.overviewCreated))
    && (r.reverting === undefined || r.reverting === true)
    && (r.reverted === undefined || (r.reverted === true && r.reverting === true));
}

function fingerprint(action: AssignmentAction) {
  const { line: _line, ...patch } = action.patch;
  const text = 'lines' in action
    ? JSON.stringify(['split', action.patch.path, action.patch.line, action.patch.tag, action.overview, action.lines, action.snapshot])
    : JSON.stringify([patch, 'output' in action ? action.output : null]);
  return revisionOfParts(null, text, text);
}

export function history(runs: EngineRuns, device: string, now: () => number, save: () => Promise<void>) {
  const find = (id: string) => pruneRuns(runs, now()).assignmentReceipts?.find(r => r.device === device && r.id === id);
  async function store(next: AssignmentReceipt) {
    const previous = runs.assignmentReceipts;
    runs.assignmentReceipts = [...(previous ?? []).filter(r => r.device !== device || r.id !== next.id), next];
    try {
      runs.assignmentReceipts = pruneRuns(runs, now()).assignmentReceipts;
      if (!next.reverted && !find(next.id)) throw new WriteConflict();
      await save();
    } catch (error) { runs.assignmentReceipts = previous; throw error; }
  }
  return {
    find,
    async finish(action: AssignmentAction) {
      if (!action.receipt || !['undo', 'unfile', 'undo-split', 'check-undo', 'check-unfile'].includes(action.kind)) return;
      const saved = find(action.receipt);
      if (!saved?.reverting || saved.reverted || saved.digest !== fingerprint(action)) return;
      await store({ ...saved, reverted: true });
    },
    async authorize(action: AssignmentAction, absent = false, file?: OverviewFile | null) {
      const id = action.receipt;
      if (!id) throw new WriteConflict();
      const digest = fingerprint(action);
      const saved = find(id);
      if (saved && (saved.reverted || saved.digest !== digest)) throw new WriteConflict();
      if (action.kind === 'split' || action.kind === 'start' || action.kind === 'collect') {
        if (saved?.reverting || (!absent && action.kind === 'collect' && !saved)) throw new WriteConflict();
        const next: AssignmentReceipt = { device, id, at: now(), digest };
        if (action.kind === 'start' && action.patch.append && file !== undefined) {
          if (saved) throw new WriteConflict();
          next.overviewCreated = file === null ? null : file.stat.ctime;
          if (file) overviewFiles.set(next, file);
        }
        if (!receipt(next)) throw new WriteConflict();
        if (!saved) await store(next);
        if (next.overviewCreated === null) return {
          async bind(created: OverviewFile) {
            if (!Number.isFinite(created.stat.ctime)) throw new WriteConflict();
            const bound = { ...next, overviewCreated: created.stat.ctime };
            overviewFiles.set(bound, created);
            await store(bound);
          }
        };
      } else {
        if (!saved) throw new WriteConflict();
        if (action.kind === 'undo' && action.patch.append) {
          const original = overviewFiles.get(saved);
          if (saved.reverting || (original && original !== file)
            || (saved.overviewCreated !== undefined && (!file || saved.overviewCreated !== file.stat.ctime))) throw new WriteConflict();
          // Once the row is removed, an identical row may be a new manual edit.
          // Spend the receipt before writing; only a proven refusal can restore it.
          await store({ ...saved, reverting: true, reverted: true });
          return { release: () => store(saved) };
        }
        if (!saved.reverting) await store({ ...saved, reverting: true });
      }
      return !!saved?.reverting;
    }
  };
}
