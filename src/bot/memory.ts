import { memoryFile, memoryText } from '../memory-format';
import type { ChangeSetRecord, MemoryEdit, MemoryRequest } from '../engine/types';
import type { BotHost } from './host';
import { JournalLog, notebookPaths } from './journal-log';
import { setWriting, type Authorization } from './store';

type Learning = Extract<MemoryEdit, { type: 'learn' }>;

function changes(edit: Learning, zh: boolean) {
  const result: string[] = [];
  for (const row of edit.rows) {
    const old = row.before && memoryText(row.before);
    const next = row.after && memoryText(row.after);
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
  constructor(private host: BotHost, private active: () => Authorization | null) {
    this.journal = new JournalLog(host, active);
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
        await this.journal.append(zh => ({ changes: [(undo ? zh ? '撤销 · ' : 'Undid · ' : '') + edit.from + ' → ' + edit.to] }), this.host.today(), undefined, id);
      } else if (edit.type === 'manual') {
        const old = memoryText(edit.row.before!);
        const next = edit.row.after && memoryText(edit.row.after);
        await this.journal.fact((undo ? '撤销 · ' : '') + (next ? '修改记忆' : '删除记忆') + ' · ' + edit.heading + '：' + old + (next ? ' → ' + next : ''),
          (undo ? 'Undid · ' : '') + (next ? 'Edited memory' : 'Deleted memory') + ' · ' + edit.heading + ': ' + old + (next ? ' → ' + next : ''), id);
      }
    }
  }
}
