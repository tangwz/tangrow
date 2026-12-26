import { exclusionReason } from '../engine/context';
import { revisionOfParts } from '../engine/revision';
import type { BotHost, PilePort } from './host';
import { Pile, type Decision, type DecisionResult, type Prepared } from './pile';
import { candidates, prepare } from './pile-preparation';
import { schedule, Scheduler } from './scheduler';
import { load, type Authorization } from './store';
import { withStore } from './threads';

type Log = Omit<Decision, 'edits'> & { checkpoint?: string; result?: DecisionResult; undo?: 'undone' | 'kept' };
interface Batch {
  id: string;
  day: string;
  scope: string;
  created: number;
  attempted: string[];
  complete: boolean;
  prepared: Prepared[];
  log: Log[];
}
const key = ['organizing'];
const week = 7 * 86400000;
type Reminder = ReturnType<typeof candidates>['rewrite'];
type Screen = { day: string; pile: Pile; paths: string[] };

/** The vault lock covers admission, decisions and undo. Reload the local journal
 * inside it, never trust a cursor from another view. Intent precedes engine I/O. */
export class Piles extends EventTarget {
  private scheduler?: Scheduler;
  private unwatch?: () => void;
  private running = false;
  private started = false;
  private shown: Batch[] = [];
  screens: Screen[] = [];
  rewrite: Reminder;

  constructor(private host: BotHost, private authorization: () => Authorization | null) { super(); }
  get choice() { return this.host.pile ? this.authorization()?.automaticPile === true : undefined; }
  start() { this.started = true; this.invalidate(); }
  stop() { this.started = false; this.invalidate(); }
  invalidate() {
    this.unwatch?.();
    this.scheduler?.stop();
    this.scheduler = undefined;
    this.present([]);
    const clock = this.host.automatic;
    if (!this.started || !clock || !this.host.pile) return;
    const saved = load(this.host);
    if (!saved || saved === 'removing' || saved.automaticPile !== true) return;
    this.scheduler = new Scheduler(this.host, clock);
    this.unwatch = clock.watch(() => void this.tick());
    void this.tick();
  }

  private scope(port: PilePort) {
    const auth = this.authorization();
    const state = schedule(this.host);
    if (this.scheduler && auth?.automaticPile === true && auth.briefConsent && auth.folders.length && state.active) {
      return JSON.stringify([auth.briefConsent, state.epoch, port.exclusions(), port.settings()]);
    }
    return '';
  }

  private valid(batch: Batch, port: PilePort) {
    return !!batch.scope && this.scope(port) === batch.scope && this.host.automatic!.now().getTime() - batch.created <= week;
  }

  private async read() {
    let request!: IDBRequest<Batch[] | undefined>;
    await withStore(this.host, 'readonly', store => { request = store.get(key); });
    return request.result ?? [];
  }

  private async save(all: Batch[], batch: Batch, port: PilePort, versions: string[] = []) {
    if (!this.valid(batch, port)) throw new Error('Access changed.');
    await withStore(this.host, 'readwrite', store => {
      if (!this.valid(batch, port)) store.transaction.abort();
      else {
        store.put(all, key);
        for (const version of versions) store.put(true, ['organizing-version', version]);
      }
    }, 'strict');
  }

  private permitted(item: Prepared, port: PilePort) {
    return item.readPaths.every(path => {
      const note = this.host.note(path);
      return note && !exclusionReason(path, note.fields, note.exclusions);
    }) && item.proposal.changes.every(c => !exclusionReason(c.target, null, port.exclusions()));
  }

  private async decide(port: PilePort, batch: Batch, decision: Decision) {
    const { proposalId, item, selected, edits } = decision;
    if (!this.valid(batch, port)) throw new Error('Access changed.');
    const all = await this.read();
    const current = all.find(b => b.id === batch.id);
    const prepared = current?.prepared.find(p => p.proposal.id === proposalId);
    if (!current || !prepared || !this.valid(current, port) || !this.permitted(prepared, port)
      || current.log.some(l => l.proposalId === proposalId && l.item === item)) throw new Error('Stale decision.');
    const cursor = this.restore(current, port).current;
    if (!cursor || cursor.proposalId !== proposalId || (cursor.kind === 'card'
      ? item !== cursor.card.id || selected.some(id => id !== item) : item !== 'filing')) throw new Error('Stale review.');
    const entry: Log = { proposalId, item, selected };
    if (selected.length) {
      for (const path of prepared.readPaths) {
        const note = await this.host.read(path);
        const revision = prepared.proposal.revisions[path];
        if (!note || exclusionReason(path, note.fields, port.exclusions())
          || (revision && revisionOfParts(note.fields, note.body, note.body) !== revision)) throw new Error('Source changed.');
      }
      entry.checkpoint = crypto.randomUUID();
    }
    current.log.push(entry);
    await this.save(all, current, port);
    if (!entry.checkpoint) { batch.log = current.log; return null; }
    entry.result = await port.apply({ prepared, selected, edits, checkpoint: entry.checkpoint,
      valid: () => this.valid(current, port) && this.permitted(prepared, port) });
    await this.save(all, current, port);
    batch.log = current.log;
    return entry.result;
  }

