import { readAiModel } from './ai';
import { validateEndpoint } from './engine/providers/openai-compatible';
import { AGENT_IDS, isAgentId } from './engine/providers/agent-ids';
import { isProviderPresetId, PROVIDER_PRESET_IDS, PROVIDER_PRESETS, readProviderModel } from './engine/providers/presets';
import { isFlomoDay } from './flomo';
import { DEFAULT_SETTINGS, HABIT_GOAL_MAX, type FocusSession, type HabitGoal, type Settings } from './types';

export function safeFolder(value: string): string {
  const path = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!path || path.startsWith('/') || /[\u0000-\u001f:*?"<>|]/.test(path) || path.split('/').some((part) => !part || part.startsWith('.'))) {
    throw new Error('Use a relative vault folder without hidden or parent segments.');
  }
  return path;
}

export function safeTitle(value: string): string {
  const title = value.trim().replace(/\.md$/i, '');
  if (!title || title.startsWith('.') || title.length > 140 || /[\u0000-\u001f/\\:*?"<>|#\[\]^]/.test(title) || /[. ]$/.test(title)) {
    throw new Error('Use a title of 1-140 characters without path or link punctuation.');
  }
  return title;
}

export function inFolder(path: string, folder: string): boolean {
  return path.startsWith(`${folder}/`);
}

/** The calendar day before a `YYYY-MM-DD` key; counted in days, so a daylight-saving change cannot skip one. */
export function previousDayKey(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, date! - 1)).toISOString().slice(0, 10);
}

export function dayKey(time = Date.now()): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function recentDays(count: number, time = Date.now()): string[] {
  const date = new Date(time);
  date.setHours(12, 0, 0, 0);
  return Array.from({ length: count }, (_, index) => {
    const next = new Date(date);
    next.setDate(date.getDate() - count + 1 + index);
    return dayKey(next.getTime());
  });
}

export function streak(days: ReadonlySet<string>, time = Date.now()): number {
  const date = new Date(time);
  date.setHours(12, 0, 0, 0);
  if (!days.has(dayKey(date.getTime()))) date.setDate(date.getDate() - 1);
  let count = 0;
  while (days.has(dayKey(date.getTime()))) {
    count++;
    date.setDate(date.getDate() - 1);
  }
  return count;
}

export function readHabitGoal(value: unknown): HabitGoal | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { period, count } = value as Partial<HabitGoal>;
  if (period !== 'week' && period !== 'month' && period !== 'year') return undefined;
  return Number.isInteger(count) && count! >= 1 && count! <= HABIT_GOAL_MAX[period] ? { period, count: count! } : undefined;
}

