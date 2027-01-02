import { briefLock, otherBrief } from './brief-plan';
import { exclusionReason } from '../engine/context';
import { revisionOfParts } from '../engine/revision';
import type { BotHost, PilePort, DecisionResult } from './host';
import { Pile, type Decision, type PileLog, type Prepared, type Receipt } from './pile';
import { candidates, permitted, pilePlan, prepare, reservedTargets, takeBack } from './pile-preparation';
import { dayKey } from '../model';
import type { Briefs } from './briefs';
import { schedule } from './scheduler';
import { grantVersion, readGrant } from './gate';
import { consume, discover, pressure, renameQueued, waitingDrafts, type Queue } from './pile-queue';
import { budget } from './budget';
import { readBatches, saveBatches, stageBatches } from './storage/piles';

export interface Batch {
  id: string;
  day: string;
  scope: string;
  created: number;
  attempted: string[];
  complete: boolean;
  prepared: Prepared[];
  log: PileLog[];
  archived?: Receipt[];
}
const week = 7 * 86400000;
type Reminder = ReturnType<typeof candidates>['rewrite'];
type Screen = { batch: Batch; day: string; pile: Pile; paths: string[] };

/** The vault lock covers admission, decisions and undo. Reload the local journal
 * inside it, never trust a cursor from another view. Intent precedes engine I/O. */
export class Piles extends EventTarget {
  private controller?: AbortController;
  private resume?: () => void;
  private unwatch?: () => void;
  running = false;
  beforeOrganizing?: () => Promise<void>;
  private renames = 0;
  async renamed(from: string, to: string) {
    const port = this.host.pile;
    if (!port || !this.started || from === to) return;
    const auth = readGrant(this.host);
    if (!auth?.automaticPile || !auth.briefConsent) return;
    const consent = auth.briefConsent;
    this.renames++;
    await port.preparing(async () => {
      if (this.installed()) await renameQueued(this.host, consent, from, to);
    });
  }
  private started = false;
  screens: Screen[] = [];
  private screenDay?: string;
  get todayReview() {
    const day = this.host.today();
    const port = this.host.pile;
    if (!port) return;
    return this.screens.find(s => s.day === day && s.batch.complete && !s.batch.archived && this.valid(s.batch, port))?.pile;
  }
  rewrite: Reminder;
  backlog: ReturnType<typeof pressure>;
  private override?: { day: string; scope: string };
  async continueToday() {
    if (!this.backlog || !this.host.pile) return;
    const scope = this.authorization()?.briefConsent;
    if (scope) this.host.saveLocal('tangrow-pause-override', [scope, this.host.today()]);
    this.override = { day: this.host.today(), scope: this.scope(this.host.pile) };
    await this.tick();
  }
  constructor(private host: BotHost, private authorization: () => ReturnType<typeof readGrant>, private briefs?: Briefs) { super(); }
  get choice() { return this.host.pile ? this.authorization()?.automaticPile === true : undefined; }
  start() { this.started = true; this.invalidate(); }
  stop() { this.started = false; this.invalidate(); }
  invalidate() {
    this.unwatch?.();
    this.controller?.abort();
    this.resume?.();
    this.controller = undefined;
    this.override = undefined;
    this.present([]);
    const clock = this.host.automatic;
    if (!this.started || !clock || !this.host.pile) return;
    const saved = readGrant(this.host);
    if (!saved) return;
    this.controller = new AbortController();
    if (saved.automaticPile === true) this.unwatch = clock.watch(() => void this.tick());
    void this.tick();
  }

  private scope(port: PilePort) {
    const auth = this.authorization();
    const state = schedule(this.host);
    if (this.controller && auth?.automaticPile === true && auth.briefConsent && auth.folders.length && state.active) {
      return JSON.stringify([auth.pileConsent ?? auth.briefConsent, null, port.exclusions(), port.settings()]);
    }
    return '';
  }

  private valid(batch: Batch, port: PilePort) {
    return !!batch.scope && this.scope(port) === batch.scope && this.host.automatic!.now().getTime() - batch.created <= week;
  }

  private installed() {
    return this.started && !!readGrant(this.host);
  }

  private read() {
    return readBatches(this.host);
  }

  private async save(all: Batch[], batch?: Batch, port?: PilePort, versions: string[] = [], queue?: Queue) {
    const allowed = () => batch && port ? this.valid(batch, port) : this.installed();
    if (!allowed()) throw new Error('Access changed.');
    await saveBatches(this.host, all, allowed, versions, queue);
  }

