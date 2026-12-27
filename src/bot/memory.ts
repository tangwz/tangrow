import { isSetting } from './intent';
import { dateInputValue } from '../task-lists';
import { previousDayKey } from '../model';
import { exclusionReason } from '../engine/context';
import { specialSource } from './access';
import type { BotHost } from './host';
import { journal } from './journal-log';
import { memoryContent, plainEntry, rules, sections, template, type MemoryEdit } from '../engine/memory-patch';

export interface MemoryPort {
  path(day?: string): string;
  read(path: string, grant: string): Promise<string | null>;
  log(row: import('../engine/journal').JournalEvent): Promise<void>;
  submit(path: string, grant: string, edit: MemoryEdit, snapshot: string | null): Promise<string>;
  owned?(grant: string): import('./facts').Owned[];
  settle?(): Promise<void>;
  fileVersion?(path: string): string | undefined;
  device?(): string;
  persistSource?(row: import('../engine/journal').JournalEvent, body: string, valid: () => boolean): Promise<boolean>;
  sourceStamp?(path: string): string | undefined;
  source?(row: import('../engine/journal').JournalEvent): Promise<string | undefined>;
  receipts(grant: string): string[];
  receiptTime?(id: string): string | undefined;
  undo(id: string): Promise<boolean>;
  folder(path: string): Promise<void>;
}

export function memory(host: BotHost, access: (log: boolean) => string | undefined, canOpen: () => boolean) {
  const logs = journal(host, () => access(true));
  const port = host.memory;
  async function page() {
    const token = access(false);
    if (!port || !token) return;
    const grant = token;
    const service = port;
    const path = port.path();
    const current = await port.read(path, grant);
    if (access(false) !== grant || path !== port.path()) return;
    const content = current ?? template(path);
    const groups = sections(content);
    const receipts = port.receipts(grant);
    function preview(text: string | null, row?: { title: string; line: number }) {
      if (text && isSetting(text)) return;
      if (!row && text && /(?:简报.{0,6}(?:[0-9一二三四五六七八九十]+点|时间)|每天最多问|周末.{0,4}简报|brief.{0,5}\d{1,2}:\d{2})/iu.test(text)) return;
      const group = groups.find(g => row ? g.title === row.title : rules(g.title));
      if (!group || (!row && !text) || (text !== null && !plainEntry(text.trim()))) return;
      const line = row?.line ?? group.end;
      const raw = row ? group.rows[line] : null;
      if (row && (!raw?.trim() || line < group.start || line >= group.end)) return;
      const original = raw?.replace(/\r?\n$/u, '') ?? null;
      const prefix = !row && line === group.rows.length && !content.endsWith('\n');
      const ending = raw ? raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : ''
        : prefix ? '' : content.includes('\r\n') ? '\r\n' : '\n';
      const replacement = text === null ? null : (row ? '' : '- ') + text.trim();
      const edit: MemoryEdit = { section: group.title, line, original, replacement, ending, prefix };
      if (memoryContent(content, edit) === null) return;
      let consumed = false;
      return { path, section: group.title, original, replacement, confirm: async () => {
        if (consumed || access(false) !== grant || path !== service.path()) throw new Error('Access changed');
        consumed = true;
        const id = await service.submit(path, grant, edit, current);
        return id;
      } };
    }
    async function undo(id: string) {
      if (access(false) !== grant || !service.receipts(grant).includes(id) || !await service.undo(id)) return false;
      return true;
    }
    return { path, exists: current !== null, groups, receipts, preview, undo,
      time: (id: string) => receipts.includes(id) && access(false) === grant ? service.receiptTime?.(id) : undefined };
  }
  function previousLog() {
    if (!port || !canOpen()) return;
    const index = host.index();
    if (!index.ready || !index.exclusions.supportFolder) return;
    const today = host.today();
    const { supportFolder: _, ...rules } = index.exclusions;
    let date = '';
    let path = '';
    for (const note of index.notes) {
      const source = specialSource(note.path, index.exclusions);
      if (source?.kind !== 'log' || source.date >= today || source.date < date
        || !dateInputValue(source.date) || exclusionReason(note.path, note.fields, rules)) continue;
      path = date === source.date ? '' : note.path;
      date = source.date;
    }
    if (!path) return;
    return { path, date, yesterday: date === previousDayKey(today) };
  }
  async function logPath(date = host.today()) {
    if (!port || !canOpen()) return;
    const index = host.index();
    if (!index.ready) return;
    const { supportFolder, ...rules } = index.exclusions;
    const candidates = index.notes.filter(note => {
      const source = specialSource(note.path, index.exclusions);
      return source?.kind === 'log' && (source.date === date || (date.length === 5 && source.date.endsWith('-' + date)))
        && !exclusionReason(note.path, note.fields, rules);
    });
    if (candidates.length !== 1 || !supportFolder) return;
    const path = candidates[0]!.path;
    const current = await host.read(path);
    const latest = host.note(path);
    if (!current || !latest || !canOpen() || latest.exclusions.supportFolder !== supportFolder
      || exclusionReason(path, current.fields, { ...latest.exclusions, supportFolder: undefined })) return;
    return path;
  }
  return { page, logs, logPath, previousLog, path: () => port?.path(), folder: async () => {
    if (!port || !canOpen()) throw new Error('Access changed');
    const path = port.path(host.today());
    await port.folder(path.slice(0, path.lastIndexOf('/')));
  } };
}

export type MemoryPage = NonNullable<Awaited<ReturnType<ReturnType<typeof memory>['page']>>>;
