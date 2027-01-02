// The "Connections" list of AI settings (docs/AI-WORKSPACE.md 4.7): one list of API services with a saved key and
// installed local tools, the default one marked; each expands to its key or the step the user must take, the models
// used for organizing, a connection test, "Set as default" and, for API services, "Remove". The AI panel's model
// picker shows the same list (src/ai-model-bar.ts). Local tool details come from the owner-build kit.
import { Notice } from 'obsidian';
import { isAgentId, type AgentId } from '../engine/providers/agent-ids';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS, type ModelTier, type ProviderPresetId } from '../engine/providers/presets';
import type TangrowPlugin from '../main';
import type { ConnectionEntry, ConnectionState } from '../types';
import { icon } from '../ui';

type ConnectionId = AgentId | ProviderPresetId;

/** The four words for a connection's state, shared with the model picker. */
export const CONNECTION_STATE_LABELS: Readonly<Record<ConnectionState, string>> = {
  ready: 'Available', 'sign-in': 'Needs sign-in', update: 'Needs update', unknown: 'Not found'
};

/**
 * Icon, name and state dot of a connection, as both the settings list and the model picker draw it. Returns the state,
 * which the settings list updates when a test of the connection ends.
 */
export function connectionLabel(parent: HTMLElement, entry: ConnectionEntry, t: (source: string) => string, state = true): HTMLElement | null {
  icon(parent, entry.agent ? 'terminal' : 'cloud');
  parent.createSpan({ cls: 'tangrow-ai-conn-name', text: entry.label });
  if (!state) return null;
  const status = parent.createSpan({ cls: 'tangrow-ai-conn-state' });
  status.createSpan({ cls: 'tangrow-ai-conn-dot', attr: { 'aria-hidden': 'true' } });
  status.createSpan();
  showConnectionState(status, entry, t, false);
  return status;
}

/** A connection whose latest test failed shows that instead of "Available", until it is tested again or changed. */
function showConnectionState(status: HTMLElement, entry: ConnectionEntry, t: (source: string) => string, failed: boolean): void {
  const value = entry.state ?? 'ready';
  const shown = failed && value === 'ready' ? 'failed' : value;
  status.setAttribute('data-state', shown);
  const label = status.children[1];
  if (label) label.textContent = t(shown === 'failed' ? 'Test failed' : CONNECTION_STATE_LABELS[value]);
}

/** Pieces of an expanded connection that local tool details reuse. */
export interface ConnectionParts {
  t(source: string, values?: Record<string, string | number>): string;
  canEdit(): boolean;
  presentError(error: unknown): void;
  /** A button that runs one save at a time and reports failures. */
  button(parent: HTMLElement, label: string, run: () => Promise<void>, cls?: string): HTMLButtonElement;
  /** A labelled block inside the expanded connection. */
  field(parent: HTMLElement, label: string): HTMLElement;
  /** Fast and strong models for organizing with this connection. */
  tiers(parent: HTMLElement, id: ConnectionId): void;
  /** Context windows of its models without documented limits. */
  windows(parent: HTMLElement, id: ConnectionId): void;
  /** Test connection and Set as default (and Remove for API services). */
  actions(parent: HTMLElement, entry: ConnectionEntry): void;
  /** Checks local tools again; the list follows when each check ends. */
  recheck(): void;
  /** A copy button for a terminal command. */
  copy(parent: HTMLElement, command: string): void;
  /** Something outside settings changed (WorkBuddy's run mode): the list draws again, and the connection's test result is dropped. */
  changed(id?: string): void;
}

export interface ConnectionsContext {
  plugin: TangrowPlugin;
  canEdit(): boolean;
  /** Called when the section closes. */
  pending: (() => void)[];
  /** Called on every settings change. */
  syncs: (() => void)[];
}

/** Install guides of local tools, shown in "Add connection" when a tool is not found. */
const AGENT_GUIDES: Readonly<Partial<Record<AgentId, string>>> = {
  'claude-code': 'https://code.claude.com/docs/en/setup',
  codex: 'https://github.com/openai/codex',
  workbuddy: 'https://www.workbuddy.cn/docs/cli/quickstart',
  // The official npm package named in docs/AI-ENGINE.md (Doubao CLI).
  'doubao-cli': 'https://www.npmjs.com/package/@bytedance/doubao-cli'
};

