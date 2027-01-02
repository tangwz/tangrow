import { accessErrorMessage } from '../src/access-messages';
import assert from 'node:assert/strict';
import { localAgentKit as providers } from '../src/engine/providers/local-agents';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { build } from 'esbuild';
import { Access, type AccessResult, type AccessState } from '../src/access';
import type { StoredRecoveryDraft } from '../src/draft-submissions';
import type { AgentId } from '../src/engine/providers/agent-ids';
import type { LocalAgentStatus } from '../src/engine/providers/agents';
import { createProvider } from '../src/engine/providers/factory';
import type { HttpRequest, HttpResponse } from '../src/engine/providers/openai-compatible';
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS } from '../src/engine/providers/presets';
import type { UsageSummary, UsageTotals } from '../src/engine/usage';
import { signLease, type Lease } from '../src/license/format';
import type TangrowPlugin from '../src/main';
import { ITEMS, SECTION_IDS, SECTIONS, searchSettings } from '../src/settings/catalog';
import { DEFAULT_SETTINGS } from '../src/types';
import * as mock from './obsidian-mock';
import vector from './fixtures/license-vectors.json';

type ElementOptions = { text?: string; value?: string; type?: string; placeholder?: string; href?: string; cls?: string; attr?: Record<string, string> };
type ElementDocument = EventTarget & {
  activeElement: Element | null;
  hasFocus(): boolean;
  defaultView?: {
    setTimeout?(callback: () => void, delay: number): void;
    open?(url: string): void;
    navigator?: { clipboard: { writeText(text: string): Promise<void> } };
  };
};

class Element extends EventTarget {
  children: Element[] = [];
  parentElement: Element | null = null;
  ownerDocument: ElementDocument = Object.assign(new EventTarget(), { activeElement: null, hasFocus: () => true });
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  classes = new Set<string>();
  classList = this.classes;
  textContent = '';
  value = '';
  placeholder = '';
  isConnected = true;
  readOnly = false;
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection = 'none';
  scrollTop = 0;
  checked = false;
  disabled = false;
  hidden = false;
  open = false;
  onclick?: () => void | Promise<void>;
  oninput?: () => void | Promise<void>;
  onchange?: () => void | Promise<void>;
  onblur?: () => void | Promise<void>;

  constructor(readonly tagName = 'DIV') { super(); }

  createEl(tag: string, options: ElementOptions = {}): Element {
    const element = new Element(tag.toUpperCase());
    element.parentElement = this;
    element.ownerDocument = this.ownerDocument;
    element.attributes = { ...options.attr };
    if (options.type) element.attributes.type = options.type;
    if (options.href) element.attributes.href = options.href;
    element.textContent = options.text ?? '';
    element.value = options.value ?? '';
    element.placeholder = options.placeholder ?? options.attr?.placeholder ?? '';
    for (const name of options.cls?.split(' ') ?? []) element.classes.add(name);
    this.children.push(element);
    return element;
  }

  createDiv(options?: ElementOptions): Element { return this.createEl('div', options); }
  createSpan(options?: ElementOptions): Element { return this.createEl('span', options); }
  addClass(name: string): void { this.classes.add(name); }
  removeClass(name: string): void { this.classes.delete(name); }
  empty(): void { this.children = []; }
  remove(): void { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this); }
  focus(): void { this.ownerDocument.activeElement = this; }
  select(): void { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  setSelectionRange(start: number, end: number): void { this.selectionStart = start; this.selectionEnd = end; }
  scrollIntoView(): void {}
  click(): void {
    if (!this.disabled) {
      this.dispatchEvent(new Event('click'));
      void this.onclick?.();
    }
  }
  setAttribute(key: string, value: string): void { this.attributes[key] = value; }
  getAttribute(key: string): string | null { return this.attributes[key] ?? null; }
  removeAttribute(key: string): void { delete this.attributes[key]; }
  insertBefore(child: Element, sibling: Element | null): void {
    child.remove();
    child.parentElement = this;
    this.children.splice(sibling ? this.children.indexOf(sibling) : this.children.length, 0, child);
  }

  descendants(): Element[] { return this.children.flatMap((child) => [child, ...child.descendants()]); }
  contains(other: unknown): boolean { return other === this || this.descendants().includes(other as Element); }
  querySelectorAll(selector: string): Element[] {
    const attribute = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    return this.descendants().filter((element) => attribute ? element.getAttribute(attribute) !== null : element.tagName.toLowerCase() === selector);
  }

  querySelector(selector: string): Element | undefined {
    const id = /^\[data-setting-id="([^"]+)"\]$/.exec(selector)?.[1];
    return this.descendants().find((element) => {
      if (id) return element.dataset.settingId === id;
      if (selector === 'select:enabled') return element.tagName === 'SELECT' && !element.disabled;
      if (selector === '[aria-pressed="true"]') return element.getAttribute('aria-pressed') === 'true';
      if (selector.includes(':enabled')) return ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(element.tagName)
        && !element.disabled && !element.hidden;
      return element.tagName.toLowerCase() === selector;
    });
  }
}

class Setting {
  settingEl: Element;
  infoEl: Element;
  nameEl: Element;
  descEl: Element;
  controlEl: Element;

  constructor(parent: Element) {
    this.settingEl = parent.createDiv();
    this.infoEl = this.settingEl.createDiv();
    this.nameEl = this.infoEl.createDiv();
    this.descEl = this.infoEl.createDiv();
    this.controlEl = this.settingEl.createDiv();
  }

  setName(name: string): this { this.nameEl.textContent = name; return this; }
  setDesc(description: string): this { this.descEl.textContent = description; return this; }
  addText(buildText: (text: {
    inputEl: Element;
    setPlaceholder(value: string): unknown;
    onChange(change: (value: string) => void): unknown;
  }) => void): void {
    const inputEl = this.controlEl.createEl('input');
    buildText({
      inputEl,
      setPlaceholder(value) { inputEl.setAttribute('placeholder', value); return this; },
      onChange(change) { inputEl.oninput = () => change(inputEl.value); return this; }
    });
  }
  addButton(buildButton: (button: {
    setButtonText(text: string): unknown;
    setCta(): unknown;
    setDisabled(disabled: boolean): unknown;
    onClick(click: () => void | Promise<void>): unknown;
  }) => void): this {
    const control = this.controlEl.createEl('button', { type: 'button' });
    buildButton({
      setButtonText(text) { control.textContent = text; return this; },
      setCta() { return this; },
      setDisabled(disabled) { control.disabled = disabled; return this; },
      onClick(click) { control.onclick = click; return this; }
    });
    return this;
  }
  addDropdown(buildDropdown: (dropdown: {
    selectEl: Element;
    addOption(value: string, text: string): unknown;
    setValue(value: string): unknown;
    onChange(change: (value: string) => void): unknown;
  }) => void): void {
    const control = this.controlEl.createEl('select');
    const dropdown = {
      selectEl: control,
      addOption(value: string, text: string) { control.createEl('option', { value, text }); return this; },
      setValue(value: string) { control.value = value; return this; },
      onChange() { return this; }
    };
    buildDropdown(dropdown);
  }
}

class PluginSettingTab {
  containerEl = new Element();
}

class Modal {
  static current: Modal | null = null;
  contentEl = new Element();
  title = '';
  setTitle(title: string): void { this.title = title; }
  open(): void { Modal.current = this; this.onOpen(); }
  close(): void { Modal.current = null; this.onClose(); }
  onOpen(): void {}
  onClose(): void {}
}

const repository = fileURLToPath(new URL('../', import.meta.url));
const bundle = await build({
  absWorkingDir: repository,
  stdin: {
    contents: "export { default as TangrowPlugin } from './src/main'; export { TangrowSettings } from './src/settings/tab'; export { AccessGate } from './src/access-gate'; export { renderAgentDetail } from './src/settings/local-agents'; export { workBuddyRoute } from './src/settings/workbuddy'; export { ScopeConsentModal } from './src/ai-organize-modals'; export { ChatSessions } from './src/chat-sessions'; export { memoryChatStore } from './src/chat-store';",
    resolveDir: repository
  },
  bundle: true, write: false, format: 'cjs', platform: 'node', target: 'node22', external: ['obsidian']
});
const moduleObject: { exports: unknown } = { exports: {} };
const requireModule = createRequire(import.meta.url);
new Function('module', 'exports', 'require', bundle.outputFiles[0]!.text)(
  moduleObject, moduleObject.exports, (name: string) => name === 'obsidian' ? { ...mock, Setting, PluginSettingTab, Modal } : requireModule(name)
);
const harness = moduleObject.exports as {
  workBuddyRoute: typeof import('../src/settings/workbuddy').workBuddyRoute;
  renderAgentDetail: typeof import("../src/settings/local-agents").renderAgentDetail;
  TangrowPlugin: new (app: mock.MockApp) => TangrowPlugin & { saveFailures: number; saveCalls: number; savedData: unknown };
  TangrowSettings: new (host: TangrowPlugin) => PluginSettingTab & { display(): void; hide(): void };
  AccessGate: new (host: TangrowPlugin, root: Element, flush: () => void, restore: () => void) => { mount(): void; dispose(): void };
  ScopeConsentModal: typeof import('../src/ai-organize-modals').ScopeConsentModal;
  ChatSessions: typeof import('../src/chat-sessions').ChatSessions;
  memoryChatStore: typeof import('../src/chat-store').memoryChatStore;
};

const localAgentKit = { ...providers, renderAgentDetail: harness.renderAgentDetail, workBuddyRoute: harness.workBuddyRoute };

function settingsApp() {
  const app = mock.createMockApp();
  const preferences = new Map<string, unknown>();
  Object.assign(app, {
    loadLocalStorage: (key: string) => preferences.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => { preferences.set(key, value); }
  });
  return app;
}

function fixture(language: 'en' | 'zh-CN' = 'en') {
  const app = settingsApp();
  const plugin = new harness.TangrowPlugin(app);
  plugin.settings.language = language;
  plugin.manifest.version = '1.2.3';
  const listeners = new Set<(event: string) => void>();
  const cleanup: (() => void)[] = [];
  const access = {
    state: 'active' as AccessState,
    snapshot() { return { state: this.state, remainingMs: 0 }; },
    canUse() { return this.state === 'active' || this.state === 'trial'; },
    hasLease() { return this.state === 'active' || this.state === 'needs_network'; },
    subscribe(listener: (event: string) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    change(state: AccessState) { this.state = state; for (const listener of listeners) listener('change'); },
    deviceList: null as Access['deviceList'],
    deviceLimitReached: false,
    ownerBuild: false,
    ended: null as Access['ended'],
    async activate(_code: string): Promise<AccessResult> { return { ok: true }; },
    async renew(): Promise<AccessResult> { return { ok: true }; },
    async release(): Promise<AccessResult> { return { ok: true }; }
  };
  Object.assign(plugin, { access, register: (dispose: () => void) => cleanup.push(dispose) });
  const tab = new harness.TangrowSettings(plugin);
  tab.display();
  const root = tab.containerEl;
  const byText = (text: string) => {
    const element = root.descendants().find((item) => item.textContent === text);
    assert.ok(element, `Expected to find "${text}"`);
    return element;
  };
  return {
    app, plugin, tab, root, access, listeners,
    dispose: () => { for (const dispose of cleanup) dispose(); },
    navigate: (name: string) => byText(name).parentElement!.click(),
    row: (id: string) => root.querySelector(`[data-setting-id="${id}"]`)!,
    byText
  };
}

test('every existing preference and maintenance action renders once in its assigned section', () => {
  const { root, navigate, byText, dispose } = fixture();
  const rendered: string[] = [];
  for (const section of SECTION_IDS.filter((id) => id !== 'welcome')) {
    navigate(SECTIONS[section].name);
    const ids = root.descendants().flatMap((element) => element.dataset.settingId ?? []);
    assert.deepEqual(ids.sort(), ITEMS.filter((item) => item.section === section).map((item) => item.id).sort());
    rendered.push(...ids);
    byText('Back to settings').click();
  }
  // The connection, its key, address, models and context windows are edited in the connection list (aiConnections).
  // enginePreviewedTasks is a record of shown previews, not a preference.
  const inConnections = ['aiProvider', 'aiModel', 'aiFastModels', 'aiCustomBaseUrl', 'aiApiKey', 'aiModelWindows', 'aiProviderModels', 'aiProviderKeys', 'aiConnection', 'aiAgentModels'];
  const expectedSettings = [...Object.keys(DEFAULT_SETTINGS).filter((key) => !['journalFormat', 'journalFormats', 'journalTemplates', 'habits', 'enginePreviewedTasks', ...inConnections].includes(key)), 'aiConnections'];
  const periodic = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'].flatMap((period) => [`format-${period}`, `template-${period}`]);
  for (const id of [...expectedSettings, ...periodic, 'setup', 'migration', 'agentGuide']) {
    assert.equal(rendered.filter((entry) => entry === id).length, 1, id);
  }
  dispose();
});

test('Wiki folder settings keep existing files in place and reject an excluded or occupied path', async () => {
  const { app, plugin, navigate, row, dispose } = fixture();
  const resources = plugin.settings.resourcesFolder;
  const original = app.vault.seedFile(`${resources}/Wiki/Existing.md`, '# Existing\n');
  navigate('Vault structure');
  const setting = row('wikiFolder');
  assert.equal(setting.querySelector('input')?.value, 'Wiki');
  const input = setting.querySelector('input')!;
  const apply = setting.querySelector('button')!;
  input.value = 'Encyclopedia/Topics';
  await apply.onclick?.();
  assert.equal(plugin.settings.wikiFolder, 'Encyclopedia/Topics');
  assert.equal(original.path, `${resources}/Wiki/Existing.md`);
  assert.deepEqual(app.vault.createdPaths, []);

  plugin.settings.aiExcludedFolders = [`${resources}/Private`];
  await assert.rejects(plugin.updateWikiFolder('private/Topics'), /excluded from AI/u);
  app.vault.seedFile(`${resources}/Occupied`, 'File');
  await assert.rejects(plugin.updateWikiFolder('Occupied/Topics'), /blocks the Wiki folder/u);
  assert.equal(plugin.settings.wikiFolder, 'Encyclopedia/Topics');
  dispose();
});

test('the Wiki entry previews both sends and reopens a pending proposal without using the model again', async () => {
  const { app, plugin, dispose } = fixture();
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  const original = app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === path.replace(/\.md$/u, '') ? original : null;
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const opened: string[] = [];
  plugin.openEngineReview = async (id) => { if (id) opened.push(id); };
  let calls = 0;
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() {
      const json = calls++ === 0
        ? { topics: [{ topicId: '', newTitle: 'Research methods', sources: [path], reason: 'Useful topic', confidence: 'high' }] }
        : { summary: { text: 'A cited summary', sources: [path] }, points: [], disagreements: [], relatedTopics: [], reason: 'Evidence', confidence: 'high' };
      return { json, usage: { input: 20, output: 5 } };
    }
  });
  const button = (text: string) => {
    const control = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === text);
    assert.ok(control, `Wiki modal shows ${text}`);
    return control;
  };
  assert.equal(await plugin.wikiPendingCount(), 1);
  const run = plugin.runWikiCompile();
  await settleOnboardingWrites();
  assert.equal(calls, 0);
  button('Send').click();
  await settleOnboardingWrites();
  assert.equal(calls, 1);
  assert.equal(Modal.current?.title, 'Choose materials to compile');
  const source = Modal.current?.contentEl.querySelector('input');
  assert.ok(source);
  assert.equal(source.checked, false);
  assert.equal(button('Continue to send preview').disabled, true);
  source.checked = true;
  source.dispatchEvent(new Event('change'));
  button('Continue to send preview').click();
  await settleOnboardingWrites();
  assert.equal(calls, 1);
  button('Send').click();
  await run;
  assert.equal(calls, 2);
  assert.equal(plugin.wikiStatus().tokens, 50);
  assert.equal(opened.length, 1);
  assert.equal(app.vault.createdPaths.length, 0);
  assert.equal(original.content, '# Research\n\nSource evidence.\n');
  await plugin.runWikiCompile();
  assert.deepEqual(opened, [opened[0], opened[0]]);
  assert.equal(calls, 2);
  dispose();
});

test('the panel\'s Wiki button runs the same compile through organize, reports its steps and records usage', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const opened: string[] = [];
  plugin.openEngineReview = async (id) => { if (id) opened.push(id); };
  await assert.rejects(plugin.organize('wiki-compile', null), /No materials are waiting for the Wiki/u);
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  const original = app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === path.replace(/\.md$/u, '') ? original : null;
  let calls = 0;
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() {
      const json = calls++ === 0
        ? { topics: [{ topicId: '', newTitle: 'Research methods', sources: [path], reason: 'Useful topic', confidence: 'high' }] }
        : { summary: { text: 'A cited summary', sources: [path] }, points: [], disagreements: [], relatedTopics: [], reason: 'Evidence', confidence: 'high' };
      return { json, usage: { input: 20, output: 5 } };
    }
  });
  const button = (text: string) => {
    const control = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === text);
    assert.ok(control, `Wiki modal shows ${text}`);
    return control;
  };
  const steps: string[] = [];
  const run = plugin.organize('wiki-compile', null, { onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  button('Send').click();
  await settleOnboardingWrites();
  // While the topic dialog waits for the user, the run is not generating.
  assert.deepEqual(steps, ['context', 'generating', 'waiting']);
  const source = Modal.current?.contentEl.querySelector('input');
  assert.ok(source);
  source.checked = true;
  source.dispatchEvent(new Event('change'));
  button('Continue to send preview').click();
  await settleOnboardingWrites();
  button('Send').click();
  const outcome = await run;
  assert.equal(outcome.state, 'proposal');
  assert.deepEqual(opened, [], 'the panel shows the proposal itself');
  assert.deepEqual(steps, ['context', 'generating', 'waiting', 'waiting', 'context', 'generating']);
  // Each request is in the usage history under the Wiki task, with the connection's service and tier.
  const byTask = plugin.engine.usageSummary().byTask;
  assert.deepEqual(byTask.map((group) => [group.key, group.runs, group.input, group.output]), [['wiki-compile', 2, 40, 10]]);
  assert.equal(plugin.wikiStatus().tokens, 50);
  // A second press reopens the waiting proposal without asking the model again.
  assert.deepEqual(await plugin.organize('wiki-compile', null), outcome);
  assert.equal(calls, 2);
  dispose();
});

test('an answer hint stops before sending once a note the answer drew on is excluded (distill and Wiki)', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  plugin.openEngineReview = async () => undefined;
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  const original = app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  const other = app.vault.seedFile('Private/Other.md', 'Secret numbers.');
  app.metadataCache.getFirstLinkpathDest = (link) => link === path.replace(/\.md$/u, '') ? original : null;
  let calls = 0;
  plugin.providerFactory = () => ({ id: 'anthropic', async generate() { calls++; throw new Error('not expected'); } });
  const hint = { hint: 'Other said the numbers were 42.', hintPaths: () => [path, 'Private/Other.md'] };
  const send = () => {
    const control = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === 'Send');
    assert.ok(control, 'the send preview is open');
    control.click();
  };
  // The note is excluded while the send preview is open: nothing goes out.
  const distill = plugin.organize('distill-cards', path, hint);
  await settleOnboardingWrites();
  plugin.settings.aiExcludedFolders = ['Private'];
  send();
  await assert.rejects(distill, /drew on is now excluded from AI/u);
  // Already excluded: refused before anything is read or previewed.
  await assert.rejects(plugin.organize('wiki-compile', null, { ...hint, scope: [path] }), /drew on is now excluded from AI/u);
  plugin.settings.aiExcludedFolders = [];
  const wiki = plugin.organize('wiki-compile', null, { ...hint, scope: [path] });
  await settleOnboardingWrites();
  // Excluded by its own frontmatter (no settings change) while the Wiki send preview is open.
  other.content = '---\ntangrow_ai: false\n---\nSecret numbers.';
  send();
  await assert.rejects(wiki, /drew on is now excluded from AI/u);
  assert.equal(calls, 0);

  // Trusted runs skip a preview already seen, but never for a run from an answer: the preview names the service.
  other.content = 'Secret numbers.';
  plugin.settings.engineTrustedRuns = true;
  plugin.settings.enginePreviewedTasks = ['distill-cards'];
  const trusted = assert.rejects(plugin.organize('distill-cards', path), /not expected/u);
  await settleOnboardingWrites();
  assert.equal(Modal.current, null, 'a trusted, previewed task goes without the preview');
  await trusted;
  assert.equal(calls, 1);
  const fromAnswer = plugin.organize('distill-cards', path, hint);
  await settleOnboardingWrites();
  const shown = Modal.current as Modal | null;
  assert.ok(shown, 'a run from an answer shows the preview anyway');
  shown.close();
  await fromAnswer.catch(() => null);
  assert.equal(calls, 1, 'closing the preview sends nothing');
  dispose();
});

test('stopping a run from another window closes the "send more" dialog: the run ends stopped, frees the slot and sends nothing', async () => {
  const app = mock.createMockApp();
  const organized: string[] = [];
  const manager = new harness.ChatSessions({
    store: () => harness.memoryChatStore(), askChat: async () => { throw new Error('not asked'); }, read: async () => null,
    allowed: () => () => true, exists: () => true, kind: () => '', t: (source) => source, describeError: (error) => String(error),
    organize: async (task) => { organized.push(task); return { state: 'proposal', proposalId: 'p1' }; },
    now: () => Date.now(), id: (() => { let next = 0; return () => `s${++next}`; })()
  });
  const consent = (signal: AbortSignal) => new harness.ScopeConsentModal(app as never, [{ kind: 'wiki-topics' }], (source) => source).ask(signal);
  const session = manager.create([]);
  const pending = manager.runTask(session, { task: 'wiki-compile', path: null, name: 'A', title: 't', hint: 'answer', scope: ['A.md'], consent });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(Modal.current, 'the dialog is open');
  assert.ok(manager.busy?.run, 'the run holds the one foreground slot');
  // "Stop" in another window.
  manager.stopRun(manager.busy!.run!);
  const run = await Promise.race([pending, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 200))]);
  assert.notEqual(run, 'hung', 'the run does not wait for an answer to a dialog nobody needs any more');
  assert.equal(Modal.current, null, 'the dialog closed');
  assert.equal(run && run !== 'hung' ? run.state : null, 'stopped');
  assert.equal(manager.busy, null, 'the slot is free');
  assert.deepEqual(organized, [], 'nothing was sent');
  // Stopped before the dialog would open: it never opens.
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await consent(stopped.signal), false);
  assert.equal(Modal.current, null);
});

