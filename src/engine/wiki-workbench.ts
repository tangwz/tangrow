import { Notice, TFolder, type App, type Modal } from 'obsidian';
import { translate } from '../i18n';
import { safeFolder } from '../model';
import type { Settings } from '../types';
import { wikiFolderPath } from '../wiki-path';
import { ContextError, ContextLoader, exclusionReason, folderExclusion, type ContextExclusions } from './context';
import type { KnowledgeIndex } from './knowledge-query';
import type { ObsidianEngineHost } from './obsidian-host';
import { isAgentConfig, type ConnectionConfig } from './providers/factory';
import type { Provider } from './providers/types';
import type { EngineRuntime, RunInput } from './runtime';
import { SendPreviewModal } from './send-preview';
import { WIKI_COMPILE_BUDGET } from './tasks/wiki-compile';
import type { ContextPlan } from './types';
import { WikiAssignmentModal } from './wiki-assignment-modal';
import { scanWikiQueue, wikiPathKey } from './wiki-queue';
import { runWikiBatch } from './wiki-run';

interface WikiWorkbenchDeps {
  app: App;
  engine: EngineRuntime;
  host: ObsidianEngineHost;
  index(): KnowledgeIndex;
  settings(): Settings;
  exclusions(): ContextExclusions;
  config(): ConnectionConfig;
  service(config: ConnectionConfig): string;
  provider(config: ConnectionConfig): Provider;
  /** The connection and tier the usage history records for each Wiki request. */
  usageContext?(config: ConnectionConfig): RunInput['usageContext'];
  openReview(id: string): Promise<void>;
  refresh(): void;
}

/** Resolves a writable destination without creating anything during setup or preview. */
export function checkWikiFolder(app: App, settings: Settings, exclusions: ContextExclusions): string {
  const folder = safeFolder(wikiFolderPath(safeFolder(settings.resourcesFolder), settings.wikiFolder));
  if (folderExclusion(wikiPathKey(folder), {
    supportFolder: exclusions.supportFolder ? wikiPathKey(exclusions.supportFolder) : undefined,
    archiveFolder: exclusions.archiveFolder ? wikiPathKey(exclusions.archiveFolder) : undefined,
    reportExcludedFolders: exclusions.reportExcludedFolders?.map(wikiPathKey),
    aiExcludedFolders: exclusions.aiExcludedFolders?.map(wikiPathKey)
  })) throw new Error('The Wiki folder is excluded from AI.');
  let path = '';
  for (const part of folder.split('/')) {
    path = path ? `${path}/${part}` : part;
    const entry = app.vault.getAbstractFileByPath(path);
    if (entry && !(entry instanceof TFolder)) throw new Error('A file blocks the Wiki folder path.');
  }
  return folder;
}

function sameConnection(original: ConnectionConfig, current: ConnectionConfig): boolean {
  if (original.model !== current.model) return false;
  if (isAgentConfig(original)) return isAgentConfig(current) && original.agent === current.agent;
  return !isAgentConfig(current) && original.preset === current.preset && original.baseUrl === current.baseUrl
    && original.apiKey === current.apiKey && original.effort === current.effort;
}

/** Coordinates the vault queue and one explicitly started compile across all Tangrow views. */
export class WikiWorkbench {
  private revision = 0;
  private count?: { key: string; value: Promise<number> };
  private controller?: AbortController;
  private dialog?: Modal;
  private disposed = false;

  constructor(private readonly deps: WikiWorkbenchDeps) {}

  invalidate(): void { this.revision++; }

  get running(): boolean { return !!this.controller; }

  status(): { running: boolean; tokens: number } {
    const { input, output } = this.deps.engine.wikiState().usage;
    return { running: this.running, tokens: input + output };
  }

  private contextKey(settings: Settings, exclusions: ContextExclusions): string {
    return JSON.stringify([settings.resourcesFolder, settings.wikiFolder, settings.journalFolder, settings.journalFormat, exclusions]);
  }

  private paths(): string[] { return this.deps.app.vault.getMarkdownFiles().map((file) => file.path); }

  pendingCount(): Promise<number> {
    const settings = this.deps.settings();
    if (!settings.aiEnabled || this.disposed) return Promise.resolve(0);
    const exclusions = this.deps.exclusions();
    const state = this.deps.engine.wikiState();
    const key = JSON.stringify([this.revision, this.contextKey(settings, exclusions), state.materials]);
    if (this.count?.key === key) return this.count.value;
    const value = scanWikiQueue(this.paths(), { ...settings }, {
      loader: new ContextLoader(this.deps.host), index: this.deps.index(), exclusions
    }, state).then((queue) => queue.count).catch((error: unknown) => {
      if (this.count?.key === key) this.count = undefined;
      throw error;
    });
    this.count = { key, value };
    return value;
  }

