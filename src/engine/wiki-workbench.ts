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
import { scanWikiQueue, WikiCountNotes, wikiPathKey } from './wiki-queue';
import { followWikiSteps, runWikiBatch, type WikiRunStep } from './wiki-run';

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
  /** Another foreground request (a conversation turn) is generating; checked right before each Wiki request. */
  busy?(): boolean;
  /**
   * The user is typing (an editor or field has focus, or a note changed a moment ago). A dialog that comes up mid-run,
   * when the model's topics arrive, then waits behind a notice instead of taking the keyboard.
   */
  editing?(): boolean;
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

/** How a compile started from the AI panel follows along (docs/AI-ENGINE.md 16.7); the same steps as other tasks. */
export interface WikiRunOptions {
  /** Stops the compile like "Pause Wiki compilation". */
  signal?: AbortSignal;
  onStep?: (step: WikiRunStep) => void;
  /** False leaves the review to the caller, which shows the proposal itself. */
  openReview?: boolean;
  /** Only these materials, chosen from a conversation answer (docs/AI-WORKSPACE.md 4.5); the rest of the queue waits. */
  scope?: readonly string[];
  /** The answer, as a hint of what the compile requests should focus on. */
  focus?: string;
  /** Throws when the hint may no longer go out (a note it drew on is now excluded, unsaved text included); awaited before each send. */
  focusCheck?: () => void | Promise<void>;
}

/**
 * `proposal`: a proposal is waiting (new or earlier); `nothing`: no material is waiting; `empty`: the model
 * suggested no changes; `cancelled`: nothing was sent, or the compile was paused.
 */
export interface WikiRunOutcome {
  state: 'proposal' | 'nothing' | 'empty' | 'cancelled';
  proposalId: string | null;
  /** Chosen materials left for the next run (a scope larger than one batch). */
  deferred?: number;
}

/** Coordinates the vault queue and one explicitly started compile across all Tangrow views. */
export class WikiWorkbench {
  private revision = 0;
  private count?: { key: string; value: Promise<number>; known?: number };
  private countNotes?: WikiCountNotes;
  private controller?: AbortController;
  private dialog?: Modal;
  private disposed = false;

  constructor(private readonly deps: WikiWorkbenchDeps) {}

  /** A changed note is read again at the next count; without a path (a folder moved), every note is. */
  invalidate(path?: string): void {
    this.revision++;
    this.countNotes?.forget(path);
  }

  /** Links or properties were indexed again; note text is unchanged. */
  indexChanged(): void { this.revision++; }

  get running(): boolean { return !!this.controller; }

  status(): { running: boolean; tokens: number } {
    const { input, output } = this.deps.engine.wikiState().usage;
    return { running: this.running, tokens: input + output };
  }

  private contextKey(settings: Settings, exclusions: ContextExclusions): string {
    return JSON.stringify([settings.resourcesFolder, settings.wikiFolder, settings.journalFolder, settings.journalFormat, exclusions]);
  }

  private paths(): string[] { return this.deps.app.vault.getMarkdownFiles().map((file) => file.path); }

  private countKey(settings: Settings, exclusions: ContextExclusions, state: ReturnType<EngineRuntime['wikiState']>): string {
    return JSON.stringify([this.revision, this.contextKey(settings, exclusions), state.materials]);
  }

  knownPendingCount(): number | undefined {
    if (this.disposed || !this.count || this.count.known === undefined) return;
    const settings = this.deps.settings();
    if (!settings.aiEnabled) return;
    const key = this.countKey(settings, this.deps.exclusions(), this.deps.engine.wikiState());
    return this.count.key === key ? this.count.known : undefined;
  }