for (const where of ['message', 'padding'] as const) test(`Wiki topics that arrive while the user is typing wait behind a notice; a click on its ${where} opens the dialog and the choice applies as usual`, async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  plugin.openEngineReview = async () => undefined;
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  const original = app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === path.replace(/\.md$/u, '') ? original : null;
  let calls = 0;
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() {
      // While the model works, the user types in another note (what the plugin's editor-change handler records).
      if (calls === 0) Object.assign(plugin, { lastEditorChange: Date.now() });
      const json = calls++ === 0
        ? { topics: [{ topicId: '', newTitle: 'Research methods', sources: [path], reason: 'Useful topic', confidence: 'high' }] }
        : { summary: { text: 'A cited summary', sources: [path] }, points: [], disagreements: [], relatedTopics: [], reason: 'Evidence', confidence: 'high' };
      return { json, usage: { input: 20, output: 5 } };
    }
  });
  const button = (text: string) => {
    const control = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === text);
    assert.ok(control, `Wiki modal shows ${text}`);
    return control;
  };
  const run = plugin.organize('wiki-compile', null);
  await settleOnboardingWrites();
  button('Send').click();
  await settleOnboardingWrites();
  // The topics are ready, but no dialog took the keyboard: a notice says so instead.
  assert.equal(Modal.current as Modal | null, null, 'no dialog opens while the user is typing');
  const notice = mock.Notice.last!;
  assert.equal(notice.text, 'Wiki topics are ready to confirm. Click here to review them.');
  assert.equal(notice.duration, 0, 'the notice stays until clicked');
  assert.equal(calls, 1);
  // Obsidian dismisses the notice on a click in its padding too, outside the message element (#322).
  if (where === 'message') notice.noticeEl.click(); else notice.containerEl.click();
  await settleOnboardingWrites();
  assert.equal(notice.hidden, true);
  const source = (Modal.current as Modal | null)?.contentEl.querySelector('input');
  assert.ok(source, 'the click opens the topic dialog');
  source.checked = true;
  source.dispatchEvent(new Event('change'));
  button('Continue to send preview').click();
  await settleOnboardingWrites();
  button('Send').click();
  assert.equal((await run).state, 'proposal');
  assert.equal(calls, 2);
  dispose();
});

test('stopping a Wiki compile while its topics wait behind the notice hides the notice and sends nothing more', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  const original = app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === path.replace(/\.md$/u, '') ? original : null;
  let calls = 0;
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() {
      calls++;
      Object.assign(plugin, { lastEditorChange: Date.now() });
      return { json: { topics: [{ topicId: '', newTitle: 'Research methods', sources: [path], reason: 'Useful topic', confidence: 'high' }] }, usage: { input: 20, output: 5 } };
    }
  });
  const controller = new AbortController();
  const run = plugin.organize('wiki-compile', null, { signal: controller.signal });
  await settleOnboardingWrites();
  Modal.current!.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === 'Send')!.click();
  await settleOnboardingWrites();
  const notice = mock.Notice.last!;
  assert.equal(notice.hidden, false);
  controller.abort();
  assert.equal((await run).state, 'cancelled');
  assert.equal(notice.hidden, true);
  assert.equal(Modal.current, null);
  assert.equal(calls, 1);
  dispose();
});

test('stopping a Wiki compile from the panel closes the topic dialog that waits for the user', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const path = `${plugin.settings.resourcesFolder}/Research.md`;
  app.vault.seedFile(path, '# Research\n\nSource evidence.\n');
  let calls = 0;
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() {
      calls++;
      return { json: { topics: [{ topicId: '', newTitle: 'Research methods', sources: [path], reason: 'Useful topic', confidence: 'high' }] }, usage: { input: 20, output: 5 } };
    }
  });
  const controller = new AbortController();
  const steps: string[] = [];
  const run = plugin.organize('wiki-compile', null, { signal: controller.signal, onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === 'Send')?.click();
  await settleOnboardingWrites();
  assert.deepEqual(steps, ['context', 'generating', 'waiting']);
  const dialog = Modal.current;
  assert.ok(dialog?.contentEl.descendants().some((el) => el.tagName === 'BUTTON' && el.textContent === 'Continue to send preview'));
  controller.abort();
  assert.deepEqual(await run, { state: 'cancelled', proposalId: null });
  assert.notEqual(Modal.current, dialog, 'the topic dialog closed');
  assert.equal(calls, 1);
  assert.equal(plugin.wikiStatus().running, false);
  dispose();
});

/** DeepSeek through its real adapter, with replies shaped like JSON-mode output and one handler per request. */
function wikiService(plugin: TangrowPlugin, replies: Array<(request: HttpRequest) => Promise<HttpResponse> | HttpResponse>) {
  const requests: string[] = [];
  plugin.providerFactory = () => createProvider({ preset: 'deepseek', baseUrl: '', model: 'deepseek-v4-pro', apiKey: 'sk-test-only' }, {
    transport: async (request) => {
      const system = JSON.parse(request.body).messages[0].content as string;
      requests.push(system.startsWith('Classify') ? 'classify' : 'compile');
      const next = replies.shift();
      assert.ok(next, 'Unexpected model request');
      return next(request);
    }
  });
  return { requests };
}

function jsonModeReply(content: string): HttpResponse {
  return { status: 200, text: JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1500, completion_tokens: 200 } }) };
}

function wikiReplies(material: string, reply = jsonModeReply) {
  const bare = material.replace(/\.md$/u, '');
  return {
    // Fenced, an extra field, a source without .md and Chinese punctuation in the new title.
    classify: () => reply('```json\n' + JSON.stringify({ topics: [
      { topicId: '', newTitle: '重试：为什么要去重？', sources: [bare], reason: '论文讨论重试去重。', confidence: 'high', score: 0.92 }
    ] }) + '\n```'),
    // Prose before the object, an extra field, empty lists left out and a citation without .md.
    compile: () => reply('以下是主题页内容：\n' + JSON.stringify({
      summary: { text: '重试需要服务端去重，「回执表」是常见做法。', sources: [bare] },
      points: [{ text: '回执需要持久化，并设置过期时间。', sources: [material], weight: 1 }],
      reason: '综合了本批素材。', confidence: 'high', notes: '模型额外附带的说明'
    }))
  };
}

function wikiButton(text: string) {
  const control = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === text);
  assert.ok(control, `Wiki modal shows ${text}`);
  return control;
}

