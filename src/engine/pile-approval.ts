// Only the selected changes cross from the device-local preview into engine history.
import type { ChangeSetRecord } from './types';
import type { EngineRuntime } from './runtime';
import type { prepareBackgroundProposal } from './background-organize';
import { withNeeds } from './registry';
import { validateChanges, type ValidationHost } from './validate';
import { RECEIPT_KEYS } from './risk';

type Prepared = Awaited<ReturnType<typeof prepareBackgroundProposal>>;
export interface PileApproval {
  prepared: Prepared;
  selected: string[];
  edits: Array<{ id: string; body: string } | { id: string; text: string }>;
  checkpoint: string;
  retry?: boolean;
  valid(): boolean;
}

export function reviewedChanges(input: PileApproval, host: ValidationHost) {
  const { proposal, plan, hints } = input.prepared;
  const card = proposal.taskId === 'distill-cards';
  const invalid = () => new Error('Invalid review selection.');
  if ((!card && proposal.taskId !== 'para-file') || proposal.taskId !== plan.taskId
    || plan.titleOnly?.length || plan.sources.some(source => source.suspicious)
    || (card && input.selected.length !== 1)) throw invalid();
  const selected = new Set(input.selected);
  const changes = structuredClone(proposal.changes.filter(change => selected.has(change.id)));
  if (!changes.length || changes.length !== input.selected.length) throw invalid();
  for (const change of changes) {
    const source = plan.sources.find(note => note.path === change.sources[0]);
    if (!source || !source.revision || proposal.revisions[source.path] !== source.revision) throw invalid();
    if (card) {
      if (change.kind !== 'create-note' || change.fields.tangrow_kind !== 'card'
        || change.fields.tangrow_origin !== 'ai' || change.fields.tangrow_stage !== 'seed') throw invalid();
    } else {
      // A capture, its receipts and its processed marker are one approval.
      if (proposal.changes.some(c => c.sources[0] === source.path && !selected.has(c.id))) throw invalid();
      if (source.role === 'inbox-note') {
        if (change.target !== source.path || change.kind !== 'set-property' || change.key !== 'tangrow_project') throw invalid();
      } else if (source.role !== 'inbox-item' || !(
        (change.kind === 'create-note' && change.fields.tangrow_kind === 'note')
        || (change.kind === 'add-task' && plan.targets.some(t => t.path === change.target && t.role === 'task-target'))
        || (change.target === source.path && (change.kind === 'mark-processed'
          || (change.kind === 'set-property' && change.merge && RECEIPT_KEYS.includes(change.key)))))) throw invalid();
    }
  }
  for (const edit of input.edits) {
    const change = changes.find(c => c.id === edit.id);
    if (change?.kind === 'create-note' && 'body' in edit && edit.body.trim()) change.body = edit.body;
    else if (change?.kind === 'add-task' && 'text' in edit && edit.text.trim()) change.text = edit.text.replace(/\s+/gu, ' ').trim();
    else throw invalid();
  }
  const checked = validateChanges(changes, plan, host);
  if (checked.dropped.length || checked.changes.length !== changes.length) throw invalid();
  const fixed = withNeeds(checked.changes, hints);
  if (fixed.some(change => change.requires?.some(id => !selected.has(id)))) throw invalid();
  return { ...proposal, changes: fixed };
}

export function retryablePile(record: ChangeSetRecord) {
  const items = Object.values(record.items);
  return record.state === 'applied' && items.some(item => item.pause === 'error')
    && items.every(item => item.status === 'paused' && (item.pause === 'dependency' || (item.pause === 'error' && item.openDenied)));
}

/** Keep card receipts and undo on the same device and in the same history as approval. */
export function pileHistory(engine: Pick<EngineRuntime, 'changeSet' | 'ownDevice' | 'undoable' | 'undo'>) {
  const localPile = (id: string) => {
    const entry = engine.changeSet(id);
    return entry?.source === 'bot' && engine.ownDevice(entry)
      && ['para-file', 'distill-cards'].includes(entry.record.taskId) ? entry : undefined;
  };
  return {
    checkpoint(id: string) {
      const entry = localPile(id);
      if (!entry) return;
      const { record, proposalId } = entry;
      if (record.state === 'applying' || record.state === 'undoing') throw new Error('Recovery pending.');
      const items = Object.entries(record.items);
      const undo: 'kept' | 'undone' | undefined = record.state === 'undone'
        ? items.some(([, item]) => item.undo === 'skipped') ? 'kept' : 'undone' : undefined;
      return { proposalId, result: { changeSetId: id, retryable: retryablePile(record), summary: {
        done: items.filter(([, item]) => item.status === 'done').map(([key]) => key),
        paused: items.filter(([, item]) => item.status === 'paused').map(([id]) => ({ id }))
      } }, undo };
    },
    canUndo(id: string) {
      const entry = localPile(id);
      return !!entry && engine.undoable(entry);
    },
    undo(id: string) {
      if (!localPile(id)) throw new Error('No local credential.');
      return engine.undo(id);
    }
  };
}