  pendingCount(): Promise<number> {
    const settings = this.deps.settings();
    if (!settings.aiEnabled || this.disposed) return Promise.resolve(0);
    const exclusions = this.deps.exclusions();
    const state = this.deps.engine.wikiState();
    const key = this.countKey(settings, exclusions, state);
    if (this.count?.key === key) return this.count.value;
    const notes = this.countNotes ??= new WikiCountNotes(this.deps.host);
    // One count at a time: a request made while one runs waits for it, and is skipped (keeping the last count) if
    // yet another request replaced it in the meantime, so a burst of saves scans the collection once more at most.
    const previous = this.count?.value.catch(() => 0) ?? Promise.resolve(0);
    const value = previous.then((before) => this.count?.key !== key ? before : scanWikiQueue(this.paths(), { ...settings }, {
      loader: notes, index: this.deps.index(), exclusions
    }, state).then((queue) => {
      if (this.count?.key === key) this.count.known = queue.count;
      return queue.count;
    })).catch((error: unknown) => {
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
    this.countNotes = undefined;
  }

  /**
   * Holds a dialog that would open mid-run while the user is typing: a notice says it is ready, and a click on it
   * opens the dialog. Stopping the compile hides the notice and ends the run as before; nothing is sent meanwhile.
   */
  private async whenFree(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.deps.editing?.()) return;
    const notice = new Notice(translate(this.deps.settings().language, 'Wiki topics are ready to confirm. Click here to review them.'), 0);
    try {
      await new Promise<void>((resolve, reject) => {
        const stop = (): void => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
        // Obsidian hides a notice on a click anywhere in its container, padding included, so listen there: a click
        // that only reached the message element would leave the run waiting behind a notice that is gone (#322).
        const target: EventTarget = notice.containerEl ?? notice.noticeEl;
        target.addEventListener('click', () => { signal.removeEventListener('abort', stop); resolve(); }, { once: true });
      });
    } finally { notice.hide(); }
  }

  private async ask<T>(modal: Modal & { ask(): Promise<T> }, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    this.dialog = modal;
    try { return await modal.ask(); }
    finally { if (this.dialog === modal) this.dialog = undefined; }
  }

  async run(options: WikiRunOptions = {}): Promise<WikiRunOutcome> {
    const cancelled: WikiRunOutcome = { state: 'cancelled', proposalId: null };
    const open = options.openReview ?? true;
    if (this.disposed) return cancelled;
    // The command and today page ignore a second start; the panel says why nothing happened.
    if (this.controller) { if (open) return cancelled; throw new Error('The Wiki compilation is already running.'); }
    const { app, engine, host } = this.deps;
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const outside = options.signal;
    // Stopping from the panel also closes a dialog that is waiting for the user.
    const follow = (): void => { controller.abort(); if (this.controller === controller) this.dialog?.close(); };
    if (outside?.aborted) controller.abort();
    else outside?.addEventListener('abort', follow, { once: true });
    this.deps.refresh();
    // Called from the panel, results show in its feed rather than as notices.
    const notice = (key: string, values?: Record<string, number | string>) => {
      if (!this.disposed && open) new Notice(translate(this.deps.settings().language, key, values));
    };
    try {
      // A concurrent apply can remove a pending entry before its files land. Wait for that local operation.
      await engine.whenIdle();
      signal.throwIfAborted();
      const proposal = engine.proposals().find((entry) => entry.proposal.taskId === 'wiki-compile' && !engine.expired(entry));
      // A chosen scope is its own proposal; it never reopens or mixes with another waiting Wiki proposal.
      if (proposal && options.scope) throw new Error('A Wiki proposal is still waiting for confirmation. Apply or dismiss it first.');
      if (proposal) {
        if (open) await this.deps.openReview(proposal.proposal.id);
        return { state: 'proposal', proposalId: proposal.proposal.id };
      }
      const settings = { ...this.deps.settings() };
      if (!settings.aiEnabled) throw new Error('Turn on AI features in Tangrow settings first.');
      const exclusions = this.deps.exclusions();
      const folder = checkWikiFolder(app, settings, exclusions);
      const contextKey = this.contextKey(settings, exclusions);
      const context = { loader: new ContextLoader(host), index: this.deps.index(), exclusions, budget: WIKI_COMPILE_BUDGET };
      const queue = await scanWikiQueue(this.paths(), settings, context, engine.wikiState());
      signal.throwIfAborted();
      if (options.scope && !options.scope.some((path) => queue.materials.has(path))) throw new Error('None of the chosen notes can be compiled into the Wiki now.');
      if (!options.scope && !queue.count) { notice('No materials are waiting for the Wiki.'); return { state: 'nothing', proposalId: null }; }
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
      const steps = followWikiSteps(service, options.onStep);
      const result = await runWikiBatch({
        engine, context, provider: this.deps.provider(config), usageContext: this.deps.usageContext?.(config), queue, locale: settings.language, signal,
        ...(options.scope ? { scope: options.scope } : {}), ...(options.focus?.trim() ? { focus: options.focus } : {}),
        id: () => crypto.randomUUID(), now: () => new Date().toISOString(), exists: (path) => host.exists(path),
        preview: (preview) => steps.preview(preview, () => this.ask(new SendPreviewModal(app, preview, service, settings.language), signal)),
        // The topics arrive while the user may be typing elsewhere: never take the keyboard for them.
        confirm: (assignments) => steps.confirm(async () => { await this.whenFree(signal); return this.ask(new WikiAssignmentModal(app, assignments, settings.language), signal); }),
        check: async (plan: ContextPlan) => {
          checkSettings();
          await options.focusCheck?.();
          const current = new ContextLoader(host);
          const notes = new Map([...plan.sources, ...plan.targets].map((note) => [note.path, note]));
          for (const { path, revision } of notes.values()) {
            const loaded = await current.load(path);
            if (loaded.revision !== revision || exclusionReason(path, loaded.fields, exclusions)) {
              throw new Error(translate(settings.language, 'The note “{path}” changed during the Wiki compilation. Start again.', { path }));
            }
          }
          await options.focusCheck?.();
          checkSettings();
          if (this.deps.busy?.()) throw new Error('Another AI request is still running. Try again when it finishes.');
        }
      });
      signal.throwIfAborted();
      if (result.skipped.length) notice('Could not prepare these Wiki materials or topics: {paths}', { paths: result.skipped.join(', ') });
      if (result.proposal) {
        if (open) await this.deps.openReview(result.proposal.proposal.id);
        return { state: 'proposal', proposalId: result.proposal.proposal.id, ...(result.deferred ? { deferred: result.deferred } : {}) };
      }
      if (result.status === 'no-changes' && !result.skipped.length) notice('The model suggested no changes.');
      return result.status === 'cancelled' ? cancelled : { state: 'empty', proposalId: null, ...(result.deferred ? { deferred: result.deferred } : {}) };
    } catch (error) {
      if (signal.aborted) {
        notice('Wiki compilation paused.');
        return cancelled;
      }
      if (error instanceof ContextError && error.code === 'over-budget') {
        // The panel shows this as the run's error; the command and today page show it as a notice.
        if (!open) throw new Error(translate(this.deps.settings().language, 'The note data is too large for this run: about {needed} tokens, limit {available}.',
          { needed: error.detail.needed ?? 0, available: error.detail.available ?? 0 }));
        notice('The note data is too large for this run: about {needed} tokens, limit {available}.',
          { needed: error.detail.needed ?? 0, available: error.detail.available ?? 0 });
        return cancelled;
      }
      throw error;
    } finally {
      outside?.removeEventListener('abort', follow);
      this.controller = undefined;
      this.dialog = undefined;
      if (!this.disposed) this.deps.refresh();
    }
  }
}
