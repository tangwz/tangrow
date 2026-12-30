import { ProviderError } from '../engine/providers/types';
import { TASK_LINE } from '../task-tools';
import { exclusionReason } from '../engine/context';
import { openProjectFields } from './project-history';
import { briefFields, preview, taskKey } from './setup';
import { localSettings } from './brief-settings';
import { dailyUsage, deliverAutomaticBrief, removeWaitingBrief, saveWaitingBrief, updateBriefRetry } from './budget';
import { FirstSteps } from './first';
import type { BotHost } from './host';
import { deliverWaiting, holds, untilIdle, type Receipt, type Waiting } from './brief-waiting';
import { AccessChanged } from './access';
import { briefPage, localBrief, prepareBrief, type Brief, type LocalProject } from './brief';
import { BriefPlan } from './brief-plan';
import { schedule, changeSchedule, type Permit, type Schedule } from './scheduler';
import { approved, automaticChoice, readGrant, running, type BriefScope } from './gate';
import { localBriefTool } from './brief-access';
import { firstFocusKey } from './focus';
import { changeCompletion, markBriefRead, readBriefs, replaceBrief, stageBrief } from './storage/briefs';
import type { SharedTransaction } from './storage/database';

// One controller per plugin, shared by all leaves. No timers or data access
// during construction. A separate opt-in is required for automatic work.
export class Briefs extends EventTarget {
  readonly first: FirstSteps;
  private request?: AbortController;
  private revision = 0;
  private current?: Brief;
  private waiting?: Waiting;
  private saved = false;
  private loaded?: string;
  private stopped = false;
  private ready = false;
  private driver?: BriefPlan;
  private unwatch?: () => void;
  private wake?: () => void;
  private polling = false;
  afterPreparation?: (permit: Permit) => Promise<boolean>;
  private preparing?: Promise<void>;
  private manual?: Promise<void>;
  private checked = 0;
  private autoDispatched = false;
  private missed?: string;
  private retryDay?: string;
  private timeoutDay?: string;
  constructor(private host: BotHost, private consent: () => string | undefined,
    private capture?: () => import('./journal-log').JournalCapture,
    private settle?: (brief: Brief) => Promise<void>, private onSend?: () => void,
    private beginBrief?: (schedule: () => Schedule) => BriefScope) { super(); this.first = new FirstSteps(host, () => this.changed()); }

  private deliver(shared: SharedTransaction, brief: Brief) {
    stageBrief(shared, brief, () => {
      // Consume the approved first priorities only with the durable delivery.
      const auth = readGrant(this.host);
      if (auth?.memoryGrant && auth.briefConsent === brief.consent) {
        return firstFocusKey(auth);
      }
    });
    this.first.stage(shared, brief.first);
  }

  get approved() {
    return !this.stopped && approved(this.host, () => this.consent());
  }

  get consentChoice() { return automaticChoice(this.host, 'automaticBrief'); }

  private get requesting() { return !!this.request || this.autoDispatched; }
  get busy() { return this.requesting || this.held; }
  /** Today's automatic brief is finished and appears once the user is idle. */
  get held() { return this.approved && !!this.waiting && holds(this.host, this.waiting); }
  /** Today's automatic brief was attempted but no result is available. */
  get unfinished() { return this.approved && !this.busy && !this.current && this.missed === this.host.today(); }
  get retryPending() { return this.unfinished && this.retryDay === this.host.today(); }
  get timedOut() { return this.unfinished && this.timeoutDay === this.host.today(); }
  get settings() { return schedule(this.host); }
  get active() { return this.settings.active; }
  get started() { return this.ready && !this.stopped; }
  get unreadItem(): Pick<Brief, 'planId' | 'preparedAt' | 'day'> | undefined { return this.current; }
  get unread() { return !!this.current?.unread && !!this.page(false); }

  private local() {
    return localSettings(this.host, () => this.stopped ? undefined : this.consent(), () => { this.restart(); this.changed(); });
  }
  get factBatch() { return this.approved ? this.current?.factBatch : undefined; }
  get latestSetting() { return this.local().latest(); }
  undoSetting(expected?: Schedule['setting']) { return this.local().undo(expected); }
  propose(message: string) { return this.local().propose(message); }
  get skippedToday() { return this.settings.skipBriefDay === this.host.today(); }
  get usageDay() { return this.host.today(); }
  usage() { return dailyUsage(this.host, this.usageDay); }

