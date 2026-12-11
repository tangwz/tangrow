import type { App, TAbstractFile } from 'obsidian';

type SettingsAccess = { open: () => void; close: () => void; openTabById: (id: string) => unknown };
type CommandAccess = { commands: Record<string, unknown>; executeCommandById: (id: string) => boolean };

// These optional host features are not part of the published API. Keep them isolated.
export function openNativeSettings(app: App, tab: string): boolean {
  const settings = (app as unknown as { setting?: Partial<SettingsAccess> }).setting;
  if (typeof settings?.open !== 'function' || typeof settings.openTabById !== 'function') return false;
  try {
    settings.open();
    const result = settings.openTabById(tab);
    return result !== false && result !== null;
  } catch { return false; }
}

export function closeNativeSettings(app: App): void {
  const settings = (app as unknown as { setting?: Partial<SettingsAccess> }).setting;
  try { settings?.close?.(); } catch { /* the guide can open above settings */ }
}

export function runNativeCommand(app: App, ids: readonly string[]): boolean {
  const access = (app as unknown as { commands?: Partial<CommandAccess> }).commands;
  if (!access?.commands || typeof access.executeCommandById !== 'function') return false;
  for (const id of ids) {
    if (!Object.hasOwn(access.commands, id)) continue;
    try { if (access.executeCommandById(id)) return true; } catch { return false; }
  }
  return false;
}

type SearchAccess = { getPluginById?(id: string): { enabled?: boolean; instance?: { openGlobalSearch?(query: string): void } } | null };

/** Opens the core search panel with a query. Returns false when this host does not expose it. */
export function openGlobalSearch(app: App, query: string): boolean {
  const plugins = (app as unknown as { internalPlugins?: SearchAccess }).internalPlugins;
  try {
    const search = plugins?.getPluginById?.('global-search');
    if (!search?.enabled || typeof search.instance?.openGlobalSearch !== 'function') return false;
    search.instance.openGlobalSearch(query);
    return true;
  } catch { return false; }
}

export async function revealInFileList(app: App, file: TAbstractFile): Promise<boolean> {
  try {
    const leaf = await app.workspace.ensureSideLeaf('file-explorer', 'left', { active: false });
    const view = leaf.view as unknown as { revealInFolder?: (file: TAbstractFile) => Promise<void> | void };
    if (typeof view.revealInFolder !== 'function') return false;
    await view.revealInFolder(file);
    return true;
  } catch { return false; }
}

export function openActivationSettings(app: App, pluginId: string): boolean {
  if (!openNativeSettings(app, pluginId)) return false;
  window.document.dispatchEvent(new Event('tangrow:open-activation'));
  return true;
}
