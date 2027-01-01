import { otherBrief } from './brief-plan';
import { retryDue } from './brief-access';
import { tagged, type Row } from '../engine/assignment';
import { scheduledDraft } from './relay';
import { suspiciousTask } from './task-safety';
import { VaultLinks } from './links';
import { taskKey } from './setup';
import type { BotHost } from './host';
import type { Briefs } from './briefs';
import type { Piles } from './piles';
import type { Delegate } from './delegate';
import { grantDigest, type Draft } from './drafts';
import { dayKey } from '../model';
import { schedule } from './scheduler';
import { budget } from './budget';
import { PreparationDeferred } from './loop';
import { stageDraft } from './storage/drafts';
import { plan } from './work-plan';
import { preparationChoices, readGrant, running, sameGrant } from './gate';

type Source = NonNullable<Draft['preparation']>['source'];
interface Candidate { row: Row; source: Source; missing: boolean; resume?: Draft }
const minute = 60000;
// A task that failed before any request left waits this long, and so does
// every task once several have failed in a row.
const again = 10 * minute;
const rowKey = (path: string, raw: string) => JSON.stringify([path, raw]);

export interface Automatic {
  preparation: NonNullable<Draft['preparation']>;
  signal: AbortSignal;
  valid(): boolean;
  step(item: Draft, version: string, committed: (next: string) => void): Promise<void>;
  now: number;
  resume?: Draft;
}

export class Proactive {
  private controller?: AbortController;
  private interrupt?: () => void;
  private unwatch?: () => void;
  private running = false;
  private started = false;
  // Only in memory: reopening Obsidian tries every task again.
  private failed = new Map<string, number>();
  private streak = { count: 0, at: 0 };
  private changes = new Map<string, number>();
  constructor(private host: BotHost, private briefs: Briefs, private delegate: Delegate, private piles: Piles) {}

  get choices() { return preparationChoices(this.host); }
  start() { this.started = true; this.invalidate(); }
  stop() { this.started = false; this.invalidate(); this.changes.clear(); }
  modified(path: string) {
    if (this.controller) {
      const now = this.host.automatic!.now().getTime();
      for (const [file, time] of this.changes) if (now - time >= minute) this.changes.delete(file);
      this.changes.set(path, now);
    }
  }
  invalidate() {
    this.unwatch?.();
    this.controller?.abort();
    this.interrupt?.();
    this.controller = undefined;
    this.failed.clear();
    this.streak = { count: 0, at: 0 };
    const clock = this.host.automatic;
    const choice = this.started && clock && this.choices;
    if (!clock || !choice || (!choice.proactive && !choice.autoTag)) return;
    // Keep the local wake listener while paused. A different window may
    // resume and close without sending this controller an active-change.
    this.controller = new AbortController();
    this.unwatch = clock.watch(() => void this.tick());
    void this.tick();
  }