  setActive(active: boolean) { this.configure({ active }); }

  configure(patch: Partial<Schedule>) {
    if (this.stopped || !readGrant(this.host)) return;
    const before = this.settings;
    const next = changeSchedule(this.host, patch);
    if (before.active !== next.active) this.dispatchEvent(new Event('active-change'));
    if (!next.active) this.request?.abort();
    // The next reservation reads the live limit. A paid reply still belongs to this driver.
    const keep = this.driver && (this.preparing || this.waiting) && running(() => next, before).brief
      && (before.limit !== next.limit || before.questions !== next.questions);
    if (!keep) this.restart();
    this.changed();
  }

  private changed() { this.dispatchEvent(new Event('change')); }

  start() {
    if (this.started || this.stopped) return;
    this.ready = true;
    if (this.consent()) { this.restart(); this.changed(); }
  }

  private restart() {
    this.retryDay = undefined;
    this.unwatch?.();
    this.unwatch = undefined;
    this.driver?.stop();
    this.autoDispatched = false;
    this.driver = undefined;
    this.wake?.();
    if (!this.started || !this.approved) return;
    const clock = this.host.automatic;
    if (clock && this.consentChoice && this.active && this.settings.brief) {
      this.driver = new BriefPlan(this.host, clock, () => this.settings);
      this.unwatch = clock.watch(this.pulse);
    }
    this.pulse();
  }
  private pulse = () => {
    this.driver?.recheck?.();
    this.wake?.();
    void this.poll().catch(() => { /* An unavailable provider or index can recover on the next tick. */ });
  };
  beforePile(due?: number) {
    const work = this.request ? this.manual : this.preparing;
    if (work) return () => work;
    if (due !== undefined && this.checked < due && this.driver && !this.polling && !this.waiting
      && this.approved && this.current?.day !== this.host.today()) return () => { if (this.checked < due) this.pulse(); return this.preparing; };
  }

  // The reply is paid for: save it before anything else. If that fails, it still waits in memory.
  private async hold(waiting: Waiting, current: () => boolean) {
    this.waiting = waiting;
    this.autoDispatched = false;
    this.saved = await saveWaitingBrief(this.host, waiting, current).then(() => true, () => false);
    if (!this.saved && !current()) { this.waiting = undefined; return; }
    if (this.host.automatic?.quiet()) this.dispatchEvent(new Event('held'));
  }

  private async discard({ id }: Waiting) {
    if (this.waiting?.id === id) this.waiting = undefined;
    await removeWaitingBrief(this.host, id).catch(() => { /* It no longer holds, so the next start removes it. */ });
    this.changed();
  }

  // Shows the waiting brief once, in whichever window is idle first. False when another result took its place.
  private async show(waiting: Waiting, valid: () => boolean) {
    const log = this.capture?.();
    const idle = () => untilIdle(this.host, valid, wake => { this.wake = wake; });
    const outcome = await deliverWaiting(this.host, waiting, valid, idle, ready => deliverAutomaticBrief(this.host, waiting, this.saved, ready, shared => {
      this.deliver(shared, { ...waiting.brief, preparedAt: this.host.automatic!.now().getTime(), unread: true });
      log?.stage(shared, 'brief');
    }));
    if (outcome === 'wait') return true;
    this.loaded = undefined;
    if (outcome === 'replaced') { this.waiting = undefined; return false; }
    await idle();
    if (!valid()) return true;
    await this.restore();
    this.changed();
    await log?.flush().catch(() => {});
    return true;
  }

