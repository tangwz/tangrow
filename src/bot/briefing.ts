import { dayKey } from '../model';
import { Budget, localRecord, type DailyUsage } from './budget';
import { briefRequest, briefSources, currentSources, hasWork, rank, visibleItems, type Brief } from './brief';
import type { BotHost } from './host';
import type { Memory } from './memory';
import { DailyScheduler, due, validSchedule, type Preference } from './scheduler';
import { connections } from './setup';
import { configure, load, type Authorization } from './store';

type Status = 'idle' | 'preparing' | 'waiting' | 'unavailable' | 'empty' | 'failed' | 'limit' | 'expired' | 'suspicious';
type Job = { controller: AbortController; manual: boolean; day: string };

export class Briefing {
  private budget: Budget;
  private scheduler?: DailyScheduler;
  private layout = false;
  private day?: string;
  private job?: Job;
  private restoring?: Promise<void>;
  private result?: Brief;
  private hidden = false;
  private generation = 0;
  private revision = 0;
  private retryAfter = 0;
  private unsent = new Map<string, { day: string; vault: string }>();
  private releasing?: Promise<void>;
  private vault?: string;
  private state: Status = 'idle';
  usage?: DailyUsage;

  constructor(private host: BotHost, private access: () => Authorization | null, private memory?: Memory) {
    this.budget = new Budget(host);
    if (host.clock) this.scheduler = new DailyScheduler(host.clock, () => this.settings,
      day => this.run(false, day), () => this.tick());
  }

  get settings() {
    const access = this.access();
    return access?.questions && validSchedule(access.briefing) ? access.briefing : undefined;
  }

  get desktop() { return this.host.clock?.desktop === true; }
  get skipping() { return this.settings?.skip === this.host.today(); }
  get status() { return this.state; }
  get current() {
    const result = this.result;
    return result && !this.hidden && result.day === this.host.today() && result.access === this.settings?.id
      && this.valid() ? result : undefined;
  }

  items() {
    const brief = this.current;
    return brief ? visibleItems(brief, this.host.index()) : [];
  }

  private changed() { this.host.changed?.(); }

  invalidate() { this.revision++; }

  private valid() {
    const access = this.access();
    return !!access && this.vault === this.host.vaultId() && JSON.stringify(load(this.host)) === JSON.stringify(access);
  }

  start() {
    this.layout = true;
    this.scheduler?.start();
  }

  resume() {
    if (this.layout) this.scheduler?.start(true);
  }

  reset() {
    this.scheduler?.stop();
    if (!this.access()) this.unsent.clear();
    this.generation++;
    this.cancel();
    this.restoring = undefined;
    this.day = undefined;
    this.retryAfter = 0;
    this.vault = undefined;
    this.result = undefined;
    this.usage = undefined;
    this.state = 'idle';
    if (this.layout && this.settings) this.scheduler?.start();
    if (this.layout) this.changed();
  }

  stop() {
    this.layout = false;
    this.reset();
  }

  private cancel() {
    this.job?.controller.abort();
    this.job = undefined;
  }

  update(patch: Preference) {
    const access = this.access();
    if (!access || !this.host.clock) throw new Error('Access changed');
    configure(this.host, access, patch, this.host.clock.now());
    if (this.job && !this.job.manual && !due(this.settings!, this.host.clock.now())) {
      this.cancel();
      this.state = 'idle';
    }
    this.scheduler?.wake();
    this.changed();
  }

  private retryReleases() {
    if (!this.unsent.size || this.releasing) return;
    const ticket = this.generation;
    const jobs = [...this.unsent].map(async ([id, { day, vault }]) => {
      await this.budget.settle(day, id, false, vault);
      this.unsent.delete(id);
      if (ticket !== this.generation || this.day !== day || !this.valid()) return;
      const usage = await this.budget.read(day);
      if (ticket !== this.generation || !this.valid()) return;
      this.usage = usage;
      this.changed();
    });
    this.releasing = Promise.allSettled(jobs).then(() => { this.releasing = undefined; });
  }