export function readSettings(value: unknown): Settings {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const result = { ...DEFAULT_SETTINGS, journalFormats: { ...DEFAULT_SETTINGS.journalFormats }, journalTemplates: { ...DEFAULT_SETTINGS.journalTemplates }, habits: [], reportExcludedFolders: [], enginePreviewedTasks: [], aiExcludedFolders: [] } as Settings;
  if (raw.language === 'en' || raw.language === 'zh-CN') result.language = raw.language;
  const folders = ['supportFolder', 'inboxFolder', 'projectFolder', 'areaFolder', 'resourcesFolder', 'archiveFolder', 'journalFolder', 'cardFolder'] as const;
  for (const key of folders) {
    if (typeof raw[key] !== 'string') continue;
    try { result[key] = safeFolder(raw[key]); } catch { /* Keep the safe default for invalid persisted data. */ }
  }
  if (raw.cardFolder === undefined && result.supportFolder.normalize('NFC').toLowerCase() === DEFAULT_SETTINGS.cardFolder.toLowerCase()) {
    result.cardFolder = `${DEFAULT_SETTINGS.cardFolder}-Cards`;
  }
  if (typeof raw.wikiFolder === 'string' && raw.wikiFolder.trim()) {
    try { result.wikiFolder = safeFolder(raw.wikiFolder); } catch { /* Keep the default subfolder. */ }
  }
  if (typeof raw.taskOverviewPath === 'string') {
    try { result.taskOverviewPath = safeFolder(raw.taskOverviewPath); } catch { /* Keep the existing Tasks note default. */ }
  }
  if (typeof raw.journalFormat === 'string' && raw.journalFormat.length < 100 && raw.journalFormat.length > 0) result.journalFormat = raw.journalFormat;
  for (const key of Object.keys(result.journalFormats) as Array<keyof Settings['journalFormats']>) {
    const value = (raw.journalFormats as Record<string, unknown> | undefined)?.[key];
    if (typeof value === 'string' && value.trim() && value.length < 100) result.journalFormats[key] = value;
  }
  for (const key of Object.keys(result.journalTemplates) as Array<keyof Settings['journalTemplates']>) {
    const value = (raw.journalTemplates as Record<string, unknown> | undefined)?.[key];
    if (value === '') result.journalTemplates[key] = '';
    else if (typeof value === 'string') {
      try { result.journalTemplates[key] = safeFolder(value); } catch { /* Ignore unsafe template paths. */ }
    }
  }
  if (Number.isInteger(raw.focusMinutes) && Number(raw.focusMinutes) >= 1 && Number(raw.focusMinutes) <= 240) result.focusMinutes = Number(raw.focusMinutes);
  if (typeof raw.autoOpen === 'boolean') result.autoOpen = raw.autoOpen;
  if (typeof raw.wideByDefault === 'boolean') result.wideByDefault = raw.wideByDefault;
  if (typeof raw.knowledgeEnabled === 'boolean') result.knowledgeEnabled = raw.knowledgeEnabled;
  if (typeof raw.aiEnabled === 'boolean') result.aiEnabled = raw.aiEnabled;
  if (typeof raw.showComingSoon === 'boolean') result.showComingSoon = raw.showComingSoon;
  if (typeof raw.prepareDailyReview === 'boolean') result.prepareDailyReview = raw.prepareDailyReview;
  // Missing on first run: follow the interface language once. A saved value is kept when the language changes.
  result.laterTag = readLaterTag(raw.laterTag) ?? (result.language === 'en' ? 'later' : '以后');
  if (typeof raw.externalCapture === 'boolean') result.externalCapture = raw.externalCapture;
  if (typeof raw.flomoToken === 'string' && raw.flomoToken.length <= 400) result.flomoToken = raw.flomoToken.trim();
  if (isFlomoDay(raw.flomoStartDate)) result.flomoStartDate = raw.flomoStartDate;
  if (typeof raw.flomoAutoSync === 'boolean') result.flomoAutoSync = raw.flomoAutoSync;
  if (typeof raw.engineTrustedRuns === 'boolean') result.engineTrustedRuns = raw.engineTrustedRuns;
  if (Array.isArray(raw.enginePreviewedTasks)) {
    result.enginePreviewedTasks = [...new Set(raw.enginePreviewedTasks.filter((id): id is string => typeof id === 'string' && /^[a-z][a-z0-9-]{0,40}$/u.test(id)))].slice(0, 20);
  }
  if (Array.isArray(raw.aiExcludedFolders)) {
    for (const folder of raw.aiExcludedFolders) {
      if (typeof folder !== 'string') continue;
      try {
        const path = safeFolder(folder);
        if (!result.aiExcludedFolders.includes(path) && result.aiExcludedFolders.length < 100) result.aiExcludedFolders.push(path);
      } catch { /* Ignore invalid AI exclusions. */ }
    }
  }
  result.aiModel = readAiModel(raw.aiModel);
  if (typeof raw.aiApiKey === 'string' && raw.aiApiKey.length <= 400) result.aiApiKey = raw.aiApiKey.trim();
  if (isProviderPresetId(raw.aiProvider)) result.aiProvider = raw.aiProvider;
  result.aiProviderModels = {};
  result.aiProviderKeys = {};
  result.aiFastModels = {};
  for (const id of PROVIDER_PRESET_IDS) {
    const fast = (raw.aiFastModels as Record<string, unknown> | undefined)?.[id];
    if (typeof fast === 'string' && fast.trim() && (id === 'anthropic' ? readAiModel(fast) === fast.trim() : readProviderModel(fast) === fast.trim())) result.aiFastModels[id] = fast.trim();
    if (id === 'anthropic') continue;
    const model = readProviderModel((raw.aiProviderModels as Record<string, unknown> | undefined)?.[id]);
    if (model) result.aiProviderModels[id] = model;
    const key = (raw.aiProviderKeys as Record<string, unknown> | undefined)?.[id];
    if (typeof key === 'string' && key.trim() && key.length <= 400) result.aiProviderKeys[id] = key.trim();
  }
  // Settings saved before model tiers existed used one model for everything; keep that model for the fast tier
  // too, so an upgrade does not change which model instant suggestions or filing use (docs/AI-ENGINE.md 16.3).
  if (raw.aiFastModels === undefined && typeof raw.aiModel === 'string') {
    for (const id of PROVIDER_PRESET_IDS) {
      const strong = id === 'anthropic' ? result.aiModel : result.aiProviderModels[id] ?? PROVIDER_PRESETS[id].defaultModel;
      if (strong) result.aiFastModels[id] = strong;
    }
  }
  result.aiModelWindows = readModelWindows(raw.aiModelWindows);
  if (isAgentId(raw.aiConnection)) result.aiConnection = raw.aiConnection;
  result.aiAgentModels = {};
  for (const id of AGENT_IDS) {
    const saved = (raw.aiAgentModels as Record<string, unknown> | undefined)?.[id] as Record<string, unknown> | undefined;
    const tiers: Partial<Record<'fast' | 'strong', string>> = {};
    for (const tier of ['fast', 'strong'] as const) {
      const value = saved?.[tier];
      if (value === '') tiers[tier] = '';
      else if (readProviderModel(value)) tiers[tier] = readProviderModel(value);
    }
    if (Object.keys(tiers).length) result.aiAgentModels[id] = tiers;
  }
  if (typeof raw.aiCustomBaseUrl === 'string' && raw.aiCustomBaseUrl.length <= 500) {
    try { result.aiCustomBaseUrl = validateEndpoint(raw.aiCustomBaseUrl); } catch { /* Ignore an address that breaks the endpoint rules. */ }
  }
  if (typeof raw.trackEditingActivity === 'boolean') result.trackEditingActivity = raw.trackEditingActivity;
  if (Number.isInteger(raw.activityGoalMinutes) && Number(raw.activityGoalMinutes) >= 1 && Number(raw.activityGoalMinutes) <= 1440) result.activityGoalMinutes = Number(raw.activityGoalMinutes);
  if (Array.isArray(raw.reportExcludedFolders)) {
    for (const folder of raw.reportExcludedFolders) {
      if (typeof folder !== 'string') continue;
      try {
        const path = safeFolder(folder);
        if (!result.reportExcludedFolders.includes(path) && result.reportExcludedFolders.length < 100) result.reportExcludedFolders.push(path);
      } catch { /* Ignore invalid analysis exclusions without changing vault folders. */ }
    }
  }
  if (Array.isArray(raw.habits)) {
    const ids = new Set<string>();
    result.habits = raw.habits.filter((habit): habit is { id: string; name: string } => {
      if (!habit || typeof habit !== 'object' || typeof habit.id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(habit.id) || typeof habit.name !== 'string' || !habit.name.trim() || habit.name.length > 100 || ids.has(habit.id)) return false;
      ids.add(habit.id);
      return true;
    }).map((habit: { id: string; name: string; goal?: unknown }) => {
      const goal = readHabitGoal(habit.goal);
      return { id: habit.id, name: habit.name, ...(goal ? { goal } : {}) };
    });
  }
  return result;
}

