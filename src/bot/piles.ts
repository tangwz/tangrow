import { exclusionReason } from '../engine/context';
import { revisionOfParts } from '../engine/revision';
import type { BotHost, PilePort } from './host';
import { Pile, type Decision, type DecisionResult, type Prepared, type Receipt } from './pile';
import { candidates, prepare } from './pile-preparation';
import { schedule, Scheduler } from './scheduler';
import { load, type Authorization } from './store';
import { withStore } from './threads';

type Log = Omit<Decision, 'edits'> & { skip?: true; checkpoint?: string; result?: DecisionResult; undo?: 'undone' | 'kept' };
interface Batch {
  id: string;
  day: string;
  scope: string;
  created: number;
  attempted: string[];
  complete: boolean;
  prepared: Prepared[];
  log: Log[];
  archived?: Receipt[];
}
const key = ['organizing'];
const week = 7 * 86400000;
type Reminder = ReturnType<typeof candidates>['rewrite'];
type Screen = { batch: Batch; day: string; pile: Pile; paths: string[] };

/** The vault lock covers admission, decisions and undo. Reload the local journal
 * inside it, never trust a cursor from another view. Intent precedes engine I/O. */
export class Piles extends EventTarget {
  private scheduler?: Scheduler;
  private unwatch?: () => void;
  private running = false;
  private started = false;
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
    if (!saved || saved === 'removing') return;
    this.scheduler = new Scheduler(this.host, clock);
    if (saved.automaticPile === true) this.unwatch = clock.watch(() => void this.tick());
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

  private installed() {
    const saved = load(this.host);
    return this.started && !!saved && saved !== 'removing';
  }

  private async read() {
    let request!: IDBRequest<Batch[] | undefined>;
    await withStore(this.host, 'readonly', store => { request = store.get(key); });
    return request.result ?? [];
  }

  private async save(all: Batch[], batch?: Batch, port?: PilePort, versions: string[] = []) {
    const allowed = () => batch && port ? this.valid(batch, port) : this.installed();
    if (!allowed()) throw new Error('Access changed.');
    await withStore(this.host, 'readwrite', store => {
      if (!allowed()) store.transaction.abort();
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
      skip: proposalId => port.exclusive(async () => {
        if (!valid()) throw new Error('Access changed.');
        const all = await this.read();
        const current = all.find(b => b.id === batch.id);
        if (!current || this.restore(current, port).current?.proposalId !== proposalId) throw new Error('Stale skip.');
        current.log.push({ proposalId, selected: [], item: '', skip: true });
        await this.save(all, current, port);
        batch.log = current.log;
      }),
      canUndo: id => this.installed() && port.canUndo(id),
      undo: id => port.exclusive(async () => {
        if (!this.installed()) throw new Error('Access changed.');
        const all = await this.read();
        const current = all.find(b => b.id === batch.id);
        const entry = current?.log.find(l => l.checkpoint === id);
        if (!current || !entry || entry.undo || !this.installed() || !port.canUndo(id)) throw new Error('Undo unavailable.');
        const result = await port.undo(id);
        if (result.skipped.length || result.undone.length) entry.undo = result.skipped.length ? 'kept' : 'undone';
        const archived = current.archived?.find(r => r.id === id);
        if (archived && entry.undo) archived.state = entry.undo;
        await this.save(all);
        batch.log = current.log;
        batch.archived = current.archived;
        return result;
      })
    }, batch.archived);
    if (batch.archived) return pile;
    for (const entry of batch.log) {
      if (entry.skip) { pile.skipUnavailable(entry.proposalId); continue; }
      // An interrupted approval with no durable outcome is paused, never resent.
      const receipt = entry.checkpoint && port.checkpoint(entry.checkpoint);
      if (receipt && receipt.proposalId !== entry.proposalId) throw new Error('Checkpoint mismatch.');
      const result = receipt ? receipt.result : entry.result ?? (entry.checkpoint
        ? { changeSetId: entry.checkpoint, summary: { done: [], paused: entry.selected.map(id => ({ id })) } } : null);
      pile.restore(entry, result, receipt && receipt.undo || entry.undo);
    }
    return pile;
  }

  // Consent gates new decisions, not recovery of a user's previous writes.
  // Retain only receipts while the engine still offers device-local undo.
  private retained(stored: Batch[], port: PilePort) {
    return stored.flatMap(b => {
      if (this.valid(b, port)) return [b];
      if (!b.log.some(l => l.checkpoint && port.canUndo(l.checkpoint))) return [];
      const archived = this.restore(b, port).receipts.map(r => ({ ...r }));
      return [{ ...b, scope: '', attempted: [], complete: true, prepared: [], archived,
        log: b.log.filter(l => l.checkpoint).map(l => ({ ...l, selected: [], result: undefined })) }];
    });
  }

