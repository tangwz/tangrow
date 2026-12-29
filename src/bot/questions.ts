import { looksLikeInstructions } from '../engine/injection';
import { translate } from '../i18n';
import { AccessChanged, accessibleProject, allowedSource, LookupAccess, type LookupScope } from './access';
import type { BotHost, Connection } from './host';
import { runLoop, type LoopOutcome, type LoopRequest } from './loop';
import { connections, distinctFolders, folderOptions, ordinaryNotes } from './setup';
import { load, lookupFolders, type Authorization } from './store';
import { restoreDraft, Threads, type PersistedAccess, type Thread, type Turn } from './threads';
import { SearchCache } from './tools';

export interface Question {
  thread: string;
  goal: string;
  selected: string[];
  anchor?: string;
}

export interface Plan extends Question {
  kind: 'folders' | 'selected' | 'direct';
  folders: ReturnType<typeof folderOptions>;
  connection: string;
  suspicious: string[];
  history?: { memory: boolean; log: boolean; supportFolder: string };
}

export type Decision = { folders: string[]; remember: boolean; background?: boolean } | 'history';

export class Questions {
  private threads: Threads;
  private readonly cache = new SearchCache();
  private readonly listeners = new Map<(cleared?: boolean) => void, string>();
  private readonly composing = new Set<() => boolean>();
  private clearing = false;
  private mainGeneration = 0;
  private active?: { key: string; controller: AbortController };
  private prepared?: { plan: Plan; generation: number; snapshot: string; authorization: Authorization; content: string[] };

  constructor(private host: BotHost, private grants: () => Authorization | null,
    private update: (connection: Connection, folders: string[], change?: string, background?: boolean) => Authorization,
    private persisted: PersistedAccess) {
    this.threads = new Threads(host, persisted, () => this.notify());
  }

  private connection(access = this.grants()) {
    if (access?.questions !== true || access !== this.grants() || !this.host.request) return;
    return connections(this.host).find(c => c.id === access.connection && c.model === access.model && c.recipient === access.recipient);
  }

  private current(access: Authorization) {
    return !!this.connection(access) && JSON.stringify(load(this.host)) === JSON.stringify(access);
  }

  ready() { return !!this.connection(); }
  label() { return this.connection()?.label; }
  get busy() { return this.active?.key; }
  get failed() { return this.threads.failed; }
  failedFor(key: string) { return this.threads.failedFor(key); }
  get mainDamaged() { return this.threads.mainDamaged; }
  get unsavedDamage() { return this.threads.unsavedDamage; }
  async load(key: string) {
    if (!this.grants()) throw new AccessChanged();
    const thread = await this.threads.load(key);
    if (!this.grants() || !this.threads.owns(key, thread)) throw new AccessChanged();
    return thread;
  }
  hasEarlier(thread: Thread) { return this.threads.hasEarlier(thread); }
  async earlier(thread: Thread, matches?: (turn: Turn) => boolean) {
    if (!this.grants() || !this.threads.owns('main', thread)) throw new AccessChanged();
    return this.threads.earlier(thread, matches);
  }

