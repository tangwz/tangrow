import type { BotHost } from './host';
import { briefPage, prepareBrief, type Brief } from './brief';
import { schedule, changeSchedule } from './scheduler';
import { load } from './store';
import { withStore } from './threads';

const key = ['brief', 'latest'];

// One controller per plugin, shared by all leaves. No timers or data access
// during construction. Only an explicit Results action can dispatch.
export class Briefs extends EventTarget {
  private request?: AbortController;
  private revision = 0;
  private current?: Brief;
  private loaded?: string;
  private stopped = false;

  constructor(private host: BotHost, private consent: () => string | undefined) { super(); }

  get approved() {
    const grants = load(this.host);
    return !this.stopped && !!grants && grants !== 'removing' && !!grants.briefConsent && grants.briefConsent === this.consent();
  }

  get busy() { return !!this.request; }
  get active() { return schedule(this.host).active; }

  setActive(active: boolean) {
    if (this.stopped) return;
    changeSchedule(this.host, { active });
    if (!active) this.request?.abort();
    this.changed();
  }

  private changed() { this.dispatchEvent(new Event('change')); }

  invalidate() {
    this.revision++;
    this.request?.abort();
    this.request = undefined;
    this.current = this.loaded = undefined;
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
    const brief = read?.result;
    this.current = brief?.day === today && brief.consent === this.consent() && Array.isArray(brief.tasks) ? brief : undefined;
    this.loaded = today;
  }

  page(expanded: boolean) {
    return this.approved && this.current ? briefPage(this.current, this.host, expanded) : undefined;
  }

  async refresh() {
    if (!this.approved || !this.active || this.busy || !this.host.index().ready) return;
    const revision = ++this.revision;
    const controller = this.request = new AbortController();
    const day = this.host.today();
    const epoch = schedule(this.host).epoch;
    const valid = () => revision === this.revision && !controller.signal.aborted && this.approved
      && day === this.host.today() && this.active && schedule(this.host).epoch === epoch;
    try {
      this.changed();
      const result = await prepareBrief(this.host, { day, signal: controller.signal });
      if (!valid() || !this.host.index().ready) return;
      await withStore(this.host, 'readwrite', store => {
        if (!valid()) return;
        if (result) store.put(result, key);
        else store.delete(key);
      }, 'strict');
      if (!valid()) return;
      this.current = result;
      this.loaded = day;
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
