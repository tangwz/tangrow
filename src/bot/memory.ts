import { memoryFile, memoryText, memoryNames, memorySections, memorySize, plainMemoryText } from '../memory-format';
import { localRecord } from './budget';
import { isSetting, preference } from './intent';
import { Learning } from './learning';
import type { ChangeSetRecord, MemoryEdit, MemoryRequest } from '../engine/types';
import type { BotHost } from './host';
import { JournalLog, notebookPaths } from './journal-log';
import { setWriting, type Authorization } from './store';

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

  paths() { return notebookPaths(this.host); }

  get receipts() {
    return this.settings ? this.host.memory?.receipts() ?? [] : [];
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
    return { path: memory, zh, names, sections, exists: !!note, size, rows };
  }

  private submit(target: string, edit: MemoryEdit, authority?: string) {
    if (!authority || authority !== this.settings?.id || !this.host.memory) throw Error('Access changed');
    return this.host.memory.submit({ authority, target, edit });
  }

  async remember(input: string) {
    const authority = this.settings?.id;
    if (!authority) return 'consent';
    const lines = input.split(/\r?\n/u).map(text => text.trim()).filter(Boolean);
    if (!lines.length || lines.some(text => isSetting(text) || !plainMemoryText(text))) return 'invalid';
    const memory = await this.read();
    const entries = lines.map(text => '- ' + text);
    if (memory.size + memorySize(entries) > 2000) {
      this.pending = input;
      return 'long';
    }
    await this.submit(memory.path, { type: 'rules', lines: entries }, authority);
    this.pending = undefined;
    return 'saved';
  }

  async edit(path: string, heading: string, row: { raw: string; at: number }, input: string | null) {
    const text = input?.trim();
    if (input !== null && (!plainMemoryText(text) || isSetting(text))) throw Error('Invalid entry');
    const after = text ? '- ' + text : null;
    return this.submit(path, { type: 'manual', heading, row: { before: row.raw, at: row.at, after } }, this.settings?.id);
  }

  undo(id: string) { return this.host.memory?.undo(id); }
  retry(id: string) { return this.host.memory?.retry(id); }
  folder() { return this.host.memory?.folder(this.paths().folder); }

  async first(about?: string, focus?: string) {
    const access = this.active();
    if (!access?.writing?.first) return;
    const id = access.writing.id;
    if (about?.trim()) {
      const result = await this.remember(about);
      if (result !== 'saved') return result;
    }
    if (this.active() !== access) throw Error('Access changed');
    if (focus?.trim()) await localRecord<string>(this.host, 'first-focus/' + id, () => this.active() === access ? focus.trim() : undefined);
    if (this.active() !== access) throw Error('Access changed');
    setWriting(this.host, access, { first: undefined });
    this.host.changed?.();
    return 'saved';
  }

  async command(goal: string) {
    const match = /^\/(?:记住|remember)(?:\s+([\s\S]+))?$/iu.exec(goal.trim());
    if (match) return this.remember(match[1] ?? '');
    if (this.pending && /^(?:记住|remember)$/iu.test(goal.trim())) return this.remember(this.pending);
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

  async recorded(record: ChangeSetRecord, previous: ChangeSetRecord) {
    if (!this.journal.enabled) return;
    for (const change of record.changes) {
      const item = record.items[change.id];
      const old = previous.items[change.id];
      if (!item || !old) continue;
      const undo = item.undo === 'done' && old.undo !== 'done';
      if (!undo && (item.status !== 'done' || old.status === 'done')) continue;
      const id = JSON.stringify([record.id, record.appliedAt, change.id, undo]);
      if (change.kind === 'edit-task') {
        const label = { plan: ['计划日期', 'planned date'], due: ['截止日期', 'deadline'],
          later: ['以后标签', 'later tag'], complete: ['完成状态', 'completion'] }[change.action.kind];
        await this.journal.fact((undo ? '撤销了任务改动 · ' : '改了任务的') + label[0], (undo ? 'Undid task change · ' : 'Changed task ') + label[1], id);
      }
      if (change.kind !== 'update-bot-memory' || !this.allowed(change, true)) continue;
      const { edit } = change;
      if (edit.type === 'rules') {
        const text = edit.lines.map(memoryText).join(' · ');
        await this.journal.fact((undo ? '撤销了「你定的」里的新增内容：' : '「你定的」里加了：') + text,
          (undo ? 'Undid addition to Your rules: ' : 'Added to Your rules: ') + text, id);
      } else if (edit.type === 'learn') {
        const day = memoryFile(edit.proof.path)!.day;
        await this.journal.append(zh => ({ changes: changes(edit, zh).map(line => undo ? (zh ? '撤销 · ' : 'Undid · ') + line : line) }),
          undo ? this.host.today() : day, undo ? undefined : edit.proof.path, id);
      } else if (edit.type === 'rename') {
        await this.journal.append(zh => ({ changes: [(undo ? zh ? '撤销 · ' : 'Undid · ' : '') + (zh ? '项目记忆小节已改名' : 'Renamed project memory section')] }), this.host.today(), undefined, id);
      } else if (edit.type === 'manual') {
        await this.journal.fact((undo ? '撤销 · ' : '') + (edit.row.after ? '修改记忆' : '删除记忆'),
          (undo ? 'Undid · ' : '') + (edit.row.after ? 'Edited memory' : 'Deleted memory'), id);
      }
    }
  }
}