  private restore(batch: Batch, port: PilePort) {
    const valid = () => this.valid(batch, port);
    const pile = new Pile(batch.prepared, {
      available: id => valid() && batch.prepared.some(p => p.proposal.id === id && this.permitted(p, port)),
      decide: decision => port.exclusive(() => this.decide(port, batch, decision)),
      canUndo: id => valid() && port.canUndo(id),
      undo: id => port.exclusive(async () => {
        if (!valid()) throw new Error('Access changed.');
        const all = await this.read();
        const current = all.find(b => b.id === batch.id);
        const entry = current?.log.find(l => l.checkpoint === id);
        if (!current || !entry || entry.undo || !valid() || !port.canUndo(id)) throw new Error('Undo unavailable.');
        const result = await port.undo(id);
        if (result.skipped.length || result.undone.length) entry.undo = result.skipped.length ? 'kept' : 'undone';
        await this.save(all, current, port);
        batch.log = current.log;
        return result;
      })
    });
    for (const entry of batch.log) {
      // An interrupted approval with no durable outcome is paused, never resent.
      const receipt = entry.checkpoint && port.checkpoint(entry.checkpoint);
      if (receipt && receipt.proposalId !== entry.proposalId) throw new Error('Checkpoint mismatch.');
      const result = receipt ? receipt.result : entry.result ?? (entry.checkpoint
        ? { changeSetId: entry.checkpoint, summary: { done: [], paused: entry.selected.map(id => ({ id })) } } : null);
      pile.restore(entry, result, receipt && receipt.undo || entry.undo);
    }
    return pile;
  }

  private present(batches: Batch[], rewrite?: Reminder) {
    const port = this.host.pile;
    const visible = port ? batches.filter(b => b.prepared.length && b.prepared.every(p => this.permitted(p, port))) : [];
    const signature = (items: Batch[], cards: Reminder) => JSON.stringify([items.map(b => [b.id, b.prepared.length, b.log]), cards]);
    if (signature(visible, rewrite) === signature(this.shown, this.rewrite) || visible.length && this.screens.some(s => s.pile.busy)) return;
    const screens = visible.map(b => ({ day: b.day, pile: this.restore(b, port!),
      paths: [...new Set(b.prepared.flatMap(p => p.readPaths))] }));
    this.shown = visible;
    this.screens = screens;
    this.rewrite = rewrite;
    this.dispatchEvent(new Event('change'));
  }

  async tick() {
    const { pile: port, automatic: clock } = this.host;
    const scheduler = this.scheduler;
    if (!port || !clock || !scheduler || this.running) return;
    this.running = true;
    try {
      await port.exclusive(async () => {
        const scope = this.scope(port);
        const auth = this.authorization();
        if (!scope || !auth || scheduler !== this.scheduler) return this.present([]);
        if (!clock.desktop() || !this.host.index().ready) return;
        const stored = await this.read();
        const all = stored.filter(b => b.scope === scope && this.valid(b, port));
        const day = this.host.today();
        const batch: Batch = all.find(b => b.day === day) ?? { day, scope, created: clock.now().getTime(),
          id: crypto.randomUUID(), attempted: stored.find(b => b.day === day)?.attempted ?? [], prepared: [], log: [], complete: false };
        if (!all.includes(batch)) all.unshift(batch);
        const valid = () => scheduler === this.scheduler && this.valid(batch, port);
        if (!valid()) return;
        const state = schedule(this.host);
        const now = clock.now();
        const due = (state.weekends || ![0, 6].includes(now.getDay())) && now.toTimeString().slice(0, 5) >= state.time;
        const { jobs, rewrite } = candidates(this.host, port, auth);
        if (stored.length > all.length || stored.some(b => b.scope !== scope)) await this.save(all, batch, port);
        if (!batch.complete && due && !clock.quiet()) {
          for (const job of jobs) {
            const name = job.task === 'para-file' ? 'filing' : job.source;
            if (batch.attempted.includes(name)) continue;
            if (!valid() || this.host.today() !== day || clock.quiet()) break;
            if (batch.attempted.length >= 12) break;
            const outcome = await scheduler.tick('knowledge', permit => prepare(this.host, port, auth, job, permit,
              valid, async () => {
                batch.attempted.push(name);
                await this.save(all, batch, port);
              })).catch(() => undefined);
            if (outcome && valid()) {
              batch.prepared.push(outcome.prepared);
              await this.save(all, batch, port, outcome.versions);
            }
          }
          // Freeze item order as soon as review is offered.
          batch.complete = !!batch.attempted.length;
          if (batch.complete) await this.save(all, batch, port);
        }
        if (valid()) this.present(all.filter(b => b.complete || b.day !== day), due ? rewrite : undefined);
      });
    } catch { this.present([]); }
    finally { this.running = false; }
  }
}
