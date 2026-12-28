import { ProviderError } from '../engine/providers/types';
import { TASK_LINE } from '../task-tools';
import { exclusionReason } from '../engine/context';
import { openProjectFields } from './project-history';
import { briefFields, preview, taskKey } from './setup';
import { localSettings } from './brief-settings';
import { dailyUsage, deliverAutomaticBrief, updateBriefRetry } from './budget';
import { FirstSteps } from './first';
import type { BotHost } from './host';
import { briefPage, localBrief, prepareBrief, type Brief, type LocalProject } from './brief';
import { schedule, changeSchedule, Scheduler, type Schedule } from './scheduler';
import { load } from './store';
import { localBriefTool } from './brief-access';
import { firstFocusKey } from './focus';
import { withStore } from './threads';

const key = ['brief', 'latest'];

// One controller per plugin, shared by all leaves. No timers or data access
// during construction. A separate opt-in is required for automatic work.
export class Briefs extends EventTarget {
  readonly first: FirstSteps;
  private request?: AbortController;
  private revision = 0;
  private current?: Brief;
  private loaded?: string;
  private stopped = false;
  private ready = false;
  private driver?: Scheduler;
  private unwatch?: () => void;
  private wake?: () => void;
  private polling = false;
  private autoDispatched = false;
  private missed?: string;
  private retryDay?: string;
  private timeoutDay?: string;

  constructor(private host: BotHost, private consent: () => string | undefined,
    private capture?: () => import('./journal-log').JournalCapture,
    private settle?: (brief: Brief) => Promise<void>, private onSend?: () => void) { super(); this.first = new FirstSteps(host, () => this.changed()); }

  private deliver(store: IDBObjectStore, brief: Brief) {
    store.put(brief, key);
    // Consume the approved first priorities only with the durable delivery.
    const auth = load(this.host);
    if (auth && auth !== 'removing' && auth.memoryGrant && auth.briefConsent === brief.consent) {
      store.delete(firstFocusKey(auth));
    }
    this.first.stage(store, brief.first);
  }

  get approved() {
    if (this.stopped || !this.consent()) return false;
    const grants = load(this.host);
    return !!grants && grants !== 'removing' && !!grants.briefConsent && grants.briefConsent === this.consent();
  }

  get consentChoice() {
    if (!this.host.automatic) return undefined;
    const grants = load(this.host);
    return grants && grants !== 'removing' ? grants.automaticBrief === true : false;
  }

