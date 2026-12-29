import { Proactive } from './proactive';
import { Piles } from './piles';
import { allowsCompletion } from './project-completion';
import { FollowUps } from './follow-up';
import { Delegate } from './delegate';
import { Splits } from './split';
import { Relays } from './relay';
import { Briefs } from './briefs';
import { facts } from './facts';
import { memory } from './memory';
import { projectRenames } from './project-rename';
import { Questions } from './questions';
import { registerTab } from './view';
import type { BotHost, Connection } from './host';
import { connections, consentReview, permitted, preview, previewVersion, taskKey, visibleReview, type Review, type ReviewScope, type Source } from './setup';
import { calibration, saveFocus } from './focus';
import { rules } from '../engine/memory-patch';
import { clear, covers, load, lookupFolders, save, saveLookup, type Authorization, type Grants } from './store';
import { planToday, type BriefTaskRow } from './task-approval';
import { currentSuggestion, type BriefStart } from './brief';

export { removalPending } from './store';
export { manualTaskRows } from './task-approval';

export function createBot(input: BotHost | null) {
  if (!input) return null;
  const bot = controller(input);
  return Object.assign(bot, { tab: input.ui ? registerTab(input.ui, bot) : null });
}

function controller(host: BotHost) {
  const vault = host.vaultId();
  const initial = load(host);
  let saved = initial === 'removing' ? null : initial;
  let generation = 0;
  const previews = new WeakMap<Review, () => boolean>();
  let pending: { seen: Review; scope: ReviewScope; snapshot: string; version: string } | null = null;
  let removal: 'pending' | 'blocked' | 'retry' | null = initial === 'removing' ? 'retry' : null;
  let stopped = false;

  const persisted = (expected?: Authorization) => {
    if (!saved || removal || vault !== host.vaultId() || expected && expected !== saved) return null;
    try { return JSON.stringify(load(host, true)) === JSON.stringify(saved) ? saved : null; }
    catch { return undefined; }
  };
  const active = () => stopped ? null : persisted() ?? null;
  const briefs = new Briefs(host, () => active()?.briefConsent, () => notes.logs.capture(),
    async brief => { await learned.settle(brief); }, () => { initialFocus = undefined; });
  const plans = new WeakMap<object, { day: string; consent: string; proposals: Set<string> }>();
  async function submitPlan(day: string, rows: readonly BriefTaskRow[], consent: string) {
    const source = briefs.unreadItem;
    const id = await planToday(host, day, rows, consent);
    if (source && id) {
      const plan = plans.get(source) ?? { day, consent, proposals: new Set<string>() };
      plan.proposals.add(id);
      plans.set(source, plan);
    }
    return id;
  }
  const piles = new Piles(host, () => authorized() && JSON.stringify(load(host)) === JSON.stringify(saved) ? saved : null, briefs);
  briefs.addEventListener('active-change', () => { piles.invalidate(); proactive.invalidate(); });
  function changeFolders(connection: Connection, added: string[], change?: string, background = false) {
    if (!saved || !authorized() || connection.id !== saved.connection || connection.model !== saved.model
      || connection.recipient !== saved.recipient) throw new Error('Access changed');
    const before = saved.briefConsent;
    initialFocus = undefined;
    saved = saveLookup(host, saved, added, change, background);
    if (saved.briefConsent !== before) { briefs.invalidate(); piles.invalidate(); proactive.invalidate(); }
    cancel();
    return saved;
  }
  const questions = new Questions(host, active, changeFolders, persisted);

  function cancel(seen?: Review) {
    if (seen && pending?.seen !== seen) return;
    generation++;
    pending = null;
  }

  function authorized() {
    return !!active() && connections(host).some(c =>
      c.id === saved?.connection && c.recipient === saved.recipient && c.model === saved.model);
  }

  function access(log: boolean) {
    if (!saved || !authorized() || !questions.ready() || JSON.stringify(load(host)) !== JSON.stringify(saved)) return;
    return log ? saved.journal === true ? saved.journalGrant : undefined : saved.memory ? saved.memoryGrant : undefined;
  }
  const delegate = new Delegate(host, () => authorized() && questions.ready() ? saved : null, (connection, added, background) => {
    const updated = changeFolders(connection, added, crypto.randomUUID(), background);
    questions.reset();
    return updated;
  }, () => notes.logs.capture(), (row): boolean => !!splits.group(row));
  const proactive = new Proactive(host, briefs, delegate, piles);
  const splits = new Splits(host, delegate, () => authorized() && questions.ready() && JSON.stringify(load(host)) === JSON.stringify(saved) ? saved : null);
  const followUps = new FollowUps(host, briefs, splits, () => notes.logs.capture());
  const renames = projectRenames(host);
  const notes = memory(host, access, () => !!saved?.log && authorized() && JSON.stringify(load(host)) === JSON.stringify(saved), renames);
  const learned = facts(host, () => saved?.autoMemory && access(false) && access(true) ? saved.briefConsent : undefined,
    () => access(false), () => notes.logs.capture());
  let initialFocus: ReturnType<typeof calibration> | undefined;
  let confirming = false;
  const focus = {
    get pending() { return !!active() && !!initialFocus; },
    get saving() { return confirming; },
    initial() {
      const auth = active();
      if (!auth || !authorized()) return;
      return initialFocus;
    },
    async finish(initial: ReturnType<typeof calibration>, about?: string, priorities?: string) {
      const auth = active();
      const current = () => !!auth && !briefs.busy && active() === auth && authorized() && initialFocus === initial;
      if (confirming || !auth || !current()) throw Error('Access changed');
      confirming = true;
      try {
        if (about?.trim()) {
          const page = await notes.page();
          if (!page || !await initial.projectsCurrent() || !current()) throw Error('Access changed');
          const text = about.trim();
          const existing = page.groups.some(g => rules(g.title) &&
            g.rows.slice(g.start, g.end).some(line => line.trim() === '- ' + text));
          if (!existing) {
            const proposal = page.preview(text);
            if (!proposal) throw Error('Invalid preference');
            await proposal.confirm();
          }
        }
        await saveFocus(host, auth, initial, priorities, current);
        if (!current()) throw Error('Access changed');
        initialFocus = undefined;
        briefs.invalidate();
      } finally { confirming = false; }
    }
  };
  if (saved?.journalGrant && host.memory) void notes.logs.flush().catch(() => {});

  return {
    questions, briefs, proactive, piles, followUps, delegate, splits,
    relays: new Relays(host, delegate, splits, briefs.first, () => authorized() && questions.ready() && JSON.stringify(load(host)) === JSON.stringify(saved)),
    start() { if (!stopped) { briefs.start(); piles.start(); proactive.start(); splits.ensure(); void delegate.restore().catch(() => {}); } },
    memory: notes, facts: learned, focus, renames,
    projectDeleted(root: string, path: string, folder: boolean) {
      if (saved && !removal && !stopped && vault === host.vaultId()) renames.deleted(root, path, folder);
    },
    async projectRenamed(root: string, oldPath: string, path: string, folder: boolean, sameItem: () => boolean) {
      if (!saved || removal || stopped || vault !== host.vaultId()) return;
      const expected = saved;
      await renames.rename(() => saved === expected && saved?.autoMemory && access(true) ? access(false) : undefined,
        root, oldPath, path, folder, sameItem);
    },
    async openLog(previous?: { date: string; path: string }) {
      if (previous && notes.previousLog()?.path !== previous.path) return false;
      const path = await notes.logPath(previous?.date);
      if (!path || !host.ui || (previous && (previous.path !== path || notes.previousLog()?.path !== path))) return false;
      await host.ui.revealSource(path);
      return true;
    },
    access,
    get established() { return !!active(); },
    get removal() { return removal; },
    get grants(): Grants | null {
      if (!saved || !active()) return null;
      const { connection, folders, memory, log } = saved;
      return { connection, folders: [...lookupFolders(saved)], memory, log,
        ...(saved.lookupFolders ? { backgroundFolders: [...folders] } : {}),
        ...(saved.pileFolders ? { organizingFolders: [...saved.pileFolders] } : {}),
        ...(saved.autoMemory ? { autoMemory: true } : {}), ...(saved.journal ? { journal: true } : {}) };
    },
    authorized,
    taskAccess: (consent?: string) => (!consent || saved?.briefConsent === consent)
      && questions.ready() && JSON.stringify(load(host)) === JSON.stringify(saved),
    allowsCompletion(path: string, consent: string, fields?: Record<string, unknown> | null) {
      return !!host.automatic && !!saved && briefs.approved && saved.briefConsent === consent
        && authorized() && JSON.stringify(load(host)) === JSON.stringify(saved)
        && allowsCompletion(host.index(), saved, path, fields);
    },
    allowsPlan(day: string, consent: string) {
      return day === host.today() && briefs.approved && saved?.briefConsent === consent && authorized();
    },
    get taskPlan() {
      const source = briefs.unreadItem;
      const plan = source && plans.get(source);
      return plan && plan.day === host.today() && plan.consent === saved?.briefConsent && authorized() ? plan : undefined;
    },
    get taskBrief() {
      const plan = this.taskPlan;
      return plan && briefs.page(false) ? plan : undefined;
    },
    linkReplan(previous: string, next: string, change: import('../engine/types').EditTaskChange) {
      const plan = this.taskPlan;
      const { edit, target, line, original } = change;
      if (!plan?.proposals.has(previous) || change.relaySchedule || change.briefConsent !== plan.consent
        || edit.kind !== 'date' || edit.marker !== '⏳' || edit.date !== plan.day) return;
      const key = taskKey({ path: target, line });
      const page = briefs.page(true);
      if (page?.visible.some(row => row.key === key && row.raw === original && !row.duplicate)) plan.proposals.add(next);
    },
    async planToday(day: string, rows: readonly BriefTaskRow[]) {
      const page = briefs.page(true);
      if (!page || !authorized() || briefs.busy || day !== page.day || !rows.length
        || JSON.stringify(rows) !== JSON.stringify(page.planToday)) return null;
      return submitPlan(day, rows, page.consent);
    },
    async planSuggested(selected: BriefStart) {
      if (!authorized() || briefs.busy) return null;
      const task = currentSuggestion(briefs.page(false), selected);
      if (!task || task.planned === selected.day) return null;
      return submitPlan(selected.day, [task], selected.consent);
    },
    async permits(source: Source, selected?: readonly string[]) {
      const grants = saved;
      if (!grants || !authorized() || JSON.stringify(load(host)) !== JSON.stringify(grants)) return false;
      return await permitted(host, { ...grants, folders: lookupFolders(grants) }, source, selected) && saved === grants && authorized() && JSON.stringify(load(host)) === JSON.stringify(grants);
    },
    preview: () => preview(host),
    previewCurrent(seen: Review) {
      try {
        return !stopped && !removal && vault === host.vaultId() && JSON.stringify(load(host, true)) === JSON.stringify(saved)
          && previews.get(seen)?.() === true;
      } catch { return false; }
    },
    async review(selection?: ReviewScope): Promise<Review> {
      if (vault !== host.vaultId() || stopped) throw new Error('Access changed');
      cancel();
      const ticket = generation;
      const previous = load(host, true);
      if (removal || previous === 'removing') return {
        today: host.today(), loading: true, tasks: [], projects: [], folders: [], connections: [],
        memory: [], memoryPath: undefined, log: [], logPath: undefined, logDate: undefined
      } satisfies Review;
      const version = JSON.stringify(previous);
      const expected = saved;
      const matched = version === JSON.stringify(expected);
      const requested = selection ?? expected ?? { memory: true, log: true };
      const scope = { memory: matched && requested.memory === true, log: matched && requested.log === true };
      const { seen: result, current } = await consentReview(host, scope);
      if (!matched) return result;
      previews.set(result, () => expected === saved && current());
      if (generation === ticket && !stopped && !removal && vault === host.vaultId()
        && version === JSON.stringify(load(host, true))) pending = { seen: result, scope, snapshot: JSON.stringify(result), version };
      return result;
    },
    cancel,
    async confirm(seen: Review, choice: Grants, automatic = false, follow = false, options: { pile?: boolean; proactive?: boolean; autoTag?: boolean; calibrate?: boolean; limit?: number } = {}) {
      if (confirming || pending?.seen !== seen || stopped || removal || seen.loading || pending.snapshot !== JSON.stringify(seen)) return false;
      const limit = options.limit;
      const unchanged = () => vault === host.vaultId() && pending?.version === JSON.stringify(load(host, true))
        && (limit === undefined || limit === briefs.settings.limit);
      if (!unchanged()) return false;
      const grants = { ...choice, folders: [...choice.folders], backgroundFolders: choice.backgroundFolders?.slice(),
        organizingFolders: choice.organizingFolders?.slice() };
      if (grants.memory && !pending.scope.memory || grants.log && !pending.scope.log) return false;
      const selected = seen.connections.find(c => c.id === grants.connection);
      const offeredFolder = (path: string) => seen.folders.some(f => f.path === path);
      if (!selected || !grants.folders.every(offeredFolder)
        || grants.backgroundFolders?.some(path => !offeredFolder(path) || !covers(grants.folders, path))
        || grants.organizingFolders?.some(path => !offeredFolder(path) || !covers(grants.backgroundFolders ?? grants.folders, path))) return false;
      const connection = { ...selected };
      const offered = visibleReview(seen, grants);
      const version = previewVersion(host, offered);
      if (version === undefined) return false;
      const snapshot = JSON.stringify(offered);
      const checked = await consentReview(host, grants);
      if (confirming || pending?.seen !== seen || snapshot !== JSON.stringify(checked.seen) || !unchanged()
        || version !== previewVersion(host, checked.seen) || !checked.current()) return false;
      // A replacement can have identical metadata and text. Check the file objects the user actually reviewed.
      if (grants.memory && !previews.get(seen)?.()) return false;
      splits.cancel();
      delegate.cancel();
      const previousAccess = saved;
      initialFocus = undefined;
      saved = save(host, connection, grants, true, undefined, automatic, follow, options.pile === true, options);
      notes.logs.accessChanged();
      if (options.calibrate && !previousAccess && saved.memoryGrant) initialFocus = calibration(host, saved);
      splits.ensure(); briefs.invalidate(); piles.invalidate(); proactive.invalidate();
      questions.reset('reload');
      cancel();
      return true;
    },
    async remove(onBlocked?: () => void) {
      if (stopped || vault !== host.vaultId() || (!active() && removal !== 'retry')) return;
      cancel();
      saved = null;
      notes.logs.accessChanged();
      removal = 'pending';
      splits.cancel(true);
      delegate.cancel(true);
      briefs.invalidate(); piles.invalidate(); proactive.invalidate();
      questions.reset('all');
      try {
        await clear(host, () => { removal = 'blocked'; onBlocked?.(); });
        removal = null;
      } catch (error) {
        removal = 'retry';
        throw error;
      }
    },
    stop() {
      splits.cancel(true); delegate.cancel(); proactive.stop(); piles.stop(); briefs.stop(); questions.stop();
      stopped = true;
      notes.logs.accessChanged();
      cancel();
    }
  };
}

export type Bot = ReturnType<typeof controller>;