test('a compiled Wiki topic from a JSON-mode reply applies, undoes to nothing and is queued again', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const material = `${plugin.settings.resourcesFolder}/重试论文.md`;
  const original = '# 重试论文\n\n客户端重试必须配合服务端去重。\n';
  const file = app.vault.seedFile(material, original);
  app.metadataCache.getFirstLinkpathDest = (link) => link === material.replace(/\.md$/u, '') ? file : null;
  const replies = wikiReplies(material);
  const { requests } = wikiService(plugin, [replies.classify, replies.compile, replies.compile]);
  const steps: string[] = [];
  const run = plugin.organize('wiki-compile', null, { onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  wikiButton('Send').click();
  await settleOnboardingWrites();
  const source = Modal.current?.contentEl.querySelector('input');
  assert.ok(source);
  source.checked = true;
  source.dispatchEvent(new Event('change'));
  wikiButton('Continue to send preview').click();
  await settleOnboardingWrites();
  wikiButton('Send').click();
  const outcome = await run;
  assert.equal(outcome.state, 'proposal');
  assert.deepEqual(requests, ['classify', 'compile']);
  const stored = plugin.engine.proposal(outcome.proposalId!);
  assert.ok(stored);
  const topic = `${plugin.settings.resourcesFolder}/${plugin.settings.wikiFolder}/重试：为什么要去重？.md`;
  assert.deepEqual(stored.proposal.changes.map(({ kind, target }) => [kind, target]), [['create-note', topic]]);
  assert.equal(app.vault.getAbstractFileByPath(topic), null, 'nothing is written before the user applies');

  const applied = await plugin.engine.apply(stored.proposal.id, new Set(stored.proposal.changes.map(({ id }) => id)));
  assert.deepEqual(applied.summary.paused, []);
  const page = (app.vault.getAbstractFileByPath(topic) as mock.TFile | null)?.content ?? '';
  assert.match(page, /tangrow_kind: "?wiki"?/u);
  assert.match(page, /## Summary\n\n- 重试需要服务端去重，「回执表」是常见做法。 — \[\[[^\]]*重试论文\|重试论文\]\]/u);
  assert.match(page, /## Key points\n\n- 回执需要持久化，并设置过期时间。/u);
  assert.doesNotMatch(page, /## Disagreements|## Related topics|模型额外附带/u);
  assert.match(page, /## My notes\n$/u);

  await plugin.engine.undo(applied.changeSetId);
  assert.equal(app.vault.getAbstractFileByPath(topic), null);
  assert.deepEqual(app.vault.trashedPaths.map(({ path }) => path), [topic]);
  assert.equal((app.vault.getAbstractFileByPath(material) as mock.TFile).content, original);

  // The confirmed assignment is still queued: the next run goes straight to the compile request.
  steps.length = 0;
  const again = plugin.organize('wiki-compile', null, { onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  wikiButton('Send').click();
  assert.equal((await again).state, 'proposal');
  assert.deepEqual(requests, ['classify', 'compile', 'compile']);
  assert.deepEqual(steps, ['context', 'generating']);
  dispose();
});

test('pausing a running Wiki compile from the panel writes nothing, keeps its usage and resumes without classifying again', async () => {
  const { app, plugin, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  const material = `${plugin.settings.resourcesFolder}/重试论文.md`;
  const file = app.vault.seedFile(material, '# 重试论文\n\n客户端重试必须配合服务端去重。\n');
  app.metadataCache.getFirstLinkpathDest = (link) => link === material.replace(/\.md$/u, '') ? file : null;
  let release!: () => void;
  const created = app.vault.createdPaths.length;
  const replies = wikiReplies(material);
  const { requests } = wikiService(plugin, [
    replies.classify,
    // The request keeps running after the user pauses, as requestUrl does, and still reports its usage.
    () => new Promise<HttpResponse>((resolve) => { release = () => resolve(replies.compile()); }),
    replies.compile
  ]);
  const controller = new AbortController();
  const steps: string[] = [];
  const run = plugin.organize('wiki-compile', null, { signal: controller.signal, onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  wikiButton('Send').click();
  await settleOnboardingWrites();
  const source = Modal.current?.contentEl.querySelector('input');
  assert.ok(source);
  source.checked = true;
  source.dispatchEvent(new Event('change'));
  wikiButton('Continue to send preview').click();
  await settleOnboardingWrites();
  wikiButton('Send').click();
  await settleOnboardingWrites();
  assert.deepEqual(requests, ['classify', 'compile']);
  assert.equal(steps.at(-1), 'generating');
  assert.equal(plugin.wikiStatus().running, true);

  controller.abort();
  assert.deepEqual(await run, { state: 'cancelled', proposalId: null });
  assert.equal(plugin.wikiStatus().running, false);
  release();
  await settleOnboardingWrites();
  assert.equal(app.vault.createdPaths.length, created, 'pausing writes no note');
  assert.equal(plugin.engine.proposals().length, 0);
  const wiki = plugin.engine.usageSummary().byTask.find((group) => group.key === 'wiki-compile');
  assert.deepEqual([wiki?.runs, wiki?.input, wiki?.output], [2, 3000, 400], 'the paused request still counts');

  steps.length = 0;
  const resumed = plugin.organize('wiki-compile', null, { onStep: (step) => steps.push(step.step) });
  await settleOnboardingWrites();
  wikiButton('Send').click();
  const outcome = await resumed;
  assert.equal(outcome.state, 'proposal');
  assert.deepEqual(requests, ['classify', 'compile', 'compile']);
  assert.deepEqual(steps, ['context', 'generating']);
  dispose();
});

test('opting out of AI after the Wiki preview was shown prevents the send', async () => {
  const { app, plugin, dispose } = fixture();
  const source = app.vault.seedFile(`${plugin.settings.resourcesFolder}/Research.md`, 'Source evidence.');
  plugin.settings.aiEnabled = true;
  await plugin.setAiKey('fixture-only');
  plugin.providerFactory = () => ({
    id: 'anthropic', async generate() { throw new Error('Unexpected model call'); }
  });
  const run = plugin.runWikiCompile();
  const rejected = assert.rejects(run, /changed during the Wiki compilation/u);
  await settleOnboardingWrites();
  source.content = '---\ntangrow_ai: false\n---\nSource evidence.';
  const send = Modal.current?.contentEl.descendants().find((el) => el.tagName === 'BUTTON' && el.textContent === 'Send');
  assert.ok(send);
  send.click();
  await rejected;
  assert.equal(plugin.wikiStatus().running, false);
  assert.equal(plugin.wikiStatus().tokens, 0);
  dispose();
});

test('search ranks name prefixes, name substrings, then descriptions and includes both languages', () => {
  for (const locale of ['en', 'zh-CN'] as const) {
    assert.deepEqual(searchSettings(' weekly ', locale).map(({ id }) => id), ['format-weekly', 'template-weekly']);
    assert.deepEqual(searchSettings('周记', locale).map(({ id }) => id), ['format-weekly', 'template-weekly']);
    const devices = searchSettings('device', locale).map(({ id }) => id);
    assert.ok(devices.indexOf('requirements') < devices.indexOf('devices'));
    assert.ok(devices.indexOf('devices') < devices.indexOf('redemption'));
    assert.equal(searchSettings('周期笔记模板', locale).length, 5);
    assert.equal(searchSettings('系统维护', locale).length, 3);
    assert.deepEqual(searchSettings('no-such-setting', locale), []);
  }
});

test('AI settings show usage by provider, task and day and require confirmation before clearing', async () => {
  const { plugin, root, navigate, row, byText, access, dispose } = fixture();
  const empty: UsageTotals = { runs: 0, input: null, output: null, costUsd: null, unknownRuns: 0 };
  const totals: UsageTotals = { runs: 1, input: null, output: 135, costUsd: 0.00125, unknownRuns: 1 };
  let usage: UsageSummary = {
    total: totals, byProvider: [{ key: 'deepseek', ...totals }], byKind: [{ key: 'chat', ...totals }, { key: 'manual', ...totals }], byTask: [{ key: 'para-file', ...totals }],
    byDay: [{ key: '2026-12-09', ...totals }], legacy: { ...empty, input: 42, output: 8, month: '2026-11' }
  };
  let clears = 0;
  plugin.engine.usageSummary = () => usage;
  plugin.engine.clearUsage = async () => {
    clears++;
    usage = { total: empty, byProvider: [], byKind: [], byTask: [], byDay: [], legacy: null };
  };
  navigate('AI');
  byText('DeepSeek');
  byText('Earlier monthly total · 2026-11 · 42 in, 8 out tokens');
  const chooser = byText('Group usage by').parentElement!.querySelector('select')!;
  chooser.value = 'byKind';
  await chooser.onchange?.();
  byText('Conversations');
  byText('Manual organizing');
  chooser.value = 'byTask';
  await chooser.onchange?.();
  byText('PARA filing');
  chooser.value = 'byDay';
  await chooser.onchange?.();
  byText('2026-12-09');
  assert.ok(root.descendants().some((item) => /Unknown in, 135 out tokens · Runs with incomplete usage · 1 · Reported cost · USD\s0\.00125/u.test(item.textContent)));

  // Clearing local history stays available with expired access and disabled AI features.
  access.change('expired');
  const clear = row('aiUsage').querySelector('button')!;
  assert.equal(clear.disabled, false);
  const activeModal = () => Modal.current;
  clear.click();
  const confirmation = activeModal();
  assert.equal(confirmation?.title, 'Clear AI usage history?');
  const cancel = confirmation?.contentEl.descendants().find((item) => item.textContent === 'Cancel');
  assert.ok(cancel);
  cancel.click();
  assert.equal(clears, 0);
  assert.equal(activeModal(), null);
  clear.click();
  const confirm = activeModal()?.contentEl.descendants().find((item) => item.textContent === 'Clear history');
  assert.ok(confirm?.onclick);
  await confirm.onclick();
  assert.equal(clears, 1);
  assert.equal(clear.disabled, true);
  byText('No usage recorded.');
  dispose();
});

test('selecting a weekly template result opens Periodic notes and focuses the field', async () => {
  const { root, row, navigate, byText, dispose } = fixture();
  navigate('Report settings');
  const search = root.descendants().find((element) => element.attributes.type === 'search')!;
  search.value = '周记模板';
  await search.oninput?.();
  byText('Weekly note template').parentElement!.click();
  const target = row('template-weekly');
  assert.equal(byText('Periodic notes').tagName, 'H2');
  assert.equal(root.ownerDocument.activeElement, target.querySelector('input'));
  assert.ok(target.classes.has('tangrow-settings-highlight'));
  root.ownerDocument.activeElement!.dispatchEvent(new Event('blur'));
  assert.equal(target.classes.has('tangrow-settings-highlight'), false);
  dispose();
});

test('settings search animates with ordinary motion and marks the target statically with reduced motion', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(styles, /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.tangrow-settings \.tangrow-settings-highlight\s*\{[^}]*animation:\s*tangrow-settings-highlight/);
  assert.match(styles, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.tangrow-settings \.tangrow-settings-highlight\s*\{[^}]*outline:/);
});

test('settings entries show current PARA and suggestion summaries', async () => {
  const { app, plugin, byText, dispose } = fixture();
  assert.ok(byText('PARA 0/5'));
  assert.ok(byText('Suggestions off'));
  app.vault.seedFolder('Inbox');
  await plugin.updateVaultStructure({ inboxFolder: 'Inbox' });
  await plugin.updateAiSettings({ aiEnabled: true });
  assert.ok(byText('PARA 1/5'));
  assert.ok(byText('Suggestions on'));
  dispose();
});

test('the welcome guide can be rerun from settings and completes the four steps', async () => {
  const { app, plugin, navigate, dispose } = fixture();
  const original = app.vault.seedFile('1. 项目/Original.md', '# Original\n');
  const click = async (label: string) => {
    const button = Modal.current?.contentEl.descendants().find((element) => element.tagName === 'BUTTON' && element.textContent === label);
    assert.ok(button?.onclick, label);
    await button.onclick();
  };
  const control = (label: string) => {
    const element = Modal.current?.contentEl.descendants().find((element) => element.attributes['aria-label'] === label);
    assert.ok(element, label);
    return element;
  };
  navigate('Welcome guide');
  const wizard = Modal.current;
  assert.equal(wizard?.title, 'Welcome guide');
  navigate('Welcome guide');
  assert.equal(Modal.current, wizard);
  await click('Get started');
  const bases = control('Also create Bases');
  assert.equal(bases.checked, true);
  bases.checked = false;
  await bases.onchange?.();
  const next = wizard?.contentEl.descendants().find((element) => element.textContent === 'Create 5 missing folders');
  assert.ok(next);
  let actionScrolledIntoView = false;
  next.scrollIntoView = () => { actionScrolledIntoView = true; };
  await click('Create 5 missing folders');
  assert.equal(actionScrolledIntoView, true);
  assert.equal(plugin.settings.projectFolder, '1. 项目');
  assert.equal(original.content, '# Original\n');
  assert.deepEqual(app.vault.createdPaths, ['00-Inbox', '30-Area', '40-Resources', '90-Archive', '50-Zettel']);
  await click('Next');
  const review = control('Prepare daily review');
  assert.equal(review.checked, false);
  review.checked = true;
  await review.onchange?.();
  assert.equal(plugin.settings.prepareDailyReview, true);
  await click('Next');
  const capture = control('Capture your first thought');
  capture.value = 'First workshop thought';
  capture.dispatchEvent(new Event('input'));
  await click('Save');
  let settingsCloseCalls = 0;
  Object.assign(app, { setting: { close: () => {
    assert.equal(Modal.current, null);
    assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, true);
    settingsCloseCalls += 1;
  } } });
  plugin.saveFailures = 1;
  await click('Done, go process it');
  assert.equal(Modal.current, wizard);
  assert.equal(settingsCloseCalls, 0);
  await click('Done, go process it');
  assert.equal(Modal.current, null);
  assert.equal(settingsCloseCalls, 1);
  assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, true);
  const files = app.vault.getMarkdownFiles().filter((file) => file.path.startsWith(`${plugin.settings.inboxFolder}/`));
  assert.equal(files.length, 1);
  assert.match(files[0]!.content, /First workshop thought/);

  navigate('Welcome guide');
  assert.notEqual(Modal.current, wizard);
  await click('Skip the guide');
  assert.equal(Modal.current, null);
  assert.equal(app.vault.getMarkdownFiles().length, 2);
  dispose();
});

for (const platform of ['ios', 'android'] as const) test(`on ${platform}, first capture saves settled text`, async () => {
  const key = platform === 'ios' ? 'isIosApp' : 'isAndroidApp';
  const original = Object.getOwnPropertyDescriptor(mock.Platform, key);
  Object.defineProperty(mock.Platform, key, { value: true, configurable: true });
  const { app, navigate, dispose } = fixture();
  navigate('Welcome guide');
  const wizard = Modal.current!;
  try {
    const button = (label: string) => {
      const element = wizard.contentEl.descendants().find((item) => item.tagName === 'BUTTON' && item.textContent === label);
      assert.ok(element?.onclick, label);
      return element;
    };
    await button('Get started').onclick?.();
    await button('Not now').onclick?.();
    await button('Next').onclick?.();
    const capture = wizard.contentEl.querySelector('textarea')!;
    const save = button('Save');
    const document = capture.ownerDocument;
    const timers: (() => void)[] = [];
    document.defaultView = { setTimeout: (callback) => { timers.push(callback); } };
    const settle = () => { for (const callback of timers.splice(0)) callback(); };
    const input = (text: string, inputType: string, isComposing = false) => {
      capture.value = text;
      capture.dispatchEvent(Object.assign(new Event('input'), { inputType, isComposing }));
    };

    let expected: string;
    if (platform === 'ios') {
      const at = (type: string, timeStamp: number) =>
        Object.defineProperty(new Event(type), 'timeStamp', { value: timeStamp });
      capture.dispatchEvent(new Event('compositionstart'));
      input('raw', 'insertCompositionText', true);
      assert.equal(save.disabled, true);
      document.dispatchEvent(at('pointerdown', 100));
      capture.dispatchEvent(at('blur', 256));
      document.dispatchEvent(at('click', 258));
      capture.dispatchEvent(at('focus', 279));
      input('raw', 'insertFromComposition');
      capture.dispatchEvent(new Event('compositionend'));
      capture.dispatchEvent(new Event('blur'));
      settle();
      assert.equal(capture.value, '');
      assert.equal(save.disabled, true);

      input('raw', 'insertCompositionText', true);
      capture.dispatchEvent(new Event('compositionend'));
      assert.equal(capture.value, '');
      await save.onclick?.();
      assert.equal(app.vault.getMarkdownFiles().length, 0);

      input('First ', 'insertText');
      capture.setSelectionRange(6, 6);
      capture.dispatchEvent(new Event('compositionstart'));
      input('First ni', 'insertCompositionText', true);
      expected = 'First \u4f60';
      input(expected, 'insertFromComposition');
      capture.dispatchEvent(new Event('compositionend'));
      assert.equal(save.disabled, true);
      settle();
      capture.value += 'raw';
    } else {
      capture.dispatchEvent(new Event('compositionstart'));
      input('First wor', 'insertCompositionText', true);
      assert.equal(save.disabled, false);
      expected = 'First word';
      capture.value = expected;
      capture.dispatchEvent(new Event('compositionend'));
    }
    assert.equal(save.disabled, false);
    await save.onclick?.();
    const notes = app.vault.getMarkdownFiles();
    assert.equal(notes.length, 1);
    assert.ok(notes[0]?.content.endsWith(`${expected}\n`));
  } finally {
    wizard.close();
    dispose();
    if (original) Object.defineProperty(mock.Platform, key, original);
    else Reflect.deleteProperty(mock.Platform, key);
  }
});

test('dismissing the startup guide on mobile prepares the companion without revealing or activating it', async () => {
  const { app, plugin, dispose } = fixture();
  const original = Object.getOwnPropertyDescriptor(mock.Platform, 'isMobileApp');
  Object.defineProperty(mock.Platform, 'isMobileApp', { value: true, configurable: true });
  try {
    plugin.settings.autoOpen = true;
    const ensureRequests: unknown[][] = [];
    const revealRequests: unknown[] = [];
    Object.assign(app.workspace, {
      ensureSideLeaf: async (...args: unknown[]) => {
        ensureRequests.push(args);
        return { view: {} };
      },
      revealLeaf: async (leaf: unknown) => { revealRequests.push(leaf); }
    });
    plugin.openOnboarding(true);
    const wizard = Modal.current;
    assert.ok(wizard);
    wizard.close();
    await Promise.resolve();
    assert.deepEqual(ensureRequests, [['tangrow-sidebar', 'right', { active: false, reveal: false }]]);
    assert.deepEqual(app.workspace.activationRequests, []);
    assert.deepEqual(revealRequests, []);
  } finally {
    Modal.current?.close();
    dispose();
    if (original) Object.defineProperty(mock.Platform, 'isMobileApp', original);
    else Reflect.deleteProperty(mock.Platform, 'isMobileApp');
  }
});

test('a new onboarding composition started while read-only keeps its candidate', async (context) => {
  mockOnboardingWindow(context);
  const { access, app, navigate, dispose } = fixture();
  navigate('Welcome guide');
  const wizard = Modal.current!;
  try {
    const click = async (label: string) => {
      const button = wizard.contentEl.descendants().find((element) => element.tagName === 'BUTTON' && element.textContent === label);
      assert.ok(button?.onclick, label);
      await button.onclick();
    };
    await click('Get started');
    await click('Not now');
    await click('Next');
    const capture = wizard.contentEl.querySelector('textarea')!;
    capture.value = 'First ';
    capture.dispatchEvent(new Event('input'));
    capture.dispatchEvent(new Event('compositionstart'));
    capture.value = 'First ni';
    access.change('expired');
    assert.equal(capture.readOnly, true);
    capture.dispatchEvent(new Event('compositionend'));
    assert.equal(capture.value, 'First ');

    capture.dispatchEvent(new Event('compositionstart'));
    access.change('active');
    assert.equal(capture.readOnly, false);
    capture.value = 'First 你';
    capture.dispatchEvent(new Event('compositionend'));
    assert.equal(capture.value, 'First 你');
    await click('Save');
    const notes = app.vault.getMarkdownFiles();
    assert.equal(notes.length, 1);
    assert.ok(notes[0]?.content.endsWith('First 你\n'));
  } finally {
    wizard.close();
    dispose();
  }
});

function mockOnboardingWindow(context: TestContext): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const fakeWindow = Object.assign(new EventTarget(), {
    localStorage: mock.memoryStorage(),
    navigator: { locks: mock.testWebLocks() },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1
  });
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
}

type TestPlugin = InstanceType<typeof harness.TangrowPlugin>;

async function loadOnboardingPlugin(app: mock.MockApp, data: unknown = { settings: { language: 'en' } }): Promise<TestPlugin> {
  const plugin = new harness.TangrowPlugin(app);
  plugin.savedData = structuredClone(data);
  await plugin.onload();
  return plugin;
}

async function onboardingTrial(context: TestContext) {
  mockOnboardingWindow(context);
  let now = Date.UTC(2026, 10, 9, 10);
  context.mock.method(Date, 'now', () => now);
  const app = mock.createMockApp();
  const plugin = await loadOnboardingPlugin(app);
  assert.ok(plugin.access.startTrial().ok);
  return { app, plugin, advanceToExpiry: () => { now += 24 * 60 * 60 * 1000; } };
}

async function openOnboardingCapture(plugin: TestPlugin) {
  plugin.openOnboarding();
  const guide = Modal.current;
  assert.ok(guide);
  const button = (label: string) => {
    const control = guide.contentEl.descendants().find((item) => item.tagName === 'BUTTON' && item.textContent === label);
    assert.ok(control?.onclick, label);
    return control;
  };
  await button('Get started').onclick!();
  await button('Not now').onclick!();
  await button('Next').onclick!();
  const capture = guide.contentEl.querySelector('textarea');
  assert.ok(capture);
  const input = (value: string, isComposing = false) => {
    capture.value = value;
    capture.dispatchEvent(Object.assign(new Event('input'), { isComposing }));
  };
  return { guide, button, capture, input };
}

function recoveryArea(plugin: TestPlugin) {
  const root = new Element();
  const gate = new harness.AccessGate(plugin, root, () => {}, () => {});
  gate.mount();
  const control = (label: string, tagName: string) => root.descendants().find((item) => item.tagName === tagName && item.getAttribute('aria-label') === label);
  const draft = (label: string) => control(label, 'TEXTAREA');
  const button = (label: string, action: string) => {
    const actionButton = draft(label)?.parentElement?.descendants().find((item) => item.tagName === 'BUTTON' && item.getAttribute('aria-label') === action);
    assert.ok(actionButton, `${label}: ${action}`);
    return actionButton;
  };
  return { draft, button, dispose: () => gate.dispose() };
}

function persistedRecovery(plugin: TestPlugin): StoredRecoveryDraft[] {
  // saveData is the mock Obsidian data.json boundary.
  return (plugin.savedData as { recoveryDrafts: StoredRecoveryDraft[] }).recoveryDrafts;
}

async function settleOnboardingWrites(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function assertSavedOnboardingCapture(app: mock.MockApp, plugin: TestPlugin, text: string, draft: StoredRecoveryDraft): Promise<void> {
  const files = app.vault.getMarkdownFiles();
  assert.equal(files.length, 1);
  const file = files[0]!;
  assert.ok(file.path.startsWith(`${plugin.settings.inboxFolder}/`));
  assert.equal(file.path, draft.submission?.path);
  const fields = app.metadataCache.getFileCache(file).frontmatter;
  assert.equal(fields?.tangrow_kind, 'capture');
  assert.equal(fields?.tangrow_submission_id, draft.submission?.id);
  const markdown = await app.vault.read(file);
  const info = mock.getFrontMatterInfo(markdown);
  assert.equal(markdown.slice(info.contentStart), `\n# ${file.basename}\n\n${text}\n`);
}

test('an unlocked welcome guide save can be recovered from the pre-write checkpoint', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { guide, button, input } = await openOnboardingCapture(plugin);
  const text = 'An unlocked guided draft with a save in progress.';
  let checkpoint: unknown;
  app.vault.create = async () => {
    checkpoint = structuredClone(plugin.savedData);
    throw new Error('Interrupted before writing the note.');
  };

  input(text);
  await button('Save').onclick!();
  assert.deepEqual(app.vault.getMarkdownFiles(), []);
  assert.ok(checkpoint);
  guide.close();
  plugin.onunload();
  await settleOnboardingWrites();

  advanceToExpiry();
  const restartedApp = mock.createMockApp();
  const restarted = await loadOnboardingPlugin(restartedApp, checkpoint);
  const area = recoveryArea(restarted);
  try {
    const draft = persistedRecovery(restarted)[0];
    assert.equal(draft?.text, text);
    assert.equal(draft.submission?.id, draft.id);
    assert.ok(draft.submission.path);
    area.button('Welcome guide', 'Save to Inbox').click();
    await settleOnboardingWrites();
    await assertSavedOnboardingCapture(restartedApp, restarted, text, draft);
    assert.deepEqual(persistedRecovery(restarted), []);
  } finally {
    area.dispose();
    restarted.onunload();
    await settleOnboardingWrites();
  }
});

test('an expired welcome guide recovers its capture after closing and reloading, and rescues it once', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const sideCapture = 'This draft belongs to the sidebar.';
  plugin.saveComposer({ capture: sideCapture });
  const { guide, button, capture, input } = await openOnboardingCapture(plugin);
  const text = '已确认的速记\n\nSecond paragraph.';
  input(text);
  assert.deepEqual(persistedRecovery(plugin), []);

  advanceToExpiry();
  plugin.access.refresh();
  assert.equal(capture.readOnly, true);
  assert.equal(button('Save').disabled, true);
  guide.close();
  await settleOnboardingWrites();
  const drafts = persistedRecovery(plugin);
  assert.equal(drafts.length, 1);
  const draft = drafts[0]!;
  assert.deepEqual(draft, { id: draft.id, label: 'Welcome guide', text, submission: { id: draft.id, path: null } });
  assert.deepEqual(app.vault.getMarkdownFiles(), []);

  plugin.onunload();
  const reloaded = await loadOnboardingPlugin(app, plugin.savedData);
  assert.equal(reloaded.access.snapshot().state, 'expired');
  const area = recoveryArea(reloaded);
  try {
    const editor = area.draft('Welcome guide');
    assert.ok(editor);
    assert.equal(editor.getAttribute('readonly'), '');
    assert.equal(editor.value, text);
    assert.equal(area.draft('Quick capture')?.value, sideCapture);
    let copied = '';
    editor.ownerDocument.defaultView = { navigator: { clipboard: { async writeText(value) { copied = value; } } } };
    area.button('Welcome guide', 'Copy to clipboard').click();
    await settleOnboardingWrites();
    assert.equal(copied, text);

    app.vault.failCreates = 1;
    area.button('Welcome guide', 'Save to Inbox').click();
    await settleOnboardingWrites();
    assert.deepEqual(app.vault.getMarkdownFiles(), []);
    const prepared = persistedRecovery(reloaded)[0]!;
    assert.equal(prepared.submission?.id, draft.id);
    assert.ok(prepared.submission?.path);
    const retry = area.button('Welcome guide', 'Save to Inbox');
    retry.click();
    retry.click();
    await settleOnboardingWrites();

    await assertSavedOnboardingCapture(app, reloaded, text, prepared);
    assert.deepEqual(persistedRecovery(reloaded), []);
    assert.equal(area.draft('Welcome guide'), undefined);
    assert.equal(area.draft('Quick capture')?.value, sideCapture);
    assert.equal((reloaded.savedData as { composer: { capture: string } }).composer.capture, sideCapture);
  } finally {
    area.dispose();
    reloaded.onunload();
    await settleOnboardingWrites();
  }
});

test('expiry during a welcome guide save keeps the same receipt and reload removes an already saved draft', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { guide, button, input } = await openOnboardingCapture(plugin);
  const text = 'Save already writing when the trial ends.';
  input(text);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = app.vault.create.bind(app.vault);
  let creates = 0;
  app.vault.create = async (path, markdown) => {
    creates++;
    entered.resolve();
    await release.promise;
    return create(path, markdown);
  };

  const saving = button('Save').onclick!();
  try {
    await entered.promise;
    advanceToExpiry();
    plugin.access.refresh();
    guide.close();
    await settleOnboardingWrites();
    const staleData = structuredClone(plugin.savedData);
    const drafts = persistedRecovery(plugin);
    assert.equal(drafts.length, 1);
    const draft = drafts[0]!;
    assert.equal(draft.text, text);
    assert.equal(draft.submission?.id, draft.id);
    assert.ok(draft.submission?.path);

    const area = recoveryArea(plugin);
    try {
      const rescue = area.button('Welcome guide', 'Save to Inbox');
      assert.equal(rescue.disabled, true);
      rescue.click();
    } finally { area.dispose(); }
    release.resolve();
    await saving;
    await assertSavedOnboardingCapture(app, plugin, text, draft);
    assert.equal(creates, 1);
    assert.deepEqual(persistedRecovery(plugin), []);

    // Restart with the last data.json from before the note write and its cleanup.
    const restartedApp = mock.createMockApp();
    const file = app.vault.getMarkdownFiles()[0]!;
    restartedApp.vault.seedFile(file.path, await app.vault.read(file));
    const restarted = await loadOnboardingPlugin(restartedApp, staleData);
    assert.deepEqual(persistedRecovery(restarted), []);
    const after = recoveryArea(restarted);
    assert.equal(after.draft('Welcome guide'), undefined);
    await assertSavedOnboardingCapture(restartedApp, restarted, text, draft);
    after.dispose();
    restarted.onunload();
  } finally {
    release.resolve();
    await saving;
    Modal.current?.close();
    plugin.onunload();
    await settleOnboardingWrites();
  }
});

test('expiring midway through welcome guide composition saves only confirmed text', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { guide, capture, input } = await openOnboardingCapture(plugin);
  const text = '确认过的汉字';
  input(text);
  capture.dispatchEvent(new Event('compositionstart'));
  input(`${text}weiqueren`, true);
  advanceToExpiry();
  plugin.access.refresh();
  capture.dispatchEvent(new Event('compositionend'));
  guide.close();
  await settleOnboardingWrites();
  assert.deepEqual(persistedRecovery(plugin).map(({ text }) => text), [text]);

  const area = recoveryArea(plugin);
  try {
    const draft = persistedRecovery(plugin)[0]!;
    const create = app.vault.create.bind(app.vault);
    let prepared: StoredRecoveryDraft | undefined;
    app.vault.create = async (path, markdown) => {
      prepared = persistedRecovery(plugin)[0];
      return create(path, markdown);
    };
    area.button('Welcome guide', 'Save to Inbox').click();
    await settleOnboardingWrites();
    assert.ok(prepared);
    assert.equal(prepared.submission?.id, draft.id);
    await assertSavedOnboardingCapture(app, plugin, text, prepared);
    assert.deepEqual(persistedRecovery(plugin), []);
  } finally {
    area.dispose();
    plugin.onunload();
    await settleOnboardingWrites();
  }
});

test('closing the welcome guide after the deadline preserves its draft before the expiry notification', async (context) => {
  const { plugin, advanceToExpiry } = await onboardingTrial(context);
  const { guide, capture, input } = await openOnboardingCapture(plugin);
  const text = 'Draft typed before the deadline.';
  input(text);
  advanceToExpiry();
  assert.equal(capture.readOnly, false);
  guide.close();
  await settleOnboardingWrites();
  assert.deepEqual(persistedRecovery(plugin).map(({ text }) => text), [text]);
  plugin.onunload();
  await settleOnboardingWrites();
});

test('sidebar recovery does not take the path reserved by an earlier failed welcome guide save', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const captureTime = Date.now();
  context.mock.method(mock.moment, 'now', () => captureTime);
  const { guide, button, input } = await openOnboardingCapture(plugin);
  const guided = 'The welcome guide reserved this path before its write failed.';
  const shared = 'The sidebar capture uses the same timestamp.';
  input(guided);
  plugin.saveComposer({ capture: shared });
  app.vault.failCreates = 1;
  await button('Save').onclick!();
  assert.deepEqual(app.vault.getMarkdownFiles(), []);

  advanceToExpiry();
  plugin.access.refresh();
  guide.close();
  await settleOnboardingWrites();
  const receipt = persistedRecovery(plugin)[0]?.submission;
  assert.ok(receipt?.path);
  const area = recoveryArea(plugin);
  try {
    area.button('Quick capture', 'Save to Inbox').click();
    await settleOnboardingWrites();
    const files = app.vault.getMarkdownFiles();
    assert.equal(files.length, 1);
    assert.notEqual(files[0]?.path, receipt.path);
    assert.ok(files[0]?.content.endsWith(`\n\n${shared}\n`));

    area.button('Welcome guide', 'Save to Inbox').click();
    await settleOnboardingWrites();
    const rescued = app.vault.getMarkdownFiles();
    assert.equal(rescued.length, 2);
    const file = rescued.find((entry) => entry.path === receipt.path);
    assert.ok(file);
    assert.ok(file.content.endsWith(`\n\n${guided}\n`));
    assert.equal(app.metadataCache.getFileCache(file).frontmatter?.tangrow_submission_id, receipt.id);
    assert.deepEqual(persistedRecovery(plugin), []);
  } finally {
    area.dispose();
    plugin.onunload();
    await settleOnboardingWrites();
  }
});

for (const recovered of [false, true]) {
  test(`welcome guide edits are saved after an ambiguous write (recovered: ${recovered})`, async (context) => {
    const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
    const { guide, button, input } = await openOnboardingCapture(plugin);
    const original = 'The first capture was written but could not be verified.';
    const updated = 'The capture was edited after its failed verification.';
    input(original);
    if (recovered) {
      advanceToExpiry();
      plugin.access.refresh();
      assert.equal(plugin.loadRecoveryDrafts()[0]?.text, original);
      context.mock.method(plugin.access, 'snapshot', () => ({ state: 'active', expiresAt: null, remainingMs: 0 }));
      plugin.access.refresh(true);
    }

    const create = app.vault.create.bind(app.vault);
    const read = app.vault.read.bind(app.vault);
    app.vault.create = async (path, content) => {
      await create(path, content);
      app.vault.read = async () => { throw new Error('The written note could not be read back.'); };
      throw new Error('The write could not be confirmed.');
    };
    try {
      await button('Save').onclick!();
      const first = app.vault.getMarkdownFiles()[0];
      assert.ok(first);
      assert.ok(first.content.endsWith(`\n\n${original}\n`));
      app.vault.read = read;
      app.vault.create = create;
      input(updated);
      await button('Save').onclick!();

      const files = app.vault.getMarkdownFiles();
      const second = files.find(file => file !== first);
      assert.equal(files.length, 2);
      assert.ok(second);
      assert.ok(second.content.endsWith(`\n\n${updated}\n`));
      assert.notEqual(app.metadataCache.getFileCache(first).frontmatter?.tangrow_submission_id,
        app.metadataCache.getFileCache(second).frontmatter?.tangrow_submission_id);
      assert.deepEqual(persistedRecovery(plugin), []);
    } finally {
      guide.close();
      plugin.onunload();
      await settleOnboardingWrites();
    }
  });
}

for (const trigger of ['lease expiry', 'released', 'revoked'] as const) {
  test(`${trigger} preserves the welcome guide capture in data.json`, async (context) => {
    mockOnboardingWindow(context);
    const plugin = await loadOnboardingPlugin(mock.createMockApp());
    plugin.access.dispose();
    const storage = mock.memoryStorage();
    const { exp, ...base } = vector.payload;
    let now = base.iat * 1000;
    let lease = vector.lease;
    const access = plugin.access = new Access({
      storage: () => storage, now: () => now, bytes: () => Buffer.from(vector.deviceId, 'hex'),
      coordination: { async initializeDevice(initialize) { initialize(); }, tryActivate: activate => activate() },
      jitter: () => 0, keys: { 'test-1': vector.publicKey }, platform: 'macOS', version: '1',
      request: async () => ({ status: 200, text: JSON.stringify({ lease, devices: [], deviceLimit: 3 }) }),
      later: () => 0, cancel() {}, warn() {}
    });
    access.start();
    assert.ok((await access.activate(vector.code)).ok);
    const { guide, input, capture } = await openOnboardingCapture(plugin);
    const text = 'Capture entered with an active lease.';
    input(text);
    if (trigger === 'lease expiry') {
      now = exp * 1000;
      access.refresh();
    } else {
      let beforeLeaseRemoval: string[] = [];
      access.subscribe((event) => {
        if (event === trigger) beforeLeaseRemoval = [access.snapshot().state, ...plugin.loadRecoveryDrafts().map((draft) => draft.text)];
      });
      lease = signLease({ ...base, st: trigger } as Lease, Buffer.from(vector.seedHex, 'hex'));
      assert.ok((await (trigger === 'released' ? access.release() : access.renew())).ok);
      assert.deepEqual(beforeLeaseRemoval, ['active', text]);
    }
    assert.equal(capture.readOnly, true);
    guide.close();
    await settleOnboardingWrites();
    assert.deepEqual(persistedRecovery(plugin).map(({ text }) => text), [text]);
    plugin.onunload();
    await settleOnboardingWrites();
  });
}

test('reactivation while the gate rescues a welcome guide draft keeps the guide read-only until the write finishes', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { guide, button, capture, input } = await openOnboardingCapture(plugin);
  const text = 'Rescue already started when access came back.';
  input(text);
  advanceToExpiry();
  plugin.access.refresh();
  const area = recoveryArea(plugin);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = app.vault.create.bind(app.vault);
  app.vault.create = async (path, markdown) => {
    entered.resolve();
    await release.promise;
    return create(path, markdown);
  };
  try {
    area.button('Welcome guide', 'Save to Inbox').click();
    await entered.promise;
    const draft = persistedRecovery(plugin)[0]!;
    context.mock.method(plugin.access, 'snapshot', () => ({ state: 'active', expiresAt: null, remainingMs: 0 }));
    plugin.access.refresh(true);
    assert.equal(capture.readOnly, true);
    assert.equal(button('Save').disabled, true);
    await button('Save').onclick!();

    release.resolve();
    await settleOnboardingWrites();
    await assertSavedOnboardingCapture(app, plugin, text, draft);
    assert.deepEqual(persistedRecovery(plugin), []);
    assert.equal(capture.readOnly, false);
    assert.equal(capture.value, '');
    input('A new capture after reactivation.');
    await button('Save').onclick!();
    const files = app.vault.getMarkdownFiles();
    assert.equal(files.length, 2);
    const next = files.find((file) => file.path !== draft.submission?.path);
    assert.ok(next);
    assert.ok(next.content.endsWith('\n\nA new capture after reactivation.\n'));
    assert.notEqual(app.metadataCache.getFileCache(next).frontmatter?.tangrow_submission_id, draft.id);
    assert.deepEqual(persistedRecovery(plugin), []);
  } finally {
    release.resolve();
    await settleOnboardingWrites();
    area.dispose();
    guide.close();
    plugin.onunload();
    await settleOnboardingWrites();
  }
});

test('finishing the unlocked welcome guide discards its unsubmitted capture', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { button, input } = await openOnboardingCapture(plugin);
  input('This draft was intentionally abandoned.');
  await button('Later, finish').onclick!();
  assert.equal(Modal.current, null);
  assert.deepEqual(app.vault.getMarkdownFiles(), []);
  assert.deepEqual(persistedRecovery(plugin), []);
  advanceToExpiry();
  plugin.access.refresh();
  await settleOnboardingWrites();
  assert.deepEqual(persistedRecovery(plugin), []);
  plugin.onunload();
  await settleOnboardingWrites();
});

