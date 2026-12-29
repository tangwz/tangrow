import { accessibleProject } from './access';
import type { FirstStep, FirstSteps } from './first';
import { taskKey } from './setup';
import { collected, tagged, type Collect, type Row } from '../engine/assignment';
import { stageTrial, type TrialEvent } from './storage/trial-counts';
import type { Draft } from './drafts';
import type { BotHost } from './host';
import type { Delegate } from './delegate';
import { parseTaskDisplay } from '../task-display';
import { isLater, taskList } from '../task-lists';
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

// Only follow approved date and optional Later edits with exact before/after receipts. A manual
// replacement at the same coordinates must not inherit the next step.
export function scheduledRow(host: BotHost, row: Row, later?: string, receipts = host.ui?.tasks?.list() ?? []): Row {
  const accepted = (edit: import('../task-edit').TaskEdit) => edit.kind === 'date'
    || (edit.kind === 'tag' && edit.tag === later && edit.present);
  let original = row.original;
  for (const receipt of [...receipts].reverse()) {
    if (receipt.state !== 'undone') continue;
    for (const { change, paused, skipped } of receipt.edits) {
      if (!paused && !skipped && accepted(change.edit) && change.target === row.path
        && change.line === row.line && change.replacement === original) original = change.original;
    }
  }
  for (const receipt of receipts) {
    if (receipt.state !== 'applied') continue;
    for (const { change, paused, skipped } of receipt.edits) {
      if (!paused && !skipped && accepted(change.edit) && change.target === row.path
        && change.line === row.line && change.original === original) original = change.replacement;
    }
  }
  return original === row.original ? row : { ...row, original };
}

export function scheduledDraft(host: BotHost, draft: Draft, original: string, receipts?: ReturnType<import('./host').TaskCards['list']>) {
  const { path, line, after } = draft.patch;
  const active = draft.filedLine ?? after;
  return scheduledRow(host, { path, line, original: original === active ? draft.scheduled ?? original : original }, undefined, receipts);
}

