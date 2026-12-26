import type { BotHost } from './host';
import { connections, permitted, preview, review, type Review, type Source } from './setup';
import { clear, load, save, type Grants } from './store';

export function createBot(input: BotHost | null) {
  if (!input) return null;
  const host = input;
  let saved = load(host);
  let generation = 0;
  let pending: Review | null = null;
  let removing = false;
  let stopped = false;

  function cancel() {
    generation++;
    pending = null;
  }

  function authorized() {
    return !stopped && !removing && !!saved && connections(host).some(c =>
      c.id === saved?.connection && c.recipient === saved.recipient && c.model === saved.model);
  }

  return {
    get established() { return saved !== null; },
    get grants(): Grants | null {
      if (!saved) return null;
      const { connection, folders, memory, log } = saved;
      return { connection, folders: [...folders], memory, log };
    },
    authorized,
    permits(source: Source, selected?: readonly string[]) {
      return !!saved && authorized() && permitted(host, saved, source, selected);
    },
    preview: () => preview(host),
    async review() {
      cancel();
      const ticket = generation;
      const result = await review(host);
      if (generation === ticket && !stopped && !removing) pending = result;
      return result;
    },
    cancel,
    async confirm(seen: Review, choice: Grants) {
      if (pending !== seen || stopped || removing || seen.loading) return false;
      const selected = seen.connections.find(c => c.id === choice.connection);
      if (!selected || choice.folders.some(folder => !seen.folders.some(f => f.path === folder))) return false;
      const current = await review(host);
      if (pending !== seen || JSON.stringify(current) !== JSON.stringify(seen)) return false;
      saved = save(host, selected, choice);
      cancel();
      return true;
    },
    async remove() {
      if (stopped || !saved || removing) return;
      cancel();
      removing = true;
      try {
        await clear(host);
        saved = null;
      } finally { removing = false; }
    },
    stop() { stopped = true; cancel(); saved = null; }
  };
}

export type Bot = NonNullable<ReturnType<typeof createBot>>;
