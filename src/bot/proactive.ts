import { tagged, type Row } from '../engine/assignment';
import { scheduledRow } from './relay';
import { suspiciousTask } from './task-safety';
import { VaultLinks } from './links';
import { taskKey } from './setup';
import type { BotHost } from './host';
import type { Briefs } from './briefs';
import type { Piles } from './piles';
import type { Delegate } from './delegate';
import type { Draft } from './drafts';
import { schedule, Scheduler } from './scheduler';
import { load } from './store';

type Source = NonNullable<Draft['preparation']>['source'];
interface Candidate { row: Row; source: Source; missing: boolean }
const minute = 60000;

export class Proactive {
  private driver?: Scheduler;
  private unwatch?: () => void;
  private running = false;
  private started = false;
  private changes = new Map<string, number>();
  constructor(private host: BotHost, private briefs: Briefs, private delegate: Delegate, private piles: Piles) {}

  get choices() {
    if (!this.host.automatic || !this.host.pile || !this.host.assignment) return;
    const auth = load(this.host);
    const saved = auth && auth !== 'removing' ? auth : undefined;
    return { proactive: saved?.proactive === true, autoTag: saved?.autoTag === true };
  }
  start() { this.started = true; this.invalidate(); }
  stop() { this.started = false; this.invalidate(); this.changes.clear(); }
  modified(path: string) {
    if (this.driver) {
      const now = this.host.automatic!.now().getTime();
      for (const [file, time] of this.changes) if (now - time >= minute) this.changes.delete(file);
      this.changes.set(path, now);
    }
  }
  invalidate() {
    this.unwatch?.();
    this.driver?.stop();
    this.driver = undefined;
    const clock = this.host.automatic;
    const choice = this.started && clock && this.choices;
    if (!clock || !choice || (!choice.proactive && !choice.autoTag)) return;
    // Keep the local wake listener while paused. A different window may
    // resume and close without sending this controller an active-change.
    this.driver = new Scheduler(this.host, clock);
    this.unwatch = clock.watch(() => void this.tick());
    void this.tick();
  }

  private pick(previous: Draft[], now: Date, folders: string[]): Candidate | undefined {
    const day = this.host.today();
    const choice = this.choices!;
    const index = this.host.index();
    const modified = new Map(index.notes.map(n => [n.path, n.modified]));
    const rows = new Map<string, Row>();
    const links = new VaultLinks(index.notes);
    const allowed = (path: string) => folders.some(f => path.startsWith(f + '/'));
    // A collection can add a result link without removing the tag. Neither
    // that approved edit nor an approved date change is a new assignment.
    const seen = new Set<string>();
    const byRow = new Map(index.tasks.map(task => [taskKey(task), task]));
    const key = (path: string, raw: string) => JSON.stringify([path, raw]);
    for (const draft of previous) {
      const { path, after, line } = draft.patch;
      for (const original of new Set([after, draft.filedLine])) {
        if (!original) continue;
        seen.add(key(path, original));
        const current = byRow.get(taskKey(draft.patch));
        if (!current || current.done || current.labelPending) continue;
        const raw = index.original(current);
        if (raw && raw !== after && raw !== draft.filedLine && raw === scheduledRow(this.host, { path, line, original }).original) {
          seen.add(key(path, raw));
        }
      }
    }
    for (const row of this.delegate.candidates('')) {
      if (row.original.length > 2000 || suspiciousTask(row.original) || seen.has(key(row.path, row.original))) continue;
      const saved = Math.max(this.changes.get(row.path) ?? 0, modified.get(row.path) ?? Infinity);
      if (!(now.getTime() - saved >= minute)) continue;
      try {
        const missing = !allowed(row.path) || links.references(row.path, row.original).some(link => !link.target || !allowed(link.target));
        if (tagged(row.original, this.delegate.tag) === row.original) {
          if (choice.autoTag) return { row, source: 'tag', missing };
        } else if (!missing) rows.set(taskKey(row), row);
      } catch { /* Unsupported task syntax. */ }
    }
    if (!choice.proactive || !rows.size) return;
    const taken = previous.filter(d => d.preparation?.day === day && d.preparation.source !== 'tag');
    if (taken.length >= 3) return;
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
    if (taken.length < 2 && today.length) return today[0];
    if (now.getHours() < 15) return;
    return (!reserved && tomorrow[0]) || today[0];
  }

  async tick() {
    const { automatic: clock, pile } = this.host;
    const driver = this.driver;
    if (!clock || !driver || !pile || !this.briefs.active || this.running || !this.briefs.approved || !clock.desktop() || clock.quiet()
      || !this.host.index().ready || this.delegate.busy || this.briefs.busy || pile.busy?.()) return;
    this.running = true;
    try {
      await pile.preparing(async () => {
        const auth = load(this.host);
        const initial = schedule(this.host);
        const day = this.host.today();
        const tag = this.delegate.tag;
        if (!auth || auth === 'removing' || !initial.active || driver !== this.driver || !this.briefs.approved) return;
        const previous = await this.delegate.snapshot();
        if (await this.piles.blocked()) return;
        await this.briefs.restore();
        const now = clock.now();
        const next = this.pick(previous, now, auth.folders);
        if (!next) return;
        const { row, source, missing } = next;
        const revision = this.host.note(row.path)?.revision;
        const valid = () => {
          const current = schedule(this.host);
          if (driver !== this.driver || !current.active || current.epoch !== initial.epoch || !clock.desktop()
            || this.host.today() !== day || this.delegate.tag !== tag || !this.briefs.approved
            || JSON.stringify(load(this.host)) !== JSON.stringify(auth)) return false;
          const index = this.host.index();
          const task = index.tasks.find(t => taskKey(t) === taskKey(row));
          const live = this.host.note(row.path);
          return !!live && live.revision === revision && index.ready && !!task && !task.done && !task.labelPending && index.original(task) === row.original
            && clock.now().getTime() - (this.changes.get(row.path) ?? 0) >= minute;
        };
        if (!valid() || clock.quiet() || this.delegate.busy || pile.busy?.()) return;
        const preparation = { day, source, missing };
        const start = (signal: AbortSignal, step: () => Promise<void>) =>
          this.delegate.prepare(row, { now: now.getTime(), valid, signal, preparation, step });
        if (missing) await start(new AbortController().signal, async () => { throw new Error('No scope'); });
        else await driver.tick('other', permit => start(permit.signal, permit.step!));
      });
    } catch {
      // A stale row, a competing approval or revoked access never replays a
      // persisted attempt. Delegate.restore exposes it for manual review.
    } finally { this.running = false; }
  }
}