  private async poll() {
    if (this.polling || !this.started || !this.approved || this.requesting) return;
    this.polling = true;
    let replaced = false;
    const driver = this.driver;
    let finish: (() => void) | undefined;
    if (driver) this.preparing = new Promise(resolve => { finish = () => { this.preparing = undefined; resolve(); }; });
    const revision = this.revision;
    const day = this.host.today();
    const settings = this.settings;
    const valid = () => this.driver === driver && revision === this.revision && this.started && this.approved
      && this.consentChoice === true && day === this.host.today() && running(() => this.settings, settings).brief;
    try {
      if (this.loaded !== day) {
        await this.restore();
        if (this.loaded === day) this.changed();
      }
      if (this.waiting && !holds(this.host, this.waiting)) await this.discard(this.waiting);
      if (!driver || !valid() || this.current?.day === day || this.requesting) return;
      if (!this.waiting) {
        let receipt: Receipt | undefined;
        this.checked = this.host.automatic!.now().getTime();
        let scope: BriefScope | undefined;
        const prepare = (permit: Permit) => prepareBrief(this.host, {
          ...permit, scope,
          dispatch: async check => {
            if (!valid()) throw new Error('Brief superseded');
            this.autoDispatched = true;
            this.missed = this.retryDay = undefined;
            await permit.dispatch(check);
            this.dispatchEvent(new Event('usage'));
            this.onSend?.();
          },
          hold: value => { receipt = value; }
        });
        await driver.tick('brief', async permit =>
          (!this.afterPreparation || await this.afterPreparation(permit)) && valid() ? prepare(permit) : undefined, async pending => {
          // Another window may have delivered it since this one last looked.
          if (!this.autoDispatched && valid()) {
            this.loaded = undefined;
            await this.restore();
          }
          if (!valid() || this.request) return;
          if (this.waiting) return this.changed();
          const retryDay = pending ? day : undefined;
          if (this.current || this.missed !== day || this.retryDay !== retryDay) {
            this.missed = day;
            this.retryDay = retryDay;
            if (!this.busy) this.changed();
          }
        }, () => scope = this.beginBrief?.(() => this.settings), async brief => {
          const current = () => valid() && (!scope || scope.current());
          if (brief && receipt && current()) await this.hold({ ...receipt, id: crypto.randomUUID(), brief }, current);
        });
      }
      finish?.();
      if (this.waiting) replaced = !await this.show(this.waiting, valid);
      if (this.waiting && !holds(this.host, this.waiting)) await this.discard(this.waiting);
    } catch (error) {
      if (this.waiting && error instanceof AccessChanged) { await this.discard(this.waiting); return; }
      if (!(error instanceof ProviderError && error.code === 'timeout') || !valid()) throw error;
      this.retryDay = undefined;
      this.timeoutDay = day;
      // During quiet time leave the missed notification for the next active tick.
      this.missed = this.host.automatic?.quiet() ? undefined : day;
    } finally {
      finish?.();
      this.polling = false;
      if (this.autoDispatched && driver === this.driver) {
        this.autoDispatched = false;
        if (!this.host.automatic?.quiet()) this.changed();
      }
      if (driver !== this.driver || replaced) this.pulse();
    }
  }

  markRead() {
    const current = this.current;
    if (!current?.unread || !this.approved) return;
    current.unread = false;
    void markBriefRead(this.host, () => this.current === current && this.approved,
      latest => latest?.consent === current.consent && latest.preparedAt === current.preparedAt, () => this.approved).catch(() => {
      if (this.current !== current || !this.approved) return;
      current.unread = true;
      this.changed();
    });
    this.changed();
  }

  invalidate() {
    this.revision++;
    this.request?.abort();
    this.request = undefined;
    this.first.clear();
    this.current = this.waiting = this.loaded = this.missed = this.retryDay = this.timeoutDay = undefined;
    this.restart();
    this.changed();
  }

  stop() {
    this.stopped = true;
    this.invalidate();
  }

  async restore() {
    if (!this.approved || this.loaded === this.host.today() || this.requesting) return;
    const revision = this.revision;
    const today = this.host.today();
    const { brief, waiting } = await readBriefs(this.host);
    if (revision !== this.revision || !this.approved || today !== this.host.today()) return;
    await this.first.restore();
    if (revision !== this.revision || !this.approved || today !== this.host.today()) return;
    this.current = brief?.day === today && brief.consent === this.consent() && Array.isArray(brief.tasks) ? brief : undefined;
    this.loaded = today;
    this.saved = true;
    this.waiting = waiting && !this.current && holds(this.host, waiting) ? waiting : undefined;
    if (waiting && !this.waiting) await this.discard(waiting);
    if (this.current?.factBatch && this.active) await this.settle?.(this.current).catch(() => {});
  }

  async openOriginal(key: string, raw: string) {
    const task = this.page(true)?.visible.find(item => item.key === key && item.raw === raw);
    const index = this.host.index();
    const row = index.tasks.find(item => taskKey(item) === key);
    if (!task || !row || !index.ready || index.original(row) !== raw || !this.host.revealSource) throw new Error('Task changed');
    // Only the quote viewer uses one-based lines. Edits retain the index coordinate.
    await this.host.revealSource(row.path, raw, row.line + 1);
  }