  private tick() {
    this.vault ??= this.host.vaultId();
    if (!this.valid()) {
      this.scheduler?.stop();
      this.generation++;
      this.cancel();
      this.result = undefined;
      this.state = 'expired';
      this.changed();
      return;
    }
    const today = this.host.today();
    if (this.day !== today) {
      this.day = today;
      this.retryAfter = 0;
      this.cancel();
      this.result = undefined;
      this.usage = undefined;
      this.state = 'idle';
      const ticket = ++this.generation;
      this.restoring = Promise.all([this.budget.read(today), localRecord<Brief>(this.host, 'brief', stored => {
        if (ticket === this.generation && stored && (stored.day !== today || stored.access !== this.settings?.id)) return null;
      })]).then(([usage, stored]) => {
        if (ticket !== this.generation) return;
        this.usage = usage;
        if (stored && Array.isArray(stored.items)) this.publish(stored);
        else if (usage.brief && !usage.reservation) this.state = 'failed';
      }).catch(() => { if (ticket === this.generation) this.state = 'failed'; })
        .finally(() => { if (ticket === this.generation) { this.restoring = undefined; this.changed(); } });
      this.changed();
    }
    this.retryReleases();
    if (this.hidden && this.settings?.proactive && this.settings.daily && !this.host.clock?.quiet()) {
      this.hidden = false;
      this.changed();
    }
  }

  private publish(brief: Brief) {
    this.result = brief;
    this.hidden = !brief.manual && !brief.read && !!this.host.clock?.quiet();
    this.state = 'idle';
  }

  async markRead(visible = () => true) {
    const result = this.current;
    if (!result || result.read || !visible()) return;
    try {
      let marked = false;
      await localRecord<Brief>(this.host, 'brief', stored => {
        if (!stored || this.current !== result || stored.at !== result.at || stored.access !== result.access || !visible()) return;
        marked = true;
        return { ...stored, read: true };
      }, this.vault);
      if (marked && this.current === result) {
        result.read = true;
        this.changed();
      }
    } catch { return; }
  }

  async refresh() {
    if (!this.settings || !this.layout || !this.host.clock || !this.valid()) return;
    this.tick();
    await this.run(true, this.host.today());
  }