  private present(batches: Batch[], rewrite?: Reminder) {
    const port = this.host.pile;
    const screens: Screen[] = [];
    for (const b of batches) {
      if (!port || !b.archived && !b.prepared.length) continue;
      const paths = [...new Set(b.prepared.filter(p => this.permitted(p, port)).flatMap(p => p.readPaths))];
      const old = this.screens.find(s => s.batch.id === b.id);
      if (old && JSON.stringify([old.batch.log, old.batch.archived, old.paths]) === JSON.stringify([b.log, b.archived, paths])) {
        screens.push(old);
      } else {
        const pile = this.restore(b, port);
        if (pile.total) screens.push({ batch: b, day: b.day, paths, pile });
      }
    }
    if (screens.length === this.screens.length && screens.every((s, i) => s === this.screens[i])
      && JSON.stringify(rewrite) === JSON.stringify(this.rewrite)) return;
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
      // Serialize producers independently. A slow model must never hold the
      // review lock. Each short merge re-reads decisions made during the call.
      await port.preparing(async () => {
        if (scheduler !== this.scheduler || !this.installed()) return this.present([]);
        const scope = this.scope(port);
        const auth = this.authorization();
        const day = this.host.today();
        const stored = await port.exclusive(() => this.read());
        if (scheduler !== this.scheduler || !this.installed()) return;
        if (!scope || !auth) return this.present(this.retained(stored, port));
        if (!clock.desktop() || !this.host.index().ready) return;
        const batch: Batch = stored.find(b => b.scope === scope && b.day === day) ?? {
          day, scope, created: clock.now().getTime(), id: crypto.randomUUID(),
          attempted: stored.find(b => b.day === day)?.attempted ?? [], prepared: [], log: [], complete: false
        };
        const valid = () => scheduler === this.scheduler && this.valid(batch, port);
        if (!valid()) return;
        const merge = (versions?: string[]) => port.exclusive(async () => {
          const latest = await this.read();
          if (!valid()) throw new Error('Access changed.');
          const rest = this.retained(latest.filter(b => b.id !== batch.id), port);
          await this.save([batch, ...rest], batch, port, versions);
        });
        const state = schedule(this.host);
        const now = clock.now();
        const due = (state.weekends || ![0, 6].includes(now.getDay())) && now.toTimeString().slice(0, 5) >= state.time;
        const { jobs, rewrite } = candidates(this.host, port, auth);
        if (!batch.complete && due && !clock.quiet()) {
          const reserved = new Set<string>();
          function reserveTargets(item: Prepared) {
            for (const change of item.proposal.changes) {
              if (change.kind === 'create-note') reserved.add(change.target.toLowerCase());
            }
          }
          for (const earlier of stored) {
            if (this.valid(earlier, port)) earlier.prepared.forEach(reserveTargets);
          }
          // Version checks may skip many inputs without spending a request.
          const cardLimit = jobs.some(job => job.task === 'para-file') ? 11 : 12;
          for (const job of jobs) {
            const name = job.task === 'para-file' ? 'filing' : job.source;
            if (batch.attempted.includes(name)) continue;
            if (job.task === 'distill-cards' && batch.attempted.length >= cardLimit) continue;
            if (!valid() || this.host.today() !== day || clock.quiet() || batch.attempted.length >= 12) break;
            const outcome = await scheduler.tick('knowledge', permit => prepare(this.host, port, auth, job, permit,
              reserved, valid, async () => {
                batch.attempted.push(name);
                await merge();
              })).catch(() => undefined);
            if (outcome && valid()) {
              reserveTargets(outcome.prepared);
              batch.prepared.push(outcome.prepared);
              await merge(outcome.versions);
            }
          }
          // Freeze item order as soon as review is offered.
          batch.complete = !!batch.attempted.length;
          if (batch.complete) await merge();
        }
        await port.exclusive(async () => {
          if (!valid()) return;
          const latest = await this.read();
          if (!valid()) return;
          const all = this.retained(latest, port);
          if (latest.some(b => b.scope && !this.valid(b, port)) || all.length !== latest.length) await this.save(all, batch, port);
          this.present(all.filter(b => b.complete || b.day !== day), due ? rewrite : undefined);
        });
      });
    } catch { this.present([]); }
    finally { this.running = false; }
  }
}
