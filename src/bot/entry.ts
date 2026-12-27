import { Questions } from './questions';
import { briefClock } from './clock';
import { Briefing } from './briefing';
import { schedule, validSchedule } from './scheduler';
import { registerTab } from './view';
import type { BotHost } from './host';
import { connections, distinctFolders, permitted, preview, review, type Review, type Source } from './setup';
import { clear, load, save, type Authorization, type Grants } from './store';

export function createBot(input: BotHost | null) {
  if (!input) return null;
  if (input.platform) input.clock = briefClock(input.platform);
  const bot = controller(input);
  return Object.assign(bot, { tab: input.ui ? registerTab(input.ui, bot) : null });
}

function controller(host: BotHost) {
  const initial = load(host);
  let saved = initial === 'removing' ? null : initial;
  let savedVault = initial ? host.vaultId() : undefined;
  let generation = 0;
  let pending: { seen: Review; snapshot: string; access: Authorization | null; version: string; vault: string } | null = null;
  let removal: 'pending' | 'blocked' | 'retry' | null = initial === 'removing' ? 'retry' : null;
  let stopped = false;
  let untrack = saved?.questions ? host.tasks?.track() : undefined;

  const active = () => !stopped && !removal && saved && savedVault === host.vaultId() ? saved : null;
  const briefs = new Briefing(host, active);
  function renew(enable = false, prior = saved?.briefing) {
    if (validSchedule(prior)) return { ...prior, id: crypto.randomUUID() };
    return enable ? schedule(crypto.randomUUID()) : undefined;
  }

  const questions = new Questions(host, active, (connection, folders, change) => {
    if (!saved || stopped || removal) throw new Error('Access changed');
    saved = save(host, connection, { ...saved, folders }, change, renew());
    briefs.reset();
    cancel();
    return saved;
  });

  function cancel() {
    generation++;
    pending = null;
  }

  function currentAccess() {
    return !!active() && JSON.stringify(load(host)) === JSON.stringify(saved);
  }

  function authorized() {
    return currentAccess() && connections(host).some(c =>
      c.id === saved?.connection && c.recipient === saved.recipient && c.model === saved.model);
  }

  function grantsFor(access: Authorization | null): Grants | null {
    if (!access) return null;
    const { connection, folders, memory, log } = access;
    return { connection, folders: [...folders], memory, log };
  }

  return {
    briefs,
    get waitingForDecision() { return 0; },
    questions,
    get tasks() { return saved?.questions && currentAccess() ? host.tasks : undefined; },
    get established() { return !!active(); },
    get removal() { return removal; },
    get grants() { return grantsFor(active()); },
    authorized,
    async permits(source: Source, selected?: readonly string[]) {
      const grants = saved;
      if (!grants || !authorized()) return false;
      return await permitted(host, grants, source, selected) && saved === grants && authorized();
    },
    preview: () => preview(host),
    async review() {
      cancel();
      const ticket = generation;
      const vault = host.vaultId();
      const access = load(host, true);
      const version = JSON.stringify(access);
      if (removal === 'retry' && access === null && initial === 'removing') removal = null;
      const available = !stopped && !removal && access !== 'removing';
      if (saved && (vault !== savedVault || version !== JSON.stringify(saved))) {
        const preferencesOnly = vault === savedVault && access && access !== 'removing'
          && validSchedule(access.briefing) && validSchedule(saved.briefing) && access.briefing.id === saved.briefing.id
          && version === JSON.stringify({ ...saved, briefing: access.briefing });
        if (preferencesOnly) saved = access;
        else {
          saved = null;
          untrack?.();
          untrack = undefined;
        }
        questions.reset(preferencesOnly ? 'preferences' : 'all');
        briefs.reset();
      }
      const result = await review(host);
      if (available && generation === ticket && !stopped && !removal && vault === host.vaultId()
        && version === JSON.stringify(load(host, true))) {
        pending = { seen: result, snapshot: JSON.stringify(result), access, version, vault };
      }
      return result;
    },
    reviewed(seen: Review) {
      if (pending?.seen !== seen) return;
      const config = pending.access?.briefing;
      return { grants: grantsFor(pending.access), schedule: validSchedule(config) ? { ...config } : undefined };
    },
    cancel,
    async confirm(seen: Review, choice: Grants, enableBriefs = false) {
      if (pending?.seen !== seen || stopped || removal || seen.loading || pending.snapshot !== JSON.stringify(seen)) return false;
      const { access, version, vault } = pending;
      const unchanged = () => host.vaultId() === vault && JSON.stringify(load(host, true)) === version;
      if (!unchanged()) { cancel(); return false; }
      const grants = { ...choice, folders: [...choice.folders] };
      const selected = seen.connections.find(c => c.id === grants.connection);
      if (!selected || grants.folders.some(folder => !seen.folders.some(f => f.path === folder))) return false;
      const connection = { ...selected };
      const current = await review(host);
      if (pending?.seen !== seen || pending.snapshot !== JSON.stringify(current)) return false;
      if (!unchanged()) { cancel(); return false; }
      if (access?.questions && (!enableBriefs || validSchedule(access.briefing))
        && access.connection === connection.id && access.model === connection.model && access.recipient === connection.recipient
        && access.memory === grants.memory && access.log === grants.log
        && JSON.stringify(distinctFolders(access.folders).sort()) === JSON.stringify(distinctFolders(grants.folders).sort())) {
        if (saved) { cancel(); return true; }
        saved = access;
      } else saved = save(host, connection, grants, undefined, renew(enableBriefs, access?.briefing));
      savedVault = vault;
      untrack ??= host.tasks?.track();
      questions.reset();
      briefs.reset();
      cancel();
      return true;
    },
    async remove(onBlocked?: () => void) {
      if (stopped || savedVault !== host.vaultId() || (!saved && removal !== 'retry')) return;
      cancel();
      saved = null;
      removal = 'pending';
      briefs.reset();
      untrack?.();
      untrack = undefined;
      questions.reset('all');
      try {
        await clear(host, () => { removal = 'blocked'; onBlocked?.(); });
        removal = null;
      } catch (error) {
        removal = 'retry';
        throw error;
      }
    },
    stop() { stopped = true; briefs.stop(); untrack?.(); questions.stop(); cancel(); saved = null; }
  };
}

export type Bot = ReturnType<typeof controller>;
