import type { BotHost } from './host';
import { withStore } from './threads';
import { memoryFile, memoryNames, memorySections, plainMemoryText } from '../memory-format';
import type { Authorization } from './store';
import type { MemoryRequest } from '../engine/types';

export function notebookPaths(host: BotHost, day = host.today()) {
  const index = host.index();
  const folder = index.exclusions.supportFolder;
  if (!folder || !memoryFile(folder + '/Bot memory.md')) throw Error('Companion folder unavailable');
  const paths = new Set(index.notes.map(n => n.path));
  const preferZh = host.ui?.language() !== 'en';
  const choose = (zh: string, en: string) => {
    const first = folder + '/' + (preferZh ? zh : en);
    const other = folder + '/' + (preferZh ? en : zh);
    return paths.has(other) && !paths.has(first) ? other : first;
  };
  const memory = choose('Bot 记忆.md', 'Bot memory.md');
  const log = choose('Bot 日志/' + day + '.md', 'Bot log/' + day + '.md');
  return { memory, log, folder: log.slice(0, log.lastIndexOf('/')), zh: memoryFile(log)!.zh };
}

const pendingKey = 'log-pending';
type Event = MemoryRequest & { id: string; prepared?: true; receipt?: true };
type Contents = { facts?: string[]; changes?: string[]; review?: true };