for (const completed of [false, true]) {
  test(`unloading the unlocked welcome guide preserves confirmed text (composition ended: ${completed})`, async (context) => {
    const { app, plugin } = await onboardingTrial(context);
    const { capture, input } = await openOnboardingCapture(plugin);
    const confirmed = 'Previously confirmed text';
    const candidate = completed ? `${confirmed} 已选词` : `${confirmed} weixuanci`;
    input(confirmed);
    capture.dispatchEvent(new Event('compositionstart'));
    input(candidate, true);
    if (completed) capture.dispatchEvent(new Event('compositionend'));
    assert.ok(plugin.access.canUse());
    assert.deepEqual(persistedRecovery(plugin), []);

    plugin.onunload();
    await settleOnboardingWrites();
    assert.equal(Modal.current, null);
    assert.deepEqual(app.vault.getMarkdownFiles(), []);

    const restarted = await loadOnboardingPlugin(mock.createMockApp(), plugin.savedData);
    try {
      assert.deepEqual(restarted.loadRecoveryDrafts().map(({ label, text }) => [label, text]), [
        ['Welcome guide', completed ? candidate : confirmed]
      ]);
    } finally {
      restarted.onunload();
      await settleOnboardingWrites();
    }
  });
}

test('dismissing the unlocked welcome guide before unload still discards unsubmitted text', async (context) => {
  const { plugin } = await onboardingTrial(context);
  const { guide, input } = await openOnboardingCapture(plugin);
  input('An intentionally dismissed capture.');
  guide.close();
  plugin.onunload();
  await settleOnboardingWrites();
  assert.deepEqual(persistedRecovery(plugin), []);
});

test('an unactivated user can skip setup and capture without creating vault content', async () => {
  const { access, app, plugin, navigate, dispose } = fixture();
  access.change('not_started');
  navigate('Welcome guide');
  const button = (label: string) => {
    const control = Modal.current?.contentEl.descendants().find((element) => element.tagName === 'BUTTON' && element.textContent === label);
    assert.ok(control?.onclick, label);
    return control;
  };
  await button('Get started').onclick?.();
  assert.ok(button('Create 6 missing folders').disabled);
  assert.equal(button('Start 24-hour trial').hidden, false);
  await button('Not now').onclick?.();
  await button('Next').onclick?.();
  assert.ok(button('Save').disabled);
  await button('Later, finish').onclick?.();
  assert.equal(Modal.current, null);
  assert.equal((plugin.savedData as { onboardingCompleted: boolean }).onboardingCompleted, true);
  assert.equal(plugin.settings.prepareDailyReview, false);
  assert.deepEqual(app.vault.createdPaths, []);
  dispose();
});

test('the welcome guide activates this device in place instead of behind itself on the settings page (#128)', async () => {
  const { access, plugin, navigate, dispose } = fixture();
  access.change('not_started');
  const codes: string[] = [];
  access.activate = async (code: string) => { codes.push(code); access.change('active'); return { ok: true }; };
  let settingsOpened = 0;
  Object.assign(plugin, { openActivationSettings: () => { settingsOpened++; } });
  navigate('Welcome guide');
  const guide = Modal.current!;
  const find = (label: string) => guide.contentEl.descendants().find((element) => element.textContent === label || element.getAttribute('aria-label') === label);
  await find('Get started')!.onclick?.();
  assert.equal(find('Activation and updates'), undefined, 'no button that only opens settings under the guide');
  const code = find('Redemption code')!;
  assert.equal(code.hidden, false);
  assert.equal(find('Renew now')!.hidden, true);
  const folders = guide.contentEl.descendants().filter((element) => element.tagName === 'INPUT' && element.getAttribute('type') === 'text' && element !== code);
  assert.ok(folders.length > 0);
  assert.ok(folders.every((input) => input.disabled || input.readOnly), 'folders stay locked until access');
  const typed = folders[0]!.value;
  code.value = 'TGRW-AAAA-BBBB-CCCC-DDDD';
  await find('Activate this device')!.onclick?.();
  assert.deepEqual(codes, ['TGRW-AAAA-BBBB-CCCC-DDDD']);
  assert.equal(settingsOpened, 0);
  assert.equal(Modal.current, guide, 'the guide stays open on the same step');
  assert.equal(code.value, '');
  assert.ok(find('This device is activated.'));
  assert.equal(folders[0]!.value, typed);
  assert.ok(folders.some((input) => !input.disabled && !input.readOnly), 'the step can be edited now');
  guide.close();
  // A device whose lease needs renewal renews it here.
  access.change('needs_network');
  let renewed = 0;
  access.renew = async () => { renewed++; access.change('active'); return { ok: true }; };
  navigate('Welcome guide');
  const again = Modal.current!;
  const findAgain = (label: string) => again.contentEl.descendants().find((element) => element.textContent === label || element.getAttribute('aria-label') === label);
  await findAgain('Get started')!.onclick?.();
  assert.equal(findAgain('Redemption code')!.hidden, true);
  await findAgain('Renew now')!.onclick?.();
  assert.equal(renewed, 1);
  assert.ok(findAgain('Access refreshed.'));
  again.close();
  dispose();
});

test('finishing a dismissed guide leaves a newly opened guide alone', async () => {
  const { app, navigate, dispose } = fixture();
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const ready = new Promise<void>((resolve) => { resume = resolve; });
  Object.assign(app.workspace, { ensureSideLeaf: async () => {
    enter();
    await ready;
    return { view: {} };
  } });
  navigate('Welcome guide');
  const first = Modal.current!;
  const skip = first.contentEl.descendants().find((element) => element.textContent === 'Skip the guide')!;
  const finish = skip.onclick!();
  await entered;
  first.close();
  navigate('Welcome guide');
  const second = Modal.current;
  assert.ok(second && second !== first);
  resume();
  await finish;
  assert.equal(Modal.current, second);
  second.close();
  dispose();
});

test('the settings [hidden] rule is not overridden by the status display rule', () => {
  // A later display rule with equal specificity would override the settings [hidden] rule in Obsidian.
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.tangrow-settings\s+\.tangrow-settings-status:not\(\[hidden\]\)\s*\{[^}]*\bdisplay:\s*inline-flex\b/);
});

function detectFrom(statuses: Partial<Record<AgentId, LocalAgentStatus>>): TangrowPlugin['detectAgent'] {
  return async (id) => statuses[id];
}

test('first-use discovery only locates supported tools once and never overwrites a newer check', async () => {
  const { plugin, dispose } = fixture();
  const lookups: AgentId[] = [];
  let resolveLate!: (value: { command: string }) => void;
  const late = new Promise<{ command: string }>((resolve) => { resolveLate = resolve; });
  let processes = 0;
  plugin.agentHostFactory = () => ({
    async locate(id) {
      lookups.push(id);
      if (id === 'workbuddy') return { command: '/test/workbuddy' };
      if (id === 'doubao-cli' && lookups.filter((name) => name === id).length === 1) return late;
      return null;
    },
    async workspace() { processes++; throw new Error('Unexpected workspace'); },
    async run() { processes++; throw new Error('Unexpected process'); }
  });
  // As on the mobile app: nothing is looked up.
  Object.assign(plugin, { localAgents: false });
  plugin.discoverLocalAgents();
  assert.deepEqual(lookups, []);
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  let redraws = 0;
  const stop = plugin.subscribe(() => { redraws++; });
  plugin.discoverLocalAgents();
  plugin.discoverLocalAgents();
  await settleOnboardingWrites();
  assert.deepEqual(lookups, plugin.localAgentIds);
  assert.ok(plugin.hasLocalAgent('workbuddy'));
  assert.ok(redraws > 0, 'the picker and toolbar are redrawn once a tool is found');
  stop();
  assert.deepEqual(await plugin.detectAgent('doubao-cli'), { state: 'missing' });
  resolveLate({ command: '/test/removed' });
  await settleOnboardingWrites();
  assert.equal(plugin.hasLocalAgent('doubao-cli'), false);
  assert.equal(processes, 0);
  assert.equal(plugin.saveCalls, 0);
  assert.equal(plugin.settings.aiConnection, 'api');
  assert.equal(plugin.settings.aiEnabled, false);
  dispose();
});

function configureDoubaoCli(plugin: TangrowPlugin) {
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const state = { installed: true, signedIn: true, prompts: [] as string[], models: [] as string[], reply: {} as object };
  plugin.agentHostFactory = () => ({
    locate: async (id) => id === 'doubao-cli' && state.installed ? { command: '/test/doubao' } : null,
    workspace: async () => ({ path: '/tmp/test', write: async () => assert.fail('No prompt files'), dispose: async () => undefined }),
    async run({ args, input, onLine }) {
      const ok = { code: 0, stdout: '', stderr: '' };
      if (args[0] === '--version') return { ...ok, stdout: '2.40.2' };
      if (args[0] === 'auth') return state.signedIn ? ok : { code: 4, stdout: '', stderr: 'login_required' };
      assert.equal(args[0], 'acp');
      assert.ok(onLine);
      let frame = JSON.parse(input);
      const respond = (result: object) => {
        const next = onLine(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
        return next && JSON.parse(next);
      };
      frame = respond({ protocolVersion: 1 });
      const policy = { id: '_permissions', currentValue: 'ask_always' };
      frame = respond({ sessionId: 'test', modes: { currentModeId: 'default' }, configOptions: [policy] });
      if (frame.method === 'session/set_config_option') {
        const model = frame.params.value;
        state.models.push(model);
        frame = respond({ configOptions: [policy, { id: 'model', currentValue: model }] });
      }
      assert.equal(frame.method, 'session/prompt');
      state.prompts.push(frame.params.prompt[0].text);
      const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(state.reply) } };
      onLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test', update } }));
      assert.equal(respond({ stopReason: 'end_turn' }), null);
      return ok;
    }
  });
  return state;
}

/** The connection list of AI settings (docs/AI-WORKSPACE.md 4.7), read the way a user sees it. */
function connections(root: Element) {
  const all = () => root.descendants();
  const rows = () => all().filter((el) => el.classes.has('tangrow-ai-conn'));
  const rowOf = (id: string) => rows().find((el) => el.getAttribute('data-id') === id);
  const head = (id: string) => rowOf(id)!.children[0]!;
  return {
    ids: () => rows().map((el) => el.getAttribute('data-id')),
    rowOf,
    state: (id: string) => head(id).descendants().find((el) => el.classes.has('tangrow-ai-conn-state'))?.children[1]?.textContent ?? null,
    isDefault: (id: string) => head(id).descendants().some((el) => el.classes.has('tangrow-ai-conn-badge')),
    headText: (id: string) => head(id).descendants().map((el) => el.textContent).join(' '),
    async expand(id: string) { await head(id).onclick?.(); },
    inRow: (id: string, text: string) => rowOf(id)!.descendants().find((el) => el.textContent === text),
    find: (text: string) => all().find((el) => el.textContent === text)
  };
}

test('the connection list shows saved services and found tools in four states, and first use sets a default in one click', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, {
    localAgents: true, agentKit: localAgentKit,
    detectAgent: detectFrom({
      // A tool that works but recommends an update stays usable.
      'claude-code': { state: 'ready', version: '2.1.335', outdated: true, method: 'claude.ai' },
      codex: { state: 'missing' }, workbuddy: { state: 'installed', source: 'desktop', version: '5.13.1', outdated: false },
      'doubao-cli': { state: 'signed-out', version: '2.40.2', outdated: false }
    })
  });
  // detectFrom stands in for the check; the list reads the result the plugin keeps.
  const detect = plugin.detectAgent;
  plugin.detectAgent = async (id, signal) => {
    const status = await detect.call(plugin, id, signal);
    if (status) (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
    (plugin as unknown as { notify(): void }).notify();
    return status;
  };
  await plugin.setAiKey('sk-deepseek', 'deepseek');
  navigate('AI');
  await settleOnboardingWrites();
  const list = connections(root);
  // No default yet: each tool ready to use carries "Use" in its own row; the list is not shown twice.
  assert.ok(list.find('Choose a default connection to start using AI: use a tool found on this device, or'));
  const use = root.descendants().filter((el) => el.getAttribute('data-focus')?.startsWith('use:')).map((el) => el.getAttribute('data-focus'));
  assert.deepEqual(use, ['use:claude-code', 'use:workbuddy'], 'tools ready to use');
  assert.ok(list.rowOf('claude-code')!.descendants().some((el) => el.getAttribute('data-focus') === 'use:claude-code'), '"Use" sits in the row');
  assert.equal(root.descendants().filter((el) => el.getAttribute('data-id') === 'claude-code').length, 1, 'each connection appears once');
  // Doubao needs sign-in: it can be opened for its step before anything is set as default.
  assert.deepEqual(list.ids(), ['claude-code', 'workbuddy', 'doubao-cli', 'deepseek']);
  // Turning AI off keeps the last known states and still allows explicit tests.
  await plugin.updateAiSettings({ aiEnabled: false });
  await list.expand('claude-code');
  assert.ok(list.inRow('claude-code', 'Test connection'));
  assert.equal(plugin.settings.aiEnabled, false);
  await list.expand('claude-code');
  await list.expand('doubao-cli');
  assert.ok(list.rowOf('doubao-cli')!.descendants().some((el) => el.textContent.includes('doubao login')));
  await list.inRow('doubao-cli', 'Set as default')?.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.settings.aiConnection, 'api', 'a tool that needs sign-in is not made the default');
  const aiToggle = () => root.descendants().find((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox' && el.getAttribute('aria-label') === 'AI features')!;
  assert.equal(aiToggle().checked, false);
  await root.descendants().find((el) => el.getAttribute('data-focus') === 'use:workbuddy')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.settings.aiConnection, 'workbuddy');
  assert.equal(aiToggle().checked, true, 'the AI features switch shows that "Use" turned AI on');
  await plugin.setDefaultConnection('doubao-cli');
  assert.equal(plugin.settings.aiEnabled, true);
  assert.deepEqual(list.ids(), ['claude-code', 'workbuddy', 'doubao-cli', 'deepseek'], 'Codex is not installed, so it is only in "Add connection"');
  assert.deepEqual(['claude-code', 'workbuddy', 'doubao-cli', 'deepseek'].map(list.state), ['Available', 'Available', 'Needs sign-in', 'Available']);
  assert.deepEqual(['claude-code', 'workbuddy', 'doubao-cli', 'deepseek'].map(list.isDefault), [false, false, true, false]);
  // No version numbers, desktop or CLI wording in the list itself.
  for (const id of list.ids()) assert.doesNotMatch(list.headText(id!), /\d+\.\d+|desktop|CLI v/iu);
  // The model picker reads the same list.
  assert.deepEqual(plugin.chatConnections().map((entry) => [entry.id, entry.state, entry.isDefault]),
    [['claude-code', 'ready', false], ['workbuddy', 'ready', false], ['doubao-cli', 'sign-in', true], ['deepseek', 'ready', false]]);
  // A new conversation keeps the default that needs sign-in (the picker marks it) instead of moving to another
  // service, such as the paid API, unasked; the send path resolves a missing choice the same way.
  assert.equal(plugin.resolveChatChoice(null, null)?.connection, 'doubao-cli');
  assert.equal(plugin.chatServiceLabel(null), plugin.chatServiceLabel(plugin.resolveChatChoice(null, null)));
  dispose();
});

test('an expanded API service saves its key, edits both organizing models, tests, becomes the default and can be removed', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  const tested: string[] = [];
  plugin.providerFactory = (config) => ({ id: 'openai-compatible', generate: async () => {
    tested.push('preset' in config ? `${config.preset}/${config.model}` : config.agent);
    return { json: { ok: true }, usage: { input: 1, output: 1 } };
  } });
  navigate('AI');
  const list = connections(root);
  assert.deepEqual(list.ids(), []);
  await list.find('Add an API service')!.onclick?.();
  const sheet = root.descendants().find((el) => el.classes.has('tangrow-ai-conn-sheet'))!;
  assert.deepEqual(sheet.descendants().filter((el) => el.getAttribute('data-focus')?.startsWith('add:')).map((el) => el.getAttribute('data-focus')!.slice(4)), PROVIDER_PRESET_IDS);
  await sheet.descendants().find((el) => el.getAttribute('data-focus') === 'add:gemini')!.onclick?.();
  assert.deepEqual(list.ids(), ['gemini'], 'a service being added is shown before its key is saved');
  const key = list.rowOf('gemini')!.descendants().find((el) => el.getAttribute('data-focus') === 'key:gemini')!;
  assert.equal(root.ownerDocument.activeElement, key);
  const link = list.rowOf('gemini')!.querySelector('a')!;
  assert.equal(link.getAttribute('href'), PROVIDER_PRESETS.gemini.keyUrl);
  assert.ok(link.textContent.includes('Google AI Studio'));
  key.value = 'sk-gemini';
  await list.inRow('gemini', 'Save')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.hasAiKey('gemini'), true);
  assert.equal(list.state('gemini'), 'Available');
  assert.equal(list.isDefault('gemini'), false, 'saving a key does not change the default');
  assert.equal(list.rowOf('gemini')!.children[0]!.getAttribute('aria-expanded'), 'true', 'it stays open to choose models');
  const selects = list.rowOf('gemini')!.descendants().filter((el) => el.tagName === 'SELECT');
  assert.deepEqual(selects.map((el) => el.getAttribute('aria-label')), ['Fast model for Google Gemini', 'Strong model for Google Gemini']);
  // A failed save shows the saved model again.
  plugin.saveFailures = 1;
  selects[0]!.value = '__custom__';
  await selects[0]!.onchange?.();
  const fastCustom = list.rowOf('gemini')!.descendants().find((el) => el.getAttribute('data-focus') === 'model:gemini:fast')!;
  fastCustom.value = 'gemini-fail';
  fastCustom.dispatchEvent(new Event('input'));
  await fastCustom.parentElement!.descendants().find((el) => el.textContent === 'Save model')!.onclick?.();
  assert.equal(plugin.connectionModel('gemini', 'fast'), 'gemini-3.8-flash');
  assert.deepEqual([selects[0]!.value, fastCustom.value], ['__custom__', 'gemini-fail'], 'the typed ID stays for a retry');
  selects[0]!.value = 'gemini-3.8-flash';
  await selects[0]!.onchange?.();
  // A custom ID being typed survives an unrelated refresh.
  selects[1]!.value = '__custom__';
  await selects[1]!.onchange?.();
  const custom = list.rowOf('gemini')!.descendants().filter((el) => el.tagName === 'INPUT' && el.getAttribute('aria-label') === 'Custom model ID')[1]!;
  custom.value = 'gemini-next';
  custom.dispatchEvent(new Event('input'));
  custom.focus();
  (plugin as unknown as { notify(): void }).notify();
  assert.equal(custom.value, 'gemini-next');
  // A redraw for something else (another connection opened) keeps it too.
  root.ownerDocument.activeElement = null;
  await list.find('Add connection')!.parentElement!.onclick?.();
  await root.descendants().find((el) => el.getAttribute('data-focus') === 'sheet-close')!.onclick?.();
  assert.equal(list.rowOf('gemini')!.descendants().find((el) => el.getAttribute('data-focus') === 'model:gemini:strong')!.value, 'gemini-next');
  await list.rowOf('gemini')!.descendants().find((el) => el.getAttribute('data-focus') === 'model:gemini:strong')!.parentElement!.descendants().find((el) => el.textContent === 'Save model')!.onclick?.();
  assert.equal(plugin.connectionModel('gemini', 'strong'), 'gemini-next');
  assert.equal(plugin.settings.aiProvider, 'anthropic', 'models of another connection change without switching the default');
  root.ownerDocument.activeElement = null;
  (plugin as unknown as { notify(): void }).notify();
  await list.inRow('gemini', 'Test connection')!.onclick?.();
  assert.deepEqual(tested, ['gemini/gemini-3.8-flash', 'gemini/gemini-next']);
  assert.ok(list.rowOf('gemini')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')));
  await list.inRow('gemini', 'Set as default')!.onclick?.();
  await settleOnboardingWrites();
  assert.deepEqual([plugin.settings.aiConnection, plugin.settings.aiProvider], ['api', 'gemini']);
  assert.equal(list.isDefault('gemini'), true);
  await list.inRow('gemini', 'Remove')!.onclick?.();
  assert.equal(plugin.hasAiKey('gemini'), true, 'the first click asks again');
  await list.inRow('gemini', 'Clear the key?')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.hasAiKey('gemini'), false);
  assert.equal(mock.notices.at(-1), 'API key removed.', 'without a keychain the plaintext key is deleted from plugin data');
  assert.deepEqual(list.ids(), []);
  dispose();
});

test('AI settings only probe Doubao with AI enabled and trial or active access', async (context) => {
  const { access, plugin, root, navigate, byText, dispose } = fixture();
  context.after(dispose);
  const commands: string[] = [];
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.agentHostFactory = () => ({
    async locate(id) { return id === 'doubao-cli' ? { command: '/test/doubao' } : null; },
    workspace: async () => ({ path: '/tmp/test', write: async (name) => name, dispose: async () => undefined }),
    async run({ args }) {
      commands.push(args.join(' '));
      return { code: 0, stdout: args[0] === '--version' ? 'doubao 2.43.1' : '', stderr: '' };
    }
  });
  navigate('AI');
  await settleOnboardingWrites();
  assert.deepEqual(commands, [], 'opening settings with AI off must not start the CLI');
  const list = connections(root);
  assert.ok(list.ids().includes('doubao-cli'), 'file discovery still finds the installed tool');
  await list.find('Add an API service')!.onclick?.();
  await list.find('Check local tools again')!.onclick?.();
  await settleOnboardingWrites();
  assert.deepEqual(commands, [], 'a recheck with AI off must not start the CLI');
  assert.equal(mock.notices.at(-1), 'Turn on AI features in Tangrow settings first.');
  await plugin.updateAiSettings({ aiEnabled: true });
  await settleOnboardingWrites();
  assert.deepEqual(commands.splice(0), ['--version', 'auth status'], 'enabling AI checks tools in place');
  byText('Back to settings').click();
  for (const state of ['not_started', 'trial', 'expired', 'active', 'needs_network'] as const) {
    access.change(state);
    navigate('AI');
    await settleOnboardingWrites();
    assert.deepEqual(commands.splice(0), state === 'trial' || state === 'active' ? ['--version', 'auth status'] : [], state);
    byText('Back to settings').click();
  }
});

