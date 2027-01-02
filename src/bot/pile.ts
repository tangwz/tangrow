import type { prepareBackgroundProposal } from '../engine/background-organize';
import type { DecisionResult, PilePort } from './host';
import { RECEIPT_KEYS, riskOf } from '../engine/risk';
import type { Change, CreateNoteChange } from '../engine/types';

export type Prepared = Awaited<ReturnType<typeof prepareBackgroundProposal>>;
/** Called by the owner host before requesting a proposal. The host owns durable
 * version history (including rejections) and serializes the check with admission. */
export function cardDraftStatus(markedCards: number, alreadyReviewedOrPrepared: boolean) {
  if (alreadyReviewedOrPrepared) return 'already-seen';
  return markedCards >= 10 ? 'rewrite-first' : 'ready';
}

export type Edit = { id: string; body: string } | { id: string; text: string };
export interface Decision {
  proposalId: string;
  /** Stable per item, including a rejected card. Never dismiss its siblings. */
  item: string;
  selected: string[];
  edits: Edit[];
  retry?: string;
}

export type PileLog = Omit<Decision, 'edits' | 'retry'> & { skip?: true; checkpoint?: string; result?: DecisionResult; undo?: 'undone' | 'kept' };

/** The owner host stages validated proposals. It must bind decisions to the original
 * revisions/grant, serialize across windows and deduplicate retries by proposal + item.
 * Empty selection declines this item. A failed call without a definitive outcome must
 * reconcile the engine checkpoint before allowing another apply. */
export interface PileHost {
  available(proposalId: string): boolean;
  skip?(proposalId: string): Promise<void>;
  decide(decision: Decision): Promise<DecisionResult>;
  canUndo(changeSetId: string): boolean;
  undo: PilePort['undo'];
}

interface Card { kind: 'card'; proposalId: string; card: CreateNoteChange }
interface Filing { kind: 'filing'; proposalId: string; rows: FilingRow[] }
export interface FilingRow { plain: boolean; path: string; changes: Change[]; checked: boolean }
type Item = Card | Filing;
export interface Receipt {
  id: string;
  kind: Item['kind'];
  target: string;
  count: number;
  partialWrites?: number;
  plain: boolean;
  state: 'applied' | 'partial' | 'undone' | 'kept' | 'failed';
}

function itemsOf(prepared: readonly Prepared[]): Item[] {
  const cards: Card[] = [];
  const ids = new Set<string>();
  let filing: Filing | undefined;
  for (const { proposal, plan, hints } of prepared) {
    const { id: proposalId, changes } = proposal;
    if (!proposalId || ids.has(proposalId) || plan.taskId !== proposal.taskId
      || new Set(changes.map(change => change.id)).size !== changes.length
      || plan.sources.some(source => source.suspicious) || plan.titleOnly?.length) throw new Error('Invalid pile context.');
    ids.add(proposalId);
    if (proposal.taskId === 'distill-cards') {
      for (const change of changes) {
        // Marking a capture processed is never part of accepting a single card.
        if (change.kind === 'mark-processed') continue;
        if (change.kind !== 'create-note' || change.fields.tangrow_kind !== 'card'
          || change.fields.tangrow_origin !== 'ai' || change.fields.tangrow_stage !== 'seed'
          || change.requires?.length || hints?.[change.id]?.needs?.length) {
          throw new Error('Cards must be independent.');
        }
        cards.push({ kind: 'card', proposalId, card: change });
      }
      continue;
    }
    if (proposal.taskId !== 'para-file' || filing) throw new Error('Expected one filing batch.');
    const rows: FilingRow[] = [];
    for (const source of plan.sources) {
      const group = changes.filter(change => change.sources[0] === source.path);
      if (!group.length) continue;
      const plain = source.role === 'inbox-note';
      if (plain ? group.length !== 1 || group[0]?.kind !== 'set-property' || group[0].key !== 'tangrow_project'
        : source.role !== 'inbox-item') throw new Error('Invalid filing source.');
      if (!plain && group.some(change => {
        switch (change.kind) {
          case 'create-note': return change.fields.tangrow_kind !== 'note';
          case 'add-task': return false;
          case 'mark-processed': return change.target !== source.path;
          case 'set-property': return change.target !== source.path || !change.merge || !RECEIPT_KEYS.includes(change.key);
          default: return true;
        }
      })) throw new Error('Unexpected filing change.');
      const local = new Set(group.map(change => change.id));
      if (group.some(change => [...change.requires ?? [], ...hints?.[change.id]?.needs ?? []].some(id => !local.has(id)))) {
        throw new Error('Filing rows must be independent.');
      }
      rows.push({ plain, path: source.path, changes: group, checked: !plain &&
        group.every(change => riskOf(change) === 'low' && change.confidence !== 'low') });
    }
    if (rows.length > 8 || rows.flatMap(row => row.changes).length !== changes.length) throw new Error('Invalid filing batch.');
    if (rows.length) filing = { kind: 'filing', proposalId, rows };
  }
  return filing ? [...cards, filing] : cards;
}

