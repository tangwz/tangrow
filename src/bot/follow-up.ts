import { dayKey } from '../model';
import { after, date } from './day';
import { dateInputValue, taskList, type TaskItem, type TaskListId } from '../task-lists';
import { TASK_LINE } from '../task-tools';
import type { TaskEdit } from '../task-edit';
import { FollowActions, reviewTask } from './follow-action';
import type { Briefs } from './briefs';
import type { BotHost } from './host';
import { ordinaryNotes, taskKey } from './setup';
import { emptyProjects, type EmptyProject } from './project-completion';
import { safeTaskLinks } from './brief';
import { VaultLinks } from './links';
import { schedule } from './scheduler';
import { plan } from './work-plan';
import { automaticChoice, readGrant, running, sameFollowUp } from './gate';
import { changeFollowUps, type Ledger } from './storage/follow-up';

const interval = 3 * 60 * 60 * 1000;
type Timing = Pick<Ledger, 'day' | 'count' | 'next'>;
const dailyCount = (state: Timing, day: string) => state.day < day ? 0 : state.count;

interface Row {
  path: string;
  line: number;
  raw: string;
  title: string;
  list: TaskListId;
  linked: number;
  plan?: string;
  due?: string;
}
type Reason = 'overdue' | 'moved' | 'today' | 'idle' | 'reminder';
interface Update { day: string; kind: Reason | 'plan' | 'due' | 'snooze' | 'undo' | 'ignore'; value?: string }
export interface Follow extends Row {
  id: string;
  first: string;
  changed: string;
  since: string;
  moves: number;
  asked?: string;
  questionId?: string;
  reminder?: string;
  reminderQuestion?: string;
  previous?: string;
  previousQuestion?: string;
  ignored?: boolean;
  history: Update[];
}

function scan(host: BotHost, now: Date) {
  const index = host.index();
  if (!index.ready || !host.taskItems) return;
  const notes = ordinaryNotes(index);
  const links = new VaultLinks(index.notes);
  const rows: Row[] = [];
  const unreadable = new Set<string>();
  for (const task of host.taskItems()) {
    if (!notes.has(task.path)) continue;
    const raw = index.original({ ...task, text: task.label, done: false });
    if (task.pending || !raw) { unreadable.add(task.path); continue; }
    const match = TASK_LINE.exec(raw);
    if (!match || ![' ', '/'].includes(match[2]!) || match[4] !== task.label) continue;
    const list = taskList(task, now, index.laterTag);
    if (list === 'later' || !safeTaskLinks(links, notes, task.path, task.label)) continue;
    let linked = 0;
    for (const ref of links.references(task.path, task.label)) {
      if (ref.target) linked = Math.max(linked, notes.get(ref.target) ?? 0);
    }
    rows.push({ linked, path: task.path, line: task.line, raw, title: task.display.title || task.label, list,
      plan: date(task.display.scheduled), due: date(task.display.due) });
  }
  const grants = readGrant(host);
  const projects = grants ? emptyProjects(index, grants) : [];
  return { rows, unreadable, later: index.laterTag, projects };
}

function log(row: Follow, update: Update) {
  row.history = [...row.history.slice(-29), update];
}

const identity = (row: Row) => JSON.stringify([row.path, row.title]);
function unique(rows: Row[]) {
  const found = new Map<string, number>();
  for (const [i, row] of rows.entries()) {
    const id = identity(row);
    found.set(id, found.has(id) ? -1 : i);
  }
  return found;
}

// Prefer a unique task in the same note even after a line shift. Never guess
// between duplicate titles or transfer a reminder to a different note.
function reconcile(previous: Follow[], rows: Row[], day: string) {
  const old = unique(previous);
  const current = unique(rows);
  const byLine = new Map(previous.map(row => [taskKey(row), row]));
  const changed = new Map<string, number>();
  for (const row of rows) if (byLine.get(taskKey(row))?.title !== row.title) {
    changed.set(row.path, (changed.get(row.path) ?? 0) + 1);
  }
  for (const row of previous) if (!current.has(identity(row))) changed.set(row.path, (changed.get(row.path) ?? 0) + 1);
  return rows.map(row => {
    const id = identity(row);
    const prior = previous[old.get(id) ?? -1];
    const same = byLine.get(taskKey(row));
    let last = prior && current.get(id) !== -1 ? prior : undefined;
    // Preserve an isolated wording edit, but never infer identity from
    // position alone after bulk moves, deletions or unrelated replacements.
    if (!last && same && same.raw === row.raw) last = same;
    if (!last && same && changed.get(row.path) === 2 && !old.has(id) && !current.has(identity(same))
      && old.get(identity(same)) !== -1 && current.get(id) !== -1
      && (row.title.includes(same.title) || same.title.includes(row.title))) last = same;
    if (!last) return { ...row, id: crypto.randomUUID(), first: day, changed: day, since: day, moves: 0, history: [] } as Follow;
    const result = { ...last, ...row, changed: row.raw === last.raw && row.linked === last.linked ? last.changed : day,
      since: last.list === row.list ? last.since : day };
    if (last.plan !== row.plan) {
      if (last.plan) result.moves++;
      log(result, { day, kind: 'plan', value: row.plan });
    }
    if (last.due !== row.due) log(result, { day, kind: 'due', value: row.due });
    return result;
  });
}

