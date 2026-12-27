import type { MarkdownView, TFile, App } from 'obsidian';
import { dayKey } from '../model';
import { exclusionReason, type ContextExclusions } from './context';
import type { ObsidianEngineHost } from './obsidian-host';
import type { EngineRuntime } from './runtime';
import { taskChange } from './validate';
import { TASK_EDIT_ID } from './task-changes';
import type { Proposal, TaskRequest } from './types';
import type { TaskSummary } from '../types';

interface Options {
  app: App;
  MarkdownView: typeof MarkdownView;
  TFile: typeof TFile;
  host: ObsidianEngineHost;
  engine: EngineRuntime;
  enabled(): boolean;
  indexReady(): boolean;
  onTaskExpired?(): void;
  rules(): ContextExclusions;
  laterTag(): string;
  tasks(): readonly TaskSummary[];
  original(path: string, line: number): string | undefined;
  refresh(): void;
  review(id: string): Promise<void>;
}

function trackEditors({ app, host, MarkdownView, engine, enabled, onTaskExpired }: Options) {
  let retry: number | undefined;
  let running = false;
  let trailing = false;
  let stopped = false;
  const resume = () => {
    if (stopped || !engine.waitingForTasks || retry !== undefined) return;
    if (running) { trailing = true; return; }
    retry = window.setTimeout(async () => {
      retry = undefined;
      if (stopped || !enabled() || !engine.waitingForTasks) return;
      running = true;
      try { await engine.recover(true, onTaskExpired); }
      catch (error) { console.error('Tangrow could not resume task changes', error); }
      finally {
        running = false;
        if (trailing) { trailing = false; resume(); }
      }
    }, 80);
  };
  const documents = new Map<Document, () => void>();
  const listen = (doc: Document) => {
    if (!doc?.addEventListener || documents.has(doc)) return;
    const update = (event: Event) => {
      const path = event.composedPath();
      app.workspace.iterateAllLeaves(leaf => {
        const view = leaf.view;
        if (!(view instanceof MarkdownView) || !path.includes(view.containerEl)) return;
        if (event.type === 'compositionstart') host.composing.add(view.containerEl);
        else { host.composing.delete(view.containerEl); resume(); }
      });
    };
    doc.addEventListener('compositionstart', update, true);
    doc.addEventListener('compositionend', update, true);
    documents.set(doc, () => {
      doc.removeEventListener('compositionstart', update, true);
      doc.removeEventListener('compositionend', update, true);
      documents.delete(doc);
    });
  };
  if (typeof window !== 'undefined') listen(window.document);
  app.workspace.iterateAllLeaves(leaf => listen(leaf.view.containerEl?.ownerDocument));
  const open = app.workspace.on('window-open', (_, win) => listen(win.document));
  const close = app.workspace.on('window-close', (_, win) => documents.get(win.document)?.());
  const changed = app.metadataCache.on('changed', file => {
    if (engine.waitingForTask(file.path)) resume();
  });
  const resolved = app.metadataCache.on('resolved', resume);
  const removed = app.vault.on('delete', resume);
  const layout = app.workspace.on('layout-change', resume);
  return () => {
    stopped = true;
    if (retry !== undefined) window.clearTimeout(retry);
    app.metadataCache.offref(changed);
    app.metadataCache.offref(resolved);
    app.vault.offref?.(removed);
    app.workspace.offref?.(layout);
    for (const dispose of documents.values()) dispose();
    app.workspace.offref?.(open);
    app.workspace.offref?.(close);
  };
}

export function taskOperations(options: Options) {
  const { app, host, engine, enabled, TFile } = options;
  function metadata(path: string) {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.extension !== 'md' || file.path !== path) return;
    const cached = app.metadataCache.getFileCache(file);
    if (cached && !exclusionReason(path, cached.frontmatter, options.rules())) return cached;
  }
  function target(path: string, line: number) {
    if (!enabled() || !metadata(path)) return;
    const before = options.original(path, line);
    return before ? { target: path, line, before } : undefined;
  }
  host.taskEnabled = enabled;
  host.taskIndexPending = change => {
    const file = app.vault.getAbstractFileByPath(change.target);
    if (!(file instanceof TFile) || file.path !== change.target || !enabled()) return false;
    const cached = app.metadataCache.getFileCache(file);
    return !cached || !options.indexReady() && !cached.listItems?.some(item => item.position.start.line === change.line && item.task !== undefined);
  };
  host.taskAllowed = (change, content, undo) => {
    if (!enabled()) return false;
    if (!undo && change.action.kind === 'later' && change.action.tag !== options.laterTag()) return false;
    const cached = metadata(change.target);
    if (!cached?.listItems?.some(item => item.position.start.line === change.line && item.task !== undefined)) return false;
    if (content === null) return true;
    const { fields, body } = host.split(content);
    if (!fields && /^---[ \t]*\r?\n/u.test(content)) return false;
    const header = content.slice(0, content.length - body.length);
    return change.line >= header.split('\n').length - 1 && !exclusionReason(change.target, fields, options.rules());
  };
  return {
    track: () => {
      const stop = trackEditors(options);
      queueMicrotask(options.refresh);
      return () => { stop(); queueMicrotask(options.refresh); };
    },
    today: () => dayKey(),
    laterTag: options.laterTag,
    target,
    async planTargets(rows: Pick<TaskRequest, 'target' | 'line' | 'before'>[], day: string) {
      const files = new Map<string, string | null>();
      for (const { target: path, line } of rows) {
        if (files.has(path) || !target(path, line)) continue;
        const state = await host.readForWrite(path);
        files.set(path, state.fromEditor ? null : state.content);
      }
      return rows.map(row => {
        const body = files.get(row.target);
        if (!body || !enabled()) return;
        const before = body.split(/\r?\n/u)[row.line];
        if (!before) return;
        const current = { target: row.target, line: row.line, before };
        const change = taskChange({ ...current, action: { kind: 'plan', date: day } }, 'preview');
        if (change && host.taskAllowed?.(change, body, false)) return current;
      });
    },
    targets: () => enabled() ? options.tasks().flatMap(task => {
      if (task.done || task.labelPending) return [];
      return target(task.path, task.line) ?? [];
    }) : [],
    preview: (request: TaskRequest) => taskChange(request, 'preview'),
    submit: async (requests: TaskRequest[]) => (await engine.submit(requests)).proposal,
    apply: async (proposal: Proposal, ids: string[]) => {
      await engine.apply(proposal.id, new Set(ids), proposal);
    },
    dismiss: (id: string) => engine.dismiss(id),
    review: options.review,
    undo: async (id: string) => { await engine.undo(id); },
    retry: async (id: string) => { await engine.retry(id); },
    revision: () => engine.revision,
    pending: () => engine.proposals().flatMap(entry => {
      const proposal = entry.proposal;
      if (proposal.source !== 'bot' || engine.expired(entry)) return [];
      const ids = [...engine.checkedItems(proposal.id) ?? proposal.changes.map(change => change.id)];
      return [{ proposal, ids, editing: engine.taskEditing(proposal.id) }];
    }),
    receipts: () => engine.changeSets().flatMap(entry => {
      if (entry.record.taskId !== TASK_EDIT_ID || !engine.ownDevice(entry)) return [];
      return [{ record: entry.record, undoable: engine.undoable(entry), retryable: engine.retryable(entry) }];
    })
  };
}
