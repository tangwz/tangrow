import { attribution, memoryFile, memoryText, memoryNames, memorySections, memorySize, plainMemoryText } from '../memory-format';
import { localRecord } from './budget';
import { confirmedDetail, isSetting, preference } from './intent';
import { Learning, renameEvent } from './learning';
import { specialPaths } from './setup';
import { calibration, saveFocus } from './focus';
import { exclusionReason } from '../engine/context';
import type { Change, ChangeSetRecord, MemoryEdit, MemoryRequest, LogIntent } from '../engine/types';
import type { BotHost } from './host';
import { JournalLog, notebookPaths } from './journal-log';
import { firstFocusKey, setWriting, type Authorization } from './store';

type LearnedEdit = Extract<MemoryEdit, { type: 'learn' }>;

function changes(edit: LearnedEdit, zh: boolean) {
  const result: string[] = [];
  for (const row of edit.rows) {
    const old = row.before && memoryText(row.before);
    const next = row.after && memoryText(row.after);
    if (edit.merged && row.before && edit.merged.includes(row.before)) {
      if (next) result.push((zh ? '合并 · ' : 'Merged · ') + edit.heading + (zh ? '：' : ': ') + next
        + (zh ? ' 原来是：' : ' Previously: ') + edit.merged.map(memoryText).join(' ｜ '));
      continue;
    }
    const verb = !next ? zh ? '移出' : 'Removed' : !old ? zh ? '新记' : 'Added'
      : zh ? '顶掉' : 'Replaced';
    const previous = old && next ? (zh ? ' 原来是：' : ' Previously: ') + old : '';
    result.push(verb + ' · ' + edit.heading + (zh ? '：' : ': ') + (next || old) + previous);
  }
  return result;
}

export class Memory {
  readonly journal: JournalLog;
  private ready = false;
  private initialDraft?: ReturnType<typeof calibration>;
  private confirming?: ReturnType<typeof calibration>;
  failed = false;
  pending?: string;
  readonly learning: Learning;
  constructor(private host: BotHost, private active: () => Authorization | null) {
    this.journal = new JournalLog(host, active);
    this.learning = new Learning(host, this);
  }

  get settings() {
    const access = this.active();
    return access?.questions && this.host.memory ? access.writing : undefined;
  }

  get automatic() { return !!this.settings?.memory && !!this.settings.log; }

  allowed(request: MemoryRequest, undo: boolean) {
    const settings = this.settings;
    if (!settings || request.authority !== settings.id) return false;
    if (undo) return request.edit.type !== 'log';
    switch (request.edit.type) {
      case 'log': return settings.log && (!request.edit.review || this.automatic && !!this.active()?.memory && !!this.active()?.log);
      case 'learn':
      case 'rename': return this.automatic;
      case 'manual':
      case 'rules': return true;
      default: return false;
    }
  }

  start() {
    this.ready = true;
    this.journal.start();
  }

  reset() {
    this.initialDraft = undefined;
    this.pending = undefined;
    this.failed = false;
    this.journal.reset();
    if (this.ready) this.journal.start();
  }

  update(kind: 'memory' | 'log', enabled: boolean) {
    const access = this.active();
    if (!access || !this.settings) throw Error('Access changed');
    setWriting(this.host, access, { [kind]: enabled });
    if (kind === 'log' && enabled) this.journal.start();
    this.host.changed?.();
  }

  paths(day?: string) { return notebookPaths(this.host, day); }
  today() { return this.host.today(); }
  hasLog() { return !!this.host.note(this.paths().log); }
  private datedLogs() {
    const index = this.host.index();
    const { supportFolder, ...rules } = index.exclusions;
    return index.notes.flatMap(note => {
      const file = memoryFile(note.path);
      return file?.day && file.folder === supportFolder && !exclusionReason(note.path, note.fields, rules)
        ? [{ path: note.path, day: file.day, rules }] : [];
    }).sort((a, b) => b.day.localeCompare(a.day));
  }
  hasFolder() { return !!this.datedLogs().length; }
  get available() { return !!this.host.memory; }