export function signal(row: Follow, day: string): Reason | undefined {
  if (row.ignored) return;
  if (row.due && row.due < day) return 'overdue';
  if (row.moves >= 3) return 'moved';
  if (row.list === 'today' && after(row.since, 2) <= day) return 'today';
  if (row.list === 'upcoming' && after(row.changed > row.since ? row.changed : row.since, 14) <= day) return 'idle';
  if (row.asked === day && row.history.at(-1)?.kind === 'reminder') return 'reminder';
  if (row.reminder && row.reminder <= day) return 'reminder';
}

export function localCheck(host: BotHost, clock: NonNullable<BotHost['automatic']>, stopped: () => boolean) {
  const day = host.today();
  const initial = { ...schedule(host) };
  const grants = readGrant(host);
  const valid = () => {
    const { epoch } = schedule(host);
    if (!sameFollowUp(host, grants)) return false;
    const now = clock.now();
    if (stopped() || !clock.desktop() || day !== dayKey(now.getTime()) || host.today() !== day) return false;
    return !!readGrant(host) && schedule(host).active && initial.active && epoch === initial.epoch;
  };
  const canAsk = () => valid() && running(() => schedule(host), initial).ask && !clock.quiet();
  const due = (state: Timing, now = clock.now().getTime()) => {
    const kind = 'follow-up', id = `${day}:${dailyCount(state, day) + 1}`;
    // Today's check inherits yesterday's remaining wait. Quiet time only gates questions, and polls use no quota.
    return plan({ now, settings: initial, desktop: true, quiet: false, usage: { used: 0, knowledge: 0 }, running: new Set(),
      candidates: [{ id, kind }], records: new Map([[id, { kind, day, state: 'todo', due: state.next }]]) }).poll.includes(id);
  };
  return { day, valid, canAsk, due };
}

function ask(state: Ledger, day: string, now: number, projects: EmptyProject[]) {
  const tomorrow = after(day, 1);
  state.next = now + interval;
  if (state.day === tomorrow) return;
  state.count = dailyCount(state, day);
  state.day = day;
  if (state.count >= 5) return;
  const rested = (asked?: string) => !asked || asked > tomorrow || after(asked, 3) <= day;
  const eligible = state.rows.filter(row => signal(row, day) && (row.reminder ? row.reminder <= day : rested(row.asked)));
  eligible.sort((a, b) => (a.asked ?? '').localeCompare(b.asked ?? ''));
  const row = eligible.find(r => r.reminder) ?? eligible.find(r => r.due && r.due < day) ?? eligible[0];
  if (!row) {
    const asked = new Map(state.askedProjects);
    const project = projects.filter(p => rested(asked.get(p.path)))
      .sort((a, b) => (asked.get(a.path) ?? '').localeCompare(asked.get(b.path) ?? ''))[0];
    if (!project) return;
    asked.set(project.path, day);
    // Keep dates for fair rotation and for absent projects still cooling down.
    const present = new Set(projects.map(p => p.path));
    state.askedProjects = [...asked].filter(([path, last]) => present.has(path) || after(last, 3) > day);
    state.project = project.path;
    state.latest = undefined;
    state.count++;
    return;
  }
  state.project = undefined;
  log(row, { day, kind: signal(row, day)! });
  row.asked = day;
  row.reminder = row.previous = undefined;
  state.latest = row.id;
  state.count++;
}

export class FollowUps extends EventTarget {
  private check?: () => ReturnType<typeof localCheck>;
  private release?: () => void;
  private records = new Map<string, Follow>();
  private last?: Pick<Ledger, 'latest' | 'project' | 'questionId'>;
  private empty: EmptyProject[] = [];
  private timing?: Timing;
  private pending = false;
  private dirty = true;
  private deferred = false;
  private version = 0;
  private session?: string;
  private moves: [string, string][] = [];