/** One controller per pile, shared by the brief and conversation. Views may detach
 * during an action. No callback automatically advances to the next write. */
export class Pile {
  private readonly items: Item[];
  private index = 0;
  private readonly listeners = new Set<() => void>();
  private readonly history: Receipt[] = [];
  // Keep destinations out of archived receipts. A pile has at most one filing group.
  private readonly filingChanges: Pick<Change, 'kind' | 'target'>[] = [];
  get partialFiling(): readonly Pick<Change, 'kind' | 'target'>[] { return this.filingChanges; }
  private locked = false;
  private issue?: 'decision' | 'undo';
  private paused = false;
  private retryId?: string;
  get retryCheckpoint() { return this.retryId; }
  constructor(prepared: readonly Prepared[], private readonly host: PileHost, archived: Receipt[] = []) {
    this.history.push(...structuredClone(archived));
    this.items = itemsOf(structuredClone(prepared));
  }
  get current() { return this.items[this.index]; }
  get hasFiling() { return this.items.some(item => item.kind === 'filing'); }
  get position() { return this.index + 1; }
  get total() { return this.items.length || this.history.length; }
  get receipts(): readonly Readonly<Receipt>[] { return this.history; }
  // A paused decision may have advanced the cursor without a durable write.
  get reviewed() { return !this.current && !this.paused && this.history.length > 0; }
  get busy() { return this.locked; }
  get error() { return this.issue ?? (this.paused ? 'paused' : undefined); }
  get available() { return !!this.current && this.host.available(this.current.proposalId); }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  /** Refresh on authorization changes or expiry, including after an external undo. */
  refresh() { this.notify(); }
  private notify() {
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.error('Pile view update failed', error); }
    }
  }

  choose(item: Item, row: FilingRow, checked: boolean) {
    if (!this.locked && !this.retryId && item === this.current && item.kind === 'filing' && item.rows.includes(row)) {
      row.checked = checked;
      this.notify();
    }
  }

  async decide(item: Item, accept: boolean, edits: Edit[] = []) {
    if (this.locked || item !== this.current) return;
    if (!this.available) {
      // Persist the skip without exposing an expired proposal to the writer.
      if (!accept) {
        this.locked = true;
        try {
          await this.host.skip?.(item.proposalId);
          this.skipUnavailable(item.proposalId);
          this.issue = undefined;
        } catch { this.issue = 'decision'; }
        finally { this.locked = false; }
      }
      this.notify();
      return;
    }
    const rows = item.kind === 'filing' ? item.rows.filter(row => row.checked) : [];
    const changes = !accept ? [] : item.kind === 'card' ? [item.card] : rows.flatMap(row => row.changes);
    if (accept && !changes.length) return;
    if (edits.some(edit => !changes.some(change => change.id === edit.id && ('body' in edit
      ? change.kind === 'create-note' && edit.body.trim() : change.kind === 'add-task' && edit.text.trim())))) return;
    this.locked = true;
    this.issue = undefined;
    try {
      this.notify();
      const result = await this.host.decide({ proposalId: item.proposalId,
        item: item.kind === 'card' ? item.card.id : 'filing', selected: changes.map(change => change.id), edits, retry: this.retryId });
      if (accept && !result) throw new Error('No decision receipt.');
      this.record(item, changes, rows, result);
    } catch { this.issue = 'decision'; }
    finally { this.locked = false; this.notify(); }
  }

  skipUnavailable(proposalId: string) {
    if (this.current?.proposalId !== proposalId) throw new Error('Stale skip.');
    this.retryId = undefined;
    while (this.current?.proposalId === proposalId) this.index++;
  }

  /** Read-only replay of the device journal. Never calls decide or applies an edit. */
  replay(log: PileLog[], port: Pick<PilePort, 'checkpoint'>) {
    for (const entry of log) {
      if (entry.skip) { this.skipUnavailable(entry.proposalId); continue; }
      // An interrupted approval with no durable outcome is paused, never resent.
      const receipt = entry.checkpoint && port.checkpoint(entry.checkpoint);
      if (receipt && receipt.proposalId !== entry.proposalId) throw new Error('Checkpoint mismatch.');
      const result = receipt ? receipt.result : entry.result ?? (entry.checkpoint
        ? { changeSetId: entry.checkpoint, summary: { done: [], paused: entry.selected.map(id => ({ id })) } } : null);
      // Older journals may already have advanced past a failed item.
      const retryable = entry === log.at(-1) && !entry.result?.summary.done.length && receipt && receipt.result?.retryable;
      this.restore(entry, result && { ...result, retryable: !!retryable }, receipt && receipt.undo || entry.undo);
    }
  }

  private restore(decision: PileLog, result: DecisionResult, undo?: 'undone' | 'kept') {
    const item = this.current;
    if (!item || item.proposalId !== decision.proposalId || decision.item !== (item.kind === 'card' ? item.card.id : 'filing')) {
      throw new Error('Invalid decision journal.');
    }
    const rows = item.kind === 'filing' ? item.rows.filter(row => row.changes.some(c => decision.selected.includes(c.id))) : [];
    const changes = item.kind === 'card' ? [item.card] : rows.flatMap(row => row.changes);
    this.record(item, changes, rows, result);
    const last = this.history.at(-1);
    if (undo && last && result?.changeSetId === last.id) last.state = undo;
  }

  private record(item: Item, changes: Change[], rows: FilingRow[], result: DecisionResult) {
    this.retryId = undefined;
    if (result) {
      if (result.retryable && !result.summary.done.length) {
        this.retryId = result.changeSetId;
        if (item.kind === 'filing') for (const row of item.rows) row.checked = rows.includes(row);
        return;
      }
      const { done, paused } = result.summary;
      const partial = paused.length > 0 || changes.some(change => !done.includes(change.id));
      if (partial) this.paused = true;
      if (partial && item.kind === 'filing') {
        for (const { id, kind, target } of changes) {
          if (done.includes(id)) this.filingChanges.push({ kind, target });
        }
      }
      if (done.length) this.history.push({
        ...(this.filingChanges.length ? { partialWrites: this.filingChanges.length } : {}),
        kind: item.kind, plain: rows.some(row => row.plain), id: result.changeSetId, state: partial ? 'partial' : 'applied',
        target: item.kind === 'card' ? item.card.target : '',
        count: item.kind === 'card' ? 1 : rows.filter(row => row.changes.every(change => done.includes(change.id))).length
      });
    }
    this.index++;
  }

  canUndo(receipt: Readonly<Receipt>) {
    return this.history.includes(receipt) && receipt.state !== 'undone' && receipt.state !== 'kept'
      && this.host.canUndo(receipt.id);
  }

  async undo(one?: Readonly<Receipt>) {
    if (this.locked || this.available) return;
    this.locked = true;
    this.issue = undefined;
    try {
      this.notify();
      for (const receipt of [...this.history].reverse()) {
        if (one && receipt !== one) continue;
        if (!this.canUndo(receipt)) {
          if (receipt.state !== 'undone' && receipt.state !== 'kept') this.issue = 'undo';
          continue;
        }
        try {
          const result = await this.host.undo(receipt.id);
          receipt.state = result.skipped.length ? 'kept' : result.undone.length ? 'undone' : 'failed';
        } catch { receipt.state = 'failed'; }
        if (receipt.state === 'failed') this.issue = 'undo';
      }
    } finally { this.locked = false; this.notify(); }
  }
}