  initial() {
    const access = this.active();
    if (!access?.writing?.first) throw Error('Access changed');
    if (this.initialDraft?.vault !== this.host.vaultId() || this.initialDraft.access !== firstFocusKey(access)) {
      this.initialDraft = calibration(this.host, access);
    }
    return this.initialDraft;
  }

  async previous() {
    const access = this.active();
    if (!access?.log) return;
    const { logPath: path, logDate: day, rules } = specialPaths(this.host.index(), this.today());
    if (!path || !day) return;
    const log = await this.host.read(path);
    if (!log || exclusionReason(path, log.fields, rules) || this.active() !== access) return;
    let count = 0;
    if (access.memory) {
      const state = await this.read();
      if (!exclusionReason(state.path, this.host.note(state.path)?.fields, rules)) {
        for (const section of state.sections.values()) if (section.heading !== state.names.rules) {
          count += section.rows.filter(row => attribution(row.raw)?.day === day).length;
        }
      }
    }
    if (this.active() === access) return { day, path, count };
  }

  get receipts() {
    const authority = this.settings?.id;
    if (!authority || !this.host.memory) return [];
    const { supportFolder } = this.host.index().exclusions;
    return this.host.memory.receipts().filter(({ record }) => {
      const change = record.changes[0];
      return record.changes.length === 1 && change?.kind === 'update-bot-memory' && change.authority === authority
        && change.edit.type !== 'log' && memoryFile(change.target)?.folder === supportFolder;
    });
  }

  async read() {
    const access = this.active();
    if (!access) throw Error('Access changed');
    const { memory } = this.paths();
    const note = await this.host.read(memory);
    if (this.active() !== access || !note && this.host.note(memory)) throw Error('Memory unavailable');
    const sections = memorySections(note?.body.split(/\r?\n/u) ?? []);
    const zh = memoryFile(memory)!.zh;
    const names = memoryNames(zh);
    if (!sections || note && ![...sections.keys()].some(name => name === names.rules || name === names.about || name.startsWith(names.project))) {
      throw Error('Unrecognized memory');
    }
    const rows = (heading: string) => sections.get(heading)?.rows ?? [];
    const size = memorySize(rows(names.rules).map(row => row.raw));
    const { rules } = specialPaths(this.host.index(), this.today());
    const history = access.memory && !exclusionReason(memory, note?.fields, rules);
    return { path: memory, zh, names, sections, exists: !!note, size, rows, history };
  }

  private submit(target: string, edit: MemoryEdit, authority?: string) {
    if (!authority || authority !== this.settings?.id || !this.host.memory) throw Error('Access changed');
    return this.host.memory.submit({ authority, target, edit });
  }

  async remember(input: string, initial = false) {
    const authority = this.settings?.id;
    if (!authority) return 'consent';
    const lines = input.split(/\r?\n/u).map(text => text.trim()).filter(Boolean);
    if (!lines.length || lines.some(text => isSetting(text) || !plainMemoryText(text))) return 'invalid';
    const memory = await this.read();
    const entries = lines.map(text => '- ' + text);
    if (initial && this.receipts.some(({ record }) => {
      const change = record.changes[0];
      if (change?.kind !== 'update-bot-memory' || change.authority !== authority || change.target !== memory.path
        || change.edit.type !== 'rules' || !change.edit.initial || JSON.stringify(change.edit.lines) !== JSON.stringify(entries)) return false;
      const item = record.items[change.id];
      return item?.status === 'done' && !item.undo
        && entries.every(line => memory.rows(memory.names.rules).filter(row => row.raw === line).length === 1);
    })) return 'saved';
    if (memory.size + memorySize(entries) > 2000) {
      this.pending = input;
      return 'long';
    }
    await this.submit(memory.path, { type: 'rules', lines: entries, ...initial ? { initial: true } : {} }, authority);
    this.pending = undefined;
    return 'saved';
  }