  constructor(private host: BotHost, private briefs: Briefs, readonly splits: import('./split').Splits,
    private capture?: () => import('./journal-log').JournalCapture, readonly trial?: import('./trial').Trial) {
    super();
    briefs.addEventListener('change', () => this.sync());
  }

  get choice() { return automaticChoice(this.host, 'followUps'); }

  private scope?: string;
  observeScope(settings: { aiExcludedFolders: string[]; reportExcludedFolders: string[]; archiveFolder: string; supportFolder: string; laterTag: string }) {
    if (!this.session) return;
    const value = JSON.stringify([settings.aiExcludedFolders, settings.reportExcludedFolders, settings.archiveFolder,
      settings.supportFolder, settings.laterTag]);
    if (this.scope && this.scope !== value) this.invalidate();
    this.scope = value;
  }

  labelsReady() {
    if (!this.session) return;
    this.invalidate();
    queueMicrotask(this.pulse);
  }

  private sync() {
    if (!this.session && (!this.briefs.started || !this.host.automatic)) return;
    const grants = readGrant(this.host);
    const clock = this.host.automatic;
    const token = this.briefs.started && clock && grants?.followUps === true
      && this.briefs.approved && this.briefs.active ? grants.briefConsent : undefined;
    if (!token && !this.session) return;
    if (!token || !clock || token !== this.session) {
      this.release?.();
      this.release = this.check = undefined;
      this.session = token;
      this.actions.last = undefined;
      this.invalidate();
      this.records.clear();
      if (!this.choice) this.moves = [];
      this.dispatchEvent(new Event('change'));
      if (!token || !clock) return;
      this.check = () => localCheck(this.host, clock, () => this.session !== token);
      this.release = clock.watch(this.pulse);
    }
    this.dispatchEvent(new Event('change'));
    this.pulse();
  }

  invalidate() {
    this.version++;
    if (this.dirty) return;
    this.dirty = true;
    this.dispatchEvent(new Event('change'));
  }
  renamed(from: string, to: string) {
    if (this.briefs.started && this.briefs.approved && this.choice) this.moves.push([from, to]);
    this.invalidate();
  }

  private pulse = () => { void this.poll().catch(() => { this.dirty = true; }); };

  async poll() {
    if (!this.host.automatic || !this.check || this.pending) return;
    const permit = this.check();
    if (!permit.valid()) return;
    if (!this.dirty && this.timing?.day === permit.day && (!permit.due(this.timing) || !permit.canAsk())) {
      if (this.deferred && permit.canAsk()) {
        this.deferred = false;
        this.dispatchEvent(new Event('change'));
      }
      return;
    }
    this.pending = true;
    try { await this.commit(); }
    finally { this.pending = false; }
  }

  private async commit(action?: { row: Follow; update: Update }) {
    const clock = this.host.automatic;
    const permit = this.check?.();
    const version = this.version;
    const live = () => permit?.valid() && this.briefs.approved && version === this.version;
    if (!clock || !permit || !live()) return false;
    const snapshot = scan(this.host, clock.now());
    if (!snapshot) return false;
    const { rows, unreadable } = snapshot;
    const { day } = permit;
    const journal = action?.update.kind === 'ignore' ? this.capture?.() : undefined;
    let saved: Ledger | undefined;
    await changeFollowUps(this.host, (stored, save) => {
      if (!live()) return;
      // Moves below edit the stored rows in place, so keep what is on disk to compare with.
      const before = JSON.stringify(stored);
      const state: Ledger = { day, count: 0, next: 0, rows: [], ...stored };
      for (const [from, to] of this.moves) {
        for (const row of state.rows) if (row.path === from || row.path.startsWith(from + '/')) row.path = to + row.path.slice(from.length);
      }
      // Indexing can move a task before its text is available. Preserve
      // unmatched rows from that file only, never offer them for actions.
      const previous = state.rows;
      state.rows = reconcile(previous, rows, day);
      for (const row of state.rows) if (row.moves >= 3 && this.splits.group({ ...row, original: row.raw })) row.moves = 0;
      const matched = new Set(state.rows.map(row => row.id));
      const pending = previous.filter(row => unreadable.has(row.path) && !matched.has(row.id));
      if (action) {
        const row = state.rows.find(r => r.id === action.row.id);
        if (!row || taskKey(row) !== taskKey(action.row) || row.raw !== action.row.raw
          || row.previous !== action.row.previous || row.reminder !== action.row.reminder || row.ignored || day !== action.update.day) return;
        const { kind, value } = action.update;
        if (kind === 'ignore') row.ignored = true;
        if (kind === 'snooze') { row.previous = row.reminder; row.reminder = value; }
        if (kind === 'undo') { row.reminder = row.previous; row.previous = undefined; }
        log(row, action.update);
      } else if (permit.canAsk() && (rows.length || !unreadable.size)) {
        // Another window may have taken this slot since the wake.
        const now = clock.now().getTime();
        if (permit.due(state, now)) ask(state, day, now, snapshot.projects);
      }
      if (!live()) return;
      // A ledger dated tomorrow stays as it is on disk. Only this window waits before it looks again.
      const next = stored && state.day !== day ? stored.next : state.next;
      const ledger = { ...state, next, rows: state.rows.concat(pending) };
      if (JSON.stringify(ledger) !== before) {
        const shared = save(ledger, action?.row);
        journal?.stage(shared, 'ignored');
      }
      saved = { ...state, questionId: ledger.questionId };
    });
    if (!saved || !live()) return false;
    this.deferred = !action && !permit.canAsk();
    this.laterTag = snapshot.later;
    this.moves = [];
    this.dirty = false;
    this.timing = { day, count: dailyCount(saved, day), next: saved.next };
    if (unreadable.size) {
      const retry = clock.now().getTime() + 60000;
      this.timing.next = !rows.length ? retry : Math.min(saved.next || retry, retry);
    }
    this.last = { latest: saved.latest, project: saved.project, questionId: saved.questionId };
    this.empty = snapshot.projects;
    this.records = new Map(saved.rows.map(row => [taskKey(row), row]));
    this.dispatchEvent(new Event('change'));
    this.host.refresh?.();
    await journal?.flush().catch(() => {});
    return true;
  }