  private pick(previous: Draft[], now: Date, auth: NonNullable<ReturnType<typeof readGrant>>): Candidate | undefined {
    const day = this.host.today();
    const choice = this.choices!;
    const index = this.host.index();
    const modified = new Map(index.notes.map(n => [n.path, n.modified]));
    const rows = new Map<string, Row>();
    const links = new VaultLinks(index.notes);
    const allowed = (path: string) => auth.folders.some(f => path.startsWith(f + '/'));
    // A collection can add a result link without removing the tag. Neither
    // that approved edit nor an approved date change is a new assignment.
    const seen = new Set<string>();
    const byRow = new Map(index.tasks.map(task => [taskKey(task), task]));
    // A clock set back must not extend a wait.
    const recent = (at: number) => now.getTime() >= at && now.getTime() - at < again;
    const paused = this.streak.count >= 3 && recent(this.streak.at);
    const tried = ({ row }: Candidate) => this.failed.get(rowKey(row.path, row.original)) ?? 0;
    // Tasks not tried yet go first, then the one that failed longest ago.
    const first = (list: Candidate[]) => list.reduce<Candidate | undefined>((a, b) => !a || tried(b) < tried(a) ? b : a, undefined);
    const resumed: Candidate[] = [], tags: Candidate[] = [];
    const queued = new Map(previous.filter(d => d.outcome?.checkpoint && !d.dismissed && d.state === 'decision'
      && d.preparation && d.preparation.day < day && d.preparation.grant === grantDigest(auth)
      && d.patch.tag === this.delegate.tag).map(d => [rowKey(d.patch.path, d.patch.after), d]));
    for (const draft of previous) {
      const { path, after } = draft.patch;
      for (const original of new Set([after, draft.filedLine])) {
        if (!original) continue;
        seen.add(rowKey(path, original));
        const current = byRow.get(taskKey(draft.patch));
        if (!current || current.done || current.labelPending) continue;
        const raw = index.original(current);
        if (raw && raw !== after && raw !== draft.filedLine && raw === scheduledDraft(this.host, draft, original).original) {
          seen.add(rowKey(path, raw));
        }
      }
    }
    for (const row of this.delegate.candidates('')) {
      const key = rowKey(row.path, row.original);
      if (seen.has(key) && !queued.has(key)) continue;
      if (row.original.length > 2000 || suspiciousTask(row.original)) continue;
      const saved = Math.max(this.changes.get(row.path) ?? 0, modified.get(row.path) ?? Infinity);
      if (!(now.getTime() - saved >= minute)) continue;
      try {
        const missing = !allowed(row.path) || links.references(row.path, row.original).some(link => !link.target || !allowed(link.target));
        if (!missing && paused || recent(this.failed.get(rowKey(row.path, row.original)) ?? -Infinity)) continue;
        const resume = queued.get(key), source = resume?.preparation?.source;
        if (!missing && resume && source && (source === 'tag' ? choice.autoTag : choice.proactive)) {
          resumed.push({ row, source, missing, resume });
        }
        if (seen.has(key)) continue;
        if (tagged(row.original, this.delegate.tag) === row.original) {
          if (choice.autoTag) tags.push({ row, source: 'tag', missing });
        } else if (!missing) rows.set(taskKey(row), row);
      } catch { /* Unsupported task syntax. */ }
    }
    if (resumed.length) return resumed.reduce((a, b) => a.resume!.at <= b.resume!.at ? a : b);
    const tag = first(tags);
    if (tag && !tried(tag) || !choice.proactive || !rows.size) return tag;
    const taken = previous.filter(d => d.preparation?.day === day && d.preparation.source !== 'tag');
    if (taken.length >= 3) return tag;
    const today: Candidate[] = [];
    const tomorrow: Candidate[] = [];
    for (const task of this.briefs.page(true)?.visible ?? []) {
      const row = rows.get(task.key);
      if (!row || !task.prepare || row.original !== task.raw) continue;
      const next = !task.current && !!task.planned && task.planned > day;
      const source = next ? 'tomorrow' : 'today';
      (next ? tomorrow : today).push({ row, source, missing: false });
    }
    const reserved = taken.some(d => d.preparation?.source === 'tomorrow');
    const next = taken.length < 2 && today.length ? first(today)
      : now.getHours() < 15 ? undefined : (!reserved && first(tomorrow)) || first(today);
    return first([tag, next].filter(item => !!item));
  }

