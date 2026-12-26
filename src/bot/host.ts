/** Only capabilities explicitly supplied by the plugin are available to Bot. */
export interface BotHost {
  /** Obsidian scopes local storage to this device and vault. */
  loadLocal(key: string): unknown;
}
