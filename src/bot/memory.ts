import { isSetting } from './intent';
import { previousDayKey } from '../model';
import { exclusionReason } from '../engine/context';
import { specialSource } from './access';
import type { projectRenames } from './project-rename';
import type { BotHost } from './host';
import { journal } from './journal-log';
import { memoryContent, plainEntry, rules, sections, template, type MemoryEdit } from '../engine/memory-patch';

export interface MemoryReceipt {
  id: string;
  time: string;
  saved?(): boolean;
  laterRule?: boolean;
  edit?: Pick<MemoryEdit, 'section' | 'line' | 'original' | 'replacement'>;
}

export interface MemoryPort {
  path(day?: string): string;
  inspect?(path: string): { file: object | null; note: ReturnType<BotHost['note']> } | undefined;
  read(path: string, grant: string): Promise<string | null>;
  log(row: import('../engine/journal').JournalEvent): Promise<void>;
  batchLimit?: number;
  submit(path: string, grant: string, edit: MemoryEdit, snapshot: string | null, check?: () => boolean,
    created?: (file: object) => void): Promise<string>;
  owned?(grant: string): import('./facts').Owned[];
  settle?(): Promise<void>;
  fileVersion?(path: string): string | undefined;
  identify?(path: string, id: string, valid: () => boolean,
    remember: (undo: import('../engine/project-note').ProjectIdUndo) => void): Promise<boolean | 'check'>;
  device?(): string;
  persistSource?(row: import('../engine/journal').JournalEvent, body: string, valid: () => boolean): Promise<boolean>;
  sourceStamp?(path: string): string | undefined;
  source?(row: import('../engine/journal').JournalEvent): Promise<string | undefined>;
  receipts(grant: string): MemoryReceipt[];
  failures?(path: string, grant: string, current: string | null): MemoryReceipt[];
  retry?(id: string, path: string, grant: string, current: string | null, check: () => boolean): Promise<boolean>;
  undo(id: string): Promise<boolean>;
  folder(path: string): Promise<void>;
}

export function sourceDate(title: string, raw: string) {
  if (!rules(title)) return /(?:\u4f60\u8bf4\u7684|\u6211\u770b\u5230\u7684|You said|I noticed)(?:.*[^\d-])?((?:\d{4}-)?\d\d-\d\d)[\uff09)]\s*$/u.exec(raw)?.[1];
}