export function plainFact(text: string) {
  return text.replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/gu, (_, path: string) => path.split('/').at(-1)!.replace(/\.md$/iu, ''))
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/https?:\/\/\S+|obsidian:\S+/giu, '')
    .replace(/[<>#\[\]]|%{2,}/gu, '').replace(/\s+/gu, ' ').trim();
}

export class JournalLog {
  private writes = Promise.resolve();
  private waiting = new Map<string, Event>();
  private waitingVault?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  failed = false;

  constructor(private host: BotHost, private active: () => Authorization | null) {}

  get enabled() { return !!this.active()?.writing?.log && !!this.host.memory; }

  reset() {
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    const authority = this.active()?.writing?.id;
    if (!authority || this.host.vaultId() !== this.waitingVault) this.waiting.clear();
    else for (const [key, item] of this.waiting) if (item.authority !== authority) this.waiting.delete(key);
    this.failed = !!this.waiting.size;
  }

  start() {
    if (this.enabled) void this.flush();
  }

  private async queue(current: () => boolean, change: (events: Event[]) => Event[]) {
    let result: Event[] = [];
    await withStore(this.host, 'readwrite', store => {
      const read = store.get(pendingKey);
      read.onsuccess = () => {
        if (!current() || read.result !== undefined && !Array.isArray(read.result)) { store.transaction.abort(); return; }
        const previous = read.result as Event[] | undefined;
        result = change(previous ?? []);
        if (result.length) store.put(result, pendingKey);
        else if (previous) store.delete(pendingKey);
      };
    }, undefined, current);
    return result;
  }

  private async deliver(item: Event, authority: string, current: () => boolean) {
    if (item.authority !== authority || item.edit.type !== 'log') throw Error('Log access changed');
    if (!item.prepared) {
      const file = memoryFile(item.target);
      if (!file?.day || file.day !== item.edit.day || file.folder !== this.host.index().exclusions.supportFolder) throw Error('Folder changed');
      const log = await this.host.read(item.target);
      if (!current()) return;
      const sections = memorySections(log?.body.split(/\r?\n/u) ?? []);
      const names = memoryNames(file.zh);
      const facts = !file.zh && !sections?.has(names.facts) ? "Today's events" : names.facts;
      const counted = (rows: string[], section: string) => {
        const before = sections?.get(section)?.rows.map(row => row.raw) ?? [];
        return rows.flatMap(row => [row, ...before.filter(line => line === row)]);
      };
      const edit = { ...item.edit, facts: counted(item.edit.facts, facts), changes: counted(item.edit.changes, names.changes) };
      const latest = await this.queue(current, prior => prior.map(e => e.id === item.id && !e.prepared ? { ...e, prepared: true, edit } : e));
      const pending = latest.find(e => e.id === item.id);
      if (!pending) return;
      item.edit = pending.edit;
    }
    if (!current()) return;
    await this.host.memory!.submit({ authority, target: item.target, edit: item.edit });
    if (current()) await this.queue(current, previous => previous.filter(e => e.id !== item.id));
  }

  private async enqueue(current: () => boolean, dirty: Event[]) {
    await withStore(this.host, 'readwrite', store => {
      const read = store.get(pendingKey);
      const receipts = store.get('log-receipts');
      receipts.onsuccess = () => {
        if (!current() || read.result !== undefined && !Array.isArray(read.result)
          || receipts.result !== undefined && !Array.isArray(receipts.result)) { store.transaction.abort(); return; }
        const queued: Event[] = read.result ?? [];
        const seen: string[] = receipts.result ?? [];
        for (const item of dirty) {
          if (!this.waiting.has(item.id) || seen.includes(item.id) || queued.some(e => e.id === item.id)) continue;
          queued.push(item);
          if (item.receipt) seen.push(item.id);
        }
        if (seen.length) store.put(seen.slice(-2000), 'log-receipts');
        if (queued.length) store.put(queued, pendingKey);
      };
    }, undefined, current);
    for (const item of dirty) this.waiting.delete(item.id);
  }

  private status(ok: boolean) {
    if (!ok && !this.timer) this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, 30000);
    if (this.failed === ok) {
      this.failed = !ok;
      this.host.changed?.();
    }
  }

  private async save(event?: Event) {
    const authority = this.active()?.writing?.id;
    const vault = this.host.vaultId();
    const generation = this.generation;
    const current = () => generation === this.generation && this.host.vaultId() === vault
      && this.enabled && this.active()?.writing?.id === authority;
    if (!current() || !authority || event && event.authority !== authority) return false;
    if (this.waitingVault !== vault) {
      this.waiting.clear();
      this.waitingVault = vault;
    }
    if (event) this.waiting.set(event.id, event);
    const dirty = [...this.waiting.values()].filter(e => e.authority === authority);
    if (dirty.length) {
      try { await this.enqueue(current, dirty); }
      catch { if (current()) this.status(false); return false; }
    }
    if (!current()) return false;
    const run = async () => {
      if (!current()) return false;
      const blocked = new Set<string>();
      try {
        const events = await this.queue(current, prior => prior);
        for (const item of events) {
          if (!current()) return false;
          if (blocked.has(item.target)) continue;
          try { await this.deliver(item, authority, current); }
          catch { blocked.add(item.target); }
        }
      } catch {
        if (current()) this.status(false);
        return false;
      }
      if (current()) this.status(!blocked.size && !this.waiting.size);
      return current() && (event ? !blocked.has(event.target) : !blocked.size);
    };
    const result = this.writes.then(run);
    this.writes = result.then(() => {}, () => {});
    return event?.receipt ? true : result;
  }

  flush() { return this.save(); }

  async append(make: (zh: boolean) => Contents, day = this.host.today(), path?: string, id?: string, at?: number) {
    const authority = this.active()?.writing?.id;
    if (!authority || !this.enabled) return;
    let target: string;
    try { target = path ?? notebookPaths(this.host, day).log; }
    catch {
      this.failed = true;
      this.host.changed?.();
      return;
    }
    const file = memoryFile(target);
    if (!file || file.day !== day) return;
    const data = make(file.zh);
    const now = new Date(at ?? this.host.clock?.now() ?? Date.now());
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
    const stamp = time + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const rows = (items?: string[]) => (items ?? []).map(plainFact).filter(plainMemoryText).map(text => '- ' + stamp + ' ' + text);
    const facts = rows(data.facts);
    const changes = rows(data.changes);
    if (!facts.length && !changes.length && !data.review) return;
    const saved = await this.save({ id: id ?? crypto.randomUUID(), ...(id ? { receipt: true } : {}), target, authority,
      edit: { type: 'log', day, facts, changes, ...(data.review ? { review: true } : {}) } });
    return saved ? { path: target, facts, changes } : undefined;
  }

  fact(zh: string, en: string, id?: string) {
    return this.append(chinese => ({ facts: [chinese ? zh : en] }), this.host.today(), undefined, id);
  }
}