  async answerCompletion(keyOfTask: string, raw: string, source: NonNullable<Brief['tasks'][number]['completed']>, done: boolean) {
    const current = this.current;
    const task = this.page(true)?.visible.find(t => t.key === keyOfTask);
    if (!current || task?.raw !== raw || task.completed !== source) throw new Error('Stale evidence');
    if (done) {
      const index = this.host.index();
      const row = index.tasks.find(t => taskKey(t) === keyOfTask);
      const match = TASK_LINE.exec(task.raw);
      const cards = this.host.tasks;
      if (!row || !cards || !match || index.original(row) !== task.raw) throw new Error('Task changed');
      await cards.submit({ path: row.path, line: row.line, label: match[4] ?? '', status: match[2]!, edit: { kind: 'status', done: true } });
    }
    if (this.current !== current || !this.approved) return;
    const original = current.tasks.find(t => t.key === keyOfTask);
    if (original) delete original.completed;
    await changeCompletion(this.host, latest => {
      if (!latest || !this.approved || latest.consent !== current.consent || latest.preparedAt !== current.preparedAt) return false;
      const target = latest.tasks.find(t => t.key === keyOfTask && t.raw === task.raw);
      if (!target) return false;
      delete target.completed;
      return true;
    });
    this.changed();
  }

  page(expanded: boolean) {
    return this.current && this.approved ? briefPage(this.current, this.host, expanded) : undefined;
  }

  localSignals() {
    return this.approved ? localBrief(this.host) : undefined;
  }

  async openProject(project: LocalProject, current: () => boolean) {
    const { notePath, name, path, sameFiles } = project;
    const revision = this.revision;
    if (!notePath || !this.host.revealSource) return false;
    const visible = () => current() && revision === this.revision && this.approved && sameFiles()
      && localBrief(this.host, false)?.projects.some(p => p.path === path && p.name === name && p.notePath === notePath);
    const before = this.host.note(notePath);
    if (!before || exclusionReason(notePath, before.fields, before.exclusions) || !visible()) return false;
    const fields = await briefFields(this.host, notePath);
    const note = this.host.note(notePath);
    if (!fields || !note || before.revision !== note.revision || !openProjectFields(fields.fields)
      || exclusionReason(notePath, fields.fields, note.exclusions) || !visible()) return false;
    await this.host.revealSource(notePath);
    return true;
  }

  async refresh(explicit = false): Promise<'prepared' | 'empty' | undefined> {
    if (!this.approved || (!explicit && !this.active) || this.busy || preview(this.host).loading) return;
    const scope = this.beginBrief?.(() => this.settings);
    const revision = ++this.revision;
    const controller = this.request = new AbortController();
    let finish!: () => void;
    this.manual = new Promise(resolve => { finish = resolve; });
    const day = this.host.today();
    const { epoch, active } = this.settings;
    const valid = () => revision === this.revision && !controller.signal.aborted && this.approved && (!scope || scope.current())
      && day === this.host.today() && this.active === active && this.settings.epoch === epoch;
    try {
      this.changed();
      const grants = readGrant(this.host);
      if (this.consentChoice && grants && localBriefTool(grants.connection)) {
        await updateBriefRetry(this.host, day, { kind: 'manual' }, valid);
        if (!valid()) return;
        this.retryDay = undefined;
      }
      const log = this.capture?.();
      const result = await prepareBrief(this.host, { day, signal: controller.signal, explicit, scope, sent: this.onSend });
      if (!valid() || preview(this.host).loading) return;
      if (result) result.preparedAt = this.host.automatic?.now().getTime() ?? Date.now();
      await replaceBrief(this.host, valid, result ? shared => {
        this.deliver(shared, result);
        log?.stage(shared, 'brief');
      } : undefined);
      if (!valid()) return;
      await this.first.restore();
      if (!valid()) return;
      this.current = result;
      this.loaded = day;
      if (result) await log?.flush().catch(() => {});
      if (result?.factBatch && valid()) await this.settle?.(result).catch(() => {});
      if (valid()) return result ? 'prepared' : 'empty';
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      finish();
      if (revision === this.revision) {
        this.request = undefined;
        this.changed();
      }
    }
  }
}