  async tick() {
    const { automatic: clock, pile } = this.host;
    const signal = this.controller?.signal;
    if (!clock || !signal || !pile || !this.briefs.active || !this.briefs.approved) { this.interrupt?.(); return; }
    if (this.running || !clock.desktop() || clock.quiet() || !this.host.index().ready
      || this.delegate.busy || ((this.briefs.busy && !this.briefs.held || pile.busy?.() && !this.piles.running)
        && !this.briefs.beforePile?.())) return;
    const epoch = schedule(this.host).epoch;
    this.running = true;
    let finish!: () => void, interrupted = false, offered: number | undefined;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    this.piles.beforeOrganizing = () => pending;
    const cancelled = new Promise<void>(resolve => { this.interrupt = () => { interrupted = true; resolve(); }; });
    try {
      const run = () => pile.preparing(async () => {
        if (interrupted || signal.aborted || !this.briefs.approved) return;
        const auth = readGrant(this.host);
        const initial = schedule(this.host);
        const day = this.host.today();
        const vault = this.host.vaultId();
        const tag = this.delegate.tag;
        if (!auth || !running(() => initial, { epoch }).active) return;
        const current = () => {
          const settings = schedule(this.host);
          return !signal.aborted && !interrupted && running(() => settings, { epoch }).active && clock.desktop()
            && this.host.vaultId() === vault && this.host.today() === day && dayKey(clock.now().getTime()) === day
            && sameGrant(this.host, auth);
        };
        if (!clock.desktop() || clock.quiet() || !this.host.index().ready || this.delegate.busy) return;
        let waiting = await otherBrief(this.host, signal) ?? this.briefs.beforePile?.();
        if (waiting) return { wait: waiting, due: offered };
        if (!current() || clock.quiet() || !this.host.index().ready || this.delegate.busy) return;
        const snapshot = this.delegate.snapshot(true, () => !waiting);
        // A snapshot can itself wake a brief. Let it acquire the producer lock.
        waiting = this.briefs.beforePile?.();
        if (waiting) { void snapshot.catch(() => {}); return { wait: waiting, due: offered }; }
        const previous = await snapshot;
        if (await this.piles.blocked()) return;
        await this.briefs.restore();
        waiting = this.briefs.beforePile?.();
        if (waiting) return { wait: waiting, due: offered };
        const now = clock.now();
        const next = this.pick(previous, now, auth);
        if (!next) return;
        const { row, source, missing, resume } = next;
        const revision = this.host.note(row.path)?.revision;
        const valid = () => {
          if (!current() || this.delegate.tag !== tag || !this.briefs.approved) return false;
          const index = this.host.index();
          const task = index.tasks.find(t => taskKey(t) === taskKey(row));
          const live = this.host.note(row.path);
          return !!live && live.revision === revision && index.ready && !!task && !task.done && !task.labelPending && index.original(task) === row.original
            && clock.now().getTime() - (this.changes.get(row.path) ?? 0) >= minute;
        };
        if (!valid() || clock.quiet() || this.delegate.busy || pile.busy?.()) return;
        const usage = missing ? undefined : await budget(this.host, day);
        if (!valid()) return;
        const settings = schedule(this.host), time = clock.now().getTime();
        const retry = retryDue(clock, usage?.pending);
        const job = { id: taskKey(row), kind: 'proactive' as const };
        const select = (brief: boolean) => plan({
          now: time, settings, desktop: clock.desktop(), quiet: clock.quiet(), running: new Set(),
          usage: usage ?? { used: 0, knowledge: 0 },
          records: new Map([
            [job.id, { kind: job.kind, day, state: 'todo' }],
            ['brief', { kind: 'brief', day, state: usage?.brief && !retry ? 'done' : 'todo', due: retry }]
          ]),
          candidates: brief ? [job, { id: 'brief', kind: 'brief', day }] : [job]
        }).model;
        const model = select(!!usage && !!auth.automaticBrief && (!retry || retry <= time));
        const due = model === 'brief' ? retry ?? new Date(day + 'T' + settings.time).getTime() : undefined;
        const wait = this.briefs.beforePile?.(due === offered ? undefined : due);
        if (wait) return { wait, due };
        if ((model === 'brief' ? select(false) : model) !== job.id || this.delegate.busy || pile.busy?.()) return;
        // Set once a request may have left, or when the quota or a pause held it.
        let steps = 0, stopped = false;
        const active = () => current() && !clock.quiet();
        const step: Automatic['step'] = async (item, version, committed) => {
          waiting = await otherBrief(this.host, signal);
          if (missing || steps >= 6 || waiting || !active()) { stopped = true; throw new PreparationDeferred(); }
          steps++;
          const next = item?.sent === false ? crypto.randomUUID() : undefined;
          // At handoff, preserve the paid steps but consume the automatic
          // retry: a crash from this point leaves an uncertain request.
          if (next && resume?.outcome) item.outcome = { ...resume.outcome, state: 'stopped', checkpoint: undefined };
          const charge = await budget(this.host, day, {
            job: 'other', active, limit: () => schedule(this.host).limit,
            stageDraft: next ? shared => stageDraft(shared, item, version, next, !!resume) : undefined
          });
          if (charge.granted) { stopped = true; this.streak.count = 0; }
          if (charge.granted && next) { item.sent = true; committed(next); }
          if (!charge.granted || !active()) {
            stopped = true;
            const quota = !charge.granted && active() && charge.used >= schedule(this.host).limit;
            if (quota && item?.preparation) item.preparation.grant = grantDigest(auth);
            throw new PreparationDeferred(quota);
          }
        };
        const interrupt = this.interrupt;
        this.interrupt = undefined;
        this.briefs.afterPreparation = async ({ signal, day }) => {
          const stop = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          await Promise.race([pending, stop]);
          if (signal.aborted || !this.briefs.approved) return false;
          return (await budget(this.host, day)).used < schedule(this.host).limit && clock.desktop() && !clock.quiet()
            && dayKey(clock.now().getTime()) === day;
        };
        const auto: Automatic = { now: now.getTime(), valid, signal, preparation: { day, source, missing }, step, resume };
        try { await this.delegate.prepare(row, auto); }
        catch (error) {
          // Pausing, a change of access or note, and the user's own request
          // (which aborts `auto.signal`) interrupt a task. It has not failed.
          if (!stopped && !auto.signal.aborted && valid() && active()) {
            const at = clock.now().getTime();
            this.failed.set(rowKey(row.path, row.original), at);
            this.streak = { count: this.streak.count + 1, at };
          }
          if (!waiting) throw error;
        }
        if (waiting) {
          this.briefs.afterPreparation = undefined;
          this.interrupt = interrupt;
          return { wait: waiting, due: offered };
        }
      });
      // Release the producer lock before starting or waiting for a brief.
      while (!interrupted && !signal.aborted && this.briefs.active && this.briefs.approved && schedule(this.host).epoch === epoch) {
        const next = await Promise.race([run(), cancelled]);
        if (!next || interrupted || signal.aborted || !this.briefs.approved || !this.briefs.active) break;
        offered = next.due;
        await Promise.race([next.wait(), cancelled]);
      }
    } catch {
      // A charged attempt stays available for manual review.
    } finally {
      this.interrupt = this.piles.beforeOrganizing = this.briefs.afterPreparation = undefined;
      this.running = false;
      finish();
    }
  }
}
