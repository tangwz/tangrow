import { TASK_LINE } from '../task-tools';
import { UNDO_WINDOW_MS } from './apply';
import { isMemoryTarget, knownMemorySection, rules } from './memory-patch';
import { readItem } from './record';
import { ENGINE_RUNS_VERSION } from './runs';
import { taskPatch } from './task-patch';
import { isSafeId, safeNotePath } from './validate';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export interface LegacyBotRuns {
  proposals: unknown[];
  changeSets: Record<string, unknown>[];
  recoveryOnly?: true;
}

export function separateLegacyBotRuns(value: unknown): { active: unknown; retained?: LegacyBotRuns } {
  if (!isRecord(value) || value.version !== ENGINE_RUNS_VERSION) return { active: value };
  const legacy = (task: unknown) => isRecord(task) && (task.taskId === 'bot-task-edit' || task.taskId === 'bot-memory');
  const proposals: unknown[] = [];
  const changeSets: Record<string, unknown>[] = [];
  const active = { ...value };
  if (Array.isArray(value.proposals)) {
    active.proposals = value.proposals.filter(entry => {
      if (!isRecord(entry) || !isRecord(entry.proposal) || entry.proposal.source !== 'bot' || !legacy(entry.proposal)) return true;
      proposals.push(structuredClone(entry));
      return false;
    });
  }
  if (Array.isArray(value.changeSets)) {
    active.changeSets = value.changeSets.filter(entry => {
      if (!isRecord(entry) || entry.source !== 'bot' || !legacy(entry.record)) return true;
      changeSets.push(structuredClone(entry));
      return false;
    });
  }
  if (!proposals.length && !changeSets.length) return { active };
  const retained: LegacyBotRuns = { proposals, changeSets };
  if (value.legacyBotRecoveryOnly === true) retained.recoveryOnly = true;
  return { active, retained };
}

function hasTaskEdit(change: Record<string, unknown>) {
  const { kind, line, before, after, action } = change;
  if (kind !== 'edit-task' || !isRecord(action) || typeof before !== 'string' || typeof after !== 'string') return false;
  const match = TASK_LINE.exec(before);
  if (!match?.[4]?.trim() || ![' ', '/'].includes(match[2]!)) return false;
  const edit = action.kind === 'complete' ? { kind: 'status', done: true }
    : action.kind === 'later' ? { kind: 'tag', tag: action.tag, present: true, precise: true }
    : (action.kind === 'plan' || action.kind === 'due') && typeof action.date === 'string'
      ? { kind: 'date', marker: action.kind === 'plan' ? '⏳' : '📅', date: action.date, precise: true } : null;
  return taskPatch(line, before, edit)?.replacement === after;
}

function oneLine(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\r\n\0]/u.test(value);
}

function memoryLine(value: unknown) {
  return oneLine(value) && /^- \S/u.test(value);
}

function memoryRow(row: unknown): row is Record<string, unknown> {
  return isRecord(row) && typeof row.at === 'number' && Number.isSafeInteger(row.at) && row.at >= 0
    && row.before !== row.after && (row.before === null || oneLine(row.before)) && (row.after === null || memoryLine(row.after));
}

function hasMemoryEdit(change: Record<string, unknown>) {
  const { kind, authority, edit } = change;
  if (kind !== 'update-bot-memory' || !isSafeId(authority) || !isRecord(edit)) return false;
  const section = (value: unknown): value is string => oneLine(value) && knownMemorySection(value);
  const project = (value: unknown) => section(value) && value.includes(' · ');
  switch (edit.type) {
    case 'rules':
      return (edit.initial === undefined || edit.initial === true) && Array.isArray(edit.lines)
        && edit.lines.length > 0 && edit.lines.every(memoryLine);
    case 'manual':
      return section(edit.heading) && memoryRow(edit.row) && edit.row.before !== null;
    case 'rename':
      return project(edit.from) && project(edit.to) && edit.from !== edit.to;
    case 'learn':
      return section(edit.heading) && !rules(edit.heading) && isRecord(edit.proof) && oneLine(edit.proof.path)
        && oneLine(edit.proof.line) && Array.isArray(edit.rows) && edit.rows.every(memoryRow) && edit.rows.some(row => row.after);
    default: return false;
  }
}

function retainLegacyUndo(entry: Record<string, unknown>, now: number) {
  if (!oneLine(entry.device) || !isSafeId(entry.proposalId) || !isRecord(entry.record)) return false;
  const { version, id, taskId, taskVersion, state, appliedAt, changes, items, chain, broken } = entry.record;
  if (version !== 1 || taskVersion !== 1 || !isSafeId(id) || typeof appliedAt !== 'string' || !Number.isFinite(Date.parse(appliedAt))
    || !Array.isArray(changes) || !changes.length || !isRecord(items) || !isRecord(chain)
    || !Array.isArray(broken) || !broken.every(path => typeof path === 'string')) return false;
  const memory = taskId === 'bot-memory';
  if (memory ? changes.length !== 1 : taskId !== 'bot-task-edit') return false;
  const ids = new Set<string>();
  let written = false;
  for (const change of changes) {
    if (!isRecord(change) || !isSafeId(change.id) || ids.has(change.id) || change.requires || change.dependsOn
      || !oneLine(change.target) || !safeNotePath(change.target) || change.target.includes('\\')) return false;
    ids.add(change.id);
    const revision = chain[change.target];
    if (revision !== null && typeof revision !== 'string') return false;
    if (memory ? !isMemoryTarget(change.target) || !hasMemoryEdit(change) : !hasTaskEdit(change)) return false;
    const item = readItem(items[change.id]);
    if (!item) return false;
    if (item.status === 'done' && item.undo !== 'done' && item.undo !== 'skipped') written = true;
  }
  if (state === 'applying' || state === 'undoing') return true;
  const elapsed = now - Date.parse(appliedAt);
  return state === 'applied' && written && elapsed >= 0 && elapsed <= UNDO_WINDOW_MS;
}

export function pruneLegacyBotRuns(runs: LegacyBotRuns | undefined, now: number, removing = false): LegacyBotRuns | undefined {
  if (!runs || !removing && !runs.recoveryOnly) return runs;
  const changeSets = runs.changeSets.filter(entry => retainLegacyUndo(entry, now));
  if (!changeSets.length) return undefined;
  if (runs.recoveryOnly && !runs.proposals.length && changeSets.length === runs.changeSets.length) return runs;
  return { proposals: [], changeSets, recoveryOnly: true };
}