  private async run(manual: boolean, day: string) {
    const access = this.access();
    const clock = this.host.clock;
    const ticket = this.generation;
    if (!clock || !access || !this.settings || access.writing?.first) return false;
    await this.restoring;
    if (this.releasing) await this.releasing;
    if (ticket !== this.generation || access !== this.access() || this.day !== day) return false;
    if (!manual && (this.result || this.usage?.brief && !this.usage.reservation)) return true;
    if (!manual && this.retryAfter > clock.now()) return false;
    if (this.job) {
      if (!manual || this.job.manual) return false;
      this.cancel();
    }
    const job = this.job = { controller: new AbortController(), day, manual };
    const { signal } = job.controller;
    const current = () => !signal.aborted && this.job === job && this.day === day && this.host.today() === day
      && dayKey(clock.now()) === day && this.access() === access && this.valid()
      && (manual || clock.desktop && !!this.settings && due(this.settings, clock.now()));
    const connection = () => connections(this.host).find(item => item.id === access.connection
      && item.model === access.model && item.recipient === access.recipient);
    let charged = false;
    let sent = false;
    const reservation = crypto.randomUUID();
    const vault = this.host.vaultId();
    const revision = this.revision;
    const active = () => ticket === this.generation && this.valid();
    const before = this.state;
    try {
      if (!current()) return false;
      if (!manual && this.usage?.reservation) {
        const updated = await this.budget.read(day);
        if (!current()) return false;
        this.usage = updated;
        if (updated.brief) return !updated.reservation;
      }
      const target = connection();
      if (!target || !this.host.request) {
        if (this.state !== 'unavailable') { this.state = 'unavailable'; this.changed(); }
        return false;
      }
      if (manual) { this.state = 'preparing'; this.changed(); }
      const sources = await briefSources(this.host, access);
      if (!current()) return false;
      if (!sources) { if (manual) this.state = 'waiting'; return false; }
      let output: unknown = { important: [], today: [], later: [] };
      if (hasWork(sources)) {
        if (!manual && sources.suspicious) { this.state = 'suspicious'; return true; }
        if (!manual && this.usage && this.usage.count >= this.settings.limit) {
          this.state = 'limit';
          return false;
        }
        const request = briefRequest(sources, signal, manual);
        request.onUsage = usage => {
          if (charged && sent && active()) void this.budget.report(day, usage, active).catch(() => {});
        };
        const fingerprint = JSON.stringify(sources.data);
        const fresh = () => current() && !!connection() && revision === this.revision
          && currentSources(this.host, access, sources.version);
        const send = async () => {
          if (charged || sent || !current() || !connection()) throw new Error('Access changed');
          const checked = await briefSources(this.host, access);
          if (checked?.version !== sources.version || checked.reviewDay !== sources.reviewDay || JSON.stringify(checked.data) !== fingerprint || !fresh()) {
            throw new Error('Sources changed');
          }
          if (!manual) {
            charged = await this.budget.reserve(day, this.settings!.limit, () => current() && revision === this.revision, reservation);
            if (!charged) throw new Error('Unavailable');
          }
        };
        const reply = await this.host.request(target, request, send, {
          background: !manual, current: fresh,
          dispatched: () => {
            if (sent || !manual && !charged) throw new Error('Invalid dispatch');
            sent = true;
            if (charged) void this.budget.settle(day, reservation, true, vault).catch(() => {});
          }
        });
        if (!sent) throw new Error('Dispatch interrupted');
        if (charged && active()) await this.budget.report(day, reply.usage, active);
        if (!current() || !connection()) return charged;
        output = reply.json;
      }
      const items = rank(sources, output);
      const brief: Brief = { access: this.settings.id, day, manual, at: clock.now(), items, read: false,
        ...(manual && sources.suspicious ? { suspicious: true } : {}) };
      if (!current() || !connection()) return charged;
      await localRecord<Brief>(this.host, 'brief', () => current() ? items.length ? brief : null : undefined);
      if (!current() || !connection()) return charged;
      if (items.length) {
        this.publish(brief);
        if (sent && sources.data.focus && access.writing) {
          await localRecord<string>(this.host, 'first-focus/' + access.writing.id, value =>
            current() && value === sources.data.focus ? null : undefined).catch(() => {});
        }
        if (sent && sources.reviewDay && this.memory && !sources.suspicious && current() && currentSources(this.host, access, sources.version)) {
          try {
            await this.memory.learning.review(sources.reviewDay, sources.data.log?.facts ?? [],
              (output as { observations?: unknown }).observations, current);
          } catch { this.memory.failed = true; }
        }
        if (sent && current()) await this.memory?.journal.fact('准备了今日简报，共 ' + items.length + ' 件。', 'Prepared a daily brief with ' + items.length + ' items.');
      }
      else { this.result = undefined; this.state = 'empty'; }
      return true;
    } catch {
      if (this.job === job) {
        if (!manual && !sent) this.retryAfter = clock.now() + 60000;
        this.state = 'failed';
      }
      return sent;
    } finally {
      if (charged && !sent) {
        try { await this.budget.settle(day, reservation, false, vault); }
        catch { if (this.access() && vault === this.vault) this.unsent.set(reservation, { day, vault }); }
      }
      if (charged && active()) {
        const usage = await this.budget.read(day).catch(() => undefined);
        if (active()) this.usage = usage;
      }
      if (this.job === job) {
        this.job = undefined;
        if (this.state === 'preparing') this.state = 'expired';
        if (manual || charged || before !== this.state || this.result) this.changed();
      }
    }
  }
}