  draft(key: string, text: string, selected?: string[]) {
    if (!this.grants()) return;
    if (key === 'main') this.mainGeneration++;
    this.threads.draft(key, text, selected);
  }
  searchQuestions(ids: string[]) { return this.grants() ? this.threads.searchQuestions(ids) : undefined; }
  prepareDelete(id: string, protect: () => Promise<void>) {
    if (!this.grants()) return;
    this.cancelChat(id);
    return this.threads.prepareDelete(id, protect);
  }
  parentSaved(id: string) {
    if (this.grants()) return this.threads.parentSaved(id);
  }
  retryChats() {
    const access = this.grants();
    if (!access) return;
    return this.threads.retryChats().then(records => {
      if (this.grants() !== access) return [];
      const language = this.host.ui?.language() ?? 'zh-CN';
      return records.map(({ id, at }) => ({
        id, at, title: translate(language, 'Recovered Bot lookup · {time}', { time: new Date(at).toLocaleString(language) })
      }));
    });
  }
  private cancelChat(id: string) {
    const key = 'chat/' + id;
    if (this.prepared?.plan.thread === key) this.prepared = undefined;
    if (this.active?.key === key) this.stop();
  }
  async forget(id: string, coordinated = false) {
    if (!this.grants()) {
      if (coordinated) throw new AccessChanged();
      return;
    }
    this.cancelChat(id);
    await this.threads.forget(id);
  }
  reviewClear() {
    const review = this.threads.reviewClear(() => this.busy !== 'main' && !!this.grants()
      && ![...this.composing].some(active => active()));
    return async (remove: boolean) => {
      if (!this.grants() || this.clearing) return false;
      if (!remove) return review(false).catch(() => false);
      this.clearing = true;
      try {
        const deleted = await review(true);
        if (deleted) {
          this.mainGeneration++;
          for (const [notify, key] of this.listeners) if (key === 'main') notify(true);
          if (this.prepared?.plan.thread === 'main') this.prepared = undefined;
        }
        return deleted;
      } finally { this.clearing = false; }
    };
  }
  flush() { return this.threads.flush(); }
  private changes = new Map<string, number>();
  invalidate(path?: string) {
    if (!this.grants()) return;
    this.cache.invalidate(path);
    if (path) this.changes.set(path, this.revision(path) + 1);
  }
  revision(path: string) { return this.changes.get(path) ?? 0; }
  subscribe(fn: (cleared?: boolean) => void, key: string, composing?: () => boolean) {
    if (key === 'main' && composing) this.composing.add(composing);
    this.listeners.set(fn, key);
    return () => {
      this.listeners.delete(fn);
      if (composing) this.composing.delete(composing);
      // The next visit takes a fresh page, including changes made in another
      // window. Mounted composers, in-flight answers and dirty drafts stay put.
      if (key === 'main') this.releaseMainIfIdle();
    };
  }
  private releaseMainIfIdle() {
    if (this.busy !== 'main' && ![...this.listeners.values()].includes('main')) this.threads.releaseMain();
  }
  private notify() { for (const fn of this.listeners.keys()) fn(); }
  stop() { this.active?.controller.abort(); }
  reset(scope: 'plan' | 'reload' | 'all' = 'plan') {
    this.prepared = undefined;
    this.stop();
    this.cache.invalidate();
    if (scope === 'plan') return;
    if (scope === 'all') this.changes.clear();
    this.active = undefined;
    if (scope === 'all') {
      this.threads.close();
      this.threads = new Threads(this.host, this.persisted, () => this.notify());
    } else {
      this.threads.refresh(new Set(this.listeners.values()));
      this.notify();
    }
  }