  get busy() { return !!this.request || this.autoDispatched; }
  /** Today's automatic brief was attempted but no result is available. */
  get unfinished() { return this.approved && !this.busy && !this.current && this.missed === this.host.today(); }
  get retryPending() { return this.unfinished && this.retryDay === this.host.today(); }
  get timedOut() { return this.unfinished && this.timeoutDay === this.host.today(); }
  get settings() { return schedule(this.host); }
  get active() { return this.settings.active; }
  get started() { return this.ready && !this.stopped; }
  get unreadItem(): object | undefined { return this.current; }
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
    const auth = load(this.host);
    if (this.stopped || !auth || auth === 'removing') return;
    const active = this.active;
    const next = changeSchedule(this.host, patch);
    if (active !== next.active) this.dispatchEvent(new Event('active-change'));
    if (!next.active) this.request?.abort();
    this.restart();
    this.changed();
  }

  private changed() { this.dispatchEvent(new Event('change')); }

  start() {
    if (this.started || this.stopped) return;
    this.ready = true;
    if (this.consent()) {
      this.restart();
      this.changed();
    }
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
      this.driver = new Scheduler(this.host, clock);
      this.unwatch = clock.watch(this.pulse);
    }
    this.pulse();
  }

  private pulse = () => {
    this.wake?.();
    void this.poll().catch(() => { /* An unavailable provider or index can recover on the next tick. */ });
  };

  // A provider may finish while the user is busy. Keep the result private
  // until a new clock signal, then revalidate grants, sources and task rows.
  private async waitToDeliver(signal: AbortSignal, valid: () => boolean) {
    while (!signal.aborted && valid() && this.host.automatic?.quiet()) {
      await new Promise<void>(resolve => {
        const wake = () => {
          this.wake = undefined;
          signal.removeEventListener('abort', wake);
          resolve();
        };
        this.wake = wake;
        signal.addEventListener('abort', wake, { once: true });
      });
    }
    signal.throwIfAborted();
  }

  private async poll() {
    if (this.polling || !this.started || !this.approved || this.busy) return;
    this.polling = true;
    let manualOverride = false;
    const driver = this.driver;
    const revision = this.revision;
    const day = this.host.today();
    const settings = this.settings;
    const valid = () => this.driver === driver && revision === this.revision && this.started && this.approved
      && this.consentChoice === true && day === this.host.today() && this.active && this.settings.brief
      && settings.epoch === this.settings.epoch && settings.briefEpoch === this.settings.briefEpoch;
    try {
      if (this.loaded !== day) {
        await this.restore();
        if (this.loaded === day) this.changed();
      }
      if (!driver || !valid() || this.current?.day === day || this.busy) return;
      let verifyDelivery: (() => Promise<void>) | undefined;
      const log = this.capture?.();
      const result = await driver.tick('brief', permit => prepareBrief(this.host, {
        ...permit,
        dispatch: async check => {
          if (!valid()) throw new Error('Brief superseded');
          this.autoDispatched = true;
          this.missed = this.retryDay = undefined;
          await permit.dispatch(check);
          this.dispatchEvent(new Event('usage'));
          this.onSend?.();
        },
        beforeDelivery: async verify => {
          verifyDelivery = async () => {
            while (valid()) {
              await this.waitToDeliver(permit.signal, valid);
              if (!valid()) return;
              await verify();
              if (!this.host.automatic?.quiet()) return;
            }
          };
          await verifyDelivery();
        }
      }), async pending => {
        // Another window may have delivered it since this one last looked.
        if (!this.autoDispatched && valid()) {
          this.loaded = undefined;
          await this.restore();
        }
        if (!valid() || this.request) return;
        const retryDay = pending ? day : undefined;
        if (this.current || this.missed !== day || this.retryDay !== retryDay) {
          this.missed = day;
          this.retryDay = retryDay;
          if (!this.busy) this.changed();
        }
      });
      if (!result || !valid() || !verifyDelivery) return;
      if (this.host.automatic?.quiet()) await verifyDelivery();
      if (!valid() || !briefPage(result, this.host)) return;
      result.preparedAt = this.host.automatic!.now().getTime();
      result.unread = true;
      while (valid()) {
        if (this.host.automatic?.quiet()) await verifyDelivery();
        const ready = () => valid() && !this.host.automatic?.quiet();
        const outcome = await deliverAutomaticBrief(this.host, day, ready, store => {
          this.deliver(store, result);
          log?.stage(store, 'brief');
        });
        if (outcome === 'saved') break;
        if (outcome === 'manual' && valid()) { this.loaded = undefined; manualOverride = true; return; }
      }
      if (this.host.automatic?.quiet()) await verifyDelivery();
      if (!valid() || !briefPage(result, this.host)) return;
      await this.first.restore();
      if (!valid()) return;
      this.current = result;
      this.loaded = day;
      if (result) await log?.flush().catch(() => {});
      if (this.active && result?.factBatch && valid()) await this.settle?.(result).catch(() => {});
    } catch (error) {
      if (!(error instanceof ProviderError && error.code === 'timeout') || !valid()) throw error;
      this.retryDay = undefined;
      this.timeoutDay = day;
      // During quiet time leave the missed notification for the next active tick.
      this.missed = this.host.automatic?.quiet() ? undefined : day;
    } finally {
      this.polling = false;
      if (this.autoDispatched && driver === this.driver) {
        this.autoDispatched = false;
        if (!this.host.automatic?.quiet()) this.changed();
      }
      if (this.driver && (driver !== this.driver || manualOverride)) this.pulse();
    }
  }

  markRead() {
    const current = this.current;
    if (!current?.unread || !this.approved) return;
    current.unread = false;
    void withStore(this.host, 'readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => {
        if (this.current === current && this.approved && read.result?.consent === current.consent
          && read.result.preparedAt === current.preparedAt) store.put({ ...read.result, unread: false }, key);
      };
    }, 'strict', () => this.approved).catch(() => {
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
    this.current = this.loaded = this.missed = this.retryDay = this.timeoutDay = undefined;
    this.restart();
    this.changed();
  }

  stop() {
    this.stopped = true;
    this.invalidate();
  }

  async restore() {
    if (!this.approved || this.loaded === this.host.today() || this.busy) return;
    const revision = this.revision;
    const today = this.host.today();
    let read: IDBRequest<Brief | undefined> | undefined;
    await withStore(this.host, 'readonly', store => { read = store.get(key); });
    if (revision !== this.revision || !this.approved || today !== this.host.today()) return;
    await this.first.restore();
    if (revision !== this.revision || !this.approved || today !== this.host.today()) return;
    const brief = read?.result;
    this.current = brief?.day === today && brief.consent === this.consent() && Array.isArray(brief.tasks) ? brief : undefined;
    this.loaded = today;
    if (this.current?.factBatch && this.active) await this.settle?.(this.current).catch(() => {});
  }

  async openOriginal(key: string, raw: string) {
    const task = this.page(true)?.visible.find(item => item.key === key && item.raw === raw);
    const index = this.host.index();
    const row = index.tasks.find(item => taskKey(item) === key);
    if (!task || !row || !index.ready || index.original(row) !== raw || !this.host.ui) throw new Error('Task changed');
    // Only the quote viewer uses one-based lines. Edits retain the index coordinate.
    await this.host.ui.revealSource(row.path, raw, row.line + 1);
  }

  async answerCompletion(keyOfTask: string, raw: string, source: NonNullable<Brief['tasks'][number]['completed']>, done: boolean) {
    const current = this.current;
    const task = this.page(true)?.visible.find(t => t.key === keyOfTask);
    if (!current || task?.raw !== raw || task.completed !== source) throw new Error('Stale evidence');
    if (done) {
      const index = this.host.index();
      const row = index.tasks.find(t => taskKey(t) === keyOfTask);
      const match = TASK_LINE.exec(task.raw);
      const cards = this.host.ui?.tasks;
      if (!row || !cards || !match || index.original(row) !== task.raw) throw new Error('Task changed');
      await cards.submit({ path: row.path, line: row.line, label: match[4] ?? '', status: match[2]!, edit: { kind: 'status', done: true } });
    }
    if (this.current !== current || !this.approved) return;
    const original = current.tasks.find(t => t.key === keyOfTask);
    if (original) delete original.completed;
    await withStore(this.host, 'readwrite', store => {
      const read: IDBRequest<Brief | undefined> = store.get(key);
      read.onsuccess = () => {
        const latest = read.result;
        if (!latest || !this.approved || latest.consent !== current.consent || latest.preparedAt !== current.preparedAt) return;
        const target = latest.tasks.find(t => t.key === keyOfTask && t.raw === task.raw);
        if (target) { delete target.completed; store.put(latest, key); }
      };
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
    if (!notePath || !this.host.ui) return false;
    const visible = () => current() && revision === this.revision && this.approved && sameFiles()
      && localBrief(this.host, false)?.projects.some(p => p.path === path && p.name === name && p.notePath === notePath);
    const before = this.host.note(notePath);
    if (!before || exclusionReason(notePath, before.fields, before.exclusions) || !visible()) return false;
    const fields = await briefFields(this.host, notePath);
    const note = this.host.note(notePath);
    if (!fields || !note || before.revision !== note.revision || !openProjectFields(fields.fields)
      || exclusionReason(notePath, fields.fields, note.exclusions) || !visible()) return false;
    await this.host.ui.revealSource(notePath);
    return true;
  }

  async refresh(explicit = false): Promise<'prepared' | 'empty' | undefined> {
    if (!this.approved || (!explicit && !this.active) || this.busy || preview(this.host).loading) return;
    const revision = ++this.revision;
    const controller = this.request = new AbortController();
    const day = this.host.today();
    const { epoch, active } = this.settings;
    const valid = () => revision === this.revision && !controller.signal.aborted && this.approved
      && day === this.host.today() && this.active === active && this.settings.epoch === epoch;
    try {
      this.changed();
      const grants = load(this.host);
      if (this.consentChoice && grants && grants !== 'removing' && localBriefTool(grants.connection)) {
        await updateBriefRetry(this.host, day, { kind: 'manual' }, valid);
        if (!valid()) return;
        this.retryDay = undefined;
      }
      const log = this.capture?.();
      const result = await prepareBrief(this.host, { day, signal: controller.signal, explicit, sent: this.onSend });
      if (!valid() || preview(this.host).loading) return;
      if (result) result.preparedAt = this.host.automatic?.now().getTime() ?? Date.now();
      await withStore(this.host, 'readwrite', store => {
        if (!valid()) return;
        if (result) {
          this.deliver(store, result);
          log?.stage(store, 'brief');
        }
        else store.delete(key);
      }, 'strict');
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
      if (revision === this.revision) {
        this.request = undefined;
        this.changed();
      }
    }
  }
}