  async edit(path: string, heading: string, row: { raw: string; at: number }, input: string | null) {
    const text = input?.trim();
    if (input !== null && (!plainMemoryText(text) || isSetting(text))) throw Error('Invalid entry');
    const id = this.settings?.id;
    const state = await this.read();
    const matches = state.rows(heading).filter(item => item.raw === row.raw);
    if (state.path !== path || matches.length !== 1) throw Error('Entry changed');
    const after = text ? '- ' + text : null;
    return this.submit(path, { type: 'manual', heading, row: { before: row.raw, at: matches[0]!.at, after } }, id);
  }

  undo(id: string) {
    return this.receipts.some(item => item.record.id === id && item.undoable) && this.host.memory?.undo(id);
  }
  retry(id: string) {
    return this.receipts.some(item => item.record.id === id && item.retryable) && this.host.memory?.retry(id);
  }
  async folder() {
    const access = this.active();
    if (!access) throw Error('Access changed');
    for (const { path, rules } of this.datedLogs()) {
      const current = await (this.host.currentFields?.(path) ?? this.host.read(path));
      if (access !== this.active()) throw Error('Access changed');
      if (current && !exclusionReason(path, current.fields, rules)) return this.host.memory?.folder(path);
    }
    throw Error('Folder not available');
  }

  async first(about?: string, focus?: string) {
    const access = this.active();
    if (!access?.writing?.first) return;
    const initial = this.initial();
    if (this.confirming === initial) throw Error('Calibration pending');
    this.confirming = initial;
    try {
      if (about?.trim()) {
        const result = await this.remember(about, true);
        if (result !== 'saved') return result;
      }
      if (this.active() !== access) throw Error('Access changed');
      await saveFocus(this.host, access, initial, focus, () => this.active() === access);
      if (this.active() !== access) throw Error('Access changed');
      setWriting(this.host, access, { first: undefined });
      this.initialDraft = undefined;
      this.host.changed?.();
      return 'saved';
    } finally {
      if (this.confirming === initial) this.confirming = undefined;
    }
  }

  async command(goal: string, previous?: string) {
    const match = /^\/(?:记住|remember)(?:\s+([\s\S]+))?$/iu.exec(goal.trim());
    if (match) return this.remember(match[1] ?? '');
    if (/^(?:记住|remember)$/iu.test(goal.trim())) {
      const value = this.pending || previous && confirmedDetail(previous);
      return value ? this.remember(value) : 'invalid';
    }
    this.pending = undefined;
    const suggestion = preference(goal);
    if (!suggestion || !this.settings) return;
    const { rule, explicit } = suggestion;
    const authority = this.settings.id;
    const key = 'preference/' + authority;
    let twice = false;
    const now = this.host.clock?.now() ?? Date.now();
    await localRecord<{ rule: string; at: number }[]>(this.host, key, previous => {
      if (this.settings?.id !== authority) return;
      const recent = (previous ?? []).filter(item => now - item.at < 7 * 86400000);
      twice = recent.some(item => item.rule === rule);
      const rest = recent.filter(item => item.rule !== rule);
      return twice || explicit ? rest : [...rest.slice(-29), { rule, at: now }];
    });
    if (this.settings?.id !== authority || !explicit && !twice) return;
    this.pending = rule;
    return explicit ? 'offer' : 'repeat';
  }

  async renamed(root: string, oldPath: string, path: string, folder: boolean) {
    const direct = (value: string) => value.slice(0, value.lastIndexOf('/')) === root && (folder || value.endsWith('.md'));
    if (!this.automatic || !direct(oldPath) || !direct(path)) return;
    const name = (value: string) => value.slice(root.length + 1, folder ? undefined : -3);
    const from = name(oldPath);
    const to = name(path);
    const matches = this.host.index().projects.filter(p => [from, to].some(n => n.normalize().toLowerCase() === p.name.normalize().toLowerCase()));
    const project = matches[0];
    if (matches.length !== 1 || !project || project.status !== 'open' || ![oldPath, path].includes(project.path)) return;
    return this.rename(from, to);
  }

