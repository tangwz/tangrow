import { previousDayKey } from '../../model';
import { dateInputValue } from '../../task-lists';
import type { BotHost } from '../host';
import { isOwnerTransaction, localRecord, type SharedTransaction } from './database';

const record = localRecord(['trial-counts', 'v1']);
const uuid = (s: string) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(s);
type Choice = 'none' | 'accept' | 'edit' | 'reject';
type Brief = { kind: 'brief'; day: string; opened: boolean };
type Draft = { kind: 'draft'; day: string; id: string; opened: boolean; filed: boolean; partial?: true };
type Step = { kind: 'step'; day: string; id: string; shown: boolean; choice: Choice; previous?: Choice; receipt?: string };
type Row = Brief | Draft | Step;

export type TrialEvent =
  | { kind: 'brief' | 'openBrief'; day: string }
  | { kind: 'supersede' | 'draft' | 'partial' | 'confirmDraft' | 'openDraft' | 'file' | 'unfile' | 'offer' | 'show' | 'edit' | 'reject' | 'restore' | 'keep'; id: string }
  | { kind: 'accept'; id: string; receipt?: string }
  | { kind: 'adding'; id: string; receipt: string }
  | { kind: 'undoAccept' | 'added'; receipt: string }
  | { kind: 'move'; id: string; next: string };

export interface TrialSummary {
  briefs: [number, number];
  drafts: [number, number, number];
  steps: [number, number, number, number];
}

function valid(row: Row) {
  if (!row || typeof row.day !== 'string' || !dateInputValue(row.day)) return false;
  const only = (...keys: string[]) => Object.keys(row).every(k => k === 'day' || k === 'kind' || keys.includes(k));
  if (row.kind === 'brief') return only('opened') && typeof row.opened === 'boolean';
  if (!uuid(row.id)) return false;
  if (row.kind === 'draft') return only('id', 'partial', 'opened', 'filed')
    && (row.partial === undefined || row.partial === true) && typeof row.opened === 'boolean' && typeof row.filed === 'boolean';
  const choice = (value: Choice) => ['none', 'accept', 'edit', 'reject'].includes(value);
  return row.kind === 'step' && only('id', 'shown', 'choice', 'previous', 'receipt')
    && typeof row.shown === 'boolean' && choice(row.choice)
    && (row.previous === undefined || choice(row.previous)) && (row.receipt === undefined || uuid(row.receipt));
}

function apply(rows: Row[], today: string, event: TrialEvent) {
  if ('day' in event) {
    const brief = rows.find(r => r.kind === 'brief' && r.day === event.day);
    if (event.kind === 'brief' && !brief && event.day === today) rows.push({ kind: 'brief', day: today, opened: false });
    if (event.kind === 'openBrief' && brief?.kind === 'brief') brief.opened = true;
    return;
  }
  if (!('id' in event)) {
    if (!uuid(event.receipt)) return;
    const step = rows.find(r => r.kind === 'step' && r.receipt === event.receipt);
    if (step?.kind === 'step') {
      if (event.kind === 'added') step.choice = 'accept';
      else {
        step.choice = 'none';
        delete step.receipt;
      }
    }
    return;
  }
  if (!uuid(event.id)) return;
  if (event.kind === 'supersede') {
    // Only the latest edition retains the existing random assignment ID. Earlier
    // deliveries keep their own day and totals, with no link to the next edition.
    for (const row of rows) if (row.kind !== 'brief' && row.id === event.id) row.id = crypto.randomUUID();
    return;
  }
  const draftEvent = ['draft', 'partial', 'confirmDraft', 'openDraft', 'file', 'unfile'].includes(event.kind);
  const row = rows.find(r => r.kind === (draftEvent ? 'draft' : 'step') && r.id === event.id);
  if (!row) {
    // Views and late callbacks can only update existing deliveries, never backfill an old one.
    if (event.kind === 'partial') rows.push({ kind: 'draft', day: today, id: event.id, opened: false, filed: false, partial: true });
    if (event.kind === 'draft') rows.push({ kind: 'draft', day: today, id: event.id, opened: false, filed: false });
    if (event.kind === 'offer') rows.push({ kind: 'step', day: today, id: event.id, shown: false, choice: 'none' });
  } else if (row.kind === 'draft') {
    if (row.partial) {
      if (event.kind === 'confirmDraft') { delete row.partial; row.day = today; }
      return;
    }
    if (event.kind === 'openDraft') row.opened = true;
    if (event.kind === 'file' || event.kind === 'unfile') row.filed = event.kind === 'file';
  } else if (row.kind === 'step') {
    if (event.kind === 'move' && uuid(event.next)) row.id = event.next;
    if (event.kind === 'show' && !row.shown) { row.day = today; row.shown = true; }
    if (!row.shown) return;
    if (event.kind === 'keep') row.previous = row.choice;
    if ((event.kind === 'accept' || event.kind === 'adding') && row.choice === 'none') {
      if (event.kind === 'accept') row.choice = 'accept';
      if (event.receipt && uuid(event.receipt)) row.receipt = event.receipt;
    } else if (event.kind === 'edit' || event.kind === 'reject') {
      row.previous = row.choice;
      row.choice = event.kind;
      delete row.receipt;
    } else if (event.kind === 'restore' && row.previous) {
      row.choice = row.previous;
      delete row.previous;
    }
  }
}

