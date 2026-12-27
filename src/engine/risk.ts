// Risk tiers and default selection in the review list (docs/AI-ENGINE.md section 6, items 8–9).

import type { Change, ContextPlan } from './types';

export type RiskTier = 'low' | 'medium' | 'high';

/**
 * Capture receipt lists: merging a result link into them only adds an entry (undo removes it again), the same
 * bookkeeping manual capture processing does, so they rank with `mark-processed` instead of other property writes.
 */
export const RECEIPT_KEYS: readonly string[] = ['tangrow_capture_results', 'tangrow_capture_task_results'];

export interface RiskContext {
  /** Path of today's Journal, if any; appends there count as low risk. */
  todayJournal?: string;
}

export function riskOf(change: Change, context: RiskContext = {}): RiskTier {
  switch (change.kind) {
    case 'create-note':
    case 'add-task':
      return 'low';
    case 'append-section':
      return change.dependsOn || (context.todayJournal !== undefined && change.target === context.todayJournal) ? 'low' : 'medium';
    case 'add-connection':
    case 'mark-processed':
      return 'medium';
    case 'set-property':
      if (change.dependsOn) return 'low';
      return change.merge && RECEIPT_KEYS.includes(change.key) ? 'medium' : 'high';
    case 'update-bot-memory':
    case 'edit-task':
    case 'update-managed-block':
      return 'high';
  }
}

export function suspiciousSources(plan: Pick<ContextPlan, 'sources'>): Set<string> {
  return new Set(plan.sources.filter((source) => source.suspicious).map((source) => source.path));
}

/** Whether a change starts checked. The model's confidence never overrides the tier. */
export function defaultSelected(change: Change, suspicious: ReadonlySet<string>, context: RiskContext = {}): boolean {
  if (change.sources.some((source) => suspicious.has(source))) return false;
  const tier = riskOf(change, context);
  if (tier === 'high') return false;
  if (tier === 'medium') return change.confidence === 'high';
  return change.confidence !== 'low';
}

/**
 * Applies dependency rules to a selection: selecting a change selects the creations it requires,
 * and an unselected creation unselects everything that requires it (including changes that link to it).
 */
export function closeSelection(changes: readonly Change[], selected: ReadonlySet<string>, toggled?: { id: string; on: boolean }): Set<string> {
  const next = new Set(selected);
  const byId = new Map(changes.map((change) => [change.id, change]));
  if (toggled) {
    if (toggled.on) {
      // Bring in prerequisites transitively (creations may link to other creations).
      const pending = [toggled.id];
      while (pending.length) {
        const id = pending.pop()!;
        if (next.has(id) && id !== toggled.id) continue;
        next.add(id);
        pending.push(...(byId.get(id)?.requires ?? []).filter((required) => !next.has(required)));
      }
    } else next.delete(toggled.id);
  }
  // Drop anything whose prerequisites are missing, until nothing else changes.
  for (let changed = true; changed;) {
    changed = false;
    for (const change of changes) {
      if (next.has(change.id) && (change.requires ?? []).some((id) => !next.has(id))) { next.delete(change.id); changed = true; }
    }
  }
  return next;
}