  get today() { return this.host.today(); }
  get visible() { return !this.dirty && !!this.check?.().valid() && this.briefs.approved; }
  private get asking() { return this.visible && !this.deferred && this.briefs.settings.questions !== false; }
  get questionId() { return this.last?.questionId; }
  get question() {
    if (!this.asking) return;
    return [...this.records.values()].find(row => row.id === this.last?.latest && !row.ignored
      && !!signal(row, this.today) && (!row.reminder || row.reminder > this.today));
  }
  get projects() { return this.visible ? this.empty : []; }
  get projectQuestion() {
    if (!this.asking) return;
    return this.empty.find(project => project.path === this.last?.project);
  }
  get tasks() { return this.host.tasks; }
  async completeProject(project: EmptyProject, questionId?: string) {
    const tasks = this.tasks;
    if (!this.visible || !this.session || !project.target || !this.empty.some(p => p.path === project.path && p.target === project.target) || !tasks?.completeProject) return false;
    await tasks.completeProject(project.target, this.session, questionId ? id => this.trial?.link(questionId, id) : undefined);
    return true;
  }
  get highlights() {
    return this.visible ? [...this.records.values()].filter(row => signal(row, this.today)) : [];
  }
  find(item: Pick<TaskItem, 'path' | 'line' | 'label'>) {
    const row = this.visible && this.records.get(taskKey(item));
    return row && TASK_LINE.exec(row.raw)?.[4] === item.label ? row : undefined;
  }
  async respond(row: Follow, kind: 'snooze' | 'undo' | 'ignore', value?: string) {
    if (kind === 'snooze' && (!value || !dateInputValue(value) || value <= this.today)) return false;
    if (kind === 'undo' && !row.reminder) return false;
    return this.commit({ row, update: { day: this.today, kind, value } });
  }
  lookup(row: Follow) {
    const current = this.visible && this.records.get(taskKey(row));
    return current && current.id === row.id ? current : undefined;
  }
  private laterTag = '';
  get later() { return this.laterTag; }
  current(row: Follow) {
    const clock = this.host.automatic;
    return !!clock && this.lookup(row)?.raw === row.raw
      && !!scan(this.host, clock.now())?.rows.some(r => taskKey(r) === taskKey(row) && r.raw === row.raw && r.list === row.list);
  }
  review(row: Follow, edit: TaskEdit) { return reviewTask(this.tasks, row, edit, () => this.current(row), this.trial); }
  readonly actions = new FollowActions();
  tomorrow(row: Follow, day: string) {
    const permit = this.check?.(), version = this.version;
    return this.actions.capture(this.host, this.tasks, row, day, () => !!permit?.valid() && this.version === version
      && this.current(row) && signal(this.lookup(row)!, this.today) === 'today', () => this.dispatchEvent(new Event('change')), this.trial);
  }
}