test('turning AI off stops the login check before a delayed save completes, even on rollback', async (context) => {
  const { plugin, navigate, root, dispose } = fixture();
  context.after(dispose);
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const commands: string[] = [];
  let finishVersion!: () => void;
  plugin.agentHostFactory = () => ({
    async locate(id) { return id === 'doubao-cli' ? { command: '/test/doubao' } : null; },
    workspace: async () => ({ path: '/tmp/test', write: async (name) => name, dispose: async () => undefined }),
    async run({ args, signal }) {
      if (signal.aborted) throw new Error('Aborted');
      commands.push(args.join(' '));
      if (args[0] === '--version') await new Promise<void>((resolve) => { finishVersion = resolve; });
      return { code: 0, stdout: 'doubao 2.43.1', stderr: '' };
    }
  });
  navigate('AI');
  await settleOnboardingWrites();
  const toggle = root.descendants().find((el) => el.getAttribute('aria-label') === 'AI features' && el.tagName === 'INPUT')!;
  let fail!: (error: Error) => void;
  plugin.saveData = () => new Promise<void>((_, reject) => { fail = reject; });
  toggle.checked = false;
  const save = toggle.onchange?.();
  await settleOnboardingWrites();
  assert.equal(plugin.settings.aiEnabled, false);
  finishVersion();
  await settleOnboardingWrites();
  assert.deepEqual(commands, ['--version']);
  await plugin.action('refresh');
  fail(new Error('Save failed'));
  await save;
  await settleOnboardingWrites();
  assert.equal(toggle.checked, true);
  assert.deepEqual(commands, ['--version'], 'rollback must not restart the cancelled probe');
});

test('failed enable and rapid AI switches never probe an uncommitted intermediate state', async (context) => {
  const { plugin, navigate, dispose } = fixture();
  context.after(dispose);
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const checks: AgentId[] = [];
  plugin.detectAgent = async (id) => { checks.push(id); return undefined; };
  navigate('AI');
  const saveData = plugin.saveData.bind(plugin);
  let fail!: (error: Error) => void;
  plugin.saveData = () => new Promise<void>((_, reject) => { fail = reject; });
  const enable = plugin.updateAiSettings({ aiEnabled: true });
  await settleOnboardingWrites();
  await plugin.action('refresh');
  fail(new Error('Save failed'));
  await assert.rejects(enable, /Save failed/);
  assert.deepEqual(checks, []);
  plugin.saveData = saveData;
  await Promise.all([true, false].map((aiEnabled) => plugin.updateAiSettings({ aiEnabled })));
  assert.deepEqual(checks, []);
  await Promise.all([true, false, true].map((aiEnabled) => plugin.updateAiSettings({ aiEnabled })));
  assert.deepEqual(checks, plugin.localAgentIds);
});

test('queued off and on replaces the cancelled checks once after the last save', async (context) => {
  const { plugin, navigate, dispose } = fixture();
  context.after(dispose);
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const signals: AbortSignal[] = [];
  plugin.detectAgent = async (_id, signal) => {
    assert.ok(signal);
    signals.push(signal);
    return undefined;
  };
  navigate('AI');
  const initial = signals.splice(0);
  assert.equal(initial.length, plugin.localAgentIds.length);
  const off = plugin.updateAiSettings({ aiEnabled: false });
  assert.ok(initial.every((signal) => signal.aborted));
  const on = plugin.updateAiSettings({ aiEnabled: true });
  await Promise.all([off, on]);
  await plugin.action('refresh');
  assert.equal(signals.length, plugin.localAgentIds.length);
  assert.ok(signals.every((signal) => !signal.aborted));
});

test('reopening AI during a failed disable does not probe on a later refresh', async (context) => {
  const { plugin, navigate, byText, dispose } = fixture();
  context.after(dispose);
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const checks: AgentId[] = [];
  plugin.detectAgent = async (id) => { checks.push(id); return undefined; };
  navigate('AI');
  assert.deepEqual(checks.splice(0), plugin.localAgentIds);
  let fail!: (error: Error) => void;
  plugin.saveData = () => new Promise<void>((_, reject) => { fail = reject; });
  const off = plugin.updateAiSettings({ aiEnabled: false });
  await settleOnboardingWrites();
  byText('Back to settings').click();
  navigate('AI');
  assert.deepEqual(checks, []);
  fail(new Error('Save failed'));
  await assert.rejects(off, /Save failed/);
  assert.equal(plugin.settings.aiEnabled, true);
  await plugin.action('refresh');
  assert.deepEqual(checks, []);
});

for (const focused of [false, true]) {
  test(`a failed disable restores Check again and keeps the ${focused ? 'focused' : 'unfocused'} connection draft`, async (context) => {
    const { plugin, root, navigate, dispose } = fixture();
    context.after(dispose);
    plugin.settings.aiEnabled = true;
    Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
    const checks: AgentId[] = [];
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    plugin.detectAgent = async (id) => { checks.push(id); await pending; return undefined; };
    navigate('AI');
    const list = connections(root);
    await list.find('Add an API service')!.onclick?.();
    await root.descendants().find((el) => el.getAttribute('data-focus') === 'add:custom')!.onclick?.();
    await list.find('Add an API service')!.onclick?.();
    const address = () => root.descendants().find((el) => el.getAttribute('data-focus') === 'address')!;
    const input = address();
    if (focused) input.focus();
    input.value = 'https://example.invalid/unfinished';
    input.dispatchEvent(new Event('input'));
    assert.ok(root.descendants().some((el) => el.tagName === 'BUTTON' && el.textContent === 'Checking…' && el.disabled));
    plugin.saveFailures = 1;
    await assert.rejects(plugin.updateAiSettings({ aiEnabled: false }));
    assert.equal(plugin.settings.aiEnabled, true);
    if (focused) {
      assert.equal(root.ownerDocument.activeElement, input);
      assert.equal(address(), input);
    }
    assert.equal(address().value, 'https://example.invalid/unfinished');
    assert.equal(list.find('Check local tools again')?.disabled, false);
    finish();
    await settleOnboardingWrites();
    assert.deepEqual(checks.splice(0), plugin.localAgentIds);
    await list.find('Check local tools again')!.onclick?.();
    await settleOnboardingWrites();
    assert.deepEqual(checks, plugin.localAgentIds);
    assert.equal(address().value, 'https://example.invalid/unfinished');
    assert.notEqual(plugin.settings.aiCustomBaseUrl, address().value);
  });
}

test('a failed disable preserves unsaved context windows per connection and model', async (context) => {
  const { plugin, root, navigate, dispose } = fixture();
  context.after(dispose);
  plugin.settings.aiEnabled = true;
  plugin.settings.aiAgentModels = {
    'doubao-cli': { strong: 'shared', fast: 'other' },
    codex: { strong: 'shared', fast: 'shared' }
  };
  Object.assign(plugin, {
    localAgents: true, agentKit: localAgentKit,
    agentPresence: new Map([['doubao-cli', true], ['codex', true]])
  });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  plugin.detectAgent = async () => { await pending; return undefined; };
  navigate('AI');
  const list = connections(root);
  await list.expand('doubao-cli');
  await list.expand('codex');
  const field = (id: string, model: string) => list.rowOf(id)!.descendants()
    .find((el) => el.getAttribute('aria-label') === `Context window of ${model}`)!;
  const input = field('doubao-cli', 'shared');
  input.focus();
  input.value = '57000';
  input.dispatchEvent(new Event('input'));
  const toggle = root.descendants().find((el) => el.getAttribute('aria-label') === 'AI features' && el.tagName === 'INPUT')!;
  toggle.focus();
  toggle.checked = false;
  plugin.saveFailures = 1;
  await toggle.onchange?.();
  await settleOnboardingWrites();
  assert.equal(toggle.checked, true);
  assert.equal(field('doubao-cli', 'shared').value, '57000');
  assert.equal(field('doubao-cli', 'other').value, '');
  assert.equal(field('codex', 'shared').value, '');
  assert.equal(plugin.settings.aiModelWindows['doubao-cli shared'], undefined);
  finish();
  await settleOnboardingWrites();
  assert.equal(field('doubao-cli', 'shared').value, '57000');
  const line = field('doubao-cli', 'shared').parentElement!;
  await line.descendants().find((el) => el.textContent === 'Save')!.onclick?.();
  assert.equal(plugin.settings.aiModelWindows['doubao-cli shared'], 57000);
  await plugin.setModelWindow('doubao-cli', 'shared', 64000);
  assert.equal(field('doubao-cli', 'shared').value, '64000', 'a saved draft no longer masks changes');
});

test('turning AI off cancels pending tool checks without restarting them', async (context) => {
  const { plugin, navigate, dispose } = fixture();
  context.after(dispose);
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  const signals: AbortSignal[] = [];
  plugin.detectAgent = async (_id, signal) => {
    assert.ok(signal);
    signals.push(signal);
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return undefined;
  };
  navigate('AI');
  assert.equal(signals.length, plugin.localAgentIds.length);
  await plugin.updateAiSettings({ aiEnabled: false });
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(signals.length, plugin.localAgentIds.length);
});

test('Add connection lists the tools not found with install guides, and checking again moves a newly found tool into the list', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  let statuses: Partial<Record<AgentId, LocalAgentStatus>> = { codex: { state: 'missing' }, 'claude-code': { state: 'missing' }, workbuddy: { state: 'missing' }, 'doubao-cli': { state: 'missing' } };
  const checks: AgentId[] = [];
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.detectAgent = async (id) => {
    checks.push(id);
    const status = statuses[id];
    if (status) (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
    (plugin as unknown as { notify(): void }).notify();
    return status;
  };
  navigate('AI');
  await settleOnboardingWrites();
  assert.deepEqual(checks, plugin.localAgentIds, 'opening settings checks every tool once');
  const list = connections(root);
  await list.find('Add an API service')!.onclick?.();
  const sheet = () => root.descendants().find((el) => el.classes.has('tangrow-ai-conn-sheet'))!;
  const guides = sheet().descendants().filter((el) => el.tagName === 'A').map((el) => el.getAttribute('href'));
  assert.deepEqual(guides, ['https://code.claude.com/docs/en/setup', 'https://github.com/openai/codex', 'https://www.workbuddy.cn/docs/cli/quickstart', 'https://www.npmjs.com/package/@bytedance/doubao-cli'],
    'every tool not found has a way to install it, Doubao CLI included');
  assert.equal(sheet().descendants().filter((el) => el.textContent === 'Not found').length, 4);
  statuses = { ...statuses, codex: { state: 'signed-out', version: '0.177.1', outdated: false } };
  await sheet().descendants().find((el) => el.textContent === 'Check local tools again')!.onclick?.();
  await settleOnboardingWrites();
  // Codex is found but needs sign-in: it joins the list, where its step is shown.
  assert.ok(list.ids().includes('codex'));
  assert.equal(list.state('codex'), 'Needs sign-in');
  assert.ok(sheet().descendants().some((el) => el.textContent === 'In the list'));
  assert.equal(plugin.saveCalls, 0, 'checking never changes settings');
  dispose();
});

test('a local tool shows only the step to take, with its command to copy; WorkBuddy shows its run mode only when both are installed', async () => {
  for (const source of ['desktop', 'cli', 'both'] as const) {
    const { plugin, root, navigate, dispose } = fixture();
    const copied: string[] = [];
    const view = root.ownerDocument.defaultView;
    root.ownerDocument.defaultView = { navigator: { clipboard: { async writeText(text) { copied.push(text); } } } };
    Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
    const statuses: Partial<Record<AgentId, LocalAgentStatus>> = {
      'doubao-cli': { state: 'signed-out', version: '2.40.2', outdated: false },
      workbuddy: { state: 'installed', source, version: '2.191.0', outdated: false }
    };
    plugin.detectAgent = async (id) => {
      const status = statuses[id] ?? { state: 'missing' };
      (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
      (plugin as unknown as { notify(): void }).notify();
      return status;
    };
    await plugin.updateAiSettings({ aiEnabled: true, aiConnection: 'workbuddy' });
    navigate('AI');
    await settleOnboardingWrites();
    const list = connections(root);
    await list.expand('doubao-cli');
    const doubao = list.rowOf('doubao-cli')!;
    assert.ok(doubao.descendants().some((el) => el.textContent.includes('doubao login')));
    assert.equal(list.inRow('doubao-cli', 'Test connection')!.disabled, true, 'a tool that needs sign-in cannot be tested yet');
    await list.inRow('doubao-cli', 'Copy command')!.onclick?.();
    assert.deepEqual(copied, ['doubao login']);
    // Details stay folded in one "Notes" line.
    assert.equal(doubao.querySelector('details')!.open, false);
    await list.expand('workbuddy');
    const workbuddy = list.rowOf('workbuddy')!;
    assert.equal(workbuddy.descendants().some((el) => el.classes.has('tangrow-ai-conn-callout')), source === 'cli', 'only the missing desktop app needs a step');
    const mode = workbuddy.descendants().find((el) => el.getAttribute('aria-label') === 'Run mode');
    // The switch shows when both are installed, or when the chosen one (the desktop app) is not there.
    assert.equal(!!mode, source !== 'desktop');
    assert.equal(list.state('workbuddy'), source === 'cli' ? 'Not found' : 'Available');
    assert.equal(plugin.workBuddyRoute(), 'desktop', 'a check never moves WorkBuddy to the other sign-in');
    if (mode) {
      await mode.descendants().find((el) => el.textContent === 'Standalone CLI')!.onclick?.();
      assert.equal(harness.workBuddyRoute(plugin.app), 'cli');
      // With both installed the switch stays; with only the CLI it goes once the CLI is chosen.
      const shown = connections(root).rowOf('workbuddy')!.descendants().find((el) => el.textContent === 'Standalone CLI');
      assert.equal(shown?.getAttribute('aria-pressed') ?? null, source === 'both' ? 'true' : null);
      assert.equal(connections(root).state('workbuddy'), 'Available');
    }
    root.ownerDocument.defaultView = view;
    dispose();
  }
});

test('before any default, a WorkBuddy with only the CLI installed can be opened and switched to the CLI', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  plugin.settings.aiEnabled = true;
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.detectAgent = async (id) => {
    const status: LocalAgentStatus = id === 'workbuddy' ? { state: 'installed', source: 'cli', version: '2.191.0', outdated: false } : { state: 'missing' };
    (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
    (plugin as unknown as { notify(): void }).notify();
    return status;
  };
  navigate('AI');
  await settleOnboardingWrites();
  const list = connections(root);
  assert.deepEqual(list.ids(), ['workbuddy']);
  assert.equal(list.state('workbuddy'), 'Not found');
  await list.expand('workbuddy');
  const mode = list.rowOf('workbuddy')!.descendants().find((el) => el.getAttribute('aria-label') === 'Run mode')!;
  await mode.descendants().find((el) => el.textContent === 'Standalone CLI')!.onclick?.();
  assert.ok(root.descendants().some((el) => el.getAttribute('data-focus') === 'use:workbuddy'), 'now it can be used');
  dispose();
});

test('saving the address of a custom service keeps a key typed but not saved, and the other way round', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  navigate('AI');
  const list = connections(root);
  await list.find('Add an API service')!.onclick?.();
  await root.descendants().find((el) => el.getAttribute('data-focus') === 'add:custom')!.onclick?.();
  const field = (focus: string) => list.rowOf('custom')!.descendants().find((el) => el.getAttribute('data-focus') === focus)!;
  const type = (focus: string, value: string) => { const input = field(focus); input.value = value; input.dispatchEvent(new Event('input')); };
  type('key:custom', 'sk-custom');
  type('address', 'https://models.example.com/v1');
  await list.inRow('custom', 'Save address')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.settings.aiCustomBaseUrl, 'https://models.example.com/v1');
  assert.equal(field('key:custom').value, 'sk-custom');
  type('address', 'https://other.example.com/v1');
  await list.inRow('custom', 'Save')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(plugin.hasAiKey('custom'), true);
  assert.equal(field('address').value, 'https://other.example.com/v1');
  // With a key and an address but no model it is not usable yet.
  assert.equal(list.state('custom'), 'Not found');
  assert.equal(plugin.connectionList().find((entry) => entry.id === 'custom')?.state, 'unknown');
  // A fast model is enough for conversations; organizing (the default) also needs the strong one.
  await plugin.setConnectionModel('custom', 'fast', 'my-fast');
  await settleOnboardingWrites();
  assert.equal(plugin.connectionList().find((entry) => entry.id === 'custom')?.state, 'ready');
  assert.equal(list.inRow('custom', 'Set as default')!.disabled, true);
  const sent: string[] = [];
  plugin.providerFactory = (config) => ({ id: 'openai-compatible', generate: async () => { sent.push('model' in config ? config.model : ''); return { json: { ok: true }, usage: { input: 1, output: 1 } }; } });
  assert.deepEqual((await plugin.testAiConnection(undefined, 'custom')).models, ['my-fast'], 'only the model it has is tested');
  assert.deepEqual(sent, ['my-fast']);
  // Saved earlier as the default, it keeps working for a new conversation with the model it has.
  const before = { ...plugin.settings };
  Object.assign(plugin.settings, { aiProvider: 'custom', aiConnection: 'api', aiEnabled: true });
  assert.deepEqual(plugin.resolveChatChoice(null, null), { connection: 'custom', model: 'my-fast', effort: null });
  // As the default it also organizes, so its test does not pass without the strong model.
  await assert.rejects(plugin.testAiConnection(undefined, 'custom'), /Choose a model/u);
  Object.assign(plugin.settings, { aiProvider: before.aiProvider, aiConnection: before.aiConnection, aiEnabled: before.aiEnabled });
  await plugin.setConnectionModel('custom', 'strong', 'my-model');
  await settleOnboardingWrites();
  assert.equal(list.inRow('custom', 'Set as default')!.disabled, false);
  dispose();
});

test('without a default connection a new conversation is not given a service the user did not choose, even one with a key', async () => {
  const { plugin, dispose } = fixture();
  // The default API service (Anthropic) has no key; Kimi has one but was never chosen.
  await plugin.setAiKey('sk-kimi', 'kimi');
  Object.assign(plugin.settings, { aiConnection: 'api', aiProvider: 'anthropic', aiEnabled: true });
  assert.equal(plugin.defaultConnection(), null);
  assert.ok(plugin.chatConnections().some((entry) => entry.id === 'kimi' && (entry.state ?? 'ready') === 'ready'));
  assert.equal(plugin.resolveChatChoice(null, null), null, 'nothing is picked: the toolbar points to AI settings');
  assert.equal(plugin.chatServiceLabel(null), null, 'and nothing would be sent');
  // A conversation that already uses Kimi keeps it.
  const kimi = { connection: 'kimi', model: 'kimi-k3.1-pro', effort: null };
  assert.deepEqual(plugin.resolveChatChoice(null, kimi), kimi);
  assert.deepEqual(plugin.resolveChatChoice(kimi, null), kimi);
  dispose();
});

test('a WorkBuddy run mode whose installation is gone can always be changed back, and its step says only that', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.detectAgent = async (id) => {
    const status: LocalAgentStatus = id === 'workbuddy' ? { state: 'installed', source: 'desktop', version: '5.13.1', outdated: false } : { state: 'missing' };
    (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
    (plugin as unknown as { notify(): void }).notify();
    return status;
  };
  plugin.app.saveLocalStorage('tangrow:workbuddy-route:v1', 'cli');
  await plugin.updateAiSettings({ aiEnabled: true, aiConnection: 'workbuddy' });
  navigate('AI');
  await settleOnboardingWrites();
  const list = connections(root);
  assert.equal(list.state('workbuddy'), 'Not found');
  await list.expand('workbuddy');
  const row = () => list.rowOf('workbuddy')!;
  const step = row().descendants().find((el) => el.classes.has('tangrow-ai-conn-callout'))!;
  assert.ok(step.descendants().some((el) => el.textContent.startsWith('The standalone CLI is not installed. Change the run mode to the desktop app')));
  for (const el of root.descendants()) assert.doesNotMatch(el.textContent, /automatic repl|enable the CLI/iu);
  const mode = row().descendants().find((el) => el.getAttribute('aria-label') === 'Run mode')!;
  await mode.descendants().find((el) => el.textContent === 'Desktop app')!.onclick?.();
  assert.equal(plugin.workBuddyRoute(), 'desktop');
  assert.equal(list.state('workbuddy'), 'Available');
  assert.equal(row().descendants().some((el) => el.classes.has('tangrow-ai-conn-callout')), false);
  dispose();
});

test('a broken WorkBuddy desktop app keeps the chosen run mode until the user switches to the CLI', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.detectAgent = async (id) => {
    const status: LocalAgentStatus = id === 'workbuddy' ? { state: 'installed', source: 'cli', unavailable: 'desktop', version: '2.191.0', outdated: false } : { state: 'missing' };
    (plugin as unknown as { agentStatuses: Map<AgentId, LocalAgentStatus> }).agentStatuses.set(id, status);
    (plugin as unknown as { notify(): void }).notify();
    return status;
  };
  await plugin.updateAiSettings({ aiEnabled: true, aiConnection: 'workbuddy' });
  navigate('AI');
  await settleOnboardingWrites();
  assert.equal(plugin.workBuddyRoute(), 'desktop', 'the CLI signs in separately, so it is not used unasked');
  const list = connections(root);
  assert.equal(list.state('workbuddy'), 'Needs update', 'the chosen desktop app does not work');
  await list.expand('workbuddy');
  const mode = list.rowOf('workbuddy')!.descendants().find((el) => el.getAttribute('aria-label') === 'Run mode')!;
  await mode.descendants().find((el) => el.textContent === 'Standalone CLI')!.onclick?.();
  assert.equal(plugin.workBuddyRoute(), 'cli');
  assert.equal(list.state('workbuddy'), 'Available');
  dispose();
});

test('the WorkBuddy CLI route tests once and reports sign-in without a handoff', async () => {
  const { plugin, dispose } = fixture();
  const prompts: string[] = [];
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.agentHostFactory = () => ({
    async locate(agent, route) {
      if (agent !== 'workbuddy') return null;
      assert.ok(route === undefined || route === 'cli');
      return { command: '/test/codebuddy', workBuddy: 'cli' };
    },
    workspace: async () => ({ path: '/tmp/test', write: async (name) => name, dispose: async () => undefined }),
    async run({ args, input }) {
      if (args[0] === '--version') return { code: 0, stdout: '2.191.0', stderr: '' };
      assert.ok(!args.includes('--model'));
      prompts.push(JSON.parse(input).input);
      if (prompts.length === 1) return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { ok: true } }), stderr: '' };
      return { code: 0, stdout: '', stderr: 'Authentication required. Use /login.' };
    }
  });
  await plugin.updateAiSettings({ aiConnection: 'workbuddy' });
  plugin.app.saveLocalStorage('tangrow:workbuddy-route:v1', 'cli');
  assert.deepEqual((await plugin.testAiConnection(undefined, 'workbuddy')).models, ['']);
  assert.deepEqual(prompts, ['Connection check.']);
  assert.equal(plugin.settings.aiEnabled, false);
  await plugin.updateAiSettings({ aiEnabled: true });
  await assert.rejects(plugin.suggestCapture('Take a walk'), { code: 'auth', message: /codebuddy.*Chinese Site/ });
  assert.equal(prompts.length, 2);
  assert.equal(Modal.current, null);
  dispose();
});