function total(rows: Row[]): TrialSummary | undefined {
  const briefs = rows.filter(r => r.kind === 'brief');
  const drafts = rows.filter(r => r.kind === 'draft').filter(d => !d.partial);
  const steps = rows.filter(r => r.kind === 'step').filter(r => r.shown);
  if (!briefs.length && !drafts.length && !steps.length) return;
  return {
    briefs: [briefs.length, briefs.filter(b => b.opened).length],
    drafts: [drafts.length, drafts.filter(d => d.opened).length, drafts.filter(d => d.filed).length],
    steps: [steps.length, steps.filter(s => s.choice === 'accept').length, steps.filter(s => s.choice === 'edit').length,
      steps.filter(s => s.choice === 'reject').length]
  };
}

function update(value: unknown, save: (next: unknown) => void, today: string, events: TrialEvent[]) {
  if (!dateInputValue(today) || (value !== undefined && (!Array.isArray(value) || !value.every(valid)))) return;
  let earliest = today;
  for (let i = 1; i < 14; i++) earliest = previousDayKey(earliest);
  const original: Row[] = value ?? [];
  const before = JSON.stringify(original);
  const rows = original.filter(r => earliest <= r.day && r.day <= today);
  for (const event of events) apply(rows, today, event);
  if (before !== JSON.stringify(rows)) save(rows.length ? rows : undefined);
  return rows;
}

/** Successful deliveries and their receipts share a commit. Never overwrite damaged or newer data. */
const staged = new WeakMap<object, TrialEvent[]>();
export function stageTrial(shared: SharedTransaction, today: string, events: TrialEvent[]) {
  if (!events.length || !isOwnerTransaction(shared)) return;
  // Two reads queued before the first put would both see the old value.
  const batch = staged.get(shared.transaction);
  if (batch) { batch.push(...events); return; }
  const pending = events.slice();
  staged.set(shared.transaction, pending);
  record.stage(shared, (value, save) => {
    staged.delete(shared.transaction);
    update(value, save, today, pending);
  });
}

export async function recordTrial(host: BotHost, current: () => boolean, events: TrialEvent[]) {
  if (!host.ownerTrial) throw new Error('Trial data unavailable');
  const vault = host.vaultId();
  let rows: Row[] | undefined;
  await record.update(host, () => host.vaultId() === vault && current(), (value, save) => {
    rows = update(value, save, host.today(), events);
  });
  if (!rows || host.vaultId() !== vault || !current()) throw new Error('Trial data unavailable');
  return total(rows);
}

export function readTrial(host: BotHost, current: () => boolean) {
  return recordTrial(host, current, []);
}
