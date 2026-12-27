import { Questions } from './questions';
import { Memory } from './memory';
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

function sameGrant(saved: Authorization, access: ReturnType<typeof load>): access is Authorization {
  if (!access || access === 'removing') return false;
  const preferences = validSchedule(access.briefing) && validSchedule(saved.briefing)
    && access.briefing.id === saved.briefing.id;
  return JSON.stringify(access) === JSON.stringify(preferences ? { ...saved, briefing: access.briefing } : saved);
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

  const persisted = (expected?: Authorization) => {
    if (removal || !saved || savedVault !== host.vaultId() || expected && expected !== saved && !sameGrant(expected, saved)) return null;
    try { return sameGrant(saved, load(host, true)) ? saved : null; }
    catch { return undefined; }
  };
  const active = () => stopped ? null : persisted() ?? null;
  const memory = new Memory(host, active);
  const briefs = new Briefing(host, active, memory);
  function renew(enable: boolean, prior: Authorization['briefing']) {
    if (validSchedule(prior)) return { ...prior, id: crypto.randomUUID() };
    return enable ? schedule(crypto.randomUUID()) : undefined;
  }

  const questions = new Questions(host, active, (connection, folders, change) => {
    if (!saved || !currentAccess()) throw new Error('Access changed');
    saved = save(host, connection, { ...saved, folders }, change, renew(false, saved.briefing), saved.writing);
    briefs.reset();
    cancel();
    return saved;
  }, persisted, memory);

  function cancel() {
    generation++;
    pending = null;
  }

  function currentAccess() {
    return !stopped && !removal && !!saved && savedVault === host.vaultId() && JSON.stringify(load(host)) === JSON.stringify(saved);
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
    memory,
    briefs,
    get waitingForDecision() { return 0; },
    get vaultId() { return host.vaultId(); },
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
        if (vault === savedVault) {
          if (sameGrant(saved, access)) saved = access;
          else {
            saved = null;
            untrack?.();
            untrack = undefined;
          }
        }
        questions.reset(saved ? 'reload' : 'all');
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
      if (pending?.seen !== seen || pending.vault !== host.vaultId()) return;
      const config = pending.access?.briefing;
      return { grants: grantsFor(pending.access), schedule: validSchedule(config) ? { ...config } : undefined,
        writing: pending.access?.writing && { ...pending.access.writing } };
    },
    cancel,
    async confirm(seen: Review, choice: Grants, enableBriefs = false, enableWriting = false) {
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
      if (access?.questions && (!enableBriefs || validSchedule(access.briefing)) && (!enableWriting || access.writing)
        && access.connection === connection.id && access.model === connection.model && access.recipient === connection.recipient
        && access.memory === grants.memory && access.log === grants.log
        && JSON.stringify(distinctFolders(access.folders).sort()) === JSON.stringify(distinctFolders(grants.folders).sort())) {
        if (saved && savedVault === vault) {
          cancel();
          briefs.resume();
          return true;
        }
        saved = access;
      } else {
        const writing = access?.writing ?? (enableWriting && host.memory ? {
          id: crypto.randomUUID(), memory: true, log: true, ...(!access ? { first: true as const } : {})
        } : undefined);
        saved = save(host, connection, grants, undefined, renew(enableBriefs, access?.briefing), writing);
      }
      const switched = savedVault !== vault;
      if (switched) { untrack?.(); untrack = undefined; }
      savedVault = vault;
      memory.reset();
      untrack ??= host.tasks?.track();
      questions.reset(switched ? 'all' : 'plan');
      briefs.reset();
      cancel();
      return true;
    },
    async remove(onBlocked?: () => void) {
      if (stopped || savedVault !== host.vaultId() || (!persisted() && removal !== 'retry')) return;
      cancel();
      saved = null;
      removal = 'pending';
      memory.reset();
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
    stop() { stopped = true; memory.reset(); briefs.stop(); untrack?.(); questions.stop(); cancel(); }
  };
}

export type Bot = ReturnType<typeof controller>;
