import { Notice, Setting } from 'obsidian';
import type { AgentId } from '../engine/providers/agent-ids';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS, type ModelTier } from '../engine/providers/presets';
import type TangrowPlugin from '../main';
import { DEFAULT_SETTINGS, type Locale } from '../types';
import { renderAiUsage } from './ai-usage';
import { DEFAULT_WIKI_SUBFOLDER } from '../wiki-path';
import { ITEMS, type SectionId } from './catalog';
import { renderPeriodicSettings } from './periodic';
import { renderVaultStructure } from './vault-structure';

export interface SettingRows {
  row(container: HTMLElement, id: string): Setting;
  text(container: HTMLElement, id: string, tag?: 'p' | 'div'): HTMLElement;
}

export function settingRows(plugin: TangrowPlugin, section: SectionId): SettingRows {
  const items = new Map(ITEMS.filter((item) => item.section === section).map((item) => [item.id, item]));
  const itemFor = (id: string) => {
    const item = items.get(id);
    if (!item) throw new Error(`Unknown setting in ${section}: ${id}`);
    return item;
  };
  const mark = (element: HTMLElement, id: string) => {
    element.dataset.settingId = id;
    element.tabIndex = -1;
  };
  return {
    row(container, id) {
      const item = itemFor(id);
      const row = new Setting(container).setName(plugin.t(item.name)).setDesc(plugin.t(item.description));
      mark(row.settingEl, id);
      return row;
    },
    text(container, id, tag = 'p') {
      itemFor(id);
      const element = container.createEl(tag);
      mark(element, id);
      return element;
    }
  };
}

export interface RenderedSection {
  /** Re-reads access and updates the read-only preview. */
  refresh(): void;
  /** Commits valid edits that were not saved yet, before the section is hidden or replaced. */
  dispose(): void;
}

