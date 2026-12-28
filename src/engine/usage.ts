// Local usage history is independent of proposals and their retention window.
import { dayKey } from '../model';
import { isAgentId, type AgentId } from './providers/agent-ids';
import { isProviderPresetId, type ModelTier, type ProviderPresetId } from './providers/presets';
import type { ProviderUsage } from './providers/types';
import { providerUsage } from './providers/usage';
import { TASK_IDS, type TaskId } from './registry';

export type UsageProviderId = ProviderPresetId | AgentId | 'openai-compatible';
/** Conversations in the AI panel are recorded under this id instead of an organizing task (docs/AI-WORKSPACE.md 9). */
export const CHAT_USAGE_ID = 'chat';
export type UsageTaskId = TaskId | typeof CHAT_USAGE_ID | 'bot';
/** What a request was for: a conversation or a manually started organizing task. */
export type UsageKind = 'chat' | 'manual' | 'bot';

interface UsageAmounts {
  input: number | null;
  output: number | null;
  costUsd: number | null;
}

export interface UsageRecord extends UsageAmounts {
  at: number;
  provider: UsageProviderId | null;
  tier: ModelTier | null;
  taskId: UsageTaskId | null;
}

export interface LegacyUsage {
  month: string;
  input: number | null;
  output: number | null;
}

export interface UsageTotals extends UsageAmounts {
  runs: number;
  /** Runs for which at least one token count is missing. */
  unknownRuns: number;
  /** Historical monthly totals can lack a field without a known count of runs. */
  legacyPartial?: true;
}

export interface UsageGroup extends UsageTotals { key: string }

export interface UsageSummary {
  total: UsageTotals;
  byProvider: UsageGroup[];
  byKind: UsageGroup[];
  /** Organizing tasks only; conversations are counted under `byKind`. */
  byTask: UsageGroup[];
  byDay: UsageGroup[];
  legacy: (UsageTotals & { month: string }) | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** An old adapter could return zero for missing fields, so only positive legacy counts are known. */
export function readProposalUsage(value: unknown, legacy = false): ProviderUsage | null {
  if (!isRecord(value)) return null;
  return providerUsage(
    value.inputReported === false || (legacy && value.input === 0) ? undefined : value.input,
    value.outputReported === false || (legacy && value.output === 0) ? undefined : value.output,
    value.costUsd
  );
}

export function usageAmounts(usage: ProviderUsage | null): UsageAmounts {
  return {
    input: usage?.inputReported === false ? null : usage?.input ?? null,
    output: usage?.outputReported === false ? null : usage?.output ?? null,
    costUsd: usage?.costUsd ?? null
  };
}

export function completeUsage(first: ProviderUsage | null, next: ProviderUsage | null) {
  if (!first || !next) return first ?? next;
  const before = usageAmounts(first);
  const after = usageAmounts(next);
  return providerUsage(before.input ?? after.input, before.output ?? after.output, before.costUsd ?? after.costUsd);
}

function readUsageRecord(value: unknown): UsageRecord | null {
  if (!isRecord(value) || typeof value.at !== 'number' || !Number.isFinite(new Date(value.at).getTime())) return null;
  const { at, provider, tier, taskId } = value;
  return {
    at,
    provider: isProviderPresetId(provider) || isAgentId(provider) || provider === 'openai-compatible' ? provider : null,
    tier: tier === 'fast' || tier === 'strong' ? tier : null,
    taskId: taskId === CHAT_USAGE_ID || taskId === 'bot' ? taskId : TASK_IDS.find((id) => id === taskId) ?? null,
    ...usageAmounts(providerUsage(value.input, value.output, value.costUsd))
  };
}

export function readUsageLedger(value: unknown): UsageRecord[] {
  if (!Array.isArray(value)) return [];
  return value.map(readUsageRecord).filter((entry) => entry !== null);
}

export function readLegacyUsage(value: unknown): LegacyUsage | null {
  if (!isRecord(value) || typeof value.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/u.test(value.month)) return null;
  const { input, output } = usageAmounts(readProposalUsage(value, true));
  return input === null && output === null ? null : { month: value.month, input, output };
}

function emptyTotals(): UsageTotals {
  return { runs: 0, input: null, output: null, costUsd: null, unknownRuns: 0 };
}

function addKnown(total: number | null, value: number | null): number | null {
  return value === null ? total : (total ?? 0) + value;
}

function addAmounts(total: UsageTotals, entry: UsageAmounts): void {
  total.input = addKnown(total.input, entry.input);
  total.output = addKnown(total.output, entry.output);
  total.costUsd = addKnown(total.costUsd, entry.costUsd);
}

function addRun(total: UsageTotals, entry: UsageRecord): void {
  total.runs++;
  if (entry.input === null || entry.output === null) total.unknownRuns++;
  addAmounts(total, entry);
}

export function monthlyUsage(entries: readonly UsageRecord[], legacy: LegacyUsage | null, now: number): UsageTotals {
  const month = dayKey(now).slice(0, 7);
  const total = emptyTotals();
  for (const entry of entries) {
    if (dayKey(entry.at).slice(0, 7) === month) addRun(total, entry);
  }
  if (legacy?.month === month) {
    addAmounts(total, { ...legacy, costUsd: null });
    if (legacy.input === null || legacy.output === null) total.legacyPartial = true;
  }
  return total;
}

function addGroup(groups: Map<string, UsageGroup>, key: string, entry: UsageRecord): void {
  const group = groups.get(key) ?? { key, ...emptyTotals() };
  addRun(group, entry);
  groups.set(key, group);
}

export function summarizeUsage(entries: readonly UsageRecord[], legacy: LegacyUsage | null): UsageSummary {
  const total = emptyTotals();
  const byProvider = new Map<string, UsageGroup>();
  const byKind = new Map<string, UsageGroup>();
  const byTask = new Map<string, UsageGroup>();
  const byDay = new Map<string, UsageGroup>();
  for (const entry of entries) {
    addRun(total, entry);
    addGroup(byProvider, entry.provider ?? 'unknown', entry);
    const kind: UsageKind = entry.taskId === CHAT_USAGE_ID || entry.taskId === 'bot' ? entry.taskId : 'manual';
    addGroup(byKind, kind, entry);
    if (kind === 'manual') addGroup(byTask, entry.taskId ?? 'unknown', entry);
    addGroup(byDay, dayKey(entry.at), entry);
  }
  return {
    total,
    byProvider: [...byProvider.values()].sort((a, b) => a.key.localeCompare(b.key)),
    byKind: (['chat', 'bot', 'manual'] as const).flatMap((key) => byKind.get(key) ?? []),
    byTask: [...byTask.values()].sort((a, b) => a.key.localeCompare(b.key)),
    byDay: [...byDay.values()].sort((a, b) => b.key.localeCompare(a.key)),
    legacy: legacy ? { ...emptyTotals(), ...legacy } : null
  };
}
