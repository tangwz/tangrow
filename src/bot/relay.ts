import { collected, type Collect, type Row } from '../engine/assignment';
import type { Draft } from './drafts';
import type { BotHost } from './host';
import type { Delegate } from './delegate';
import { taskList } from '../task-lists';
import { TASK_LINE } from '../task-tools';
import { after } from './follow-up';

export type Step = { owner: 'bot' | 'user'; text: string; edited?: true } | { owner: 'done'; text: '' };
export interface Relay {
  row: Row;
  next?: Step;
  previous?: Step;
  hidden?: boolean;
  version: string;
}

export function suggestion(owner: unknown, text: unknown): Step {
  if ((owner === 'bot' || owner === 'user') && typeof text === 'string' && text.trim()
    && text.length <= 280 && !/[\x00-\x1f\u2028\u2029]/u.test(text)) return { owner, text: text.trim() };
  return { owner: 'done', text: '' };
}

export function filedRelay(item: Draft, output: Collect): Relay | undefined {
  if (output.done) return;
  const { path, line } = item.patch;
  return { row: { path, line, original: collected(item.patch, output) },
    next: item.outcome?.next ?? suggestion(null, null), version: crypto.randomUUID() };
}

export function sameRow(a: Row, b: Row) {
  return a.path === b.path && a.line === b.line && a.original === b.original;
}

// Only the most recent round on this exact row can suggest work. A new
// round consumes the preceding offer in the same transaction as its draft.
export function available(items: Draft[], draft: Draft) {
  const row = draft.relay?.row;
  return !!row && draft.state === 'filed' && items.find(d => d.patch.path === row.path && d.patch.line === row.line) === draft;
}

export class Relays {
  constructor(private host: BotHost, private delegate: Delegate, readonly splits: import('./split').Splits, private active: () => boolean) {}
  get list() {
    if (!this.active()) return [];
    const items = this.delegate.list;
    const candidates = items.filter(item => available(items, item) && item.patch.tag === this.delegate.tag);
    if (!candidates.length) return [];
    const rows = this.delegate.candidates('');
    return candidates.filter(d => rows.some(row => sameRow(row, d.relay!.row)));
  }
  isToday(d: Draft) {
    const row = d.relay!.row;
    const item = this.host.taskItems?.().find(i => i.path === row.path && i.line === row.line);
    return item && taskList(item, new Date(this.host.today() + 'T12:00:00'), this.host.index().laterTag) === 'today';
  }
  async change(d: Draft, action: 'replace' | 'remove' | 'undo' | 'hide' | 'show', text = '', self = false) {
    if (!this.list.includes(d)) throw new Error('Expired');
    const relay = d.relay!;
    const updated: Relay = { ...relay, version: crypto.randomUUID(), hidden: false };
    if (action === 'hide' || action === 'show') updated.hidden = action === 'hide';
    else if (action === 'undo') {
      if (!relay.previous) throw new Error('Expired');
      updated.next = relay.previous;
      delete updated.previous;
    } else {
      if (!relay.next) throw new Error('Expired');
      updated.previous = relay.next;
      if (action === 'remove') delete updated.next;
      else {
        const own = self || /我自己|我来|我先|myself|i['’]ll\b/iu.test(text);
        const next = suggestion(own ? 'user' : 'bot', text);
        if (next.owner === 'done') throw new Error('Invalid step');
        updated.next = { ...next, edited: true };
      }
    }
    return this.delegate.updateRelay(d, updated);
  }
  async start(d: Draft) {
    if (!this.list.includes(d) || d.relay?.next?.owner !== 'bot' || d.relay.hidden || !this.host.handoffPreview) throw new Error('Expired');
    await this.host.handoffPreview(d.relay.row, 'relay');
  }
  async plan(d: Draft, when: 'today' | 'tomorrow' | 'done') {
    if (!this.list.includes(d) || !this.host.ui?.tasks) throw new Error('Expired');
    const row = d.relay!.row;
    const match = TASK_LINE.exec(row.original)!;
    await this.host.ui.tasks.submit({ ...row, status: match[2]!, label: match[4]!,
      edit: when === 'done' ? { kind: 'status', done: true }
        : { kind: 'date', marker: '⏳', date: after(this.host.today(), when === 'today' ? 0 : 1) } });
  }
}