  async rename(from: string, to: string) {
    const id = this.settings?.id;
    if (!id || !this.automatic || from === to || !plainMemoryText(to)) return;
    try {
      const { names, sections, path } = await this.read();
      if (sections.has(names.project + from)) await this.submit(path, {
        type: 'rename', from: names.project + from, to: names.project + to
      }, id);
    } catch { this.failed = true; this.host.changed?.(); }
  }

  private event(change: Change, undo: boolean, zh: boolean) {
    if (change.kind === 'edit-task') {
      const label = { plan: ['计划日期', 'planned date'], due: ['截止日期', 'deadline'],
        later: ['以后标签', 'later tag'], complete: ['完成状态', 'completion'] }[change.action.kind];
      return { facts: [zh ? (undo ? '撤销了任务改动 · ' : '改了任务的') + label[0]
        : (undo ? 'Undid task change · ' : 'Changed task ') + label[1]] };
    }
    if (change.kind !== 'update-bot-memory') return {};
    const { edit } = change;
    const prefix = undo ? zh ? '撤销 · ' : 'Undid · ' : '';
    if (edit.type === 'rules') {
      const text = edit.lines.map(memoryText).join(' · ');
      return { facts: [zh ? (undo ? '撤销了「你定的」里的新增内容：' : '「你定的」里加了：') + text
        : (undo ? 'Undid addition to Your rules: ' : 'Added to Your rules: ') + text] };
    }
    if (edit.type === 'learn') return { changes: changes(edit, zh).map(line => prefix + line) };
    if (edit.type === 'rename') return { changes: [prefix + renameEvent(zh)] };
    if (edit.type !== 'manual') return {};
    return { facts: [prefix + (zh ? edit.row.after ? '修改记忆' : '删除记忆' : edit.row.after ? 'Edited memory' : 'Deleted memory')] };
  }

  async recorded(record: ChangeSetRecord, previous: ChangeSetRecord) {
    const authority = this.settings?.id;
    if (!authority || !this.journal.enabled) return;
    for (const change of record.changes) {
      const item = record.items[change.id];
      const old = previous.items[change.id];
      if (!item || !old || item.status !== 'done') continue;
      if (change.kind !== 'edit-task' && !(change.kind === 'update-bot-memory' && this.allowed(change, true))) continue;
      const rename = change.kind === 'update-bot-memory' && change.edit.type === 'rename';
      if (rename && old.renameLoggedAt !== undefined) item.renameLoggedAt = old.renameLoggedAt;
      const undo = item.undo === 'done' && old.undo !== 'done';
      const intents: LogIntent[] = (item.logIntents ?? []).filter(i => i.authority === authority);
      if (undo || old.status !== 'done') {
        let path: string;
        try {
          path = !undo && change.kind === 'update-bot-memory' && change.edit.type === 'learn'
            ? change.edit.proof.path : this.paths().log;
        } catch { this.failed = true; continue; }
        const at = this.host.clock?.now() ?? Date.now();
        if (rename && !undo) item.renameLoggedAt = at;
        intents.push({ authority, path, undo, at });
      }
      delete item.logIntents;
      for (const intent of intents) {
        if (this.settings?.id !== authority) break;
        const id = JSON.stringify([record.id, record.appliedAt, change.id, intent.undo]);
        const day = memoryFile(intent.path)?.day;
        if (!day || intent.undo && item.undo !== 'done') continue;
        const saved = await this.journal.append(zh => this.event(change, intent.undo, zh), day, intent.path, id, intent.at);
        if (!saved) (item.logIntents ??= []).push(intent);
      }
    }
  }
}