export function scheduledFirst(host: BotHost, step: FirstStep) {
  return scheduledRow(host, { ...step.row, original: step.scheduled ?? step.row.original });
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
  constructor(private host: BotHost, private delegate: Delegate, readonly splits: import('./split').Splits,
    readonly first: FirstSteps, private active: () => boolean, readonly trial?: import('./trial').Trial) {}
  firstFor(anchor?: string) {
    if (!this.active() || !this.first.list.length) return [];
    const index = this.host.index();
    if (!index.ready) return [];
    // Ordinary conversations carry the project note path, while lookup
    // scopes use the project directory. Match either canonical anchor.
    const target = anchor && index.projects.find(p => p.path === anchor || p.notePath === anchor);
    const project = target && accessibleProject(index, target.path);
    if (anchor && !project) return [];
    const live = new Map(this.delegate.candidates('').map(row => [taskKey(row), row]));
    const assigned = new Set(this.delegate.list.flatMap(d => {
      const current = live.get(taskKey(d.patch));
      return current && [d.patch.after, d.filedLine].some(original => original
        && sameRow(current, scheduledDraft(this.host, d, original))) ? [taskKey(current)] : [];
    }));
    return this.first.list.flatMap(step => {
      const row = scheduledFirst(this.host, step);
      const key = taskKey(row);
      const current = live.get(key);
      if (!current || !sameRow(current, row) || assigned.has(key) || tagged(row.original, this.delegate.tag) === row.original
        || (project && !project.tasks.some(r => taskKey(r) === key))) return [];
      const group = this.splits.group(row);
      if (group && (!group.first || group.dismissed)) return [];
      const progress = group && this.splits.progress(group);
      return [{ step, row, group, progress }];
    });
  }
  changeFirst(step: FirstStep, action: 'remove' | 'replace' | 'undo', text?: string) {
    if (!this.firstFor().some(s => s.step.version === step.version && !s.group)) throw new Error('Expired');
    return this.splits.exclusive(async () => {
      if (this.splits.group(step.row)) throw new Error('Expired');
      return this.first.change(step, action, text);
    });
  }
  async validFirst(step: FirstStep) {
    return await this.first.current(step.version) && this.firstFor().some(s => s.step.version === step.version && !s.step.removed);
  }
  completed(d: Draft) {
    if (!this.active() || (d.state !== 'returned' && d.state !== 'filed')) return false;
    const original = d.state === 'filed' ? d.filedLine : d.patch.after;
    if (!original) return false;
    const row = scheduledDraft(this.host, d, original);
    const line = this.host.checkedChild?.(row.path, row.line);
    const match = line && TASK_LINE.exec(line);
    const expected = TASK_LINE.exec(row.original);
    return !!match && !!expected && /^[xX]$/u.test(match[2]!) && match[1] === expected[1]
      && line.slice(match[1]!.length + 1) === row.original.slice(expected[1]!.length + 1);
  }
  row(d: Draft) { return scheduledDraft(this.host, d, d.relay!.row.original); }
  get list() {
    if (!this.active()) return [];
    const items = this.delegate.list;
    const candidates = items.filter(item => available(items, item) && item.patch.tag === this.delegate.tag);
    if (!candidates.length) return [];
    const rows = this.delegate.candidates('');
    return candidates.filter(d => {
      const expected = this.row(d);
      return rows.some(row => sameRow(row, expected));
    });
  }
  displayStep(d: Draft): Step | undefined {
    const group = d.relay && this.splits.group(d.relay.row);
    if (group?.first && this.splits.progress(group) === 1) return group.dismissed ? undefined : { owner: 'done', text: '' };
    return d.relay?.next;
  }
  canSchedule(d: Draft) { return this.canScheduleLine(this.row(d).original); }
  canScheduleLine(original: string) {
    const label = TASK_LINE.exec(original)?.[4];
    return !!label && !isLater({ display: parseTaskDisplay(label) }, this.host.index().laterTag);
  }
  isToday(d: Draft) {
    const row = this.row(d);
    const item = this.host.taskItems?.().find(i => i.path === row.path && i.line === row.line);
    return item && taskList(item, new Date(this.host.today() + 'T12:00:00'), this.host.index().laterTag) === 'today';
  }
  async change(d: Draft, action: 'replace' | 'remove' | 'undo' | 'hide' | 'show' | 'now', text = '', self = false) {
    if (!this.list.includes(d)) throw new Error('Expired');
    const relay = d.relay!;
    const updated: Relay = { ...relay, version: crypto.randomUUID(), hidden: false };
    if (action === 'hide' || action === 'show' || action === 'now') updated.hidden = action !== 'show';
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
    const id = d.id;
    const events: TrialEvent[] = [];
    if (action === 'now') events.push({ kind: 'accept', id });
    if (action === 'replace') {
      const same = updated.next?.text === relay.next?.text && updated.next?.owner === relay.next?.owner;
      events.push({ kind: same ? 'keep' : 'edit', id });
    }
    if (action === 'remove') events.push({ kind: 'reject', id });
    if (action === 'undo') events.push({ kind: 'restore', id });
    return this.delegate.updateRelay(d, updated, store => stageTrial(store, this.host.today(), events));
  }
  async start(d: Draft) {
    if (!this.list.includes(d) || d.relay?.next?.owner !== 'bot' || d.relay.hidden || !this.host.handoffPreview) throw new Error('Expired');
    await this.host.handoffPreview(this.row(d), 'relay');
  }
  async plan(d: Draft, when: 'today' | 'tomorrow' | 'done') {
    if (!this.list.includes(d) || !this.host.ui?.tasks || (when !== 'done' && !this.canSchedule(d))) throw new Error('Expired');
    const row = this.row(d);
    const match = TASK_LINE.exec(row.original)!;
    await this.host.ui.tasks.submit({ ...row, ...(when === 'done' ? {} : { relaySchedule: true }), status: match[2]!, label: match[4]!,
      edit: when === 'done' ? { kind: 'status', done: true }
        : { kind: 'date', marker: '⏳', date: after(this.host.today(), when === 'today' ? 0 : 1) } });
  }
}
