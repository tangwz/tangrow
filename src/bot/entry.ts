import { Questions } from './questions';
import { briefClock } from './clock';
import { Briefing } from './briefing';
import { schedule, validSchedule } from './scheduler';
import { registerTab } from './view';
import type { BotHost } from './host';
import { connections, distinctFolders, permitted, preview, review, type Review, type Source } from './setup';
import { clear, load, save, type Grants } from './store';

export function createBot(input: BotHost | null) {
  if (!input) return null;
  if (input.platform) input.clock = briefClock(input.platform);
  const bot = controller(input);
  return Object.assign(bot, { tab: input.ui ? registerTab(input.ui, bot) : null });
}

function controller(host: BotHost) {
  const initial = load(host);
  let saved = initial === 'removing' ? null : initial;
  let generation = 0;
  let pending: { seen: Review; snapshot: string } | null = null;
  let removal: 'pending' | 'blocked' | 'retry' | null = initial === 'removing' ? 'retry' : null;
  let stopped = false;
  let untrack = saved?.questions ? host.tasks?.track() : undefined;

  const briefs = new Briefing(host, () => stopped || removal ? null : saved);
  function renew(enable = false) {
    const prior = saved?.briefing;
    if (validSchedule(prior)) return { ...prior, id: crypto.randomUUID() };
    return enable ? schedule(crypto.randomUUID()) : undefined;
  }

  const questions = new Questions(host, () => stopped || removal ? null : saved, (connection, folders, change) => {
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

  function authorized() {
    return !stopped && !removal && !!saved && connections(host).some(c =>
      c.id === saved?.connection && c.recipient === saved.recipient && c.model === saved.model);
  }

  return {
    briefs,
    get waitingForDecision() { return 0; },
    questions,
    get tasks() { return !stopped && !removal && saved?.questions ? host.tasks : undefined; },
    get established() { return saved !== null; },
    get removal() { return removal; },
    get grants(): Grants | null {
      if (!saved) return null;
      const { connection, folders, memory, log } = saved;
      return { connection, folders: [...folders], memory, log };
    },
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
      const result = await review(host);
      if (generation === ticket && !stopped && !removal) pending = { seen: result, snapshot: JSON.stringify(result) };
      return result;
    },
    cancel,
    async confirm(seen: Review, choice: Grants, enableBriefs = false) {
      if (pending?.seen !== seen || stopped || removal || seen.loading || pending.snapshot !== JSON.stringify(seen)) return false;
      const grants = { ...choice, folders: [...choice.folders] };
      const selected = seen.connections.find(c => c.id === grants.connection);
      if (!selected || grants.folders.some(folder => !seen.folders.some(f => f.path === folder))) return false;
      const connection = { ...selected };
      const current = await review(host);
      if (pending?.seen !== seen || pending.snapshot !== JSON.stringify(current)) return false;
      if (JSON.stringify(load(host)) !== JSON.stringify(saved)) return false;
      if (saved?.questions && (!enableBriefs || validSchedule(saved.briefing))
        && saved.connection === connection.id && saved.model === connection.model && saved.recipient === connection.recipient
        && saved.memory === grants.memory && saved.log === grants.log
        && JSON.stringify(distinctFolders(saved.folders).sort()) === JSON.stringify(distinctFolders(grants.folders).sort())) {
        cancel();
        return true;
      }
      saved = save(host, connection, grants, undefined, renew(enableBriefs));
      untrack ??= host.tasks?.track();
      questions.reset();
      briefs.reset();
      cancel();
      return true;
    },
    async remove(onBlocked?: () => void) {
      if (stopped || (!saved && removal !== 'retry')) return;
      cancel();
      saved = null;
      removal = 'pending';
      briefs.reset();
      untrack?.();
      untrack = undefined;
      questions.reset(true);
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