export function memory(host: BotHost, access: (log: boolean) => string | undefined, canOpen: () => boolean,
  renames: ReturnType<typeof projectRenames>) {
  const logs = journal(host, () => access(true));
  const port = host.memory;
  function scope(day?: string) {
    const grant = access(false);
    if (!port || !grant) return;
    const service = port;
    const path = port.path();
    const active = () => access(false) === grant && path === service.path();
    const inspect = () => {
      if (!active() || day && !canOpen()) return;
      const state = service.inspect ? service.inspect(path) : { file: undefined, note: host.note(path) };
      if (!state || state.file && !state.note) return;
      const { note } = state;
      if (note && (specialSource(path, note.exclusions)?.kind !== 'memory' ||
        exclusionReason(path, note.fields, { ...note.exclusions, supportFolder: undefined }))) return;
      const revision = day ? JSON.stringify([note?.revision, dayLogVersion(day)]) : note?.revision;
      return { file: note ? state.file : null, revision };
    };
    return { path, grant, active, inspect };
  }
  async function page(day?: string) {
    const selection = scope();
    const before = selection?.inspect();
    if (!port || !selection || !before) return;
    const service = port;
    const { path, grant, inspect } = selection;
    const originalFile = before.file;
    const authorized = () => {
      const state = inspect();
      return !!state && state.file === originalFile;
    };
    const current = await port.read(path, grant);
    if (!authorized() || service.inspect && (before.file === null) !== (current === null)) return;
    const content = current ?? template(path);
    const groups = sections(content);
    const short = day?.slice(5);
    const sourceRevision = day ? dayLogVersion(day)?.revision : undefined;
    const shortLog = short && groups.some(({ title, rows, start, end }) =>
      rows.slice(start, end).some(raw => sourceDate(title, raw) === short))
      && await resolveLog(short, day).catch(() => null);
    if (!authorized() || day && !canOpen()) return;
    function recordedOn(title: string, raw: string) {
      const date = sourceDate(title, raw);
      return !!date && (date === day || !!shortLog && date === short);
    }
    const history = (current === null ? [] : port.receipts(grant)).map(({ id, time, edit, laterRule }) => {
      const visible = edit && groups.some(group => group.title === edit.section);
      return { id, time, laterRule, edit: visible ? edit : undefined };
    });
    const receipts = history.map(item => item.id);
    const { unconfirmed, disconnects } = renames.review(grant, content, groups, authorized);
    const failures = (service.failures?.(path, grant, current) ?? []).filter(({ edit }) =>
      !day || edit?.original && recordedOn(edit.section, edit.original));
    function editAccess(edit?: MemoryReceipt['edit']) {
      const source = edit?.original && sourceDate(edit.section, edit.original);
      function valid() {
        if (!authorized()) return false;
        if (!day) return true;
        if (!canOpen()) return false;
        if (source === day) return true;
        const log = dayLogVersion(day);
        // Metadata can still describe the previous log while an editor changes its access.
        return source === short && !!shortLog && !!log?.unique && log.path === shortLog && log.revision === sourceRevision;
      }
      async function verify() {
        if (!valid()) return false;
        if (!day || source === day) return true;
        return await resolveLog(day.slice(5), day).catch(() => null) === shortLog && valid();
      }
      return { valid, verify };
    }
    async function retry(id: string) {
      const failed = failures.find(item => item.id === id);
      if (!service.retry || !failed) return false;
      const check = editAccess(failed.edit);
      if (!check.valid() || await service.read(path, grant) !== current || !await check.verify()) return false;
      return service.retry(id, path, grant, current, check.valid);
    }
    function plan(content: string, text: string | null, row?: { title: string; line: number }) {
      if (!authorized() || text && isSetting(text)) return;
      if (!row && text && /(?:简报.{0,6}(?:[0-9一二三四五六七八九十]+点|时间)|每天最多问|周末.{0,4}简报|brief.{0,5}\d{1,2}:\d{2})/iu.test(text)) return;
      const group = sections(content).find(g => row ? g.title === row.title : rules(g.title));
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
      const next = memoryContent(content, edit);
      if (next !== null) return { edit, next };
    }
    function preview(text: string | null, row?: { title: string; line: number }) {
      const proposed = plan(content, text, row);
      if (!proposed) return;
      const { edit } = proposed;
      const { section, original, replacement } = edit;
      const check = editAccess(edit);
      if (!check.valid()) return;
      let consumed = false;
      return { path, section, original, replacement, valid: check.valid, confirm: async () => {
        if (consumed) throw new Error('Access changed');
        consumed = true;
        if (day ? !await check.verify() : !check.valid()) throw new Error('Access changed');
        return service.submit(path, grant, edit, current, check.valid);
      } };
    }
    // Validate the whole list against successive exact snapshots before the
    // first write. Each successful line still has its own normal undo record.
    const batchLimit = service.batchLimit ?? 1;
    function previewMany(lines: string[]) {
      if (!lines.length || lines.length > batchLimit) return;
      const steps: MemoryEdit[] = [];
      let projected = content;
      for (const text of lines) {
        const proposed = plan(projected, text);
        if (!proposed) return;
        steps.push(proposed.edit);
        projected = proposed.next;
      }
      let consumed = false;
      return { section: steps[0]!.section, additions: steps.map(edit => edit.replacement!), confirm: async () => {
        if (consumed || !authorized()) throw new Error('Access changed');
        consumed = true;
        const saved: string[] = [];
        let file = originalFile;
        let snapshot = current;
        for (const edit of steps) {
          try {
            const expected = file;
            const valid = () => {
              const state = inspect();
              return !!state && state.file === expected;
            };
            if (!valid() || await service.read(path, grant) !== snapshot || !valid()) break;
            const next = memoryContent(snapshot ?? content, edit);
            if (next === null) break;
            let created: object | undefined;
            saved.push(await service.submit(path, grant, edit, snapshot, valid,
              snapshot === null ? object => { created = object; } : undefined));
            if (snapshot === null) {
              if (!inspect()) await service.settle?.();
              if (!created || inspect()?.file !== created) break;
              file = created;
            }
            snapshot = next;
          } catch { break; }
        }
        return saved;
      } };
    }
    async function undo(id: string) {
      if (!authorized() || !service.receipts(grant).some(item => item.id === id && !item.laterRule)) return false;
      return service.undo(id);
    }
    return { path, exists: current !== null, groups, recordedOn, dateUnavailable: shortLog === null,
      receipts, history: () => authorized() ? history : [], preview, undo,
      unconfirmed, disconnects, authorized, previewMany, batchLimit, failures: () => authorized() ? failures : [], retry };
  }
  type LogIndex = { revision?: string; today: string; folder: string; paths: Map<string, string>; previous: string };
  let cached: LogIndex | undefined;
  function logIndex() {
    if (!port || !canOpen()) return;
    const revision = host.indexRevision?.();
    const today = host.today();
    if (revision !== undefined && cached?.revision === revision && cached.today === today) return cached;
    const index = host.index();
    if (!index.ready || !index.exclusions.supportFolder) return;
    const { supportFolder: folder, ...rules } = index.exclusions;
    const paths = new Map<string, string>();
    let previous = '';
    for (const note of index.notes) {
      const source = specialSource(note.path, index.exclusions);
      if (source?.kind !== 'log' || exclusionReason(note.path, note.fields, rules)) continue;
      for (const key of [source.date, source.date.slice(5)]) paths.set(key, paths.has(key) ? '' : note.path);
      if (source.date < today && source.date > previous) previous = source.date;
    }
    cached = { revision, today, folder, paths, previous };
    return cached;
  }
  function previousLog() {
    const index = logIndex();
    if (!index) return;
    const { previous: date, today } = index;
    const path = index.paths.get(date);
    if (!path) return;
    return { path, date, yesterday: date === previousDayKey(today) };
  }
  function dayLogVersion(day: string) {
    const index = logIndex();
    const path = index?.paths.get(day);
    if (!index || !path) return;
    const note = host.note(path);
    if (note && !exclusionReason(path, note.fields, { ...note.exclusions, supportFolder: undefined })) {
      return { path, revision: note.revision, unique: index.paths.get(day.slice(5)) === path };
    }
  }
  async function resolveLog(date: string, expectedDay?: string) {
    const index = logIndex();
    const path = index?.paths.get(date);
    if (!index || !path || expectedDay && index.paths.get(expectedDay) !== path) return;
    const revision = expectedDay ? host.note(path)?.revision : undefined;
    const current = await host.read(path);
    const latest = host.note(path);
    if (!latest || logIndex()?.paths.get(date) !== path || latest.exclusions.supportFolder !== index.folder
      || exclusionReason(path, latest.fields, { ...latest.exclusions, supportFolder: undefined })) return;
    if (!current || expectedDay && latest.revision !== revision) return null;
    if (!exclusionReason(path, current.fields, { ...latest.exclusions, supportFolder: undefined })) return path;
  }
  async function logPath(date = host.today(), expectedDay?: string) {
    return await resolveLog(date, expectedDay) ?? undefined;
  }
  return { scope, page, logs, canOpen, logPath, previousLog, path: () => port?.path(), folder: async () => {
    if (!port || !canOpen()) throw new Error('Access changed');
    const path = port.path(host.today());
    await port.folder(path.slice(0, path.lastIndexOf('/')));
  } };
}

export type MemoryPage = NonNullable<Awaited<ReturnType<ReturnType<typeof memory>['page']>>>;