  private async decide(port: PilePort, batch: Batch, decision: Decision): Promise<DecisionResult> {
    const epoch = schedule(this.host).epoch;
    const { proposalId, item, selected, edits } = decision;
    if (!this.valid(batch, port)) throw new Error('Access changed.');
    const all = await this.read();
    const current = all.find(b => b.id === batch.id);
    const prepared = current?.prepared.find(p => p.proposal.id === proposalId);
    if (!current || !prepared || !this.valid(current, port) || !permitted(this.host, prepared, port)) {
      throw new Error('Stale decision.');
    }
    const pile = this.restore(current, port);
    const previous = current.log.find(l => l.proposalId === proposalId && l.item === item);
    if (pile.retryCheckpoint !== decision.retry || (previous && !decision.retry)) throw new Error('Stale decision.');
    if (decision.retry && (!previous || previous !== current.log.at(-1) || previous.checkpoint !== decision.retry
      || (selected.length && JSON.stringify(selected) !== JSON.stringify(previous.selected)))) throw new Error('Stale retry.');
    const cursor = pile.current;
    if (!cursor || cursor.proposalId !== proposalId || (cursor.kind === 'card'
      ? item !== cursor.card.id || selected.some(id => id !== item) : item !== 'filing')) throw new Error('Stale review.');
    // A retry reuses the durable intent. Only an explicit skip replaces it.
    const entry: PileLog = previous && selected.length ? previous : { proposalId, item, selected };
    if (selected.length) {
      for (const path of prepared.readPaths) {
        const note = await this.host.read(path);
        const revision = prepared.proposal.revisions[path];
        if (!note || exclusionReason(path, note.fields, port.exclusions())
          || (revision && revisionOfParts(note.fields, note.body, note.body) !== revision)) throw new Error('Source changed.');
      }
      entry.checkpoint = decision.retry ?? crypto.randomUUID();
    }
    if (entry !== previous) {
      if (previous) current.log.pop();
      current.log.push(entry);
      await this.save(all, current, port);
    }
    if (!entry.checkpoint) { batch.log = current.log; return null; }
    entry.result = await port.apply({ prepared, selected, edits, checkpoint: entry.checkpoint, retry: !!decision.retry,
      valid: () => schedule(this.host).epoch === epoch && this.valid(current, port) && permitted(this.host, prepared, port) });
    await this.save(all, current, port);
    batch.log = current.log;
    if (entry.result.summary.done.length) return entry.result;
    const receipt = port.checkpoint(entry.checkpoint);
    return { ...entry.result, retryable: receipt?.proposalId === proposalId && receipt.result?.retryable };
  }