export function renderSection(container: HTMLElement, id: Exclude<SectionId, 'activation' | 'welcome'>, plugin: TangrowPlugin, refresh: () => void): RenderedSection {
  const t = plugin.t.bind(plugin);
  const rows = settingRows(plugin, id);
  const pending: (() => void)[] = [];
  // Fields that follow changes made elsewhere, such as the report view, while this section is open.
  const syncs: (() => void)[] = [];
  let disposed = false;
  let form: RenderedSection | undefined;
  if (id === 'guide') {
    const row = rows.row(container, 'tutorial');
    row.controlEl.createEl('a', {
      text: t('Open user guide ↗'),
      href: 'https://github.com/tangwz/tangrow#%E4%BD%BF%E7%94%A8%E6%96%B9%E5%BC%8F',
      attr: { target: '_blank', rel: 'noopener noreferrer' }
    });
    for (const item of ITEMS) if (item.section === id && item.id !== 'tutorial') rows.row(container, item.id);
    return { refresh: () => {}, dispose: () => {} };
  }

  const hint = container.createEl('p', { cls: 'tangrow-settings-gate', attr: { role: 'status' } });
  const fields = container.createEl('fieldset', { cls: 'tangrow-settings-fields' });
  const updateGate = () => {
    fields.disabled = !plugin.access.canUse();
    hint.hidden = !fields.disabled;
    hint.textContent = fields.disabled ? t(plugin.access.snapshot().state === 'needs_network'
      ? 'Connect to the internet to renew access and edit local settings.'
      : 'Start a trial or activate this device to edit local settings.') : '';
  };
  const addRow = (key: string, parent: HTMLElement = fields) => rows.row(parent, key);
  const canEdit = () => {
    updateGate();
    return !fields.disabled;
  };
  const presentError = (error: unknown) => new Notice(plugin.error(error));

  function button(row: Setting, label: string, save: () => Promise<void>, disabled = () => false, done?: () => void): HTMLButtonElement {
    const control = row.controlEl.createEl('button', { text: t(label), attr: { type: 'button' } });
    control.disabled = disabled();
    control.onclick = async () => {
      if (!canEdit() || control.disabled) return;
      control.disabled = true;
      try { await save(); done?.(); }
      catch (error) { presentError(error); }
      finally { control.disabled = disabled(); }
    };
    return control;
  }

  function text(row: Setting, value: string): HTMLInputElement {
    return row.controlEl.createEl('input', { type: 'text', value, attr: { 'aria-label': row.nameEl.textContent ?? '' } });
  }

  function toggle(key: string, get: () => boolean, save: (value: boolean) => Promise<void>, parent?: HTMLElement): void {
    const row = addRow(key, parent);
    const control = row.controlEl.createEl('input', { type: 'checkbox', attr: { 'aria-label': row.nameEl.textContent ?? '' } });
    control.checked = get();
    control.onchange = async () => {
      if (!canEdit()) { control.checked = get(); return; }
      control.disabled = true;
      try { await save(control.checked); }
      catch (error) { presentError(error); }
      finally { control.checked = get(); control.disabled = false; }
    };
  }

  function integer(key: string, max: number, get: () => number, save: (value: number) => Promise<void>): void {
    const row = addRow(key);
    const control = row.controlEl.createEl('input', {
      type: 'number', value: String(get()),
      attr: { min: '1', max: String(max), step: '1', 'aria-label': row.nameEl.textContent ?? '' }
    });
    const error = row.infoEl.createDiv({
      cls: 'tangrow-settings-error', attr: { role: 'status', id: `tangrow-settings-${key}-range` }
    });
    control.setAttribute('aria-describedby', error.id);
    error.hidden = true;
    let revision = 0;
    const check = (): number | null => {
      const value = wholeMinutes(control.value, max);
      error.hidden = value !== null;
      error.textContent = value === null ? t('Enter a whole number from 1 to {max}.', { max }) : '';
      control.setAttribute('aria-invalid', String(value === null));
      return value;
    };
    // The value this field showed when rendered, or last sent to be saved, even if that save is still in flight.
    // Another view can change the setting while this page is open, so only a value that differs from it is the
    // user's change: a field left at, or typed back to, that value never writes it back. change, blur and leaving
    // the section can all fire for one edit, and comparing with it also saves that edit once.
    let committed = get();
    let inFlight = 0;
    // Which commit set `committed`. A value can be committed more than once, so a failure is matched by commit, not
    // by value: 45, 25, 45 with the first 45 failing must keep the last 45.
    let latestCommit = 0;
    // Validate while typing, but save only the committed value: typing 300 must not store 3 and 30 on the way.
    const commit = async () => {
      const value = check();
      if (value === null || value === committed || !canEdit()) return;
      // Save even when the setting already holds this value: another view's write of it may still be in flight and
      // could fail, and an unsaved value cannot stand in for this commit. Saving an unchanged value is harmless.
      const inputRevision = latestCommit = ++revision;
      committed = value;
      inFlight++;
      try { await save(value); }
      catch (failure) {
        // Saves land in order, so when the latest commit fails every earlier one has finished and the stored value
        // is final. A failure that later commits superseded changes nothing.
        if (inputRevision === latestCommit) committed = get();
        if (inputRevision === revision) control.value = String(get());
        presentError(failure);
      } finally { inFlight--; }
    };
    const isFocused = () =>
      control.ownerDocument.activeElement === control && control.ownerDocument.hasFocus?.() !== false;
    // Show a value changed elsewhere unless the user is editing here or a save from this field is still landing, so
    // the field never displays a stale value that typing it again could not restore.
    const sync = () => {
      const stored = get();
      if (disposed || inFlight > 0 || stored === committed || isFocused() || wholeMinutes(control.value, max) !== committed) return;
      committed = stored;
      control.value = String(stored);
      check();
    };
    control.oninput = () => { revision++; check(); };
    control.onchange = commit;
    // Closing settings can remove a focused field without a change event, so leaving the section commits too.
    control.onblur = async () => {
      await commit();
      sync();
    };
    pending.push(() => { void commit(); });
    syncs.push(sync);
  }

  /** One model tier of the selected service (docs/AI-ENGINE.md 16.3): presets, or a custom ID. */
  function model(row: Setting, tier: ModelTier): void {
    const preset = plugin.aiModelChoices();
    const recommended = tier === 'fast' ? preset.fastModel || preset.defaultModel : preset.defaultModel;
    // Model IDs never start with "_", so this value cannot collide with a model, including '' for a CLI default.
    const CUSTOM = '__custom__';
    const control = row.controlEl.createEl('select', { attr: { 'aria-label': row.nameEl.textContent ?? t('Model') } });
    for (const option of preset.models) {
      const name = option || t('default model');
      control.createEl('option', { text: option === recommended ? t('{model} (recommended)', { model: name }) : name, attr: { value: option } });
    }
    control.createEl('option', { text: t('Custom…'), attr: { value: CUSTOM } });
    const custom = row.controlEl.createDiv({ cls: 'tangrow-settings-model-custom' });
    const input = custom.createEl('input', { type: 'text', attr: { 'aria-label': t('Custom model ID') } });
    if (preset.modelExample) input.placeholder = preset.modelExample;
    const save = custom.createEl('button', { text: t('Save model'), attr: { type: 'button' } });
    const error = row.infoEl.createDiv({ cls: 'tangrow-settings-error', attr: { role: 'status' } });
    let saving = false;
    const current = () => plugin.aiTierModel(tier);
    /** The saved model the row last showed. */
    let shown = '';
    const sync = () => {
      shown = current();
      control.value = preset.models.includes(shown) ? shown : CUSTOM;
      custom.hidden = control.value !== CUSTOM;
      input.value = custom.hidden ? '' : shown;
    };
    // Other settings and vault changes refresh every row. A custom model ID being typed is kept: the row follows
    // only a change to the saved model, and not while the user is choosing or typing one.
    const refreshFromStore = () => {
      if (current() === shown) return;
      const editing = !custom.hidden && (input.value.trim() !== shown || input.ownerDocument.activeElement === input);
      if (editing || saving) return;
      sync();
    };
    const write = async (value: string, fromCustom: boolean) => {
      if (saving || !canEdit()) return;
      saving = control.disabled = input.disabled = save.disabled = true;
      error.textContent = '';
      try {
        if (plugin.aiModelChoices().id !== preset.id) return;
        if (value.trim() !== current()) await plugin.updateAiSettings(tier === 'fast' ? { aiFastModel: value } : { aiProviderModel: value });
        sync();
      } catch (failure) {
        error.textContent = plugin.error(failure);
        if (!fromCustom) sync();
      } finally {
        saving = control.disabled = input.disabled = save.disabled = false;
      }
    };
    control.onchange = async () => {
      if (!canEdit()) { sync(); return; }
      error.textContent = '';
      custom.hidden = control.value !== CUSTOM;
      if (custom.hidden) await write(control.value, false);
      else input.focus();
    };
    input.oninput = () => { error.textContent = ''; };
    save.onclick = () => write(input.value, true);
    syncs.push(refreshFromStore);
    sync();
  }

  /**
   * Context windows for the connection's models that have no documented limits (docs/AI-WORKSPACE.md 4.6): with one,
   * the AI panel shows how much of it a turn fills; without, only the token estimate. Hidden when every model of the
   * connection is documented.
   */
  function modelWindows(row: Setting): void {
    const list = row.controlEl.createDiv({ cls: 'tangrow-settings-model-windows' });
    const error = row.infoEl.createDiv({ cls: 'tangrow-settings-error', attr: { role: 'status' } });
    let shown = '';
    let inputs: HTMLInputElement[] = [];
    const draw = () => {
      const connection = plugin.aiAgent() ?? plugin.settings.aiProvider;
      const documented = (model: string) => !plugin.aiAgent() && !!PROVIDER_PRESETS[plugin.settings.aiProvider].limits[model]?.context;
      const models = [...new Set([plugin.aiTierModel('strong'), plugin.aiTierModel('fast')])].filter((model) => !documented(model));
      const key = JSON.stringify([connection, models, models.map((model) => plugin.settings.aiModelWindows[`${connection} ${model}`] ?? null)]);
      // A window being typed is kept; the row follows the saved values otherwise.
      if (key === shown || inputs.some((input) => input.ownerDocument.activeElement === input)) return;
      shown = key;
      list.empty();
      inputs = [];
      row.settingEl.hidden = !models.length;
      for (const model of models) {
        const line = list.createDiv({ cls: 'tangrow-settings-model-window' });
        line.createSpan({ cls: 'tangrow-settings-model-window-name', text: model || t('default model') });
        const input = line.createEl('input', { type: 'number', attr: { min: '1000', step: '1000', inputmode: 'numeric', 'aria-label': t('Context window of {model}', { model: model || t('default model') }) } });
        input.placeholder = t('Unknown');
        inputs.push(input);
        const saved = plugin.settings.aiModelWindows[`${connection} ${model}`];
        if (saved) input.value = String(saved);
        const save = line.createEl('button', { text: t('Save'), attr: { type: 'button' } });
        save.onclick = async () => {
          if (!canEdit()) return;
          error.textContent = '';
          save.disabled = true;
          try {
            const value = input.value.trim();
            await plugin.setModelWindow(connection, model, value ? Number(value) : null);
            new Notice(t(value ? 'Context window saved.' : 'Context window removed.'));
          } catch (failure) { error.textContent = plugin.error(failure); }
          finally { save.disabled = false; }
        };
      }
    };
    syncs.push(draw);
    draw();
  }

  /**
   * Connection picker: local agents first where available (desktop owner build), then API key services as a grid
   * of buttons with a one-line hint each. Choosing one redraws the section, whose rows depend on the connection.
   */
  function provider(row: Setting): void {
    const renderedAgent = plugin.aiAgent();
    const rendered = plugin.settings.aiProvider;
    const all: HTMLButtonElement[] = [];
    let choosing = false;
    const choose = async (patch: Parameters<typeof plugin.updateAiSettings>[0]) => {
      if (!canEdit() || choosing) return;
      choosing = true;
      for (const other of all) other.disabled = true;
      try { await plugin.updateAiSettings(patch); }
      catch (failure) { presentError(failure); }
      finally { choosing = false; for (const other of all) other.disabled = false; }
      if (plugin.aiAgent() !== renderedAgent || plugin.settings.aiProvider !== rendered) refresh();
    };
    const kit = plugin.localAgents ? plugin.agentKit : null;
    let services = row.settingEl;
    if (kit) {
      const hint = renderedAgent && kit.presets[renderedAgent].hint;
      row.setDesc(t(hint || 'Local agents need no API key here. Both connection types may use online models.'));
      row.settingEl.createDiv({ cls: 'tangrow-ai-services-title', text: t('Local agents') });
      const agents = row.settingEl.createDiv({ cls: 'tangrow-ai-services', attr: { role: 'group', 'aria-label': t('Local agents') } });
      const addChoice = (id: AgentId) => {
        const choice = agents.createEl('button', { cls: 'tangrow-ai-service', attr: { type: 'button', 'aria-pressed': String(id === renderedAgent), 'data-agent': id } });
        choice.createEl('strong', { text: t(kit.presets[id].label) });
        const label = choice.createSpan({ text: t('Checking…') });
        choice.disabled = choosing;
        choice.onclick = () => id === plugin.aiAgent() ? undefined : choose({ aiConnection: id });
        all.push(choice);
        return label;
      };
      const controller = new AbortController();
      pending.push(() => controller.abort());
      for (const id of plugin.localAgentIds) {
        // Do not flash optional services while probes are pending. A saved but missing connection stays pinned.
        const initial = kit.presets[id].installedOnly ? null : addChoice(id);
        void plugin.detectAgent(id, controller.signal).then((status) => {
          if (controller.signal.aborted) return;
          const selected = renderedAgent === id;
          if (!initial && (!status || status.state === 'missing')) {
            if (selected) {
              if (status) kit.renderAgentSetup(plugin, id, status, row, button, refresh);
              else row.setDesc(t('Could not check the selected CLI. Reopen AI settings to try again.'));
            }
            return;
          }
          const label = initial ?? addChoice(id);
          if (!status) { label.textContent = t('Could not check'); return; }
          label.textContent = kit.renderAgentSetup(plugin, id, status, selected ? row : null, button, refresh);
          label.dataset.state = status.state;
        });
      }
      if (renderedAgent) {
        services = row.settingEl.createEl('details', { cls: 'tangrow-ai-services-title' });
        services.createEl('summary', { text: t('Switch to an API key service') });
      } else row.settingEl.createDiv({ cls: 'tangrow-ai-services-title', text: t('API key') });
    }
    const grid = services.createDiv({ cls: 'tangrow-ai-services', attr: { role: 'group', 'aria-label': t('Model service') } });
    for (const id of PROVIDER_PRESET_IDS) {
      const preset = PROVIDER_PRESETS[id];
      const choice = grid.createEl('button', { cls: 'tangrow-ai-service', attr: { type: 'button', 'aria-pressed': String(!renderedAgent && id === rendered), 'data-service': id } });
      choice.createEl('strong', { text: t(preset.label) });
      choice.createSpan({ text: t(preset.hint) });
      choice.onclick = () => !plugin.aiAgent() && id === plugin.settings.aiProvider ? undefined
        : choose({ ...(plugin.localAgents ? { aiConnection: 'api' as const } : {}), aiProvider: id });
      all.push(choice);
    }
    syncs.push(() => {
      if ((plugin.aiAgent() !== renderedAgent || plugin.settings.aiProvider !== rendered) && !all.some((choice) => choice.disabled)) refresh();
    });
  }

  /** Only the custom service has an address to edit; presets keep their documented base URL. */
  function address(row: Setting): void {
    if (plugin.aiAgent() || plugin.settings.aiProvider !== 'custom') { row.settingEl.hidden = true; return; }
    const control = text(row, plugin.settings.aiCustomBaseUrl);
    control.placeholder = 'https://example.com/v1';
    control.autocomplete = 'off';
    button(row, 'Save address', async () => {
      await plugin.updateAiSettings({ aiCustomBaseUrl: control.value });
      control.value = plugin.settings.aiCustomBaseUrl;
      new Notice(t('Address saved.'));
    });
  }

  function apiKey(row: Setting): void {
    // A local agent uses its own sign-in; Tangrow never handles its credentials.
    if (plugin.aiAgent()) { row.settingEl.hidden = true; return; }
    const service = plugin.settings.aiProvider;
    row.setName(t(service === 'anthropic' ? 'Anthropic API key' : 'API key'));
    const describe = () => {
      row.setDesc(t(plugin.hasAiKey(service)
        ? (plugin.aiKeyProtected(service) ? "A key is saved in Obsidian's secret storage. Enter a new one to replace it, or save an empty value to remove it." : "A key is saved in this plugin's data.json. Enter a new one to replace it, or save an empty value to remove it.")
        : (plugin.aiKeyProtected(service) ? "Stored in Obsidian's secret storage, outside your notes." : "This Obsidian version has no secret storage, so the key is stored in this plugin's data.json. Keep that file out of shared or public sync.")));
    };
    describe();
    syncs.push(describe);
    const control = text(row, '');
    control.type = 'password';
    control.autocomplete = 'off';
    control.placeholder = service === 'anthropic' ? 'sk-ant-...' : 'sk-...';
    button(row, 'Save', async () => {
      const value = control.value;
      await plugin.setAiKey(value, service);
      if (control.value === value) control.value = '';
      describe();
      new Notice(t(value.trim() ? 'API key saved.' : 'API key removed.'));
    });
    const keyUrl = PROVIDER_PRESETS[service].keyUrl;
    if (keyUrl) {
      row.infoEl.createEl('a', {
        cls: 'tangrow-ai-key-link', text: t('Get a key from {service} ↗', { service: t(PROVIDER_PRESETS[service].label) }),
        href: keyUrl, attr: { target: '_blank', rel: 'noopener noreferrer' }
      });
    }
  }

  /** Send a fixed sample through the same provider that handles real tasks. */
  function connectionTest(row: Setting): void {
    const status = row.infoEl.createDiv({ cls: 'tangrow-ai-test', attr: { role: 'status', 'aria-live': 'polite' } });
    let controller: AbortController | undefined;
    const run = row.controlEl.createEl('button', { text: t('Test connection'), attr: { type: 'button' } });
    run.onclick = async () => {
      if (!canEdit() || run.disabled) return;
      controller = new AbortController();
      run.disabled = true;
      status.dataset.state = 'running';
      status.textContent = t('Testing…');
      try {
        const result = await plugin.testAiConnection(controller.signal);
        status.dataset.state = 'ok';
        status.textContent = t('✓ Connected · {models} · {seconds}s', { models: result.models.map((model) => model || t('default model')).join(', '), seconds: (result.ms / 1000).toFixed(1) });
      } catch (failure) {
        status.dataset.state = 'error';
        status.textContent = `✕ ${plugin.error(failure)}`;
      } finally {
        run.disabled = false;
        controller = undefined;
      }
    };
    pending.push(() => controller?.abort());
  }

  switch (id) {
    case 'defaults': {
      const language = addRow('language', container);
      container.insertBefore(language.settingEl, fields);
      language.addDropdown((dropdown) => {
        dropdown.selectEl.setAttribute('aria-label', t('Interface language'));
        dropdown.addOption('zh-CN', t('Simplified Chinese')).addOption('en', 'English')
          .setValue(plugin.settings.language).onChange(async (value) => {
            dropdown.setDisabled(true);
            try { await plugin.setLanguage(value as Locale); refresh(); }
            catch (error) { presentError(error); dropdown.setValue(plugin.settings.language); }
            finally { dropdown.setDisabled(false); }
          });
      });
      toggle('autoOpen', () => plugin.settings.autoOpen, (autoOpen) => plugin.saveSettings({ autoOpen }));
      break;
    }
    case 'folders': {
      form = renderVaultStructure(fields, plugin, canEdit);
      const row = addRow('wikiFolder');
      const value = () => plugin.settings.wikiFolder ?? DEFAULT_WIKI_SUBFOLDER;
      const input = text(row, value());
      button(row, 'Apply', () => plugin.updateWikiFolder(input.value), undefined, () => { input.value = value(); });
      break;
    }
    case 'periodic': form = renderPeriodicSettings(fields, plugin, canEdit); break;
    case 'sidebar':
      toggle('knowledgeEnabled', () => plugin.settings.knowledgeEnabled, (enabled) => plugin.updateKnowledgeEnabled(enabled));
      integer('focusMinutes', 240, () => plugin.settings.focusMinutes, (focusMinutes) => plugin.saveSettings({ focusMinutes }));
      toggle('wideByDefault', () => plugin.settings.wideByDefault, (wideByDefault) => plugin.saveSettings({ wideByDefault }));
      {
        const row = addRow('laterTag');
        const control = text(row, plugin.settings.laterTag);
        control.maxLength = 80;
        const error = row.infoEl.createDiv({ cls: 'tangrow-settings-error', attr: { role: 'status', id: 'tangrow-settings-laterTag-error' } });
        control.setAttribute('aria-describedby', error.id);
        error.hidden = true;
        // Existing tasks keep their tag; the new name only changes which tag the task view reads as Later.
        control.onchange = async () => {
          if (!canEdit()) { control.value = plugin.settings.laterTag; return; }
          const value = control.value.trim().replace(/^#/, '');
          if (value === plugin.settings.laterTag) { error.hidden = true; return; }
          control.disabled = true;
          try {
            await plugin.updateLaterTag(value);
            error.hidden = true;
            control.setAttribute('aria-invalid', 'false');
          } catch (failure) {
            error.hidden = false;
            error.textContent = plugin.error(failure);
            control.setAttribute('aria-invalid', 'true');
          } finally {
            control.disabled = false;
            if (error.hidden) control.value = plugin.settings.laterTag;
          }
        };
      }
      toggle('externalCapture', () => plugin.settings.externalCapture, (externalCapture) => plugin.saveSettings({ externalCapture }));
      renderShortcutSteps(rows.text(fields, 'externalCaptureSteps', 'div'), plugin);
      break;
    case 'ai': {
      toggle('aiEnabled', () => plugin.settings.aiEnabled, (aiEnabled) => plugin.updateAiSettings({ aiEnabled }));
      const connection = fields.createDiv({ cls: 'tangrow-ai-connection' });
      connection.createEl('h3', { text: t('Connection') });
      provider(addRow('aiProvider', connection));
      address(addRow('aiCustomBaseUrl', connection));
      apiKey(addRow('aiApiKey', connection));
      connectionTest(addRow('aiConnectionTest', connection));
      const models = fields.createDiv();
      models.createEl('h3', { text: t('Models') });
      model(addRow('aiFastModels', models), 'fast');
      model(addRow('aiModel', models), 'strong');
      modelWindows(addRow('aiModelWindows', models));
      const scope = fields.createDiv();
      scope.createEl('h3', { text: t('Privacy and scope') });
      const excluded = addRow('aiExcludedFolders', scope);
      const excludedArea = excluded.controlEl.createEl('textarea', { attr: { rows: '3', 'aria-label': excluded.nameEl.textContent ?? '' } });
      excludedArea.value = plugin.settings.aiExcludedFolders.join('\n');
      button(excluded, 'Apply', () => plugin.updateOrganizingPreferences({
        aiExcludedFolders: excludedArea.value.split(/\r?\n/).map((path) => path.trim()).filter(Boolean)
      }));
      toggle('engineTrustedRuns', () => plugin.settings.engineTrustedRuns, (engineTrustedRuns) => plugin.updateOrganizingPreferences({ engineTrustedRuns }), scope);
      const advanced = fields.createEl('details', { cls: 'tangrow-ai-advanced' });
      advanced.createEl('summary', { text: t('Advanced') });
      toggle('prepareDailyReview', () => plugin.settings.prepareDailyReview, (prepareDailyReview) => plugin.updateOrganizingPreferences({ prepareDailyReview }), advanced);
      toggle('showComingSoon', () => plugin.settings.showComingSoon, (showComingSoon) => plugin.updateOrganizingPreferences({ showComingSoon }), advanced);
      const status = addRow('claudian', advanced).controlEl.createSpan({ cls: 'tangrow-settings-status' });
      const statusLabels = { missing: 'Claudian is not installed or enabled', incompatible: 'This Claudian version is not supported', idle: 'No Claudian chat is focused', ready: 'Claudian chat ready' } as const;
      const syncClaudian = () => { status.textContent = t(statusLabels[plugin.agentStatus()]); };
      syncs.push(syncClaudian);
      syncClaudian();
      const usage = container.createDiv({ cls: 'tangrow-settings-ai-usage' });
      form = renderAiUsage(usage, plugin, (parent) => addRow('aiUsage', parent));
      break;
    }
    case 'flomo': {
      const token = addRow('flomoToken');
      const describeToken = () => {
        token.setDesc(t(plugin.hasFlomoToken()
          ? (plugin.flomoTokenProtected() ? "A token is saved in Obsidian's secret storage for this vault. Enter a new one to replace it." : "A token is saved in this plugin's data.json. Enter a new one to replace it.")
          : 'Requires flomo PRO or MAX. In flomo, open Settings → MCP / API → MCP → Add other apps → Token connection, create a token named Tangrow, and paste it here.'));
      };
      describeToken();
      syncs.push(describeToken);
      const tokenInput = text(token, '');
      tokenInput.type = 'password';
      tokenInput.autocomplete = 'off';
      // An empty field never removes the token: that takes the Remove token button.
      button(token, 'Save', async () => {
        const value = tokenInput.value;
        if (!value.trim()) throw new Error('Paste a flomo token first. To remove the saved one, use Remove token.');
        await plugin.setFlomoToken(value);
        if (tokenInput.value === value) tokenInput.value = '';
        new Notice(t('flomo token saved.'));
        // Sync buttons and the start date depend on whether a token is saved.
        refresh();
      });
      token.infoEl.createEl('a', {
        cls: 'tangrow-ai-key-link', text: t('How to create a flomo token ↗'),
        href: 'https://help.flomoapp.com/advance/mcp/token.html', attr: { target: '_blank', rel: 'noopener noreferrer' }
      });
      const test = addRow('flomoConnectionTest');
      const testStatus = test.infoEl.createDiv({ cls: 'tangrow-ai-test', attr: { role: 'status', 'aria-live': 'polite' } });
      button(test, 'Test connection', async () => {
        testStatus.dataset.state = 'running';
        testStatus.textContent = t('Testing…');
        try {
          await plugin.testFlomoConnection();
          testStatus.dataset.state = 'ok';
          testStatus.textContent = t('✓ Connected to flomo');
        } catch (failure) {
          testStatus.dataset.state = 'error';
          testStatus.textContent = `✕ ${plugin.error(failure)}`;
        }
      }, () => !plugin.hasFlomoToken());
      const start = addRow('flomoStartDate');
      const startInput = text(start, plugin.settings.flomoStartDate);
      startInput.placeholder = 'YYYY-MM-DD';
      button(start, 'Apply', () => plugin.updateFlomoSettings({ flomoStartDate: startInput.value.trim() }), undefined, () => { startInput.value = plugin.settings.flomoStartDate; });
      syncs.push(() => { if (document.activeElement !== startInput) startInput.value = plugin.settings.flomoStartDate; });
      toggle('flomoAutoSync', () => plugin.settings.flomoAutoSync, (flomoAutoSync) => plugin.updateFlomoSettings({ flomoAutoSync }));
      const sync = addRow('flomoSync');
      const syncStatus = sync.infoEl.createDiv({ cls: 'tangrow-settings-status', attr: { role: 'status', 'aria-live': 'polite' } });
      const showStatus = () => {
        const report = plugin.flomoReport();
        syncStatus.textContent = plugin.flomoSyncing() ? t('Syncing from flomo…')
          : report ? t('Last sync {time}: {summary}', { time: new Date(report.at).toLocaleString(), summary: plugin.flomoSummary(report) }) : '';
      };
      showStatus();
      syncs.push(showStatus);
      const unavailable = () => !plugin.hasFlomoToken() || plugin.flomoSyncing();
      const syncButtons = [
        button(sync, 'Sync now', async () => { await plugin.syncFlomo('incremental'); }, unavailable),
        button(addRow('flomoFullCheck'), 'Run full check', async () => { await plugin.syncFlomo('full'); }, unavailable)
      ];
      // A sync started elsewhere, such as the automatic one, enables the buttons again when it ends.
      syncs.push(() => { for (const control of syncButtons) control.disabled = unavailable(); });
      // Outside the activation lock: a saved credential can always be removed.
      const removal = addRow('flomoTokenRemove', container);
      const remove = removal.controlEl.createEl('button', { text: t('Remove token'), attr: { type: 'button' } });
      const showRemoval = () => { removal.settingEl.hidden = !plugin.hasFlomoToken(); };
      remove.onclick = async () => {
        remove.disabled = true;
        try {
          await plugin.setFlomoToken('');
          new Notice(t('flomo token removed.'));
          refresh();
        } catch (error) { presentError(error); }
        finally { remove.disabled = false; showRemoval(); }
      };
      showRemoval();
      syncs.push(showRemoval);
      break;
    }
    case 'reports': {
      toggle('trackEditingActivity', () => plugin.settings.trackEditingActivity, (trackEditingActivity) => plugin.updateReportSettings({ trackEditingActivity }));
      integer('activityGoalMinutes', 1440, () => plugin.settings.activityGoalMinutes, (activityGoalMinutes) => plugin.updateReportSettings({ activityGoalMinutes }));
      const row = addRow('reportExcludedFolders');
      const textarea = row.controlEl.createEl('textarea', { attr: { rows: '3', 'aria-label': row.nameEl.textContent ?? '' } });
      textarea.value = plugin.settings.reportExcludedFolders.join('\n');
      button(row, 'Apply', () => plugin.updateReportSettings({
        reportExcludedFolders: textarea.value.split(/\r?\n/).map((path) => path.trim()).filter(Boolean)
      }));
      break;
    }
    case 'maintenance':
      button(addRow('setup'), 'Set up Bases', () => plugin.setup());
      button(addRow('migration'), 'Move to 99-Tangrow', () => plugin.migrateCompanionFolder(),
        () => plugin.settings.supportFolder === DEFAULT_SETTINGS.supportFolder);
      button(addRow('agentGuide'), 'Open agent guide', () => plugin.openAiGuide());
      break;
  }
  updateGate();
  const unsubscribe = form || syncs.length ? plugin.subscribe(() => {
    form?.refresh();
    for (const sync of syncs) sync();
  }) : undefined;
  return {
    refresh: () => { updateGate(); form?.refresh(); },
    dispose: () => {
      disposed = true;
      form?.dispose();
      unsubscribe?.();
      for (const commit of pending) commit();
    }
  };
}

export function wholeMinutes(value: string, max: number): number | null {
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= max ? minutes : null;
}

/** Reproducible Shortcuts setup for `obsidian://tangrow-capture`; no .shortcut file is shipped. */
function renderShortcutSteps(element: HTMLElement, plugin: TangrowPlugin): void {
  const t = plugin.t.bind(plugin);
  element.addClass('tangrow-settings-steps');
  element.createEl('p', { text: t('Set up an iOS or iPadOS shortcut:') });
  const list = element.createEl('ol');
  list.createEl('li', { text: t('Create a shortcut that starts with “Ask for Input” (text), or receives text or URLs from the Share Sheet.') });
  list.createEl('li', { text: t('Add “URL Encode” for that text.') });
  list.createEl('li', { text: t('Add “Open URLs” with obsidian://tangrow-capture?vault={vault}&text=(encoded text)&id=(current date in ISO 8601 format).', { vault: encodeURIComponent(plugin.app.vault.getName()) }) });
  element.createEl('p', { text: t('Add &source=(encoded web address) to keep where a shared page came from, or &open=true to show the captures page afterward.') });
}