test('Doubao CLI tests only the fixed sample from its row and uses its own models for each tier', async () => {
  const { plugin, app, root, navigate, dispose } = fixture();
  const state = configureDoubaoCli(plugin);
  app.vault.seedFile('Private.md', 'A private thought');
  await plugin.updateAiSettings({ aiConnection: 'doubao-cli' });
  state.reply = { ok: true };
  navigate('AI');
  await settleOnboardingWrites();
  const list = connections(root);
  assert.equal(list.state('doubao-cli'), 'Available');
  await list.expand('doubao-cli');
  await list.inRow('doubao-cli', 'Test connection')!.onclick?.();
  assert.ok(list.rowOf('doubao-cli')!.descendants().some((item) => item.textContent.includes('Connected')));
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0]!, /Connection check\./);
  assert.match(state.prompts[0]!, /within 1024 tokens/u);
  assert.doesNotMatch(state.prompts[0]!, /Private|private thought/);
  assert.equal(plugin.settings.aiEnabled, false);
  assert.equal(plugin.engine.usageSummary().total.runs, 0);
  await plugin.setConnectionModel('doubao-cli', 'fast', 'quick');
  await plugin.setConnectionModel('doubao-cli', 'strong', 'large');
  assert.deepEqual((await plugin.testAiConnection(undefined, 'doubao-cli')).models, ['quick', 'large']);
  assert.deepEqual(state.models, ['quick', 'large']);
  state.reply = { ok: true, other: 1 };
  await assert.rejects(plugin.testAiConnection(), /expected format/);
  // The default tool stays listed, as "Not found", after it is uninstalled.
  state.installed = false;
  await plugin.detectAgent('doubao-cli');
  assert.equal(list.state('doubao-cli'), 'Not found');
  assert.equal(list.isDefault('doubao-cli'), true);
  assert.equal(state.prompts.length, 4);
  assert.equal(Modal.current, null);
  dispose();
});

test('a running connection test survives redraws of the list and is not started twice', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  let finish!: () => void;
  let runs = 0;
  plugin.providerFactory = () => ({ id: 'openai-compatible', generate: async () => {
    runs++;
    await new Promise<void>((resolve) => { finish = resolve; });
    return { json: { ok: true }, usage: { input: 1, output: 1 } };
  } });
  await plugin.setAiKey('sk-deepseek', 'deepseek');
  navigate('AI');
  const list = connections(root);
  await list.expand('deepseek');
  void list.inRow('deepseek', 'Test connection')!.onclick?.();
  await settleOnboardingWrites();
  await list.expand('deepseek');
  await list.expand('deepseek');
  assert.equal(list.inRow('deepseek', 'Test connection')!.disabled, true);
  assert.ok(list.find('Testing…'));
  await list.inRow('deepseek', 'Test connection')!.onclick?.();
  assert.equal(runs, 1);
  finish();
  await settleOnboardingWrites();
  finish();
  await settleOnboardingWrites();
  assert.ok(list.rowOf('deepseek')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')));
  assert.equal(list.inRow('deepseek', 'Test connection')!.disabled, false);
  // Neither has another model.
  const fast = list.rowOf('deepseek')!.descendants().find((el) => el.tagName === 'SELECT')!;
  plugin.saveFailures = 1;
  fast.value = 'deepseek-v4-pro';
  await fast.onchange?.();
  assert.equal(fast.value, 'deepseek-flash', 'a failed save shows the saved model again');
  assert.ok(list.rowOf('deepseek')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')), 'nothing changed, so the result stays');
  fast.value = 'deepseek-v4-pro';
  await fast.onchange?.();
  assert.ok(!list.rowOf('deepseek')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')));
  void list.inRow('deepseek', 'Test connection')!.onclick?.();
  await settleOnboardingWrites();
  finish(); await settleOnboardingWrites(); finish(); await settleOnboardingWrites();
  assert.ok(list.rowOf('deepseek')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')));
  // A new key has not been tested: the earlier result goes.
  const key = list.rowOf('deepseek')!.descendants().find((el) => el.getAttribute('data-focus') === 'key:deepseek')!;
  key.value = 'sk-other';
  await list.inRow('deepseek', 'Save')!.onclick?.();
  await settleOnboardingWrites();
  assert.ok(!list.rowOf('deepseek')!.descendants().some((el) => el.textContent.startsWith('✓ Connected')));
  dispose();
});

test('a failed connection test shows in the title and stays in view without redrawing the list (#122)', async () => {
  const { plugin, root, navigate, dispose } = fixture();
  let fail = true;
  let finish!: () => void;
  plugin.providerFactory = () => ({ id: 'openai-compatible', generate: async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    if (fail) throw new Error('The API key is not valid. Check it in Tangrow settings.');
    return { json: { ok: true }, usage: { input: 1, output: 1 } };
  } });
  await plugin.setAiKey('sk-deepseek', 'deepseek');
  navigate('AI');
  const list = connections(root);
  const block = root.descendants().find((el) => el.dataset.settingId === 'aiConnections')!;
  assert.equal((block as unknown as { tabIndex?: number }).tabIndex, undefined, 'a tap on a button in the list does not focus (and scroll to) the whole list');
  const dot = () => list.rowOf('deepseek')!.children[0]!.descendants().find((el) => el.classes.has('tangrow-ai-conn-state'))!.getAttribute('data-state');
  await list.expand('deepseek');
  assert.equal(list.state('deepseek'), 'Available');
  const result = () => list.rowOf('deepseek')!.descendants().find((el) => el.classes.has('tangrow-ai-test'))!;
  const revealed: unknown[] = [];
  const proto = Object.getPrototypeOf(result()) as { scrollIntoView(options?: unknown): void };
  const scroll = proto.scrollIntoView;
  proto.scrollIntoView = function (this: unknown, options?: unknown) { if (this === shown) revealed.push(options); };
  let shown = result();
  const row = list.rowOf('deepseek');
  void list.inRow('deepseek', 'Test connection')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(list.rowOf('deepseek'), row, 'starting a test does not draw the list again');
  assert.equal(result().textContent, 'Testing…');
  finish();
  await settleOnboardingWrites();
  assert.equal(list.rowOf('deepseek'), row, 'the result is shown in place');
  assert.match(result().textContent, /^✕ /u);
  assert.deepEqual(revealed.at(-1), { block: 'nearest' }, 'the failure is brought into view');
  assert.equal(list.state('deepseek'), 'Test failed');
  assert.equal(dot(), 'failed');
  assert.equal(list.inRow('deepseek', 'Test connection')!.disabled, false, 'it can be tested again');
  // Collapsed and expanded again, the title and the reason stay.
  await list.expand('deepseek');
  assert.equal(list.state('deepseek'), 'Test failed');
  await list.expand('deepseek');
  assert.match(result().textContent, /^✕ /u);
  // A changed model has not been tested: the title shows "Available" again, and a passing test keeps it.
  const fast = list.rowOf('deepseek')!.descendants().find((el) => el.tagName === 'SELECT')!;
  fast.value = 'deepseek-v4-pro';
  await fast.onchange?.();
  assert.equal(list.state('deepseek'), 'Available');
  assert.equal(result().textContent, '');
  fail = false;
  shown = result();
  void list.inRow('deepseek', 'Test connection')!.onclick?.();
  await settleOnboardingWrites();
  finish(); await settleOnboardingWrites(); finish(); await settleOnboardingWrites();
  assert.match(result().textContent, /^✓ Connected/u);
  assert.equal(list.state('deepseek'), 'Available');
  assert.equal(dot(), 'ready');
  // A failure again, then a new key: the failure is dropped.
  fail = true;
  void list.inRow('deepseek', 'Test connection')!.onclick?.();
  await settleOnboardingWrites();
  finish(); await settleOnboardingWrites();
  assert.equal(list.state('deepseek'), 'Test failed');
  const key = list.rowOf('deepseek')!.descendants().find((el) => el.getAttribute('data-focus') === 'key:deepseek')!;
  key.value = 'sk-other';
  await list.inRow('deepseek', 'Save')!.onclick?.();
  await settleOnboardingWrites();
  assert.equal(list.state('deepseek'), 'Available');
  proto.scrollIntoView = scroll;
  dispose();
});

test('Doubao CLI returns suggestions in place and does not send excluded notes', async () => {
  const { plugin, dispose } = fixture();
  const state = configureDoubaoCli(plugin);
  await plugin.updateAiSettings({ aiConnection: 'doubao-cli', aiEnabled: true });
  state.reply = { kind: 'note', title: 'An idea', due: null, project: null, reason: 'A topic' };
  await assert.rejects(plugin.suggestCapture('---\ntangrow_ai: false\n---\nPrivate', undefined, 'Private.md'), /excluded/);
  assert.equal(state.prompts.length, 0);
  assert.equal((await plugin.suggestCapture('Record an idea')).title, 'An idea');
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0]!, /Record an idea/);
  assert.equal(Modal.current, null);
  dispose();
});

test('Doubao CLI keeps the previewed connection and returns a proposal without writing the source or a card', async () => {
  const { app, plugin, dispose } = fixture();
  const state = configureDoubaoCli(plugin);
  await plugin.updateAiSettings({ aiConnection: 'doubao-cli', aiEnabled: true });
  const original = app.vault.seedFile('Ideas.md', 'Short feedback loops save time.');
  app.metadataCache.getFirstLinkpathDest = (link) => link === 'Ideas' ? original : null;
  const run = plugin.organize('distill-cards', original.path);
  await settleOnboardingWrites();
  const preview = Modal.current!.contentEl.descendants();
  assert.ok(preview.some((el) => el.textContent.includes('Doubao CLI · default model')));
  assert.deepEqual(state.prompts, []);
  await plugin.updateAiSettings({ aiConnection: 'workbuddy' });
  state.reply = { cards: [{
    title: 'Feedback saves time', body: 'Short loops save time.', reason: 'Direct observation',
    confidence: 'high', connections: [], duplicateOf: ''
  }] };
  preview.find((el) => el.textContent === 'Send')!.click();
  assert.equal((await run).state, 'proposal');
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0]!, /Short feedback loops/);
  assert.equal(plugin.engine.pendingCount(), 1);
  assert.deepEqual(plugin.engine.usageSummary().byProvider.map(({ key, unknownRuns }) => [key, unknownRuns]), [['doubao-cli', 1]]);
  assert.deepEqual(app.vault.createdPaths, []);
  assert.equal(original.content, 'Short feedback loops save time.');
  dispose();
});

async function configureUnsignedWorkBuddy(plugin: TangrowPlugin): Promise<void> {
  Object.assign(plugin, { localAgents: true, agentKit: localAgentKit });
  plugin.agentHostFactory = () => ({
    locate: async () => ({ command: '/test/agent' }),
    workspace: async () => ({ path: '/tmp/test', write: async (name) => name, dispose: async () => undefined }),
    run: async ({ args }) => args[0] === '--version' ? { code: 0, stdout: '2.181.0', stderr: '' }
      : { code: 0, stdout: '', stderr: 'Authentication required. Please use /login command to sign in to your account' }
  });
  await plugin.updateAiSettings({ aiConnection: 'workbuddy', aiEnabled: true });
}

test('failed WorkBuddy tasks and tests report the sign-in error in place and keep the selected account', async () => {
  const { plugin, dispose } = fixture();
  await configureUnsignedWorkBuddy(plugin);
  for (const action of [() => plugin.testAiConnection(), () => plugin.suggestCapture('An idea')]) {
    await assert.rejects(action(), (error: Error) => {
      assert.match(error.message, /built-in CLI.*standalone CLI/);
      assert.doesNotMatch(error.message, /paste|copy|start a task|\/login/iu);
      assert.ok(localAgentKit.translations[error.message]);
      return true;
    });
    assert.equal(plugin.aiAgent(), 'workbuddy');
    assert.equal(Modal.current, null);
  }
  dispose();
});

test('a valid integer that was typed but not committed is saved when settings move on or close', async () => {
  const { plugin, row, navigate, byText, dispose } = fixture();
  navigate('Sidebar modules');
  let duration = row('focusMinutes').querySelector('input')!;
  duration.value = '45';
  await duration.oninput?.();
  assert.equal(plugin.saveCalls, 0);
  // Leaving the section replaces the field without a change event.
  byText('Back to settings').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.focusMinutes, 45);
  assert.equal(plugin.saveCalls, 1);
  navigate('Sidebar modules');
  duration = row('focusMinutes').querySelector('input')!;
  duration.value = '50';
  await duration.oninput?.();
  // Closing the settings window hides the tab.
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.focusMinutes, 50);
  assert.equal(plugin.saveCalls, 2);
});

test('an integer field nobody typed into never writes back a value another view changed', async () => {
  const { plugin, row, navigate, byText, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  let saves = 0;
  const updateReportSettings = plugin.updateReportSettings.bind(plugin);
  plugin.updateReportSettings = async (patch) => { saves++; await updateReportSettings(patch); };
  // The report view changes the goal while settings stay open.
  await updateReportSettings({ activityGoalMinutes: rendered + 17 });
  await goal.onblur?.();
  await goal.onchange?.();
  byText('Back to settings').click();
  navigate('Report settings');
  await updateReportSettings({ activityGoalMinutes: rendered + 18 });
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.activityGoalMinutes, rendered + 18);
  assert.equal(saves, 0);
});

test('an integer typed back to the value it showed does not overwrite a newer value from another view', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  const updateReportSettings = plugin.updateReportSettings.bind(plugin);
  goal.value = String(rendered + 1);
  await goal.oninput?.();
  // The report view changes the goal while the user is editing here, so the field keeps the user's input.
  await updateReportSettings({ activityGoalMinutes: rendered + 30 });
  assert.equal(goal.value, String(rendered + 1));
  let saves = 0;
  plugin.updateReportSettings = async (patch) => { saves++; await updateReportSettings(patch); };
  goal.value = String(rendered);
  await goal.oninput?.();
  await goal.onblur?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.activityGoalMinutes, rendered + 30);
  assert.equal(saves, 0);
});

test('an untouched integer field shows a value changed elsewhere, and typing the old value then restores it', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  // The report view changes the goal while the settings page is open.
  await plugin.updateReportSettings({ activityGoalMinutes: rendered + 30 });
  assert.equal(goal.value, String(rendered + 30));
  goal.value = String(rendered);
  await goal.oninput?.();
  await goal.onblur?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([goal.value, plugin.settings.activityGoalMinutes], [String(rendered), rendered]);
});

test('closing settings stops integer fields from following later changes', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const duration = row('focusMinutes').querySelector('input')!;
  const shown = duration.value;
  dispose();
  await plugin.saveSettings({ focusMinutes: Number(shown) + 5 });
  assert.equal(duration.value, shown);
});

test('a focused integer field keeps in-progress input across unrelated refreshes and catches up on blur', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  goal.focus();
  goal.value = String(rendered + 1);
  await goal.oninput?.();
  // Report view updates the goal while the user is actively typing here.
  await plugin.updateReportSettings({ activityGoalMinutes: rendered + 30 });
  assert.equal(goal.value, String(rendered + 1));
  // User edits back through the old value (e.g. heading toward another number) while still focused.
  goal.value = String(rendered);
  await goal.oninput?.();
  await plugin.action('refresh');
  assert.equal(goal.value, String(rendered));
  // Blurring preserves the newer external value and immediately displays it so the old value can be typed again.
  let saves = 0;
  const updateReportSettings = plugin.updateReportSettings.bind(plugin);
  plugin.updateReportSettings = async (patch) => { saves++; await updateReportSettings(patch); };
  goal.ownerDocument.activeElement = null;
  await goal.onblur?.();
  assert.deepEqual([goal.value, plugin.settings.activityGoalMinutes, saves], [String(rendered + 30), rendered + 30, 0]);
  goal.value = String(rendered);
  await goal.oninput?.();
  await goal.onblur?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([goal.value, plugin.settings.activityGoalMinutes, saves], [String(rendered), rendered, 1]);
});

test('a focused untouched integer field in an inactive window still follows external changes', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  goal.focus();
  goal.ownerDocument.hasFocus = () => false;
  await plugin.updateReportSettings({ activityGoalMinutes: rendered + 30 });
  assert.equal(goal.value, String(rendered + 30));
  dispose();
});

test('failed external settings writes notify listeners on rollback so integer fields never keep phantom values', async () => {
  for (const [section, id, key, trigger] of [
    ['Report settings', 'activityGoalMinutes', 'activityGoalMinutes', (plugin: TangrowPlugin, value: number) => plugin.updateReportSettings({ activityGoalMinutes: value })],
    ['Sidebar modules', 'focusMinutes', 'focusMinutes', (plugin: TangrowPlugin, value: number) => plugin.saveSettings({ focusMinutes: value })]
  ] as const) {
    const { plugin, row, navigate, dispose } = fixture();
    navigate(section);
    const field = row(id).querySelector('input')!;
    const original = plugin.settings[key];
    let rejectSave!: (reason: Error) => void;
    plugin.saveData = () => new Promise<void>((_, reject) => { rejectSave = reject; });
    const pending = trigger(plugin, original + 20);
    await new Promise(resolve => setImmediate(resolve));
    // An unrelated refresh runs while the optimistic write is in flight.
    await plugin.action('refresh');
    assert.equal(field.value, String(original + 20));
    rejectSave(new Error('Save failed'));
    await assert.rejects(pending, /Save failed/);
    assert.deepEqual([field.value, plugin.settings[key]], [String(original), original]);
    dispose();
  }
});

for (const [name, read, write] of [
  ['knowledge features', (plugin: TangrowPlugin) => plugin.settings.knowledgeEnabled,
    (plugin: TangrowPlugin) => plugin.updateKnowledgeEnabled(!plugin.settings.knowledgeEnabled)],
  ['journal format', (plugin: TangrowPlugin) => plugin.settings.journalFormat,
    (plugin: TangrowPlugin) => plugin.updateJournalSettings('daily', 'YYYY/[Day] MM-DD')],
  ['AI settings', (plugin: TangrowPlugin) => plugin.settings.aiEnabled,
    (plugin: TangrowPlugin) => plugin.updateAiSettings({ aiEnabled: !plugin.settings.aiEnabled })],
  ['AI key', (plugin: TangrowPlugin) => plugin.settings.aiApiKey,
    (plugin: TangrowPlugin) => plugin.setAiKey('sk-ant-test-key')],
  ['interface language', (plugin: TangrowPlugin) => plugin.settings.language,
    (plugin: TangrowPlugin) => plugin.setLanguage(plugin.settings.language === 'en' ? 'zh-CN' : 'en')]
] as const) test(`a failed ${name} write refreshes views with the restored value`, async () => {
  const { plugin, dispose } = fixture();
  const original = read(plugin);
  const seen: unknown[] = [];
  plugin.subscribe(() => seen.push(read(plugin)));
  let rejectSave!: (reason: Error) => void;
  plugin.saveData = () => new Promise<void>((_, reject) => { rejectSave = reject; });
  const pending = write(plugin);
  await new Promise(resolve => setImmediate(resolve));
  // An unrelated refresh renders the unsaved value while the write is in flight.
  await plugin.action('refresh');
  assert.notDeepEqual(seen.at(-1), original);
  rejectSave(new Error('Save failed'));
  await assert.rejects(pending, /Save failed/);
  assert.deepEqual([read(plugin), seen.at(-1)], [original, original]);
  dispose();
});

test('a commit of the value another view is still saving is kept when that save fails', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  const saveData = plugin.saveData.bind(plugin);
  let rejectFirst!: (reason: Error) => void;
  let writes = 0;
  plugin.saveData = (data) => ++writes === 1 ? new Promise<void>((_, reject) => { rejectFirst = reject; }) : saveData(data);
  // The report view starts saving a new goal; the settings field is being edited, so it keeps the user's input.
  goal.focus();
  const external = plugin.updateReportSettings({ activityGoalMinutes: rendered + 30 });
  await new Promise(resolve => setImmediate(resolve));
  goal.value = String(rendered + 30);
  await goal.oninput?.();
  const commit = goal.onchange?.();
  rejectFirst(new Error('Save failed'));
  await assert.rejects(external, /Save failed/);
  await commit;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([goal.value, plugin.settings.activityGoalMinutes], [String(rendered + 30), rendered + 30]);
  dispose();
});

test('a view that fails to refresh after a rollback neither hides the save error nor blocks other views', async () => {
  const { plugin, dispose } = fixture();
  const original = plugin.settings.focusMinutes;
  plugin.subscribe(() => { throw new Error('View refresh failed'); });
  const seen: number[] = [];
  plugin.subscribe(() => seen.push(plugin.settings.focusMinutes));
  plugin.saveData = () => Promise.reject(new Error('Save failed'));
  const errors = console.error;
  console.error = () => undefined;
  try { await assert.rejects(plugin.saveSettings({ focusMinutes: original + 5 }), /Save failed/); }
  finally { console.error = errors; }
  assert.deepEqual([plugin.settings.focusMinutes, seen.at(-1)], [original, original]);
  dispose();
});

test('an integer typed back to its original value while the first save is in flight saves the original value', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const field = row('focusMinutes').querySelector('input')!;
  const original = plugin.settings.focusMinutes;
  const saveSettings = plugin.saveSettings.bind(plugin);
  let release!: () => void;
  const slowWrite = new Promise<void>(resolve => { release = resolve; });
  plugin.saveSettings = async (patch) => { await slowWrite; await saveSettings(patch); };
  field.value = String(original + 20);
  field.oninput?.();
  const first = field.onchange?.();
  field.value = String(original);
  field.oninput?.();
  const second = field.onchange?.();
  await field.onblur?.();
  dispose();
  release();
  await Promise.all([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([field.value, plugin.settings.focusMinutes], [String(original), original]);
});

test('a failed earlier integer save does not undo a later commit that is still in flight', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const field = row('focusMinutes').querySelector('input')!;
  const original = plugin.settings.focusMinutes;
  const saveSettings = plugin.saveSettings.bind(plugin);
  let calls = 0;
  plugin.saveSettings = async (patch) => {
    if (++calls === 1) throw new Error('Save failed');
    await saveSettings(patch);
  };
  field.value = String(original + 20);
  field.oninput?.();
  const first = field.onchange?.();
  field.value = String(original + 30);
  field.oninput?.();
  await Promise.all([first, field.onchange?.()]);
  await field.onblur?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([field.value, plugin.settings.focusMinutes, calls], [String(original + 30), original + 30, 2]);
});

