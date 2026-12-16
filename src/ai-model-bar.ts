// The composer's bottom row in the AI panel (docs/AI-WORKSPACE.md 3.1, 4.6): the conversation's model, its thinking
// level and how much of the model's context window this turn would fill, in the manner of Claudian's toolbar.
// Picking a model or level is saved with the conversation; new conversations start with the last choice.

import type { ChatSession, ChatSessions } from './chat-sessions';
import { estimateChatTurn, scopeKey } from './engine/chat';
import { contextUsage, effortChoices, sameChoice, type ContextUsage, type EffortLevel, type ModelChoice, type ModelLimits } from './engine/providers/models';
import { CONNECTION_STATE_LABELS, connectionLabel } from './settings/connections';
import type { ConnectionEntry, SidebarHost } from './types';
import type { SidebarUI } from './ui';

/** Names of the thinking levels, translated at render time. */
export const EFFORT_LABELS: Readonly<Record<EffortLevel, string>> = {
  none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max'
};

/** 18000 → "18k", 1048576 → "1M", 950 → "950". */
export function shortTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1))}M`;
  if (value >= 1000) return `${Number((value / 1000).toFixed(value >= 10_000 ? 0 : 1))}k`;
  return String(Math.round(value));
}

export interface ModelBarDeps {
  host: SidebarHost;
  ui: SidebarUI;
  sessions: ChatSessions;
  session(): ChatSession;
  /** The text in the composer, counted as this turn's question. */
  question(): string;
  /** The bar changed something the rest of the composer shows (the "Will send" line). */
  changed(): void;
}

export class ModelBar {
  /** Which popover is open under the toolbar, and the connection whose models the model picker lists. */
  private open: 'model' | 'effort' | null = null;
  private browsing: string | null = null;
  /** The sources' estimate for the sources and notes it was read for; recomputed when they change. */
  private sources: { key: string; tokens: number | null; pending: boolean } | null = null;
  private disposed = false;
  /** The control to focus after the next drawing (a popover opened or closed); else the focused one keeps focus. */
  private focusNext: string | null = null;

  constructor(private readonly deps: ModelBarDeps, private readonly bar: HTMLElement, private readonly popover: HTMLElement, private readonly hint: HTMLElement) {}

  private t(source: string, values?: Record<string, string | number>): string { return this.deps.ui.t(source, values); }

  /** The model the open conversation uses now (its own, else the last choice, else AI settings). */
  choice(): ModelChoice | null {
    return this.deps.host.resolveChatChoice(this.deps.session().choice(), this.deps.sessions.lastChoice);
  }

  /**
   * Why nothing can be sent with the model shown, or null: the conversation's own model is no longer set up, or the
   * default connection a new conversation would use needs attention. The user picks the replacement.
   */
  blocked(): string | null {
    const choice = this.choice();
    if (!choice) return null;
    const saved = this.deps.session().choice();
    if (saved && !sameChoice(saved, choice)) return this.t('The model of this conversation is no longer set up. Choose a model to continue.');
    const connection = this.deps.host.chatConnections().find((entry) => entry.id === choice.connection);
    const state = connection ? connection.state ?? 'ready' : 'unknown';
    return state === 'ready' ? null : this.t('{connection} needs attention: {state}. Choose another model, or fix it in AI settings.', { connection: connection?.label ?? choice.connection, state: this.t(CONNECTION_STATE_LABELS[state]) });
  }

  private limits(choice: ModelChoice | null): ModelLimits {
    return choice ? this.deps.host.chatModelLimits(choice.connection, choice.model) : {};
  }

  /** Closes an open popover; false when none was open (Escape then does what it did before). */
  close(): boolean {
    if (!this.open) return false;
    this.focusNext = this.open;
    this.open = null;
    this.render();
    return true;
  }

  dispose(): void { this.disposed = true; }

  /** Draws the toolbar, the open popover and the context hint for the open conversation. */
  render(): void {
    // Drawing replaces every control: the focused one (or the one asked for) is focused again afterwards, so the
    // keyboard keeps its place, e.g. arrow keys go on moving the thinking slider.
    const want = this.focusNext ?? this.focusedKey();
    this.focusNext = null;
    this.draw();
    if (want) this.focus(want);
  }

  private focusedKey(): string | null {
    const active = this.bar.ownerDocument?.activeElement;
    return active && (this.bar.contains(active) || this.popover.contains(active)) ? active.getAttribute('data-focus') : null;
  }

  private focus(key: string): void {
    const all = [...Array.from(this.bar.querySelectorAll<HTMLElement>('[data-focus]')), ...Array.from(this.popover.querySelectorAll<HTMLElement>('[data-focus]'))];
    (all.find((element) => element.getAttribute('data-focus') === key) ?? all.find((element) => element.getAttribute('data-focus')?.startsWith(`${key}:`)))?.focus();
  }

  private draw(): void {
    const { bar, popover } = this;
    bar.empty();
    popover.empty();
    const host = this.deps.host;
    const choice = this.choice();
    if (!choice) {
      // Nothing is set up (or AI is off): one way out, to AI settings.
      this.open = null;
      const label = this.t(host.settings.aiEnabled ? 'Set up a model' : 'AI features are off');
      const button = this.deps.ui.userButton(bar, label, () => host.action('settings'), { level: 'text', icon: 'settings', cls: 'tangrow-ai-model-button' });
      button.setAttribute('data-state', 'off');
      popover.hidden = true;
      this.renderUsage(null);
      return;
    }
    const connection = host.chatConnections().find((entry) => entry.id === choice.connection);
    const limits = this.limits(choice);
    // The conversation's own model is no longer set up: it is named, marked, and nothing is sent until one is picked.
    const saved = this.deps.session().choice();
    const blocked = this.blocked();
    const missing = blocked ? (saved && !sameChoice(saved, choice) ? saved : choice) : null;
    const model = this.deps.ui.userButton(bar, (missing ?? choice).model || this.t('default model'), () => this.toggle('model'), {
      level: 'text', icon: missing ? 'alert-triangle' : connection?.agent ? 'terminal' : 'cloud', cls: 'tangrow-ai-model-button',
      title: blocked ?? host.chatServiceLabel(choice) ?? ''
    });
    if (missing) model.setAttribute('data-state', 'missing');
    model.setAttribute('data-focus', 'model');
    model.setAttribute('aria-haspopup', 'true');
    model.setAttribute('aria-expanded', String(this.open === 'model'));
    model.createSpan({ cls: 'tangrow-ai-model-caret', text: '▾', attr: { 'aria-hidden': 'true' } });
    // The thinking level belongs to the model shown; while the conversation's own model is missing there is none to
    // adjust, and changing it would save the substitute as this conversation's model.
    const levels = missing ? [] : effortChoices(limits);
    if (!levels.length && this.open === 'effort') this.open = null;
    if (levels.length) {
      const current = choice.effort ?? limits.defaultEffort ?? null;
      const label = this.t('Thinking {level}', { level: current ? this.t(EFFORT_LABELS[current]) : this.t('default') });
      const effort = this.deps.ui.userButton(bar, label, () => this.toggle('effort'), { level: 'text', cls: 'tangrow-ai-effort-button', title: this.t('Thinking level') });
      effort.setAttribute('aria-haspopup', 'true');
      effort.setAttribute('data-focus', 'effort');
      effort.setAttribute('aria-expanded', String(this.open === 'effort'));
    }
    const usage = bar.createSpan({ cls: 'tangrow-ai-context', attr: { role: 'img' } });
    popover.hidden = this.open === null;
    if (this.open === 'model') this.renderModels(choice);
    else if (this.open === 'effort') this.renderEffort(choice, limits);
    this.renderUsage(usage, choice);
  }

  private toggle(which: 'model' | 'effort'): void {
    this.open = this.open === which ? null : which;
    // Opening moves into the popover (the current model, or the slider); closing returns to the button.
    this.focusNext = this.open === 'model' ? 'pick:current' : this.open === 'effort' ? 'slider' : which;
    this.browsing = null;
    this.render();
  }

  /** Connections on the left, the highlighted connection's models on the right; the current one is checked. */
  private renderModels(choice: ModelChoice): void {
    const host = this.deps.host;
    const connections = host.chatConnections();
    // Only a connection that can be used shows models to pick; one that became unavailable falls back to a ready one.
    const usable = (entry: ConnectionEntry) => (entry.state ?? 'ready') === 'ready';
    const browsing = connections.find((entry) => usable(entry) && entry.id === (this.browsing ?? choice.connection)) ?? connections.find(usable);
    const box = this.popover.createDiv({ cls: 'tangrow-ai-picker', attr: { role: 'group', 'aria-label': this.t('Choose a model') } });
    const left = box.createDiv({ cls: 'tangrow-ai-picker-connections', attr: { role: 'listbox', 'aria-label': this.t('Connections') } });
    // The connection list of AI settings, with the same names and state dots (docs/AI-WORKSPACE.md 4.7). One that
    // cannot be used now is greyed and opens AI settings, where its step is shown.
    for (const entry of connections) {
      const ready = (entry.state ?? 'ready') === 'ready';
      const state = this.t(CONNECTION_STATE_LABELS[entry.state ?? 'ready']);
      const button = left.createEl('button', { cls: 'tangrow-button tangrow-ai-picker-item', attr: { type: 'button', role: 'option', 'aria-label': ready ? entry.label : `${entry.label} · ${state}`, 'data-focus': `connection:${entry.id}` } });
      connectionLabel(button, entry, (source) => this.t(source));
      button.setAttribute('aria-selected', String(entry.id === browsing?.id));
      if (!ready) {
        button.setAttribute('aria-disabled', 'true');
        button.setAttribute('title', this.t('{state}: open AI settings', { state }));
      }
      button.addEventListener('click', () => {
        if (!ready) { this.close(); this.deps.host.action('settings'); return; }
        this.browsing = entry.id;
        this.focusNext = `connection:${entry.id}`;
        this.render();
      });
    }
    const right = box.createDiv({ cls: 'tangrow-ai-picker-models', attr: { role: 'listbox', 'aria-label': this.t('Models') } });
    for (const model of browsing?.models ?? []) {
      const current = browsing!.id === choice.connection && model === choice.model;
      const button = this.deps.ui.userButton(right, model || this.t('default model'), () => this.pick(browsing!.id, model),
        { level: 'text', icon: current ? 'check' : 'dot', cls: 'tangrow-ai-picker-item' });
      button.setAttribute('data-focus', current ? 'pick:current' : `pick:${model}`);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(current));
    }
    const bottom = box.createDiv({ cls: 'tangrow-ai-picker-bottom' });
    bottom.createSpan({ cls: 'tangrow-ai-picker-scope', text: this.t('Only this conversation') });
    this.deps.ui.button(bottom, 'Manage connections…', () => { this.close(); this.deps.host.action('settings'); }, { level: 'text', cls: 'tangrow-ai-picker-settings' });
  }

  /** Another model: the level carries over when the new model has it; otherwise its default applies. */
  private pick(connection: string, model: string): void {
    const previous = this.choice();
    const levels = effortChoices(this.deps.host.chatModelLimits(connection, model));
    const effort = previous?.effort && levels.includes(previous.effort) ? previous.effort : null;
    this.open = null;
    this.focusNext = 'model';
    this.deps.sessions.choose(this.deps.session(), { connection, model, effort });
    this.deps.changed();
  }

  /** A slider over the model's levels, the current level's name, and "Restore default". */
  private renderEffort(choice: ModelChoice, limits: ModelLimits): void {
    const levels = effortChoices(limits);
    const current = choice.effort ?? limits.defaultEffort ?? null;
    const box = this.popover.createDiv({ cls: 'tangrow-ai-effort' });
    const row = box.createDiv({ cls: 'tangrow-ai-effort-row' });
    const slider = row.createEl('input', { type: 'range', attr: { min: '0', max: String(levels.length - 1), step: '1', 'aria-label': this.t('Thinking level') } });
    const index = current ? levels.indexOf(current) : -1;
    slider.value = String(index >= 0 ? index : Math.floor((levels.length - 1) / 2));
    slider.setAttribute('data-focus', 'slider');
    const name = row.createSpan({ cls: 'tangrow-ai-effort-name', text: current ? this.t(EFFORT_LABELS[current]) : this.t('default') });
    slider.setAttribute('aria-valuetext', name.textContent ?? '');
    slider.addEventListener('input', () => {
      const level = levels[Number(slider.value)];
      if (level) { name.textContent = this.t(EFFORT_LABELS[level]); slider.setAttribute('aria-valuetext', name.textContent); }
    });
    slider.addEventListener('change', () => {
      const level = levels[Number(slider.value)];
      if (level) this.deps.sessions.choose(this.deps.session(), { ...choice, effort: level });
    });
    const scale = box.createDiv({ cls: 'tangrow-ai-effort-scale', attr: { 'aria-hidden': 'true' } });
    for (const level of levels) scale.createSpan({ text: this.t(EFFORT_LABELS[level]) });
    const reset = this.deps.ui.button(box, 'Restore default', () => { this.focusNext = 'slider'; this.deps.sessions.choose(this.deps.session(), { ...choice, effort: null }); }, { level: 'text', cls: 'tangrow-ai-effort-reset' });
    reset.setAttribute('data-focus', 'reset');
    reset.disabled = choice.effort === null;
  }

  /**
   * This turn's estimate against the model's window: what the send preview would count for the sources, plus the
   * system prompt, history and the question. Synchronous from the last reading of the sources.
   */
  usage(choice: ModelChoice | null = this.choice()): ContextUsage | null {
    const session = this.deps.session();
    const sourceTokens = this.sourceTokens(session);
    if (sourceTokens === null) return null;
    const tokens = estimateChatTurn({ question: this.deps.question(), history: session.history(), firstTurn: !session.history().length, locale: this.deps.host.settings.language, sourceTokens });
    return contextUsage(tokens, this.limits(choice));
  }

  /** The same estimate after reading the sources now, for the check before sending. */
  async check(): Promise<ContextUsage | null> {
    const session = this.deps.session();
    const tokens = await this.deps.host.chatSourceTokens(session.sources, true);
    this.sources = { key: this.sourceKey(session), tokens, pending: false };
    return this.usage();
  }

  private sourceKey(session: ChatSession): string { return `${session.id}\n${scopeKey(session.sources)}`; }

  /**
   * Tokens of the conversation's sources from the last reading; null before the first reading of these sources
   * (drawn again once it arrives) or when they cannot be read. A reading starts when the sources change.
   */
  private sourceTokens(session: ChatSession): number | null {
    if (!session.sources.length) return 0;
    const key = this.sourceKey(session);
    if (this.sources?.key !== key) this.read(session, key);
    return this.sources?.key === key ? this.sources.tokens : null;
  }

  private read(session: ChatSession, key: string): void {
    this.sources = { key, tokens: this.sources?.key === key ? this.sources.tokens : null, pending: true };
    void this.deps.host.chatSourceTokens(session.sources).then((tokens) => {
      if (this.disposed || this.sources?.key !== key) return;
      const changed = this.sources.tokens !== tokens;
      this.sources = { key, tokens, pending: false };
      if (changed) this.render();
    });
  }

  /** Notes may have changed: the sources are read again (the plugin caches by note version), the old figure stays meanwhile. */
  refreshSources(): void {
    const session = this.deps.session();
    if (!session.sources.length || this.sources?.pending) return;
    this.read(session, this.sourceKey(session));
  }

  /** The ring and its share, or the bare estimate when the window is unknown; the hint above 80% or over the limit. */
  private renderUsage(slot: HTMLElement | null, choice: ModelChoice | null = null): void {
    this.hint.textContent = '';
    const usage = slot ? this.usage(choice) : null;
    if (!slot) return;
    if (!usage) { slot.remove(); return; }
    slot.setAttribute('data-level', usage.level);
    if (usage.limit === null) {
      slot.textContent = this.t('≈{tokens}', { tokens: shortTokens(usage.tokens) });
      slot.setAttribute('aria-label', this.t('About {tokens} tokens; the context window of this model is unknown', { tokens: shortTokens(usage.tokens) }));
      slot.setAttribute('title', slot.getAttribute('aria-label') ?? '');
      return;
    }
    const percent = Math.round((usage.ratio ?? 0) * 100);
    const svg = slot.createSvg('svg', { attr: { viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': 'true' } });
    svg.createSvg('circle', { cls: 'tangrow-ai-context-track', attr: { cx: '8', cy: '8', r: '6', fill: 'none', 'stroke-width': '2.5' } });
    const circumference = 2 * Math.PI * 6;
    svg.createSvg('circle', {
      cls: 'tangrow-ai-context-fill',
      attr: { cx: '8', cy: '8', r: '6', fill: 'none', 'stroke-width': '2.5', transform: 'rotate(-90 8 8)', 'stroke-dasharray': `${(Math.min(1, usage.ratio ?? 0) * circumference).toFixed(2)} ${circumference.toFixed(2)}` }
    });
    slot.createSpan({ text: `${percent}%` });
    const detail = this.t('About {used} / {limit}', { used: shortTokens(usage.tokens), limit: shortTokens(usage.limit) });
    slot.setAttribute('aria-label', this.t('Context {percent}%: {detail}', { percent, detail }));
    slot.setAttribute('title', detail);
    if (usage.level === 'warn') this.hint.textContent = (this.t('Near the limit. Consider a new conversation or removing a source.'));
    else if (usage.level === 'over') this.hint.textContent = (this.t('This turn is longer than the model\'s context window. Remove a source or start a new conversation.'));
  }
}
