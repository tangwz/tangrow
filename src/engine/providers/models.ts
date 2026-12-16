// Model limits and thinking levels for the AI panel's composer (docs/AI-WORKSPACE.md 4.6): the context window the
// usage ring measures against, the largest reply a conversation may request, and the thinking levels the model
// accepts. Organizing tasks keep their own budgets and tiers; nothing here changes them. Obsidian-free.

/** Thinking levels across services, lowest first. Each model accepts a subset; a level it lacks is never sent. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * A conversation's model (docs/AI-WORKSPACE.md 4.6): the connection (a service preset ID such as `deepseek`, or a
 * local agent ID such as `claude-code`), the model ID ('' lets a local agent choose), and the thinking level (null:
 * the model's default).
 */
export interface ModelChoice { connection: string; model: string; effort: EffortLevel | null }

export function sameChoice(a: ModelChoice | null, b: ModelChoice | null): boolean {
  return !!a && !!b && a.connection === b.connection && a.model === b.model && a.effort === b.effort;
}

export interface ModelLimits {
  /** Context window in tokens (input and output together). Unknown: the composer shows tokens without a share. */
  context?: number;
  /** Largest input the service accepts, where it is documented below the window. */
  maxInput?: number;
  /** Largest reply (thinking included where the service counts it there). Unknown: CHAT_FALLBACK_MAX_TOKENS. */
  maxOutput?: number;
  /** Thinking levels the model accepts, lowest first. With fewer than two the composer shows no thinking control. */
  efforts?: readonly EffortLevel[];
  /** The level the service uses when none is sent; shown as the current level until the user picks one. */
  defaultEffort?: EffortLevel;
}

/**
 * Reply allowance when the model's maximum output is unknown (a typed-in model ID, a local agent): the value
 * conversations used before models carried limits (M1 step 1). Services with a known maximum get that maximum.
 */
export const CHAT_FALLBACK_MAX_TOKENS = 8000;

/** Above this share of the window the ring changes colour and the composer suggests a new conversation. */
export const CONTEXT_WARN_RATIO = 0.8;

/** Tokens the composer may fill: the documented input cap, else the whole window. */
export function inputLimit(limits: ModelLimits): number | null {
  return limits.maxInput ?? limits.context ?? null;
}

export type UsageLevel = 'ok' | 'warn' | 'over';

export interface ContextUsage {
  tokens: number;
  /** Null when the window is unknown: only the token estimate is shown. */
  limit: number | null;
  /** Share of the limit, 0–1 and beyond; null without a limit. */
  ratio: number | null;
  level: UsageLevel;
}

export function contextUsage(tokens: number, limits: ModelLimits): ContextUsage {
  const limit = inputLimit(limits);
  if (!limit) return { tokens, limit: null, ratio: null, level: 'ok' };
  const ratio = tokens / limit;
  return { tokens, limit, ratio, level: ratio > 1 ? 'over' : ratio > CONTEXT_WARN_RATIO ? 'warn' : 'ok' };
}

/**
 * Output tokens to request for one turn: the model's maximum, kept inside the window left after the input so a
 * long conversation is not refused for asking more than fits. Unknown maximum: CHAT_FALLBACK_MAX_TOKENS, kept
 * inside the window the same way when the window is known.
 */
export function chatOutputTokens(limits: ModelLimits, inputTokens: number): number {
  const wanted = limits.maxOutput ?? CHAT_FALLBACK_MAX_TOKENS;
  if (!limits.context) return wanted;
  // Services that count input and output against one window refuse a request asking for more than is left, so the
  // allowance stays inside it, also when only the window is known (a context window typed in AI settings).
  return Math.max(1, Math.min(wanted, Math.floor(limits.context - inputTokens)));
}

/** Levels offered in the composer: none when the model has only one level or its levels are unknown. */
export function effortChoices(limits: ModelLimits): readonly EffortLevel[] {
  return limits.efforts && limits.efforts.length > 1 ? limits.efforts : [];
}

/** The level that goes out: the chosen one if the model accepts it, otherwise none (the service's default). */
export function effortToSend(limits: ModelLimits, chosen: EffortLevel | null): EffortLevel | null {
  return chosen && effortChoices(limits).includes(chosen) ? chosen : null;
}
