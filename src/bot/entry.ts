import { trialCounts } from './trial';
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
import { accessNow, grantVersion, storedVersion } from './gate';
import { matchesSelection } from './connections';
import { consentReview, permitted, preview, previewVersion, taskKey, visibleReview, type Review, type ReviewScope, type Source } from './setup';
import { calibration, saveFocus } from './focus';
import { rules } from '../engine/memory-patch';
import { clear, covers, load, lookupFolders, save, saveLookup, verifiable, type Grants } from './store';
import { planToday, type BriefTaskRow } from './task-approval';
import { currentSuggestion, type BriefStart } from './brief';

export { removalPending, settleAccess } from './store';
export { accessRecord } from './storage/access';
export { manualTaskRows } from './task-approval';

export function createBot(input: BotHost | null) {
  if (!input) return null;
  const bot = controller(input);
  return Object.assign(bot, { tab: input.ui ? registerTab(input.ui, bot) : null });
}

function controller(host: BotHost) {
  const vault = host.vaultId();
  const initial = load(host);
  let saved = initial === 'removing' || !verifiable(host) ? null : initial;
  let generation = 0;
  const previews = new WeakMap<Review, () => boolean>();
  let pending: { seen: Review; scope: ReviewScope; snapshot: string; version: string } | null = null;
  let removal: 'pending' | 'blocked' | 'retry' | null = initial === 'removing' ? 'retry' : null;
  let stopped = false;
  let idle = false; // Started while held. Nothing runs until a removal succeeds.

  const gate = accessNow(host, {
    vault, get saved() { return saved; }, get removing() { return !!removal; }, get stopped() { return stopped; }
  });
  const { active, connected: authorized, writeGrant: access } = gate;
  const briefs = new Briefs(host, () => active()?.briefConsent, () => notes.logs.capture(),
    async brief => { await learned.settle(brief); }, () => { initialFocus = undefined; }, gate.beginBrief);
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
  const piles = new Piles(host, gate.connectedGrant, briefs);
  briefs.addEventListener('active-change', () => { piles.invalidate(); proactive.invalidate(); });
  function changeFolders(connection: Connection, added: string[], change?: string, background = false, main = false) {
    if (!saved || !authorized() || !matchesSelection(connection, saved)) throw new Error('Access changed');
    const track = gate.trackLookup(saved, added, change, background, main);
    if (!gate.currentQuestion(saved)) throw new Error('Access changed');
    const before = saved.briefConsent;
    const draft = initialFocus;
    initialFocus = undefined;
    saved = saveLookup(host, saved, added, change, background);
    if (track(saved) && draft && notes.scope()?.inspect() && draft.sourcesCurrent()) initialFocus = draft;
    if (saved.briefConsent !== before) { briefs.invalidate(); piles.invalidate(); proactive.invalidate(); }
    cancel();
    return saved;
  }
  const questions = new Questions(host, gate, changeFolders);

  function cancel(seen?: Review) {
    if (seen && pending?.seen !== seen) return;
    generation++;
    pending = null;
  }

  const delegate = new Delegate(host, gate.delegate, (connection, added, background) => {
    const updated = changeFolders(connection, added, crypto.randomUUID(), background, true);
    questions.reset();
    return updated;
  }, () => notes.logs.capture(), (row): boolean => !!splits.group(row));
  const proactive = new Proactive(host, briefs, delegate, piles);
  const splits = new Splits(host, delegate, gate.questionGrant);
  const trial = trialCounts(host, () => !!active());
  const followUps = new FollowUps(host, briefs, splits, () => notes.logs.capture(), trial);
  const renames = projectRenames(host);
  const notes = memory(host, access, gate.readLog, renames);
  const learned = facts(host, gate.factConsent, () => access(false), () => notes.logs.capture());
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
      const retained = auth && initial.retained(auth) && !!(about?.trim() || priorities?.trim());
      const current = () => !!auth && !briefs.busy && active() === auth && authorized() && initialFocus === initial
        && (!retained || !!notes.scope()?.inspect() && initial.sourcesCurrent());
      if (confirming || !auth || !current()) throw Error('Access changed');
      confirming = true;
      try {
        if (retained && !about?.trim() && (!await initial.projectsCurrent() || !current())) throw Error('Access changed');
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
    trial, questions, briefs, proactive, piles, followUps, delegate, splits,
    relays: new Relays(host, delegate, splits, briefs.first, () => !!gate.questionGrant(), trial),
    start() { if (host.accessHold?.held) idle = true; else if (!stopped) { briefs.start(); piles.start(); proactive.start(); splits.ensure(); void delegate.restore().catch(() => {}); } },
    memory: notes, facts: learned, focus, renames,
    projectDeleted(root: string, path: string, folder: boolean) {
      if (gate.project()) renames.deleted(root, path, folder);
    },
    async projectRenamed(root: string, oldPath: string, path: string, folder: boolean, sameItem: () => boolean) {
      const expected = gate.project();
      if (!expected) return;
      await renames.rename(() => gate.renameGrant(expected), root, oldPath, path, folder, sameItem);
    },
    async openLog(previous?: { date: string; path: string }, current?: () => boolean) {
      if (previous && notes.previousLog()?.path !== previous.path) return false;
      const path = await notes.logPath(previous?.date);
      if (!path || !host.revealSource || (previous && (previous.path !== path || notes.previousLog()?.path !== path))) return false;
      if (current && !current()) return false;
      await host.revealSource(path);
      return true;
    },
    access,
    get manualOnly() { return gate.manualOnly(); },
    get pileChoice() { return gate.pileChoice(); },
    get established() { return !!active(); },
    get removal() { return removal; },
    /** Paused until it is removed, because nobody can tell which access still holds. */
    get held() { return !!host.accessHold?.held; },
    get grants(): Grants | null {
      if (!saved || !active()) return null;
      const { connection, folders, memory, log } = saved;
      return { connection, folders: [...lookupFolders(saved)], memory, log,
        ...(saved.lookupFolders ? { backgroundFolders: [...folders] } : {}),
        ...(saved.pileFolders ? { organizingFolders: [...saved.pileFolders] } : {}),
        ...(saved.autoMemory ? { autoMemory: true } : {}), ...(saved.journal ? { journal: true } : {}) };
    },
    authorized,
    taskAccess: gate.task,
    allowsCompletion(path: string, consent: string, fields?: Record<string, unknown> | null) {
      return !!host.automatic && !!saved && briefs.approved && saved.briefConsent === consent
        && !!gate.connectedGrant() && allowsCompletion(host.index(), saved, path, fields);
    },
    allowsPlan(day: string, consent: string) {
      return day === host.today() && briefs.approved && gate.plan(consent);
    },
    get taskPlan() {
      const source = briefs.unreadItem;
      const plan = source && plans.get(source);
      return plan && plan.day === host.today() && gate.plan(plan.consent) ? plan : undefined;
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
      if (!grants || !gate.recheck(grants)) return false;
      return await permitted(host, { ...grants, folders: lookupFolders(grants) }, source, selected) && saved === grants && gate.recheck(grants);
    },
    preview: () => preview(host),
    customAddressChanged(seen: Review) {
      const previous = active();
      return previous?.connection === 'custom'
        && seen.connections.some(c => c.id === 'custom' && c.recipient !== previous.recipient);
    },
    previewCurrent(seen: Review) {
      try {
        return !stopped && !removal && vault === host.vaultId() && gate.unchanged(true)
          && previews.get(seen)?.() === true;
      } catch { return false; }
    },
    async review(selection?: ReviewScope): Promise<Review> {
      if (vault !== host.vaultId() || stopped) throw new Error('Access changed');
      cancel();
      const ticket = generation;
      const previous = load(host, true);
      if (removal || this.held || previous === 'removing') return {
        today: host.today(), loading: true, tasks: [], projects: [], folders: [], connections: [],
        memory: [], memoryPath: undefined, log: [], logPath: undefined, logDate: undefined
      } satisfies Review;
      const version = grantVersion(previous);
      const expected = saved;
      const matched = version === grantVersion(expected);
      const requested = selection ?? expected ?? { memory: true, log: true };
      const scope = { memory: matched && requested.memory === true, log: matched && requested.log === true };
      const { seen: result, current } = await consentReview(host, scope);
      if (!matched) return result;
      previews.set(result, () => expected === saved && current());
      if (generation === ticket && !stopped && !removal && vault === host.vaultId()
        && version === storedVersion(host, true)) pending = { seen: result, scope, snapshot: JSON.stringify(result), version };
      return result;
    },
    cancel,
    async confirm(seen: Review, choice: Grants, automatic = false, follow = false, options: { pile?: boolean; proactive?: boolean; autoTag?: boolean; calibrate?: boolean; limit?: number } = {}) {
      if (confirming || pending?.seen !== seen || stopped || removal || seen.loading || pending.snapshot !== JSON.stringify(seen)) return false;
      const limit = options.limit;
      const unchanged = () => vault === host.vaultId() && pending?.version === storedVersion(host, true)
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
      if (stopped || vault !== host.vaultId() || (!active() && !this.held && removal !== 'retry')) return;
      if (host.accessHold) host.accessHold.held = false; // To be recorded as outdated.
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
        if (idle) { idle = false; this.start(); } // As after any other removal, it can be set up again right away.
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