  stop(): void {
    this.controller?.abort();
    this.dialog?.close();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.count = undefined;
  }

  private async ask<T>(modal: Modal & { ask(): Promise<T> }, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    this.dialog = modal;
    try { return await modal.ask(); }
    finally { if (this.dialog === modal) this.dialog = undefined; }
  }

  async run(): Promise<void> {
    if (this.disposed || this.controller) return;
    const { app, engine, host } = this.deps;
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    this.deps.refresh();
    const notice = (key: string, values?: Record<string, number | string>) => {
      if (!this.disposed) new Notice(translate(this.deps.settings().language, key, values));
    };
    try {
      // A concurrent apply can remove a pending entry before its files land. Wait for that local operation.
      await engine.whenIdle();
      signal.throwIfAborted();
      const proposal = engine.proposals().find((entry) => entry.proposal.taskId === 'wiki-compile' && !engine.expired(entry));
      if (proposal) {
        await this.deps.openReview(proposal.proposal.id);
        return;
      }
      const settings = { ...this.deps.settings() };
      if (!settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
      const exclusions = this.deps.exclusions();
      const folder = checkWikiFolder(app, settings, exclusions);
      const contextKey = this.contextKey(settings, exclusions);
      const context = { loader: new ContextLoader(host), index: this.deps.index(), exclusions, budget: WIKI_COMPILE_BUDGET };
      const queue = await scanWikiQueue(this.paths(), settings, context, engine.wikiState());
      signal.throwIfAborted();
      if (!queue.count) { notice('No materials are waiting for the Wiki.'); return; }
      const config = this.deps.config();
      const service = this.deps.service(config);
      const checkSettings = () => {
        signal.throwIfAborted();
        const current = this.deps.settings();
        const currentExclusions = this.deps.exclusions();
        if (!current.aiEnabled || this.contextKey(current, currentExclusions) !== contextKey
          || !sameConnection(config, this.deps.config())) {
          throw new Error('AI or Wiki settings changed. Start the Wiki compilation again.');
        }
        if (checkWikiFolder(app, current, currentExclusions) !== folder) {
          throw new Error('AI or Wiki settings changed. Start the Wiki compilation again.');
        }
      };
      const result = await runWikiBatch({
        engine, context, provider: this.deps.provider(config), usageContext: this.deps.usageContext?.(config), queue, locale: settings.language, signal,
        id: () => crypto.randomUUID(), now: () => new Date().toISOString(), exists: (path) => host.exists(path),
        preview: (preview) => this.ask(new SendPreviewModal(app, preview, service, settings.language), signal),
        confirm: (assignments) => this.ask(new WikiAssignmentModal(app, assignments, settings.language), signal),
        check: async (plan: ContextPlan) => {
          checkSettings();
          const current = new ContextLoader(host);
          const notes = new Map([...plan.sources, ...plan.targets].map((note) => [note.path, note]));
          for (const { path, revision } of notes.values()) {
            const loaded = await current.load(path);
            if (loaded.revision !== revision || exclusionReason(path, loaded.fields, exclusions)) {
              throw new Error(translate(settings.language, 'The note “{path}” changed during the Wiki compilation. Start again.', { path }));
            }
          }
          checkSettings();
        }
      });
      signal.throwIfAborted();
      if (result.skipped.length) notice('Could not prepare these Wiki materials or topics: {paths}', { paths: result.skipped.join(', ') });
      if (result.proposal) await this.deps.openReview(result.proposal.proposal.id);
      else if (result.status === 'no-changes' && !result.skipped.length) notice('The model suggested no changes.');
    } catch (error) {
      if (signal.aborted) {
        notice('Wiki compilation paused.');
      } else if (error instanceof ContextError && error.code === 'over-budget') {
        notice('The note data is too large for this run: about {needed} tokens, limit {available}.',
          { needed: error.detail.needed ?? 0, available: error.detail.available ?? 0 });
      } else {
        throw error;
      }
    } finally {
      this.controller = undefined;
      this.dialog = undefined;
      if (!this.disposed) this.deps.refresh();
    }
  }
}