test('a failed first save of a value committed twice does not drop a later return to the original', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const field = row('focusMinutes').querySelector('input')!;
  const original = plugin.settings.focusMinutes;
  const changed = original + 20;
  const saveSettings = plugin.saveSettings.bind(plugin);
  // Like the plugin's save queue, writes run one at a time in order. The first one is slow and fails.
  let release!: () => void;
  const slowWrite = new Promise<void>(resolve => { release = resolve; });
  let queue = Promise.resolve();
  let calls = 0;
  plugin.saveSettings = (patch) => {
    const call = ++calls;
    const write = queue.then(async () => {
      if (call === 1) { await slowWrite; throw new Error('Save failed'); }
      await saveSettings(patch);
    });
    queue = write.catch(() => undefined);
    return write;
  };
  const commits: Promise<void>[] = [];
  for (const value of [changed, original, changed]) {
    field.value = String(value);
    field.oninput?.();
    commits.push(field.onchange?.() ?? Promise.resolve());
  }
  release();
  await commits[0];
  // Back to the original while the second and third saves may still be queued.
  field.value = String(original);
  field.oninput?.();
  commits.push(field.onchange?.() ?? Promise.resolve());
  await field.onblur?.();
  dispose();
  await Promise.all(commits);
  await queue;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([field.value, plugin.settings.focusMinutes, calls], [String(original), original, 4]);
});

test('a different integer typed over a stale page still saves the user\'s value', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Report settings');
  const goal = row('activityGoalMinutes').querySelector('input')!;
  const rendered = Number(goal.value);
  await plugin.updateReportSettings({ activityGoalMinutes: rendered + 30 });
  goal.value = String(rendered + 5);
  await goal.oninput?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.activityGoalMinutes, rendered + 5);
});

test('an integer saved once is not written again over a later change from another view', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const duration = row('focusMinutes').querySelector('input')!;
  duration.value = '45';
  await duration.oninput?.();
  await duration.onchange?.();
  assert.equal(plugin.settings.focusMinutes, 45);
  await plugin.saveSettings({ focusMinutes: 70 });
  const saves = plugin.saveCalls;
  await duration.onblur?.();
  dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.settings.focusMinutes, 70);
  assert.equal(plugin.saveCalls, saves);
});

test('an earlier integer save failure does not replace an uncommitted edit', async () => {
  const { plugin, row, navigate, dispose } = fixture();
  navigate('Sidebar modules');
  const field = row('focusMinutes').querySelector('input')!;
  const saveSettings = plugin.saveSettings;
  let reject!: (reason: Error) => void;
  plugin.saveSettings = () => new Promise<void>((_, fail) => { reject = fail; });
  field.value = '90';
  field.oninput?.();
  const pending = field.onchange?.();
  field.value = '120';
  field.oninput?.();
  reject(new Error('Save failed'));
  await pending;
  assert.equal(field.value, '120');
  plugin.saveSettings = saveSettings;
  dispose();
});

test('change, blur and leaving the section save one edit once', async () => {
  const { plugin, row, navigate, byText, dispose } = fixture();
  navigate('Sidebar modules');
  const duration = row('focusMinutes').querySelector('input')!;
  duration.value = '90';
  await duration.oninput?.();
  // Blur follows change before the first save has finished.
  await Promise.all([duration.onchange?.(), duration.onblur?.()]);
  assert.equal(plugin.settings.focusMinutes, 90);
  assert.equal(plugin.saveCalls, 1);
  byText('Back to settings').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plugin.saveCalls, 1);
  dispose();
});

test('valid integers save when committed, out of range values show a hint, and access changes lock editing', async () => {
  const { plugin, root, row, access, navigate, byText, dispose } = fixture();
  navigate('Sidebar modules');
  const duration = row('focusMinutes').querySelector('input')!;
  const original = plugin.settings.focusMinutes;
  for (const value of ['0', '241', '1.5', '']) {
    duration.value = value;
    await duration.oninput?.();
    await duration.onchange?.();
    assert.equal(plugin.saveCalls, 0);
    assert.equal(duration.attributes['aria-invalid'], 'true');
    assert.equal(byText('Enter a whole number from 1 to 240.').hidden, false);
  }
  // Intermediate values while typing 300 are never stored.
  for (const value of ['3', '30', '300']) {
    duration.value = value;
    await duration.oninput?.();
  }
  await duration.onchange?.();
  assert.equal(plugin.saveCalls, 0);
  assert.equal(plugin.settings.focusMinutes, original);
  duration.value = '120';
  await duration.oninput?.();
  assert.equal(plugin.saveCalls, 0);
  await duration.onchange?.();
  assert.equal(plugin.settings.focusMinutes, 120);
  assert.equal(plugin.saveCalls, 1);
  access.change('needs_network');
  assert.equal(root.querySelector('fieldset')?.disabled, true);
  assert.equal(byText('Connect to the internet to renew access and edit local settings.').hidden, false);
  duration.value = '180';
  await duration.oninput?.();
  await duration.onchange?.();
  assert.equal(plugin.saveCalls, 1);
  byText('Back to settings').click();
  navigate('Language and startup');
  assert.notEqual(row('language').parentElement?.tagName, 'FIELDSET');
  assert.equal(root.querySelector('fieldset')?.disabled, true);
  dispose();
});

test('section saves reject the whole candidate and keep inputs available for retry', async () => {
  const { plugin, app, row, navigate, byText, dispose } = fixture();
  navigate('Vault structure');
  const previousPaths = { inbox: plugin.settings.inboxFolder, task: plugin.settings.taskOverviewPath };
  const inbox = row('inboxFolder').querySelector('input')!;
  const task = row('taskOverviewPath').querySelector('input')!;
  app.vault.seedFile('Tasks.md', '# Tasks');
  inbox.value = 'New Inbox';
  task.value = 'Tasks.md';
  await inbox.oninput?.();
  await task.oninput?.();
  await byText('Save changes').onclick?.();
  assert.deepEqual([plugin.settings.inboxFolder, plugin.settings.taskOverviewPath], [previousPaths.inbox, previousPaths.task]);
  assert.equal(plugin.saveCalls, 0);
  app.vault.seedFolder('New Inbox');
  plugin.saveFailures = 1;
  await byText('Save changes').onclick?.();
  assert.deepEqual([plugin.settings.inboxFolder, plugin.settings.taskOverviewPath], [previousPaths.inbox, previousPaths.task]);
  assert.deepEqual([inbox.value, task.value], ['New Inbox', 'Tasks.md']);
  await byText('Save changes').onclick?.();
  assert.deepEqual([plugin.settings.inboxFolder, plugin.settings.taskOverviewPath], ['New Inbox', 'Tasks.md']);

  byText('Back to settings').click();
  navigate('Periodic notes');
  const format = row('format-weekly').querySelector('input')!;
  const template = row('template-weekly').querySelector('input')!;
  const previousFormat = plugin.settings.journalFormats.weekly;
  format.value = 'GGGG/[Weeks]/WW';
  template.value = 'Weekly.md';
  await format.oninput?.();
  await template.oninput?.();
  assert.match(row('format-weekly').querySelector('code')!.textContent, /Weeks/);
  await byText('Save changes').onclick?.();
  assert.deepEqual([plugin.settings.journalFormats.weekly, plugin.settings.journalTemplates.weekly], [previousFormat, '']);
  app.vault.seedFile('Weekly.md', '# Weekly');
  await byText('Save changes').onclick?.();
  assert.deepEqual([plugin.settings.journalFormats.weekly, plugin.settings.journalTemplates.weekly], ['GGGG/[Weeks]/WW', 'Weekly.md']);

  byText('Back to settings').click();
  navigate('Report settings');
  const exclusions = row('reportExcludedFolders');
  exclusions.querySelector('textarea')!.value = 'Archive\nPrivate';
  plugin.saveFailures = 1;
  await exclusions.querySelector('button')!.onclick?.();
  assert.deepEqual(plugin.settings.reportExcludedFolders, []);
  await exclusions.querySelector('button')!.onclick?.();
  assert.deepEqual(plugin.settings.reportExcludedFolders, ['Archive', 'Private']);
  dispose();
});

test('activation event opens the section while shown or before display and is removed on unload', () => {
  const mainDocument = new EventTarget();
  Object.defineProperty(globalThis, 'document', { value: mainDocument, configurable: true });
  try {
    const { tab, byText, listeners, dispose } = fixture();
    const dispatch = () => mainDocument.dispatchEvent(new Event('tangrow:open-activation'));
    dispatch();
    assert.equal(byText('Activation and updates').tagName, 'H2');
    assert.equal(byText('Current version v1.2.3 · ').tagName, 'P');
    tab.hide();
    assert.equal(listeners.size, 0);
    dispatch();
    tab.display();
    assert.equal(byText('Activation and updates').tagName, 'H2');
    dispose();
    assert.equal(listeners.size, 0);
    dispatch();
    tab.display();
    assert.equal(byText('Tangrow').tagName, 'H2');
    tab.hide();
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
  }
});

test('the settings toggle and sidebar action share the default width and clear per-note overrides', async () => {
  const { app, plugin, navigate, row, dispose } = fixture();
  const file = app.vault.seedFile('Sample.md', '# Sample');
  const editor = new mock.MarkdownView();
  editor.file = file;
  app.workspace.setActiveView(editor);
  const appliedWidths: boolean[] = [];
  editor.containerEl.toggleClass = (_name?: string, enabled?: boolean) => { appliedWidths.push(Boolean(enabled)); };
  app.workspace.iterateAllLeaves = (each) => each({ view: editor });

  await plugin.action('page-width');
  assert.equal(appliedWidths.at(-1), true);
  navigate('Sidebar modules');
  const toggle = row('wideByDefault').querySelector('input')!;
  toggle.checked = true;
  await toggle.onchange?.();
  assert.equal(plugin.settings.wideByDefault, true);
  assert.equal(appliedWidths.at(-1), true);

  await plugin.action('page-width');
  assert.equal(appliedWidths.at(-1), false);
  await plugin.action('all-width');
  assert.equal(plugin.settings.wideByDefault, false);
  assert.equal(appliedWidths.at(-1), false);
  dispose();
});

async function openCoverPrompt(app: mock.MockApp, plugin: TestPlugin) {
  const note = app.vault.seedFile('Sample.md', '# Sample\n');
  const image = app.vault.seedFile('Cover.avif', '');
  app.metadataCache.getFirstLinkpathDest = (path) => path === image.path ? image : null;
  const editor = new mock.MarkdownView();
  editor.file = note;
  app.workspace.setActiveView(editor);
  await plugin.action('cover');
  const modal = Modal.current;
  assert.equal(modal?.title, 'Set a local note cover');
  const field = modal?.contentEl.querySelector('input');
  assert.ok(field?.oninput);
  field.value = 'Cover.avif';
  await field.oninput();
  const save = modal?.contentEl.querySelector('button')?.onclick;
  assert.ok(save);
  return { note, save: async () => { await save(); } };
}

test('an expired cover prompt cannot write a cover or be reopened', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { note, save } = await openCoverPrompt(app, plugin);
  advanceToExpiry();
  await save();
  assert.equal(note.content, '# Sample\n');
  assert.equal(Modal.current, null);
  await plugin.action('cover');
  assert.equal(Modal.current, null);
  plugin.onunload();
  await settleOnboardingWrites();
});

test('a cover save queued while unlocked checks access when the write starts', async (context) => {
  const { app, plugin, advanceToExpiry } = await onboardingTrial(context);
  const { note, save } = await openCoverPrompt(app, plugin);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const saveData = plugin.saveData.bind(plugin);
  context.mock.method(plugin, 'saveData', async (data: unknown) => {
    started.resolve();
    await resume.promise;
    await saveData(data);
  });
  const setting = plugin.saveSettings({ focusMinutes: 30 });
  await started.promise;
  const saving = save();
  advanceToExpiry();
  resume.resolve();
  await Promise.all([setting, saving]);
  assert.equal(note.content, '# Sample\n');
  plugin.onunload();
  await settleOnboardingWrites();
});

test('plugin unload closes an open cover prompt and ignores its detached button', async (context) => {
  const { app, plugin } = await onboardingTrial(context);
  const { note, save } = await openCoverPrompt(app, plugin);
  plugin.onunload();
  assert.equal(Modal.current, null);
  await save();
  await settleOnboardingWrites();
  assert.equal(note.content, '# Sample\n');
});

test('an already started cover write completes after unload without closing another modal', async (context) => {
  const { app, plugin } = await onboardingTrial(context);
  const { note, save } = await openCoverPrompt(app, plugin);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const processFrontMatter = app.fileManager.processFrontMatter.bind(app.fileManager);
  context.mock.method(app.fileManager, 'processFrontMatter', async (...args: Parameters<typeof processFrontMatter>) => {
    started.resolve();
    await resume.promise;
    await processFrontMatter(...args);
  });
  const saving = save();
  await Promise.race([started.promise, saving.then(() => { throw new Error('Cover write did not start.'); })]);
  plugin.onunload();
  assert.equal(Modal.current, null);
  const other = new Modal();
  other.open();
  try {
    resume.resolve();
    await saving;
    assert.equal(app.metadataCache.getFileCache(note).frontmatter?.tangrow_cover, 'Cover.avif');
    assert.equal(Modal.current, other);
  } finally {
    resume.resolve();
    other.close();
    await settleOnboardingWrites();
  }
});

function activationSettings(context: TestContext, reply: (path: string) => Promise<{ status: number; text: string }>) {
  // Start at the signed test lease's renewal threshold so retries are due without waiting a week.
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: vector.payload.rnb * 1000 });
  const { plugin, tab, navigate, root, row, byText, dispose } = fixture('zh-CN');
  context.after(dispose);
  tab.hide();
  const storage = mock.memoryStorage();
  const requests: string[] = [];
  const timers: NodeJS.Timeout[] = [];
  let bindingGeneration = 0;
  const access = plugin.access = new Access({
    storage: () => storage, now: () => Date.now(),
    bytes: size => size === 16 ? Buffer.from(vector.deviceId, 'hex') : new Uint8Array(size).fill(++bindingGeneration),
    coordination: { initializeDevice: async write => write(), tryActivate: send => send() },
    jitter: () => 0, keys: { 'test-1': vector.publicKey }, platform: 'iOS', version: '1',
    request: path => { requests.push(path); return reply(path); },
    later: (callback, delay) => timers.push(setTimeout(callback, delay)) - 1,
    cancel: id => clearTimeout(timers[id]), warn() {}
  });
  access.start();
  context.after(() => access.dispose());
  const open = () => { tab.display(); navigate('激活与更新'); };
  open();
  const advance = async (ms = 0) => {
    context.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const activate = () => {
    row('redemption').querySelector('input')!.value = vector.code;
    byText('激活本机').click();
  };
  return { access, storage, requests, root, byText, tab, open, advance, activate };
}

const hour = 3_600_000;
for (const [failure, reply, message] of [
  ['503', async () => ({ status: 503, text: '{"error":"upstream_unavailable"}' }), '授权服务暂时不可用，请稍后重试。'],
  ['timeout', () => new Promise<never>(() => {}), '授权服务请求超时，请重试。'],
  ['offline', async () => { throw new Error('offline'); }, '无法连接授权服务，请检查网络后重试。'],
  ['truncated JSON', async () => ({ status: 200, text: '{"lease":' }), '授权服务返回了异常响应。'],
  ['malformed device list', async () => ({ status: 409, text: '{"error":"device_limit","deviceLimit":3,"devices":[null]}' }), '授权服务返回了异常响应。'],
  ['503 with HTML', async () => ({ status: 503, text: '<html>Unavailable</html>' }), '授权服务返回了异常响应。']
] as const) {
  test(`activation after ${failure} waits for a manual retry and only lists devices on a valid 409 (#156)`, async context => {
    const devices = ['macOS', 'Windows', 'Android'].map(platform => ({ platform, isCurrent: false, lastRenewedAt: vector.payload.iat }));
    let retry = false;
    const { access, requests, root, byText, activate, advance } = activationSettings(context, async () => retry
      ? { status: 409, text: JSON.stringify({ error: 'device_limit', deviceLimit: 3, devices }) }
      : reply());
    activate();
    if (failure === 'timeout') {
      await advance(14_999);
      assert.equal(byText('激活本机').disabled, true);
    }
    await advance(failure === 'timeout' ? 1 : 0);
    assert.equal(byText(message).hidden, false);
    assert.equal(byText(message).dataset.error, 'true');
    assert.equal(root.querySelector('ul')!.hidden, true);
    assert.equal(access.deviceLimitReached, false);
    assert.equal(access.snapshot().state, 'not_started');
    access.onResume('online');
    access.onResume('foreground');
    await advance(6 * hour);
    assert.deepEqual(requests, ['/v1/activate']);

    retry = true;
    byText('激活本机').click();
    await advance();
    assert.deepEqual(requests, ['/v1/activate', '/v1/activate']);
    assert.equal(byText('设备名额已满。').dataset.error, 'true');
    assert.equal(byText('3/3').hidden, false);
    assert.equal(root.querySelector('ul')!.hidden, false);
    assert.equal(root.querySelector('ul')!.children.length, 3);
  });

  test(`renewal failure (${failure}) retries silently and preserves the original expiry (#156)`, async context => {
    const devices = [{ platform: 'iOS', isCurrent: true, lastRenewedAt: vector.payload.iat }];
    const { access, storage, requests, root, byText, activate, advance, tab, open } = activationSettings(context, async path => path === '/v1/activate'
      ? { status: 200, text: JSON.stringify({ lease: vector.lease, deviceLimit: 3, devices }) }
      : reply());
    activate();
    await advance();
    const binding = storage.getItem('tangrow:binding:v1');
    assert.ok(binding);
    assert.equal(byText('激活本机').disabled, true);
    byText('刷新设备列表').click();
    await advance(failure === 'timeout' ? 15_000 : 0);
    assert.equal(byText(message).dataset.error, 'true');
    assert.equal(byText(message).hidden, false);
    assert.equal(byText('已激活').hidden, false);
    assert.equal(byText('1/3').hidden, false);
    assert.deepEqual(requests, ['/v1/activate', '/v1/renew']);

    // Reopen to separate the manual error from subsequent background checks.
    tab.hide();
    open();
    const notices = mock.notices.length;
    for (const delay of [hour, 6 * hour, 24 * hour]) {
      const before = requests.length;
      await advance(delay - 1);
      assert.equal(requests.length, before);
      await advance(1);
      assert.deepEqual(requests.slice(before), ['/v1/renew']);
      if (failure === 'timeout') await advance(12_000);
      assert.equal(mock.notices.length, notices);
      assert.equal(root.descendants().find(item => item.classes.has('tangrow-access-message'))?.hidden, true);
      assert.equal(storage.getItem('tangrow:lease:v1'), JSON.stringify(vector.lease));
      assert.equal(storage.getItem('tangrow:binding:v1'), binding);
      assert.equal(access.canUse(), true);
      assert.equal(access.snapshot().expiresAt, vector.payload.exp * 1000);
    }
    await advance(vector.payload.exp * 1000 - Date.now() - 1);
    assert.equal(access.canUse(), true);
    await advance(1);
    assert.equal(access.hasLease(), true);
    assert.equal(access.canUse(), false);
    assert.equal(byText('需要联网').hidden, false);
  });
}

test('a fourth device can open its rejected activation from the gate and review the linked devices', async (context) => {
  const mainDocument = new EventTarget();
  Object.defineProperty(globalThis, 'document', { value: mainDocument, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: { document: mainDocument }, configurable: true });
  context.after(() => { Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document'); });
  const { app, plugin, tab, root, byText, dispose } = fixture();
  context.after(dispose);
  tab.hide();
  Object.assign(app, { setting: { open() {}, openTabById() { tab.display(); } } });
  const devices = ['macOS', 'Windows', 'Android'].map((platform, index) => ({
    platform, isCurrent: false, lastRenewedAt: vector.payload.iat - index * 86400
  }));
  const storage = mock.memoryStorage();
  const requests: string[] = [];
  const access = plugin.access = new Access({
    storage: () => storage, now: () => vector.payload.iat * 1000, bytes: () => Buffer.from(vector.deviceId, 'hex'),
    coordination: { initializeDevice: async write => write(), tryActivate: send => send() },
    jitter: () => 0, keys: {}, platform: 'iOS', version: '1',
    request: async (path) => {
      requests.push(path);
      return { status: 409, text: JSON.stringify({ error: 'device_limit', deviceLimit: 3, devices }) };
    },
    later: () => 0, cancel() {}, warn() {}
  });
  access.start();
  context.after(() => access.dispose());
  const locked = new Element();
  const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
  gate.mount();
  context.after(() => gate.dispose());
  const clickGate = async (label: string) => {
    const button = locked.descendants().find((item) => item.attributes['aria-label'] === label && item.tagName === 'BUTTON');
    assert.ok(button, label);
    button.click();
    await new Promise(resolve => setImmediate(resolve));
  };

  locked.querySelector('input')!.value = vector.code;
  await clickGate('Activate this device');
  await clickGate('Activation and updates');
  assert.deepEqual(requests, ['/v1/activate']);
  assert.equal(byText('3/3').hidden, false);
  const dates = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });
  assert.deepEqual(root.querySelector('ul')!.children.map((item) => item.textContent),
    devices.map(({ platform, lastRenewedAt }) => `${platform} · Last used ${dates.format(lastRenewedAt * 1000)}`));
  assert.equal(byText('Device limit reached. Release one of your old devices, wait until it has gone 45 days without renewal, or contact the seller.').hidden, false);
  assert.equal(byText('Release this device').hidden, true);
});

for (const surface of ['gate', 'settings']) {
  test(`the empty redemption field in the ${surface} describes the complete format once (#158)`, (context) => {
    const format = 'TGRW-XXXX-XXXX-XXXX-XXXX';
    for (const language of ['zh-CN', 'en'] as const) {
      const { access, plugin, navigate, row, dispose } = fixture(language);
      context.after(dispose);
      access.change('not_started');
      const locked = new Element();
      if (surface === 'gate') {
        const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
        gate.mount();
        context.after(() => gate.dispose());
      } else navigate(plugin.t('Activation and updates'));

      const area = surface === 'gate' ? locked : row('redemption');
      const input = area.querySelector('input')!;
      assert.equal(input.value, '');
      assert.equal(input.placeholder, format);
      assert.equal(input.getAttribute('aria-label'), plugin.t('Redemption code'));
      const id = input.getAttribute('aria-describedby');
      assert.ok(id, 'the input points to a format hint');
      const hint = area.descendants().find(item => item.getAttribute('id') === id);
      assert.ok(hint && hint.classes.has('tangrow-redemption-format'));
      assert.equal(hint.hidden, false);
      assert.equal(hint.textContent, language === 'zh-CN' ? `格式：${format}` : `Format: ${format}`);
      assert.equal(hint.getAttribute('aria-hidden'), 'true', 'read via the input, not again as a separate stop');
      if (surface === 'settings') assert.ok(input.parentElement?.classes.has('tangrow-redemption-controls'));
    }
  });
}

