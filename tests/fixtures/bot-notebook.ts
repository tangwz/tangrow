import { IDBFactory } from 'fake-indexeddb';
import { createBot } from '../../src/bot/entry';
import { memoryOperations } from '../../src/engine/memory-operations';
import { dayKey } from '../../src/model';
import { memoryVault } from './bot-memory';
import type { BotHost, BotIndex } from '../../src/bot/host';

export function notebook(app?: Parameters<typeof memoryVault>[0], device?: string) {
  const vault = memoryVault(app, device);
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: [] as string[] };
  const projects: BotIndex['projects'][number][] = [];
  const tasks: BotIndex['tasks'][number][] = [];
  const files = () => vault.app.vault.getMarkdownFiles();
  const flags = vault.flags;
  flags.now = new Date(2026, 11, 27, 11, 22, 33, 123).getTime();
  const host: BotHost = {
    vaultId: () => flags.vault, databases: () => db,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    index: () => ({ ready: true, exclusions, projects, tasks, laterTag: 'later', original: task => '- [ ] ' + task.text,
      notes: files().map(file => ({ path: file.path, modified: file.stat.mtime, fields: vault.host.split(file.content).fields })) }),
    note: path => {
      const file = files().find(f => f.path === path);
      return file && { exclusions, fields: vault.host.split(file.content).fields, revision: String(file.stat.mtime) } || null;
    },
    async read(path) {
      const content = await vault.host.read(path);
      return content === null ? null : vault.host.split(content);
    },
    connections: () => [{ id: 'local', isDefault: true, label: 'Offline', model: 'mock', recipient: 'local' }],
    clock: { desktop: true, now: () => flags.now, quiet: () => false, listen: () => () => {} },
    today: () => dayKey(flags.now)
  };
  let bot: NonNullable<ReturnType<typeof createBot>>;
  function restart() {
    bot?.stop();
    host.memory = memoryOperations(vault.host, vault.restart(), {
      exclusions: () => exclusions, record: (record, previous) => bot.memory.recorded(record, previous),
      parts: (path, heading, rows) => bot.memory.learning.verifiedParts(path, heading, rows),
      enabled: (request, undo) => bot.memory.allowed(request, undo), folder: async () => {}
    });
    bot = createBot(host)!;
    bot.memory.start();
    return bot;
  }
  restart();
  const confirm = async (write = true, memory = true, log = true, briefs = false) =>
    bot.confirm(await bot.review(), { connection: 'local', folders: [], memory, log }, briefs, write);
  return { vault, flags, host, local, files, confirm, projects, tasks, exclusions, restart, get bot() { return bot; },
    get memory() { return bot.memory; }, get journal() { return bot.memory.journal; } };
}