  candidates(query: string) {
    const grants = this.grants();
    if (!grants || !this.ready()) return [];
    const index = this.host.index();
    const search = query.trim().toLowerCase();
    if (!index.ready) return [];
    return index.notes.filter(n => n.path.toLowerCase().includes(search) &&
      allowedSource(n.path, n.fields, index.exclusions, { ...grants, channel: 'main', selected: [n.path] }))
      .sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path)).slice(0, 12).map(n => n.path);
  }

  private scope(plan: Plan, grants: Authorization, folders = lookupFolders(grants)): LookupScope {
    return { channel: plan.thread === 'main' ? 'main' : 'chat', folders,
      memory: grants.memory, log: grants.log, anchor: plan.anchor, selected: plan.selected.length ? plan.selected : undefined };
  }

  private async selection(plan: Plan, grants: Authorization) {
    const access = new LookupAccess(this.host, () => this.grants() === grants && this.connection(grants)
      ? this.scope(plan, grants) : null, new AbortController().signal);
    const sources = await Promise.all(plan.selected.map(path => access.require(path)));
    access.verifyNow();
    return sources.map(note => note.body);
  }

  async prepare(question: Question): Promise<Plan> {
    this.prepared = undefined;
    const generation = this.mainGeneration;
    const grants = this.grants();
    const connection = this.connection(grants);
    if (this.active || !grants || !connection || !question.goal.trim() || !this.current(grants)) throw new AccessChanged();
    const index = this.host.index();
    if (!index.ready) throw new AccessChanged();
    const selected = [...new Set(question.selected)];
    const project = !selected.length && question.anchor && index.projects.find(p => p.path === question.anchor
      || p.notePath === question.anchor || p.notes.some(n => n.path === question.anchor));
    const anchor = project && accessibleProject(index, project.path)?.path || undefined;
    const kind = selected.length ? 'selected' : lookupFolders(grants).length || anchor ? 'direct' : 'folders';
    const plan: Plan = { thread: question.thread, goal: question.goal.trim(), anchor, selected, kind, connection: connection.label,
      folders: kind === 'folders' ? folderOptions(ordinaryNotes(index)) : [], suspicious: [] };
    if (kind === 'folders' && question.thread === 'main' && (grants.memory || grants.log)
      && index.exclusions.supportFolder) {
      plan.history = { memory: grants.memory, log: grants.log, supportFolder: index.exclusions.supportFolder };
    }
    const content = selected.length ? await this.selection(plan, grants) : [];
    if (plan.thread === 'main' && (this.clearing || generation !== this.mainGeneration)) throw new AccessChanged();
    plan.suspicious = selected.filter((path, i) => looksLikeInstructions(path + '\n' + content[i]));
    this.prepared = { plan, generation, snapshot: JSON.stringify(plan), authorization: grants, content };
    return plan;
  }

  get folderChange() {
    const grants = this.grants();
    if (!grants?.scopeBefore || !grants.scopeChange || !this.connection(grants)) return;
    return { change: grants.scopeChange, previous: lookupFolders(grants.scopeBefore).slice(),
      background: grants.scopeBefore.folders.slice(), organizing: grants.scopeBefore.pileFolders?.slice() };
  }

  canUndo(turn: Pick<Turn, 'change'>) {
    return !!turn.change && this.grants()?.scopeChange === turn.change;
  }

  undo(turn: Pick<Turn, 'change'>) {
    const grants = this.grants();
    const connection = this.connection(grants);
    if (!grants || !connection || !this.current(grants) || !this.canUndo(turn)) return false;
    this.update(connection, []);
    this.reset();
    this.notify();
    return true;
  }

  // Keep the assignment's verified, read-only request. Reserve the main thread
  // while it runs so no other answer can be appended ahead of an unfinished turn.
  async research(goal: string, draft: string | undefined,
    run: (main: Pick<LoopRequest, 'signal' | 'verifyThread'>) => Promise<{ answer?: LoopOutcome }>) {
    const grants = this.grants();
    const connection = this.connection(grants);
    if (!grants || !connection || this.active || this.clearing || [...this.composing].some(active => active())) throw new AccessChanged();
    const active = this.active = { key: 'main', controller: new AbortController() };
    const { signal } = active.controller;
    try {
      this.notify();
      const thread = await this.load('main');
      const verifyThread = async () => await this.threads.sameMain(thread) && this.active === active && !signal.aborted && this.current(grants);
      if (!await verifyThread()) throw new AccessChanged();
      const { answer } = await run({ signal, verifyThread });
      if (!answer || !await verifyThread()) throw new AccessChanged();
      thread.turns.push({ question: goal, at: Date.now(), connection: connection.label, selected: [], outcome: answer });
      if (answer.blocks.length && draft === thread.draft && !thread.selected.length) {
        thread.draft = '';
        thread.edited = false;
      }
      this.mainGeneration++;
      this.threads.save('main');
      await this.threads.flush();
    } finally {
      if (this.active === active) {
        this.active = undefined;
        this.releaseMainIfIdle();
        this.notify();
      }
    }
  }

  async send(plan: Plan, decision?: Decision, onDecision?: (clause: string) => void, onLongRules?: () => void) {
    const prepared = this.prepared;
    this.prepared = undefined;
    const chat = plan.thread.startsWith('chat/') ? plan.thread.slice(5) : undefined;
    const present = () => chat === undefined || !this.host.chats || this.host.chats.has(chat);
    if (!prepared || prepared.plan !== plan || prepared.snapshot !== JSON.stringify(plan) || this.active || !present()) throw new AccessChanged();
    const thread = await this.load(plan.thread);
    let grants = prepared.authorization;
    const connection = this.connection(grants);
    if (!connection || !this.current(grants)) throw new AccessChanged();
    if (plan.selected.length) {
      const content = await this.selection(plan, grants);
      if (JSON.stringify(content) !== JSON.stringify(prepared.content)) throw new AccessChanged();
    }
    if (plan.thread === 'main' && (this.clearing || prepared.generation !== this.mainGeneration
      || [...this.composing].some(active => active()))) throw new AccessChanged();
    if (this.active || !present() || !this.threads.owns(plan.thread, thread) || !this.current(grants)
      || prepared.snapshot !== JSON.stringify(plan)) throw new AccessChanged();
    const turn: Turn = { question: plan.goal, at: Date.now(), selected: [...plan.selected], connection: plan.connection };
    if (decision === 'history') {
      if (!plan.history || plan.kind !== 'folders' || plan.thread !== 'main' || lookupFolders(grants).length) throw new AccessChanged();
    } else if (plan.kind === 'folders') {
      if (!decision?.folders.length) throw new AccessChanged();
      const index = this.host.index();
      const choices = folderOptions(ordinaryNotes(index));
      if (!index.ready || JSON.stringify(choices) !== JSON.stringify(plan.folders)
        || decision.folders.some(folder => !choices.some(item => item.path === folder))) throw new AccessChanged();
      turn.folders = distinctFolders(decision.folders);
      if (decision.remember) {
        turn.change = crypto.randomUUID();
        grants = this.update(connection, turn.folders, turn.change, decision.background === true);
      }
    } else if (decision) throw new AccessChanged();
    const scope = this.scope(plan, grants, turn.folders ?? lookupFolders(grants));
    if (decision === 'history') scope.historyFolder = plan.history!.supportFolder;
    const active = this.active = { key: plan.thread, controller: new AbortController() };
    const signal = active.controller.signal;
    thread.turns.push(turn);
    thread.draft = '';
    thread.selected = [];
    thread.edited = false;
    this.threads.save(plan.thread);
    this.notify();
    await this.threads.flush();
    if (plan.thread === 'main' && this.threads.mainConflict) active.controller.abort();
    const outcome = await runLoop({
      onLongRules,
      onDecision: grants.autoMemory && plan.thread === 'main' && !plan.selected.length && decision !== 'history' ? onDecision : undefined,
      vault: this.host, confirmed: prepared.content, cache: this.cache, today: this.host.today(), goal: plan.goal, signal, locale: this.host.ui?.language() ?? 'zh-CN',
      scope: () => this.active === active && this.grants() === grants && this.connection(grants) ? scope : null,
      verifyThread: plan.thread === 'main' ? () => this.threads.sameMain(thread) : undefined,
      authorized: () => present() && this.current(grants) && this.host.index().ready,
      request: (req, dispatch) => {
        if (!this.current(grants)) throw new AccessChanged();
        return this.host.request!(connection, req, dispatch);
      },
      onProgress: (progress, history) => {
        if (this.active !== active) return;
        turn.progress = progress;
        turn.history = history;
        const parent = chat !== undefined && progress.step === 1 ? this.host.chats?.dispatched(chat, turn.question) : undefined;
        this.threads.save(plan.thread, parent?.needsRetry);
        this.notify();
      }
    });
    turn.outcome = outcome;
    delete turn.history;
    delete turn.progress;
    if (this.active === active) {
      this.active = undefined;
      if (!outcome.blocks.length) restoreDraft(thread, turn);
      else if (chat !== undefined) this.host.chats?.answered(chat);
      this.threads.save(plan.thread);
      this.notify();
    }
    return turn;
  }
}
