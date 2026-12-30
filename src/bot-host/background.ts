import { Platform, type App } from 'obsidian';
import type { prepareBackgroundProposal } from '../engine/background-organize';
import type { ContextExclusions } from '../engine/context';
import type { ParaDestination } from '../engine/context-rules';
import type { ObsidianEngineHost } from '../engine/obsidian-host';
import type { PileApproval, pileHistory } from '../engine/pile-approval';
import type { EngineRuntime } from '../engine/runtime';
import type { FocusSession, Locale, Settings } from '../types';

interface BackgroundInputs {
  engine(): Pick<EngineRuntime, 'generating' | 'backgroundBusy' | 'proposals' | 'expired' | 'applyPile'>;
  reader(): Pick<ObsidianEngineHost, 'exists' | 'resolveLink'>;
  cache(): Pick<App['metadataCache'], 'on' | 'offref'>;
  prepare(): typeof prepareBackgroundProposal;
  history(): ReturnType<typeof pileHistory>;
  chatInFlight(): boolean;
  exclusions(): ContextExclusions;
  vaultFingerprint(): string;
  settings(): Pick<Settings, 'cardFolder' | 'inboxFolder' | 'taskOverviewPath'>;
  destinations(): ParaDestination[];
  avoidNames(folder: string): string[];
  language(): Locale;
  alive(): boolean;
  immersiveCapture(): boolean;
  noteImmersion(): boolean;
  focus(): Pick<FocusSession, 'endsAt'> | null;
  lastEditorChange(): number;
  quietMs: number;
}

export function createBackground(input: BackgroundInputs) {
  let lastInput = 0;
  let reconnectedAt: number | undefined;
  const pile = () => Platform.isDesktopApp && globalThis.navigator?.locks ? {
    prepare: input.prepare(),
    busy: () => input.chatInFlight() || input.engine().generating || input.engine().backgroundBusy,
    waiting: () => input.engine().proposals().flatMap(entry => entry.proposal.source === 'bot' && !input.engine().expired(entry)
      ? [{ id: entry.proposal.id, count: 1, created: Date.parse(entry.proposal.createdAt) }] : []),
    exclusions: input.exclusions,
    preparing: async <T>(work: () => Promise<T>) => await navigator.locks.request('tangrow:prepare:' + input.vaultFingerprint(), work),
    exclusive: async <T>(work: () => Promise<T>) => await navigator.locks.request('tangrow:pile:' + input.vaultFingerprint(), work),
    settings: input.settings,
    destinations: input.destinations,
    avoidNames: input.avoidNames,
    exists: (path: string) => input.reader().exists(path),
    resolveLink: (link: string, from: string) => input.reader().resolveLink(link, from),
    language: input.language,
    apply: (approval: PileApproval) => input.engine().applyPile(approval),
    ...input.history()
  } : undefined;
  const automatic = (botIndexReady: () => boolean) => Platform.isDesktopApp ? {
    now: () => new Date(),
    online: () => globalThis.navigator?.onLine,
    reconnectedAt: () => reconnectedAt,
    desktop: () => input.alive() && Platform.isDesktopApp && botIndexReady(),
    quiet: () => input.immersiveCapture() || input.noteImmersion() || !!input.focus() && input.focus()!.endsAt !== null
      || Date.now() - Math.max(lastInput, input.lastEditorChange()) < input.quietMs,
    watch: (tick: () => void, network = false) => {
      const typing = () => { lastInput = Date.now(); };
      const reconnect = () => { reconnectedAt = Date.now(); tick(); };
      const timer = window.setInterval(tick, 15000);
      const ready = input.cache().on('resolved', tick);
      window.addEventListener('focus', tick);
      if (network) {
        window.addEventListener('offline', tick);
        window.addEventListener('online', reconnect);
      }
      document.addEventListener('visibilitychange', tick);
      document.addEventListener('input', typing, true);
      return () => {
        window.clearInterval(timer);
        input.cache().offref(ready);
        window.removeEventListener('focus', tick);
        if (network) {
          window.removeEventListener('offline', tick);
          window.removeEventListener('online', reconnect);
        }
        document.removeEventListener('visibilitychange', tick);
        document.removeEventListener('input', typing, true);
      };
    }
  } : undefined;
  return { pile, automatic };
}
