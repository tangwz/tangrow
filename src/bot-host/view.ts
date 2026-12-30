import { ItemView, Menu, Platform, addIcon, removeIcon, setIcon, type Plugin, type WorkspaceLeaf } from 'obsidian';
import type { AiPanel, ConversationActions } from '../ai-panel';
import type { DraftComposition } from '../draft-composition';
import type { EngineRuntime } from '../engine/runtime';
import type { Locale } from '../types';

interface ViewInputs<Tasks> {
  plugin: Pick<Plugin, 'addStatusBarItem' | 'register' | 'registerView'>;
  workspace(): Pick<Plugin['app']['workspace'], 'getLeavesOfType' | 'ensureSideLeaf' | 'revealLeaf'>;
  observeStatusBar(root: HTMLElement): ResizeObserver | undefined;
  tasks: Tasks;
  legacyCounts(): ReturnType<EngineRuntime['legacyCounts']>;
  dataFile(): string;
  language(): Locale;
  notify(): void;
  subscribe(listener: () => void): () => void;
  chat(view: ItemView, extras: ConversationActions): AiPanel;
  composition: ((field: HTMLTextAreaElement) => DraftComposition) | undefined;
  openSettings(): Promise<void>;
  back(): Promise<void>;
  revealQuote(path: string, quote: string, line?: number): Promise<unknown>;
  openNote(path: string): Promise<unknown>;
}

export function createView<Tasks>(input: ViewInputs<Tasks>) {
  const app = {
    tasks: input.tasks,
    language: input.language,
    refresh: input.notify,
    revealSource: async (path: string, quote?: string, line?: number) => {
      if (quote) await input.revealQuote(path, quote, line);
      else await input.openNote(path);
    }
  };
  return { ...app, ui: {
    ...app, ItemView, setIcon, observeStatusBar: input.observeStatusBar,
    legacyHistory: () => {
      const counts = input.legacyCounts();
      const file = input.dataFile();
      return counts && { ...counts, file };
    },
    status: Platform.isDesktopApp ? () => input.plugin.addStatusBarItem() : undefined,
    menu: (event: MouseEvent, items: { label: string; run(): void }[]) => {
      const menu = new Menu();
      for (const item of items) menu.addItem(row => row.setTitle(item.label).onClick(item.run));
      menu.showAtMouseEvent(event);
    },
    composition: input.composition,
    registerIcon: (id: string, svg: string) => { addIcon(id, svg); input.plugin.register(() => removeIcon(id)); },
    registerView: (type: string, make: (leaf: WorkspaceLeaf) => ItemView) => input.plugin.registerView(type, make),
    leaves: (type: string) => input.workspace().getLeavesOfType(type),
    createLeaf: (type: string) => input.workspace().ensureSideLeaf(type, 'right', { active: true, reveal: false }),
    reveal: (leaf: WorkspaceLeaf) => input.workspace().revealLeaf(leaf),
    chat: input.chat,
    subscribe: input.subscribe,
    openSettings: input.openSettings,
    back: input.back
  } };
}