export function renderConnections(container: HTMLElement, context: ConnectionsContext): void {
  const { plugin } = context;
  const t = plugin.t.bind(plugin);
  const root = container.createDiv({ cls: 'tangrow-ai-connections' });
  const expanded = new Set<string>();
  /** An API service picked in "Add connection" that has no key yet. */
  let adding: ProviderPresetId | null = null;
  let sheet = false;
  let focusNext: string | null = null;
  let shown = '';
  let dirty = false;
  let controller: AbortController | null = null;
  let checking = 0;
  let checkAgain: HTMLButtonElement | null = null;
  /** Test results stay visible across redraws until the connection changes; a running test is kept per connection. */
  const results = new Map<string, { state: string; text: string }>();
  const tests = new Map<string, AbortController>();
  /** The parts of each row drawn now that show a test, updated in place so a test never redraws (and scrolls) the list. */
  const live = new Map<string, { entry: ConnectionEntry; status: HTMLElement | null; result?: HTMLElement; run?: HTMLButtonElement; blocked?: boolean }>();
  /** Text typed but not saved yet (an address, a key), kept when the list is drawn again; dropped with the section. */
  const drafts = new Map<string, string>();
  const keepDraft = (input: HTMLInputElement, key: string) => input.addEventListener('input', () => drafts.set(key, input.value));
  /** A change to what a test checked (key, address, models, run mode) drops its result and any test still running. */
  const forget = (id: string) => { results.delete(id); tests.get(id)?.abort(); tests.delete(id); };
  context.pending.push(() => { for (const test of tests.values()) test.abort(); });

  const presentError = (error: unknown) => new Notice(plugin.error(error));
  const button = (parent: HTMLElement, label: string, run: () => Promise<void>, cls = ''): HTMLButtonElement => {
    const control = parent.createEl('button', { cls, text: t(label), attr: { type: 'button' } });
    control.onclick = async () => {
      if (!context.canEdit() || control.disabled) return;
      control.disabled = true;
      try { await run(); } catch (error) { presentError(error); } finally { control.disabled = false; }
    };
    return control;
  };
  const field = (parent: HTMLElement, label: string): HTMLElement => {
    const block = parent.createDiv({ cls: 'tangrow-ai-conn-field' });
    block.createDiv({ cls: 'tangrow-ai-conn-label', text: t(label) });
    return block.createDiv({ cls: 'tangrow-ai-conn-control' });
  };
  /** Shows a connection's test in its row as drawn now: the result under its buttons and the state in its title. */
  const showTest = (id: string, reveal: boolean) => {
    const shown = live.get(id);
    if (!shown) return;
    const last = results.get(id);
    if (shown.status) showConnectionState(shown.status, shown.entry, t, last?.state === 'error');
    if (!shown.result) return;
    if (last) { shown.result.dataset.state = last.state; shown.result.textContent = last.text; }
    else { delete shown.result.dataset.state; shown.result.textContent = ''; }
    if (shown.run) shown.run.disabled = !!shown.blocked || tests.has(id);
    // On a phone the result can sit below the screen: bring it into view, without moving a list already showing it.
    if (reveal && last) shown.result.scrollIntoView({ block: 'nearest' });
  };
  const presetOf = (id: ConnectionId) => isAgentId(id) ? plugin.agentKit!.presets[id] : PROVIDER_PRESETS[id];

  function tiers(parent: HTMLElement, id: ConnectionId): void {
    const control = field(parent, 'Models for organizing');
    const preset = presetOf(id);
    // Model IDs never start with "_", so this value cannot collide with a model, including '' for a CLI default.
    const CUSTOM = '__custom__';
    for (const tier of ['fast', 'strong'] as const) {
      const line = control.createDiv({ cls: 'tangrow-ai-conn-tier' });
      const name = t(tier === 'fast' ? 'Fast' : 'Strong');
      line.createSpan({ cls: 'tangrow-ai-conn-tier-name', text: name });
      const select = line.createEl('select', { cls: 'dropdown', attr: { 'aria-label': t('{tier} model for {connection}', { tier: name, connection: t(preset.label) }) } });
      const recommended = tier === 'fast' ? preset.fastModel || preset.defaultModel : preset.defaultModel;
      for (const option of preset.models) {
        const label = option || t('default model');
        select.createEl('option', { text: option === recommended ? t('{model} (recommended)', { model: label }) : label, attr: { value: option } });
      }
      select.createEl('option', { text: t('Custom…'), attr: { value: CUSTOM } });
      const custom = line.createDiv({ cls: 'tangrow-settings-model-custom' });
      const draft = `model:${id}:${tier}`;
      const input = custom.createEl('input', { type: 'text', attr: { 'aria-label': t('Custom model ID'), 'data-focus': draft } });
      if (preset.modelExample) input.placeholder = preset.modelExample;
      keepDraft(input, draft);
      const current = plugin.connectionModel(id, tier);
      // A custom ID being typed (or "Custom…" just chosen) outlives a redraw until it is saved or a listed model is picked.
      const typed = drafts.get(draft);
      select.value = typed !== undefined || !preset.models.includes(current) ? CUSTOM : current;
      custom.hidden = select.value !== CUSTOM;
      if (!custom.hidden) input.value = typed ?? current;
      const save = async (value: string) => {
        if (!context.canEdit()) return;
        select.disabled = input.disabled = true;
        try {
          if (value.trim() !== plugin.connectionModel(id, tier)) { await plugin.setConnectionModel(id, tier, value); forget(id); }
          drafts.delete(draft);
          refresh(true);
        } catch (error) {
          presentError(error);
          // The setting was rolled back: show it again (a custom ID being typed stays for a retry).
          const saved = plugin.connectionModel(id, tier);
          select.value = drafts.has(draft) || !preset.models.includes(saved) ? CUSTOM : saved;
          custom.hidden = select.value !== CUSTOM;
          if (!custom.hidden && !drafts.has(draft)) input.value = saved;
        }
        finally { select.disabled = input.disabled = false; }
      };
      select.onchange = async () => {
        custom.hidden = select.value !== CUSTOM;
        if (custom.hidden) await save(select.value);
        else { drafts.set(draft, input.value); input.focus(); }
      };
      button(custom, 'Save model', () => save(input.value));
    }
    control.createDiv({ cls: 'tangrow-ai-conn-sub', text: t('Fast is for instant suggestions and filing; strong is for drafting and reviews. Conversations choose their own model in the AI panel.') });
  }

  function windows(parent: HTMLElement, id: ConnectionId): void {
    const documented = (model: string) => !isAgentId(id) && !!PROVIDER_PRESETS[id].limits[model]?.context;
    const models = [...new Set((['strong', 'fast'] as const).map((tier: ModelTier) => plugin.connectionModel(id, tier)))].filter((model) => !documented(model));
    if (!models.length) return;
    const control = field(parent, 'Context window');
    for (const model of models) {
      const line = control.createDiv({ cls: 'tangrow-settings-model-window' });
      const name = model || t('default model');
      line.createSpan({ cls: 'tangrow-settings-model-window-name', text: name });
      const input = line.createEl('input', { type: 'number', attr: { min: '1000', step: '1000', inputmode: 'numeric', 'aria-label': t('Context window of {model}', { model: name }) } });
      input.placeholder = t('Unknown');
      const key = `${id} ${model}`;
      const draft = `window:${key}`;
      input.value = drafts.get(draft) ?? String(plugin.settings.aiModelWindows[key] ?? '');
      keepDraft(input, draft);
      button(line, 'Save', async () => {
        const value = input.value.trim();
        await plugin.setModelWindow(id, model, value ? Number(value) : null);
        if (drafts.get(draft) === value) drafts.delete(draft);
        new Notice(t(value ? 'Context window saved.' : 'Context window removed.'));
      });
    }
    control.createDiv({ cls: 'tangrow-ai-conn-sub', text: t('For models without published limits, in tokens. With it, the AI panel shows how much of the window a turn fills; leave it empty to see only the estimate.') });
  }

  function actions(parent: HTMLElement, entry: ConnectionEntry): void {
    const id = entry.id as ConnectionId;
    const row = parent.createDiv({ cls: 'tangrow-ai-conn-actions' });
    const result = row.createSpan({ cls: 'tangrow-ai-test', attr: { role: 'status', 'aria-live': 'polite' } });
    const run = button(row, 'Test connection', async () => {
      if (tests.has(id)) return;
      const test = new AbortController();
      tests.set(id, test);
      results.set(id, { state: 'running', text: t('Testing…') });
      showTest(id, true);
      try {
        const outcome = await plugin.testAiConnection(test.signal, id);
        // A test made stale by a change while it ran leaves nothing behind.
        if (test.signal.aborted) return;
        results.set(id, { state: 'ok', text: t('✓ Connected · {models} · {seconds}s', { models: outcome.models.map((model) => model || t('default model')).join(', '), seconds: (outcome.ms / 1000).toFixed(1) }) });
      } catch (failure) {
        if (test.signal.aborted) return;
        results.set(id, { state: 'error', text: `✕ ${plugin.error(failure)}` });
      } finally { if (tests.get(id) === test) tests.delete(id); }
      // The row may have been drawn again meanwhile; the result goes to the row shown now.
      showTest(id, true);
      refresh();
    });
    row.insertBefore(run, result);
    const shown = live.get(id);
    if (shown) Object.assign(shown, { result, run, blocked: (entry.state ?? 'ready') !== 'ready' });
    else live.set(id, { entry, status: null, result, run, blocked: (entry.state ?? 'ready') !== 'ready' });
    showTest(id, false);
    row.createSpan({ cls: 'tangrow-ai-conn-spacer' });
    if (!entry.isDefault) {
      const make = button(row, 'Set as default', async () => {
        await plugin.setDefaultConnection(id);
        focusNext = `head:${id}`;
      }, 'tangrow-ai-conn-link');
      // Organizing uses the strong model, so a custom service without one cannot be the default yet.
      make.disabled = (entry.state ?? 'ready') !== 'ready' || (id === 'custom' && !plugin.connectionModel(id, 'strong'));
    }
    if (!entry.agent && plugin.hasAiKey(id as ProviderPresetId)) {
      // Removing clears the saved key, so it asks once more. Obsidian's secret storage has no delete: the entry stays
      // there, empty.
      let confirming = false;
      const remove = row.createEl('button', { cls: 'tangrow-ai-conn-link mod-warning', text: t('Remove'), attr: { type: 'button' } });
      remove.onclick = async () => {
        if (!context.canEdit() || remove.disabled) return;
        if (!confirming) { confirming = true; remove.textContent = t('Clear the key?'); return; }
        remove.disabled = true;
        try {
          await plugin.setAiKey('', id as ProviderPresetId);
          expanded.delete(id);
          forget(id);
          new Notice(t(plugin.aiKeyProtected(id as ProviderPresetId) ? 'API key cleared. Obsidian\'s keychain keeps an empty entry for it; you can delete that entry in Obsidian\'s keychain settings if you like.' : 'API key removed.'));
        } catch (error) { presentError(error); remove.disabled = false; }
      };
    }
  }

  function copy(parent: HTMLElement, command: string): void {
    button(parent, 'Copy command', async () => {
      try {
        const clipboard = parent.ownerDocument.defaultView?.navigator.clipboard;
        if (!clipboard) throw new Error();
        await clipboard.writeText(command);
        new Notice(t('Command copied. Run it in a terminal outside your vault.'));
      } catch { new Notice(t('Copy the command from the setup instructions.')); }
    }, 'tangrow-ai-conn-link');
  }

  function recheck(): void {
    const kit = plugin.agentKit;
    // A CLI sign-in check can contact its service even without a model request.
    if (!kit || !plugin.localAgentIds.length || !context.canEdit()) return;
    if (!plugin.settings.aiEnabled || plugin.agentCheckSignal.aborted) {
      new Notice(t('Turn on AI features in Tangrow settings first.'));
      return;
    }
    controller?.abort();
    controller = new AbortController();
    const pageSignal = controller.signal;
    const signal = AbortSignal.any([pageSignal, plugin.agentCheckSignal]);
    checking = plugin.localAgentIds.length;
    draw();
    for (const id of plugin.localAgentIds) {
      void plugin.detectAgent(id, signal).finally(() => {
        if (pageSignal.aborted) return;
        checking--;
        if (!checking) refresh(true);
      });
    }
  }
  context.pending.push(() => controller?.abort());

  const parts: ConnectionParts = { t, canEdit: context.canEdit, presentError, button, field, tiers, windows, actions, recheck, copy, changed: (id?: string) => { if (id) forget(id); refresh(true); } };

  /** The address, key and its link of an API service. */
  function apiDetail(parent: HTMLElement, entry: ConnectionEntry): void {
    const id = entry.id as ProviderPresetId;
    const preset = PROVIDER_PRESETS[id];
    if (id === 'custom') {
      const control = field(parent, 'Address');
      const input = control.createEl('input', { type: 'text', value: drafts.get('address') ?? plugin.settings.aiCustomBaseUrl, attr: { 'aria-label': t('Address'), autocomplete: 'off', 'data-focus': 'address' } });
      keepDraft(input, 'address');
      input.placeholder = 'https://example.com/v1';
      button(control, 'Save address', async () => {
        await plugin.updateAiSettings({ aiCustomBaseUrl: input.value });
        drafts.delete('address');
        forget('custom');
        draw();
        new Notice(t('Address saved.'));
      });
      control.createDiv({ cls: 'tangrow-ai-conn-sub', text: t('Base URL of a hosted OpenAI-compatible service. It must use https://; models on this device or the local network are not supported.') });
    }
    const control = field(parent, 'API key');
    const input = control.createEl('input', { type: 'password', value: drafts.get(`key:${id}`) ?? '', attr: { 'aria-label': t('API key for {service}', { service: t(preset.label) }), autocomplete: 'off', 'data-focus': `key:${id}` } });
    keepDraft(input, `key:${id}`);
    const saved = plugin.hasAiKey(id);
    input.placeholder = saved ? t('Saved · enter a new key to replace it') : id === 'anthropic' ? 'sk-ant-...' : 'sk-...';
    button(control, 'Save', async () => {
      const value = input.value;
      if (!value.trim()) return;
      await plugin.setAiKey(value, id);
      forget(id);
      input.value = '';
      drafts.delete(`key:${id}`);
      if (adding === id) adding = null;
      focusNext = `head:${id}`;
      draw();
      new Notice(t('API key saved.'));
    });
    const sub = control.createDiv({ cls: 'tangrow-ai-conn-sub' });
    sub.createSpan({ text: t(plugin.aiKeyProtected(id) ? "Stored in Obsidian's secret storage, outside your notes." : "This Obsidian version has no secret storage, so the key is stored in this plugin's data.json. Keep that file out of shared or public sync.") });
    if (preset.keyUrl) {
      sub.createEl('a', {
        cls: 'tangrow-ai-key-link', text: t('Get a key from {service} ↗', { service: t(id === 'gemini' ? 'Google AI Studio' : preset.label) }),
        href: preset.keyUrl, attr: { target: '_blank', rel: 'noopener noreferrer' }
      });
    }
    if (!saved) return;
    tiers(parent, id);
    windows(parent, id);
    actions(parent, entry);
  }

  function row(list: HTMLElement, entry: ConnectionEntry): void {
    const open = expanded.has(entry.id);
    const item = list.createDiv({ cls: 'tangrow-ai-conn', attr: { 'data-id': entry.id } });
    const head = item.createEl('button', { cls: 'tangrow-ai-conn-head', attr: { type: 'button', 'aria-expanded': String(open), 'data-focus': `head:${entry.id}` } });
    live.set(entry.id, { entry, status: connectionLabel(head, entry, t, entry.id !== adding) });
    showTest(entry.id, false);
    if (entry.isDefault) head.createSpan({ cls: 'tangrow-ai-conn-badge', text: t('Default') });
    head.createSpan({ cls: 'tangrow-ai-conn-chevron', text: '›', attr: { 'aria-hidden': 'true' } });
    head.onclick = () => {
      if (expanded.has(entry.id)) expanded.delete(entry.id); else expanded.add(entry.id);
      focusNext = `head:${entry.id}`;
      draw();
    };
    if (!plugin.defaultConnection() && entry.agent && (entry.state ?? 'ready') === 'ready') useButton(item, entry);
    if (!open) return;
    const detail = item.createDiv({ cls: 'tangrow-ai-conn-detail' });
    if (entry.agent) plugin.agentKit?.renderAgentDetail(plugin, detail, entry, parts);
    else apiDetail(detail, entry);
  }

  /** "Add connection": the nine API services and the local tools not found, with install guides; "Check again". */
  function renderSheet(parent: HTMLElement, listed: readonly string[]): void {
    const box = parent.createDiv({ cls: 'tangrow-ai-conn-sheet', attr: { role: 'group', 'aria-label': t('Add connection') } });
    const top = box.createDiv({ cls: 'tangrow-ai-conn-sheet-title' });
    top.createSpan({ text: t('Add connection') });
    const close = button(top, 'Close', async () => { sheet = false; focusNext = 'add'; draw(); }, 'tangrow-ai-conn-link');
    close.setAttribute('data-focus', 'sheet-close');
    const kit = plugin.agentKit;
    if (kit && plugin.localAgentIds.length) {
      box.createDiv({ cls: 'tangrow-ai-conn-group', text: t('Local tools · your own account, no key') });
      for (const id of plugin.localAgentIds) {
        const option = box.createDiv({ cls: 'tangrow-ai-conn-option', attr: { 'aria-disabled': 'true' } });
        connectionLabel(option, { id, label: t(kit.presets[id].label), agent: true, models: [] }, t, false);
        const hint = option.createSpan({ cls: 'tangrow-ai-conn-hint' });
        if (listed.includes(id)) { hint.textContent = t('In the list'); continue; }
        hint.textContent = t(checking ? 'Checking…' : 'Not found');
        const guide = AGENT_GUIDES[id];
        if (guide && !checking) option.createEl('a', { cls: 'tangrow-ai-key-link', text: t('Installation guide ↗'), href: guide, attr: { target: '_blank', rel: 'noopener noreferrer' } });
      }
      checkAgain = button(box, checking ? 'Checking…' : 'Check local tools again', async () => recheck(), 'tangrow-ai-conn-link');
      checkAgain.disabled = checking > 0;
    }
    box.createDiv({ cls: 'tangrow-ai-conn-group', text: t('API services · enter a key, pay per use') });
    for (const id of PROVIDER_PRESET_IDS) {
      const preset = PROVIDER_PRESETS[id];
      const option = box.createEl('button', { cls: 'tangrow-ai-conn-option', attr: { type: 'button', 'data-focus': `add:${id}` } });
      connectionLabel(option, { id, label: t(preset.label), agent: false, models: [] }, t, false);
      option.createSpan({ cls: 'tangrow-ai-conn-hint', text: listed.includes(id) ? t('In the list') : t(preset.hint) });
      option.onclick = () => {
        if (!listed.includes(id)) adding = id;
        expanded.add(id);
        sheet = false;
        focusNext = listed.includes(id) ? `head:${id}` : `key:${id}`;
        draw();
      };
    }
  }

  /** No default connection yet: the tools found, each one click from being the default. */
  /** No default connection yet: one line, and a way to add an API service; tools ready to use get "Use" in their row. */
  function renderFirstUse(parent: HTMLElement, entries: readonly ConnectionEntry[]): void {
    const box = parent.createDiv({ cls: 'tangrow-ai-conn-empty' });
    const found = entries.some((entry) => entry.agent && (entry.state ?? 'ready') === 'ready');
    box.createSpan({ text: t(found ? 'Choose a default connection to start using AI: use a tool found on this device, or' : checking ? 'Checking local tools…' : 'Choose a default connection to start using AI:') });
    const add = box.createEl('button', { cls: 'tangrow-ai-conn-link', text: t('Add an API service'), attr: { type: 'button' } });
    add.onclick = () => { sheet = true; focusNext = 'sheet-close'; draw(); };
  }

  /** "Use" beside a tool ready to use while there is no default: it becomes the default and AI is turned on. */
  function useButton(item: HTMLElement, entry: ConnectionEntry): void {
    const use = item.createEl('button', { cls: 'tangrow-ai-conn-use', text: t('Use'), attr: { type: 'button', 'data-focus': `use:${entry.id}`, 'aria-label': t('Use {connection}', { connection: entry.label }) } });
    use.onclick = async () => {
      if (!context.canEdit() || use.disabled) return;
      use.disabled = true;
      try {
        await plugin.setDefaultConnection(entry.id as AgentId);
        if (!plugin.settings.aiEnabled) await plugin.updateAiSettings({ aiEnabled: true });
        focusNext = `head:${entry.id}`;
      } catch (error) { presentError(error); }
      finally { use.disabled = false; }
    };
  }

  function signature(): string {
    const tierModels = plugin.connectionList().map((entry) => [entry.id, plugin.connectionModel(entry.id as ConnectionId, 'fast'), plugin.connectionModel(entry.id as ConnectionId, 'strong')]);
    return JSON.stringify([plugin.connectionList(), tierModels, plugin.settings.aiCustomBaseUrl, plugin.settings.aiModelWindows, plugin.settings.aiEnabled, checking > 0,
      plugin.agentKit ? plugin.localAgentIds.map((id) => plugin.agentDetails(id) ?? null) : null,
      plugin.agentKit && plugin.localAgentIds.includes('workbuddy') ? plugin.workBuddyRoute() : null]);
  }

  function draw(): void {
    const doc = root.ownerDocument;
    const active = doc.activeElement as HTMLElement | null;
    const want = focusNext ?? (active && root.contains(active) ? active.getAttribute('data-focus') : null);
    focusNext = null;
    shown = signature();
    dirty = false;
    root.empty();
    checkAgain = null;
    live.clear();
    const entries = plugin.connectionList();
    const listed = entries.map((entry) => entry.id);
    if (adding && listed.includes(adding)) adding = null;
    const rows = adding ? [...entries, { id: adding, label: t(PROVIDER_PRESETS[adding].label), agent: false, models: [] }] : entries;
    if (!plugin.defaultConnection()) renderFirstUse(root, entries);
    const list = root.createDiv({ cls: 'tangrow-ai-conn-list' });
    // Every connection stays in the list, so its models and test are reachable with AI still off; before a default
    // exists, the tools ready to use carry "Use" in their row.
    for (const entry of rows) row(list, entry);
    if (sheet) renderSheet(root, listed);
    else {
      const add = list.createEl('button', { cls: 'tangrow-ai-conn-add', attr: { type: 'button', 'data-focus': 'add' } });
      icon(add, 'plus');
      add.createSpan({ text: t('Add connection') });
      add.onclick = () => { sheet = true; focusNext = 'sheet-close'; draw(); };
    }
    root.createDiv({ cls: 'tangrow-ai-conn-foot', text: t('Organizing uses the default connection; conversations can switch connection and model under the AI panel\'s input.') });
    if (want) {
      const target = Array.from(root.querySelectorAll<HTMLElement>('[data-focus]')).find((element) => element.getAttribute('data-focus') === want);
      target?.focus({ preventScroll: true });
    }
  }

  /**
   * Settings and checks change the list; it is drawn again only when what it shows changed, and not while a field in
   * it is being edited (a key or model ID being typed is kept), then when focus leaves the list.
   */
  function refresh(force = false): void {
    if (!force && signature() === shown) return;
    const active = root.ownerDocument.activeElement;
    if (active && root.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'SELECT')) {
      // Restore retry immediately even when an editor has deferred the full list redraw.
      if (checkAgain && !checking) {
        checkAgain.textContent = t('Check local tools again');
        checkAgain.disabled = false;
      }
      dirty = true;
      return;
    }
    draw();
  }
  root.addEventListener('focusout', (event) => {
    const next = (event as FocusEvent).relatedTarget as Node | null;
    if (dirty && !(next && root.contains(next))) refresh(true);
  });
  // A rollback can restore the same value as a successful re-enable. Only the latter starts a check.
  let enableRevision = plugin.savedAiEnableRevision;
  context.syncs.push(() => {
    if (enableRevision !== plugin.savedAiEnableRevision) {
      enableRevision = plugin.savedAiEnableRevision;
      if (plugin.settings.aiEnabled && !plugin.agentCheckSignal.aborted) recheck();
    }
    if (plugin.agentCheckSignal.aborted || !plugin.settings.aiEnabled) {
      controller?.abort();
      checking = 0;
    }
    refresh();
  });
  draw();
  if (plugin.settings.aiEnabled && !plugin.agentCheckSignal.aborted) recheck();
  else if (context.canEdit()) plugin.discoverLocalAgents();
}