export function readLaterTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim().replace(/^#/, '');
  return tag.length <= 80 && /^[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]+)*$/u.test(tag) && !/^\d+$/.test(tag) ? tag : null;
}

export function readSession(value: unknown): FocusSession | null {
  if (!value || typeof value !== 'object') return null;
  const session = value as FocusSession;
  if (typeof session.id !== 'string' || !/^[a-z0-9-]{1,80}$/i.test(session.id) || !Number.isFinite(session.startedAt) || !Number.isFinite(session.durationMs) || session.durationMs < 60000 || session.durationMs > 14400000 || !Number.isFinite(session.remainingMs) || session.remainingMs < 0 || session.remainingMs > session.durationMs || (session.endsAt !== null && !Number.isFinite(session.endsAt)) || (session.filePath !== null && typeof session.filePath !== 'string')) return null;
  return { id: session.id, startedAt: session.startedAt, durationMs: session.durationMs, remainingMs: session.remainingMs, endsAt: session.endsAt, filePath: session.filePath };
}

/** Smallest and largest context window accepted for a model the user describes (docs/AI-WORKSPACE.md 4.6). */
export const MODEL_WINDOW_RANGE = { min: 1_000, max: 100_000_000 } as const;

/** `<connection> <model>` keys with whole token counts in range; anything else is dropped. At most 100 entries. */
export function readModelWindows(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, tokens] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    const valid = /^[a-z][a-z0-9-]{0,40} [^\s]{0,128}$/u.test(key) && Number.isInteger(tokens)
      && (tokens as number) >= MODEL_WINDOW_RANGE.min && (tokens as number) <= MODEL_WINDOW_RANGE.max;
    if (valid) result[key] = tokens as number;
  }
  return result;
}