test('the redemption format wraps and the settings input can fill a line above the button (#158)', () => {
  const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const hint = styles.match(/\.tangrow-redemption-format\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(hint, /white-space:\s*normal/u);
  assert.match(hint, /overflow-wrap:\s*anywhere/u);
  const controls = styles.match(/\.tangrow-settings \.tangrow-redemption-controls\s*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(controls, /flex-wrap:\s*wrap/u);
  const input = styles.match(/\.tangrow-redemption-controls > input[^{]*\{([^}]+)\}/u)?.[1] ?? '';
  assert.match(input, /flex:\s*1 1 [1-9]\d*em/u);
  assert.match(input, /min-inline-size:\s*0/u);
});

test('every place to activate says it is working until the service answers', async (context) => {
  const progress = 'Activating this device. This usually takes a few seconds…';
  const notFound = 'This redemption code does not exist. Check it for typos. If the seller sent you a replacement code, use the new one.';
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const { access, plugin, root, row, navigate, dispose } = fixture();
  context.after(dispose);
  access.change('not_started');
  let answer!: (result: { ok: true } | { ok: false; error: string }) => void;
  let requests = 0;
  access.activate = () => { requests++; return new Promise((resolve) => { answer = resolve; }); };
  const find = (area: InstanceType<typeof Element>, label: string) => area.descendants().find((item) => item.textContent === label && !item.hidden);

  navigate('Welcome guide');
  const guide = Modal.current!;
  await find(guide.contentEl, 'Get started')!.onclick?.();
  find(guide.contentEl, 'Activate this device')!.click();
  await settle();
  assert.ok(find(guide.contentEl, progress), 'welcome guide');
  answer({ ok: false, error: 'invalid_code' });
  await settle();
  assert.equal(find(guide.contentEl, progress), undefined);
  assert.equal(find(guide.contentEl, notFound)?.dataset.error, 'true');
  guide.close();

  navigate('Activation and updates');
  row('redemption').querySelector('input')!.value = vector.code;
  find(root, 'Activate this device')!.click();
  await settle();
  assert.ok(find(root, progress), 'settings');
  answer({ ok: false, error: 'invalid_code' });
  await settle();
  assert.equal(find(root, progress), undefined);
  assert.equal(find(root, notFound)?.dataset.error, 'true');

  const locked = new Element();
  const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
  gate.mount();
  context.after(() => gate.dispose());
  const activate = () => locked.descendants().find((item) => item.attributes['aria-label'] === 'Activate this device')!.click();
  assert.equal(find(locked, progress), undefined);
  activate();
  await settle();
  assert.ok(find(locked, progress), 'locked view');
  assert.equal(locked.querySelector('input')!.readOnly, true);
  // The trial ends meanwhile and the page is rebuilt: it still says so, and a second click sends nothing.
  access.change('expired');
  assert.ok(find(locked, progress), 'rebuilt page');
  const sent = requests;
  activate();
  await settle();
  assert.equal(requests, sent);
  const notices = mock.notices.length;
  answer({ ok: false, error: 'invalid_code' });
  await settle();
  assert.equal(find(locked, progress), undefined);
  assert.equal(locked.querySelector('input')!.readOnly, false);
  assert.equal(find(locked, notFound)?.dataset.error, 'true', 'the reason stays on the page');
  assert.equal(mock.notices.length, notices);
  // It survives a rebuild and goes away with the next attempt.
  access.change('not_started');
  assert.ok(find(locked, notFound));
  activate();
  await settle();
  assert.equal(find(locked, notFound), undefined);
  assert.equal(find(locked, progress)?.dataset.error, 'false');
  // Activated elsewhere, then released: the failure from before belongs to the past.
  answer({ ok: false, error: 'invalid_code' });
  await settle();
  assert.ok(find(locked, notFound));
  access.change('active');
  access.change('not_started');
  assert.equal(find(locked, notFound), undefined);
  activate();
  await settle();
  // A view that closed meanwhile has no page left, so the reason comes as a notice.
  gate.dispose();
  answer({ ok: false, error: 'revoked' });
  await settle();
  assert.match(mock.notices.at(-1)!, /has been revoked/);
});

test('each reason a code cannot activate has its own Chinese text, and a revoked renewal never reads as success', async (context) => {
  const { access, plugin, root, navigate, byText, dispose } = fixture('zh-CN');
  context.after(dispose);
  const texts = ['malformed_code', 'invalid_code', 'revoked', 'released', 'device_limit', 'rate_limited', 'timeout', 'request_failed', 'upstream_unavailable']
    .map((error) => plugin.t(accessErrorMessage(error)));
  assert.equal(new Set(texts).size, texts.length);
  for (const text of texts) assert.match(text, /[\u4e00-\u9fff]/u);
  access.change('needs_network');
  navigate(plugin.t('Activation and updates'));
  access.renew = async () => { access.ended = 'revoked'; access.change('not_started'); return { ok: true }; };
  byText(plugin.t('Renew online')).click();
  await new Promise(resolve => setImmediate(resolve));
  const reason = plugin.t(accessErrorMessage('revoked'));
  assert.equal(byText(reason).dataset.error, 'true');
  assert.ok(!root.descendants().some((item) => item.textContent === plugin.t('Access refreshed.')));

  const locked = new Element();
  const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
  gate.mount();
  context.after(() => gate.dispose());
  assert.ok(locked.descendants().some((item) => item.textContent === reason), 'the locked view says why it is locked');

  // Renewing from the locked view: the page shows the reason, and a view closed meanwhile leaves it to a notice.
  let end!: () => void;
  access.renew = () => new Promise((resolve) => { end = () => { access.ended = 'revoked'; access.change('not_started'); resolve({ ok: true }); }; });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const renew = () => locked.descendants().find((item) => item.attributes['aria-label'] === plugin.t('Renew now'))!.click();
  for (const closed of [false, true]) {
    access.ended = null;
    access.change('needs_network');
    const before = mock.notices.length;
    renew();
    await settle();
    if (closed) gate.dispose();
    end();
    await settle();
    assert.deepEqual(mock.notices.slice(before), closed ? [reason] : []);
    assert.equal(locked.descendants().some((item) => item.textContent === reason), !closed);
  }
});

test('a device without an activation can buy a code on the site in its own language', async (context) => {
  const opened: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { ...globalThis.window, open: (url: string) => { opened.push(url); } } });
  context.after(() => previous ? Object.defineProperty(globalThis, 'window', previous) : delete (globalThis as { window?: unknown }).window);
  for (const [language, url] of [
    ['en', 'https://tangrow.tangwz.com/en/?nowpay=buy#pricing'],
    ['zh-CN', 'https://tangrow.tangwz.com/?nowpay=buy#pricing']
  ] as const) {
    const { access, plugin, row, navigate, dispose } = fixture(language);
    const label = plugin.t('Buy with Alipay ↗');
    if (language === 'zh-CN') assert.notEqual(label, 'Buy with Alipay ↗');
    access.change('not_started');
    navigate(plugin.t('Activation and updates'));
    const locked = new Element();
    const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
    gate.mount();
    const gateButton = () => locked.descendants().find((item) => item.tagName === 'BUTTON' && item.getAttribute('aria-label') === label);
    opened.length = 0;
    for (const state of ['not_started', 'expired'] as const) {
      access.change(state);
      gateButton()!.click();
      row('purchase').descendants().find((item) => item.tagName === 'BUTTON')!.click();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.deepEqual(opened, [url, url, url, url]);
    access.change('trial');
    assert.equal(row('purchase').hidden, false);
    access.change('needs_network');
    assert.equal(gateButton(), undefined);
    assert.equal(row('purchase').hidden, true);
    access.change('active');
    assert.equal(row('purchase').hidden, true);
    gate.dispose();
    dispose();
  }
});

test('an owner build explains that access is never restricted instead of offering activation', () => {
  const { access, root, row, tab, navigate, byText, dispose } = fixture();
  access.ownerBuild = true;
  tab.display();
  byText('Owner build');
  navigate('Activation and updates');
  byText('This owner build is for your own vaults. Access is never restricted, the trial stays unused, and nothing is sent to the activation service.');
  assert.ok(!row('redemption'));
  assert.ok(!root.descendants().some(item => ['Start 24-hour trial', 'Activate this device', 'Release this device'].includes(item.textContent ?? '')));
  byText('Owner build');
  dispose();
});

test('activation shows the device limit response and releasing this device requires confirmation', async () => {
  const { access, root, row, navigate, byText, dispose } = fixture();
  access.change('not_started');
  navigate('Activation and updates');
  const lastRenewedAt = 1_760_000_000;
  const devices = ['macOS', 'Windows', 'Android'].map((platform) => (
    { platform: platform as 'macOS' | 'Windows' | 'Android', lastRenewedAt, isCurrent: false }
  ));
  const code = row('redemption').querySelector('input')!;
  code.value = 'TGRW-ABCD-EFGH-JKMP-QRST';
  access.activate = async (submitted) => {
    assert.equal(submitted, code.value);
    access.deviceList = { deviceLimit: 3, devices };
    access.deviceLimitReached = true;
    access.change('not_started');
    return { ok: false, error: 'device_limit' };
  };
  byText('Activate this device').click();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(byText('3/3').tagName, 'SPAN');
  assert.equal(root.querySelector('ul')?.children.length, 3);
  assert.equal(byText('Device limit reached. Release one of your old devices, wait until it has gone 45 days without renewal, or contact the seller.').hidden, false);

  access.deviceList = { deviceLimit: 3, devices: [{ platform: 'iOS', lastRenewedAt, isCurrent: true }] };
  access.deviceLimitReached = false;
  access.change('active');
  assert.equal(byText('1/3').tagName, 'SPAN');
  assert.match(root.querySelector('ul')!.children[0]!.textContent, /iOS \(this device\)/);
  let releases = 0;
  access.release = async () => {
    releases++;
    access.deviceList = { deviceLimit: 3, devices: [] };
    access.change('not_started');
    return { ok: true };
  };
  byText('Release this device').click();
  assert.equal(Modal.current?.title, 'Release this device?');
  assert.equal(releases, 0);
  Modal.current?.contentEl.descendants().find((element) => element.textContent === 'Cancel')?.click();
  assert.equal(releases, 0);
  byText('Release this device').click();
  Modal.current?.contentEl.descendants().find((element) => element.textContent === 'Release this device')?.click();
  await Promise.resolve();
  assert.equal(releases, 1);
  assert.equal(byText('This device was released.').hidden, false);
  dispose();
});

for (const [error, state, notify] of [
  ['activation_in_progress', 'active', false],
  ['activation_in_progress', 'not_started', true],
  ['invalid_code', 'active', true]
] as const) {
  test(`reopened settings: late ${error} with ${state} access (#360)`, async context => {
    const { access, tab, navigate, row, byText, dispose } = fixture();
    context.after(dispose);
    access.change('not_started');
    navigate('Activation and updates');
    let answer!: (result: AccessResult) => void;
    access.activate = () => new Promise(resolve => { answer = resolve; });
    row('redemption').querySelector('input')!.value = vector.code;
    byText('Activate this device').click();
    tab.hide();
    access.change(state);
    tab.display();
    navigate('Activation and updates');
    assert.equal(byText('Activate this device').disabled, state === 'active');
    const before = mock.notices.length;
    answer({ ok: false, error });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(mock.notices.slice(before), notify ? [accessErrorMessage(error)] : []);
  });
}

for (const leaseArrivesFirst of [false, true]) {
  const order = leaseArrivesFirst ? 'before' : 'after';
  test(`settings clears activation contention when another vault activates ${order} the result (#360)`, async (context) => {
    const { access, root, navigate, row, byText, dispose } = fixture('zh-CN');
    context.after(dispose);
    access.change('not_started');
    navigate('激活与更新');
    let answer!: (result: AccessResult) => void;
    access.activate = () => new Promise(resolve => { answer = resolve; });
    row('redemption').querySelector('input')!.value = vector.code;
    byText('激活本机').click();
    const message = root.descendants().find(element => element.classes.has('tangrow-access-message'))!;
    assert.equal(message.hidden, false);
    assert.equal(message.dataset.error, 'false');

    if (leaseArrivesFirst) access.change('active');
    answer({ ok: false, error: 'activation_in_progress' });
    await new Promise(resolve => setImmediate(resolve));
    if (!leaseArrivesFirst) {
      assert.equal(message.textContent, '正在激活本机，请等本次激活完成后再试。');
      assert.equal(message.hidden, false);
      assert.equal(message.dataset.error, 'true');
      access.change('active');
    }

    assert.ok(row('entitlement').descendants().some(element => element.textContent === '已激活'));
    assert.equal(byText('激活本机').disabled, true);
    assert.equal(message.textContent, '');
    assert.equal(message.hidden, true);
    assert.equal(message.dataset.error, 'false');
  });
}

test('settings keeps unrelated activation errors visible when another vault activates', async (context) => {
  const { access, root, navigate, row, byText, dispose } = fixture();
  context.after(dispose);
  access.change('not_started');
  navigate('Activation and updates');
  access.activate = async () => ({ ok: false, error: 'invalid_code' });
  row('redemption').querySelector('input')!.value = vector.code;
  byText('Activate this device').click();
  await new Promise(resolve => setImmediate(resolve));
  const message = root.descendants().find(element => element.classes.has('tangrow-access-message'))!;
  const error = message.textContent;
  assert.equal(message.dataset.error, 'true');
  access.change('active');
  assert.equal(message.textContent, error);
  assert.equal(message.hidden, false);
});

test('a failed renewal explains the error and keeps the existing lease controls available', async () => {
  for (const language of ['en', 'zh-CN'] as const) {
    const { access, plugin, navigate, row, byText, dispose } = fixture(language);
    access.change('needs_network');
    navigate(plugin.t('Activation and updates'));
    assert.equal(row('redemption').querySelector('input')!.disabled, true);
    assert.equal(byText(plugin.t('Activate this device')).disabled, true);
    access.renew = async () => ({ ok: false, error: 'upstream_unavailable' });
    byText(plugin.t('Renew online')).click();
    await new Promise(resolve => setImmediate(resolve));
    const instruction = 'The activation service is temporarily unavailable. Try again later.';
    if (language === 'zh-CN') assert.notEqual(plugin.t(instruction), instruction);
    assert.equal(byText(plugin.t(instruction)).hidden, false);
    assert.equal(byText(plugin.t('Release this device')).hidden, false);

    const locked = new Element();
    const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
    gate.mount();
    assert.equal(locked.querySelector('input'), undefined);
    const renew = locked.descendants().find((item) => item.attributes['aria-label'] === plugin.t('Renew now'));
    assert.ok(renew);
    renew.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mock.notices.at(-1), plugin.t(instruction));
    gate.dispose();
    dispose();
  }
});

test('a saved flomo token can be removed from settings while Tangrow is not activated', async () => {
  const { plugin, access, navigate, row, root, dispose } = fixture();
  await plugin.setFlomoToken('flomo-test-token');
  navigate(SECTIONS.flomo.name);
  const removal = row('flomoTokenRemove');
  assert.equal(removal.hidden, false);
  access.change('expired');
  const fieldset = root.querySelector('fieldset')!;
  assert.ok(fieldset.disabled, 'the other flomo settings are locked');
  assert.ok(!fieldset.descendants().includes(removal), 'removal sits outside the locked fields');
  const button = removal.querySelector('button')!;
  await button.onclick?.();
  assert.equal(plugin.hasFlomoToken(), false);
  assert.equal(row('flomoTokenRemove').hidden, true);
  dispose();
});

test('a token flomo refuses in a sync replaces an earlier "Connected" in the connection test (#124)', async (context) => {
  const { plugin, navigate, row, dispose } = fixture();
  Object.defineProperty(globalThis, 'document', { value: { activeElement: null }, configurable: true });
  context.after(() => { delete (globalThis as { document?: unknown }).document; });
  await plugin.setFlomoToken('flomo-test-token');
  Object.assign(plugin, { externalLinksReady: true });
  // flomo answers with this status; a held request waits for release().
  let status = 200;
  let hold: Promise<void> | null = null;
  const post = async (_url: string, _headers: Record<string, string>, body: string) => {
    const answer = status;
    if (hold) await hold;
    const message = JSON.parse(body) as { id?: number; method: string };
    if (answer !== 200) return { status: answer, headers: {}, text: '' };
    if (message.id === undefined) return { status: 202, headers: {}, text: '' };
    const result = message.method === 'tools/list' ? { tools: [{ name: 'memo_search' }, { name: 'memo_batch_get' }] }
      : message.method === 'tools/call' ? { structuredContent: { memos: [], truncated: false, omitted_ids: [] } } : { protocolVersion: '2025-03-26' };
    return { status: 200, headers: {}, text: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
  };
  Object.assign(plugin, { flomoPost: post });
  navigate(SECTIONS.flomo.name);
  const shown = () => {
    const element = row('flomoConnectionTest').descendants().find((el) => el.classes.has('tangrow-ai-test'))!;
    return { state: element.dataset.state ?? null, text: element.textContent };
  };
  const testButton = () => row('flomoConnectionTest').querySelector('button')!;
  const sync = (mode: 'incremental' | 'full', manual = true) => plugin.syncFlomo(mode, manual);
  assert.deepEqual(shown(), { state: null, text: '' }, 'nothing is claimed before anything was asked of flomo');
  await testButton().onclick?.();
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  // Requests that overlap: the answer to the one sent last stands, whichever arrives first (#127).
  const heldAt = (method: string) => {
    let arrived!: () => void;
    let resume!: () => void;
    const ready = new Promise<void>((resolve) => { arrived = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let once = true;
    Object.assign(plugin, {
      flomoPost: async (...args: Parameters<typeof post>) => {
        const response = await post(...args);
        if (once && (JSON.parse(args[2]) as { method: string }).method === method) { once = false; arrived(); await gate; }
        return response;
      }
    });
    return { ready, release: () => resume() };
  };
  // An earlier test that succeeds after a later sync was refused.
  status = 200;
  let held = heldAt('tools/list');
  const olderTest = testButton().onclick?.();
  await held.ready;
  status = 401;
  await sync('incremental').catch(() => {});
  assert.equal(shown().state, 'running', 'the test still running keeps "Testing…"');
  assert.ok(plugin.flomoConnection()?.error, 'the refusal is recorded');
  held.release();
  await olderTest;
  assert.equal(shown().state, 'error', 'the late success of the earlier test does not bring back "Connected"');
  // An earlier sync that succeeds after a later test was refused.
  status = 200;
  held = heldAt('tools/call');
  const olderSync = sync('incremental');
  await held.ready;
  status = 403;
  await testButton().onclick?.();
  assert.equal(shown().state, 'error');
  held.release();
  assert.ok(await olderSync);
  (plugin as unknown as { notify(): void }).notify();
  assert.equal(shown().state, 'error', 'the late success of the earlier sync does not bring back "Connected"');
  Object.assign(plugin, { flomoPost: post });
  status = 200;
  await testButton().onclick?.();
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  // The token is revoked in flomo: a manual sync, a full check and a background sync each show it here.
  for (const run of [() => sync('incremental'), () => sync('full'), () => sync('incremental', false)]) {
    status = 200;
    await testButton().onclick?.();
    assert.equal(shown().state, 'ok');
    status = 401;
    await run().catch(() => {});
    assert.equal(shown().state, 'error');
    assert.match(shown().text, /^✕ flomo did not accept the token/u);
  }
  status = 403;
  await sync('incremental').catch(() => {});
  assert.match(shown().text, /^✕ flomo did not accept the token/u);
  // A sync that works shows the connection works again.
  status = 200;
  assert.ok(await sync('incremental'));
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  // A failure that says nothing about the token leaves the result as it was.
  status = 400;
  await sync('incremental').catch(() => {});
  assert.equal(await sync('full', false), null);
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  // A token replaced while a test of the old one runs: the old answer is not shown for the new token.
  status = 401;
  let release!: () => void;
  hold = new Promise<void>((resolve) => { release = resolve; });
  const pending = testButton().onclick?.();
  assert.equal(shown().state, 'running');
  await plugin.setFlomoToken('another-test-token');
  release();
  hold = null;
  await pending;
  assert.deepEqual(shown(), { state: null, text: '' });
  status = 200;
  await testButton().onclick?.();
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  // An answer for a replaced token that comes after the new one was tested leaves the new result alone.
  status = 401;
  hold = new Promise<void>((resolve) => { release = resolve; });
  const old = plugin.testFlomoConnection().catch(() => {});
  hold = null;
  await plugin.setFlomoToken('third-test-token');
  status = 200;
  await testButton().onclick?.();
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  release();
  await old;
  (plugin as unknown as { notify(): void }).notify();
  assert.deepEqual(shown(), { state: 'ok', text: '✓ Connected to flomo' });
  dispose();
});

test('flomo sync buttons become available again when a sync started elsewhere ends', async (context) => {
  const { plugin, navigate, row, dispose } = fixture();
  // Section updates read the focused element, which a host window always has.
  Object.defineProperty(globalThis, 'document', { value: { activeElement: null }, configurable: true });
  context.after(() => { delete (globalThis as { document?: unknown }).document; });
  await plugin.setFlomoToken('flomo-test-token');
  const internal = plugin as unknown as { flomoRun: Promise<unknown> | null; notify(): void };
  internal.flomoRun = new Promise(() => {});
  navigate(SECTIONS.flomo.name);
  const controls = () => ['flomoSync', 'flomoFullCheck'].map((id) => row(id).querySelector('button')!);
  assert.ok(controls().every((control) => control.disabled));
  internal.flomoRun = null;
  internal.notify();
  assert.ok(controls().every((control) => !control.disabled));
  dispose();
});

test('the locked view has one main action, chosen by the access state', (context) => {
  const { access, plugin, dispose } = fixture('en');
  context.after(dispose);
  const locked = new Element();
  const gate = new harness.AccessGate(plugin, locked, () => {}, () => {});
  gate.mount();
  context.after(() => gate.dispose());
  const main = () => locked.descendants().filter((item) => item.classes.has('mod-cta')).map((item) => item.attributes['aria-label']);
  for (const [state, ended, expected] of [
    ['not_started', null, 'Start 24-hour trial'], ['expired', null, 'Buy with Alipay ↗'],
    ['needs_network', null, 'Renew now'], ['not_started', 'released', 'Activate this device']
  ] as const) {
    access.change('active');
    access.ended = ended;
    access.change(state);
    assert.deepEqual(main(), [expected], `${state} ${ended}`);
  }
});