  private restore(batch: Batch, port: PilePort) {
    const valid = () => this.valid(batch, port);
    const pile = new Pile(batch.prepared, {
      available: id => valid() && batch.prepared.some(p => p.proposal.id === id && permitted(this.host, p, port)),
      decide: decision => port.exclusive(() => this.decide(port, batch, decision)),
      skip: proposalId => port.exclusive(async () => {
        if (!valid()) throw new Error('Access changed.');
        const all = await this.read();
        const current = all.find(b => b.id === batch.id);
        const restored = current && this.restore(current, port);
        if (!current || restored?.current?.proposalId !== proposalId) throw new Error('Stale skip.');
        if (restored.retryCheckpoint) current.log.pop();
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
    if (!batch.archived) pile.replay(batch.log, port);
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

  async blocked() {
    const port = this.host.pile;
    if (!port || !this.installed()) return true;
    const backlog = await this.pressureOf(await this.read(), port);
    if (JSON.stringify(backlog) !== JSON.stringify(this.backlog)) {
      this.backlog = backlog;
      this.dispatchEvent(new Event('change'));
    }
    return !!backlog;
  }

  private async pressureOf(batches: Batch[], port: PilePort) {
    const scope = this.authorization()?.briefConsent;
    if (scope && JSON.stringify(this.host.loadLocal('tangrow-pause-override')) === JSON.stringify([scope, this.host.today()])) return;
    const assignments = await waitingDrafts(this.host);
    const pending = batches.filter(b => !b.archived && (b.complete || b.day !== this.host.today()) && this.valid(b, port)).map(b => {
      const pile = this.restore(b, port);
      return { id: b.id, created: b.created, count: Math.max(0, pile.total - pile.position + 1) };
    });
    return pressure([...pending, ...assignments, ...port.waiting?.() ?? []], this.host.automatic!.now().getTime());
  }

  private present(batches: Batch[], rewrite?: Reminder, backlog?: ReturnType<typeof pressure>) {
    const port = this.host.pile;
    const screens: Screen[] = [];
    for (const b of batches) {
      if (!port || !b.archived && !b.prepared.length) continue;
      const paths = [...new Set(b.prepared.filter(p => permitted(this.host, p, port)).flatMap(p => p.readPaths))];
      const old = this.screens.find(s => s.batch.id === b.id);
      if (old && JSON.stringify([old.batch.log, old.batch.archived, old.paths]) === JSON.stringify([b.log, b.archived, paths])) {
        screens.push(old);
      } else {
        const pile = this.restore(b, port);
        if (pile.total) screens.push({ batch: b, day: b.day, paths, pile });
      }
    }
    if (screens.length === this.screens.length && screens.every((s, i) => s === this.screens[i])
      && JSON.stringify(rewrite) === JSON.stringify(this.rewrite)
      && JSON.stringify(backlog) === JSON.stringify(this.backlog)) return;
    this.backlog = backlog;
    this.screens = screens;
    this.rewrite = rewrite;
    this.dispatchEvent(new Event('change'));
  }

  async tick() {
    const { pile: port, automatic: clock } = this.host;
    const controller = this.controller;
    if (this.resume && (!port || !clock || !this.scope(port))) this.resume();
    if (!port || !clock || !controller || this.running) return;
    this.running = true;
    // Even a quiet tick must retire yesterday's main-thread receipt.
    const screenDay = this.host.today();
    if (this.screenDay !== screenDay) {
      this.screenDay = screenDay;
      if (this.screens.length) this.dispatchEvent(new Event('change'));
    }
    let offered: number | undefined, interrupted = false, renames = this.renames;
    let interrupt!: () => void;
    const cancelled = new Promise<void>(resolve => { interrupt = () => { interrupted = true; resolve(); }; });
    try {
      // A slow model must never hold the review lock. Merge any concurrent decisions.
      const run = () => port.preparing(async () => {
        if (interrupted) return;
        this.resume = undefined;
        if (controller.signal.aborted || !this.installed()) return this.present([]);
        const vault = this.host.vaultId();
        const scope = this.scope(port);
        const savedAuth = this.authorization();
        const auth = savedAuth?.pileFolders ? { ...savedAuth, folders: savedAuth.pileFolders } : savedAuth;
        const day = this.host.today();
        const stored = await port.exclusive(() => this.read());
        if (controller.signal.aborted || !this.installed() || renames !== this.renames) return;
        if (!scope || !auth) return this.present(this.retained(stored, port), undefined,
          auth && (auth.autoTag || auth.proactive) ? await this.pressureOf(stored, port) : undefined);
        if (!clock.desktop() || !this.host.index().ready) return;
        const batch: Batch = stored.find(b => b.scope === scope && b.day === day) ?? {
          day, scope, created: clock.now().getTime(), id: crypto.randomUUID(),
          attempted: stored.find(b => b.day === day)?.attempted ?? [], prepared: [], log: [], complete: false
        };
        const state = schedule(this.host), grant = grantVersion(savedAuth);
        const valid = () => !controller.signal.aborted && this.valid(batch, port) && this.host.today() === day
          && this.host.vaultId() === vault && dayKey(clock.now().getTime()) === day && clock.desktop()
          && schedule(this.host).epoch === state.epoch && grantVersion(this.authorization()) === grant;
        const { queue, original } = await discover(this.host, auth, scope, this.host.index(), port.settings().inboxFolder);
        if (this.override?.scope === scope && this.override.day === day) queue.continued = day;
        this.override = undefined;
        if (!valid()) return;
        const merge = (versions?: string[]) => port.exclusive(async () => {
          const latest = await this.read();
          if (!valid()) throw new Error('Access changed.');
          const rest = this.retained(latest.filter(b => b.id !== batch.id), port);
          if (!versions) return saveBatches(this.host, [batch, ...rest], valid, [], queue);
          const charged = await budget(this.host, day, {
            job: 'knowledge', limit: () => schedule(this.host).limit, active: () => valid() && !clock.quiet(),
            stagePile: shared => stageBatches(shared, [batch, ...rest], versions, queue)
          });
          if (!charged.granted) throw new Error('Delivery deferred.');
        });
        const due = pilePlan(clock, state, batch, queue).allowed;
        const backlog = queue.continued !== day && await this.pressureOf(stored, port);
        const { jobs, rewrite } = candidates(this.host, port, auth, queue);
        if (!batch.complete && !backlog && due && !clock.quiet() && (!port.busy?.() || this.briefs?.beforePile())) {
          const { reserved, reserveTargets } = reservedTargets(stored.filter(b => this.valid(b, port)));
          // Version checks may skip many inputs without spending a request.
          let deferred = false, sent = false;
          const filing = jobs.some(job => job.task === 'para-file') && !batch.attempted.includes('filing');
          for (const job of jobs) {
            const name = job.task === 'para-file' ? 'filing' : job.source;
            if (!valid() || clock.quiet()) { deferred = true; break; }
            const usage = await budget(this.host, day);
            if (!valid() || clock.quiet() || !this.host.index().ready) { deferred = true; break; }
            const settings = schedule(this.host);
            const next = pilePlan(clock, settings, batch, queue, name, usage, auth.automaticBrief);
            if (next.skip) continue;
            const wait = await otherBrief(this.host, controller.signal)
              ?? this.briefs?.beforePile(next.due === offered ? undefined : next.due) ?? this.beforeOrganizing;
            if (wait) return { wait, due: next.due };
            // A brief or draft that queued for the producer lock meanwhile goes before the next note.
            const brief = next.due !== undefined && next.due !== offered && this.briefs?.unreadItem?.day !== day;
            if (sent && briefLock(this.host) && (brief || auth.autoTag || auth.proactive)) return { wait: async () => {}, due: next.due };
            if (!valid() || clock.quiet() || !this.host.index().ready || port.busy?.()) { deferred = true; break; }
            if (!next.allowed) { deferred = next.deferred; break; }
            if (filing && job.task === 'distill-cards' && next.last) continue;
            let committed = false;
            const outcome = await prepare(this.host, port, auth, job, controller.signal,
              reserved, valid, queue, async (versions, sources, dispatch) => {
                const previous = structuredClone(queue.items);
                batch.attempted.push(name);
                consume(queue, job.task, sources);
                try {
                  if (!valid() || clock.quiet()) throw new Error('Delivery deferred.');
                  await merge(versions);
                  committed = true;
                  await dispatch();
                } catch (error) {
                  // Only a refusal before handoff can release this reservation.
                  deferred = true;
                  batch.attempted.pop();
                  const release = () => takeBack(this.host, vault, auth, batch, name, versions, { ...queue, items: previous });
                  if (committed && !await port.exclusive(release)) throw error;
                  queue.items = previous;
                  if (!committed && valid()) await merge();
                  committed = false;
                  throw error;
                }
              }).catch(() => undefined);
            sent ||= committed;
            if (deferred && committed) return;
            if (deferred) break;
            if (outcome && valid()) {
              reserveTargets(outcome);
              batch.prepared.push(outcome);
              await merge();
            }
          }
          // Freeze item order as soon as review is offered.
          batch.complete = !deferred && !!batch.attempted.length;
          if (batch.complete && valid()) await merge();
        }
        await port.exclusive(async () => {
          if (!valid()) return;
          const latest = await this.read();
          if (!valid()) return;
          const all = this.retained(latest, port);
          if (JSON.stringify({ ...queue, seen: undefined }) !== original || latest.length !== all.length || latest.some(b => b.scope && !this.valid(b, port))) {
            await this.save(all, batch, port, [], queue);
          }
          if (!valid() || clock.quiet()) return;
          const waiting = queue.continued === day ? undefined : await this.pressureOf(all, port);
          this.present(all.filter(b => b.complete || b.day !== day), due ? rewrite : undefined, waiting);
        });
      });
      for (;;) {
        this.resume = interrupt;
        const next = await Promise.race([run(), cancelled]);
        if (!next || controller.signal.aborted) break;
        offered = next.due;
        this.resume = interrupt;
        await Promise.race([next.wait(), cancelled]);
        if (interrupted || controller.signal.aborted || !this.scope(port)) break;
        renames = this.renames;
      }
    } catch { this.present([]); }
    finally {
      this.resume = undefined;
      this.running = false;
      if (this.controller && controller.signal.aborted) void this.tick();
    }
  }
}
