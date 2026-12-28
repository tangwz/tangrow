import { decisionSpans } from './decision';
import { digest } from './chat';
import { decisionText, journalEntry, journalValue } from './memory-fact';
import type { ChangeSetRecord, EngineHost } from './types';
import { WriteConflict } from './apply';

export const events = {
  added: ['Added a line to Your rules', '在你定的里加了一行'],
  edited: ['Edited memory', '修改记忆'],
  removed: ['Removed a memory entry', '删除记忆条目'],
  undone: ['Undid a memory change', '撤销记忆修改'],
  scheduled: ['Changed a task plan', '修改任务计划'],
  deadline: ['Changed a task deadline', '修改任务截止日期'],
  completed: ['Completed a task', '完成任务'],
  later: ['Moved a task to Later', '任务移到以后'],
  taskUndo: ['Undid a task change', '撤销任务修改'],
  cardUndo: ['Undid card extraction', '撤销卡片提炼'],
  filingUndo: ['Undid filing', '撤销笔记归位'],
  filingPartialUndo: ['Partially undid filing', '部分撤销笔记归位'],
  projectUndo: ['Undid project completion', '撤销项目完成'],
  ignored: ['Stopped following a task', '停止跟进一件任务'],
  returned: ['Prepared an assignment draft', '交回交办草稿'],
  collected: ['Saved a draft to the vault', '收进成果草稿'],
  assignmentUndo: ['Undid an assignment', '撤销交办'],
  statement: ['Confirmed a work habit', '明确了一项工作习惯'],
  lookup: ['Main thread lookup', '主线查找'],
  decided: ['Confirmed a work decision', '明确了一项工作决定'],
  decision: ['Answered an assignment question', '回答了交办问题'],
  learned: ['Added memory', '新记'],
  merged: ['Merged memory', '合并记忆'],
  corrected: ['Replaced memory', '顶掉'],
  retired: ['Retired an old entry and added memory', '移出旧条并新记'],
  reverted: ['Undid recorded memory', '撤销自动记忆'],
  brief: ['Prepared a brief', '准备简报']
} as const;
export interface JournalEvent {
  id: string;
  path: string;
  grant: string;
  day: string;
  time: string;
  event: keyof typeof events;
  value?: string;
  previous?: string;
  scope?: string;
  lookup?: { notes: number; steps: number };
}

const recorded: JournalEvent['event'][] = ['learned', 'merged', 'corrected', 'retired', 'reverted'];
const receipt = / · ([a-f0-9]{8}|[a-f0-9]{32})$/u;
const timestamp = /^- (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3} /u;

export function journalTag(scope: string, day: string, line: string) {
  return ' · tangrow_bot_log:v1:' + digest(JSON.stringify([scope, day, line]));
}

export function journalLine(text: string): { line: string; tag?: string; project?: string; id?: string; habit?: boolean } | undefined {
  const tag = / · tangrow_bot_log:v1:[a-f0-9]{64}(?=(?: · (?:[a-f0-9]{8}|[a-f0-9]{32}))?$)/u.exec(text)?.[0];
  const line = tag ? text.replace(tag, '') : text;
  if (/tangrow_bot_(?:log|project)/iu.test(line)) return;
  const id = receipt.exec(line)?.[1];
  const body = line.replace(timestamp, '').replace(receipt, '');
  const labels = recorded.flatMap(key => events[key]);
  const label = labels.find(name => body.startsWith(name + ' · '));
  const detail = label ? body.slice(label.length + 3) : body;
  const parts = detail.split(/(?:\u9879\u76ee|Project)\s*·\s*/iu);
  if (parts.length > 1) {
    if (!tag || !timestamp.test(line) || parts.length !== 2 || parts[0] || detail.includes('->')) return;
    const named = /^([^:\uFF1A\u2192]+)(?::[ \t]+|\uFF1A[ \t]*)([^:\uFF1A\u2192]+)$/u.exec(parts[1]!);
    if (!named?.[1]?.trim() || !named[2]?.trim()) return;
    return { line, tag, project: named[1].trim() };
  }
  if (!label) return tag || labels.some(name => body.includes(name + ' · ')) ? undefined : { line };
  if (!id || !timestamp.test(line)) return;
  const values = detail.split(/(?:^| · )(?:Previously: |\u539f\u6765\u662f\uff1a)/u).filter(Boolean).map(journalEntry);
  if (!values.length || values.length > 2 || values.some(value => !value)) return;
  return { line, id, tag, habit: values.every(value => value!.topic !== 'example') };
}

export function habitSources(lines: { text: string }[]) {
  const sources = new Map<string, boolean>();
  for (const { text } of lines) {
    const id = receipt.exec(text)?.[1];
    if (id?.length !== 32 || !timestamp.test(text)) continue;
    const body = text.replace(timestamp, '').replace(receipt, '');
    sources.set(id, !sources.has(id) && events.statement.some(label => label === body));
  }
  return sources;
}

/** No model output, conversation, note title, tag or arbitrary Markdown can enter a fact. */
export async function writeJournal(host: EngineHost, input: JournalEvent) {
  const { path, grant, day, time, event } = input;
  if (typeof input.id !== 'string' || !/^(?:[a-f0-9]{8}|[a-f0-9]{32})$/u.test(input.id) || !/^\d{4}-\d\d-\d\d$/u.test(day) || new Date(day).toISOString().slice(0, 10) !== day
    || !path.endsWith('/' + day + '.md') || !/\/Bot (?:日志|log)\/[^/]+$/u.test(path)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}$/u.test(time) || !Object.hasOwn(events, event)) throw new WriteConflict();
  const en = path.includes('/Bot log/');
  const recordedEvent = recorded.includes(event);
  const value = recordedEvent && journalValue(input.value);
  const previous = recordedEvent && journalValue(input.previous);
  const detail = (value ? ' · ' + value : '') + (previous ? (en ? ' · Previously: ' : ' · 原来是：') + previous : '');
  let counts = '';
  if (event === 'lookup') {
    if (!input.lookup) throw new WriteConflict();
    const { notes, steps } = input.lookup;
    if (!Number.isSafeInteger(notes) || notes < 0 || !Number.isSafeInteger(steps) || steps < 1) throw new WriteConflict();
    counts = en ? ' · ' + notes + (notes === 1 ? ' note' : ' notes') + ' · ' + steps + (steps === 1 ? ' step' : ' steps')
      : ' · ' + notes + ' 篇笔记 · ' + steps + ' 步';
  }
  const line = '- ' + time + ' ' + events[event][en ? 0 : 1] + counts + detail;
  const suffix = ' · ' + input.id;
  const tag = detail && typeof input.scope === 'string' ? journalTag(input.scope, day, line + suffix) : '';
  const fact = line + tag + suffix;
  if (!host.allowMemory?.(path, null, grant, true)) throw new WriteConflict();
  const current = await host.read(path);
  const allowed = () => !!host.allowMemory?.(path, current, grant, true);
  if (!allowed()) throw new WriteConflict();
  // Delivery also covers retries where only a dirty editor contains the event.
  // Do not release the durable queue entry until every view agrees with disk.
  const persist = async (expected: string) => {
    const permitted = () => !!host.allowMemory?.(path, expected, grant, true);
    if ((host.saveTask && !await host.saveTask(path, expected, permitted)) || !permitted()) throw new WriteConflict();
  };
  if (current === null) {
    const heading = en ? 'What happened today' : '今天发生的事';
    const recorded = en ? 'Recorded' : '记下的';
    const created = '---\ntangrow_bot_log: ' + day + '\n---\n## ' + heading + '\n'
      + (recordedEvent ? '' : fact + '\n') + '\n## ' + recorded + '\n' + (recordedEvent ? fact + '\n' : '');
    await host.create(path, created, allowed);
    return persist(created);
  }
  const { fields, body } = host.split(current);
  if (String(fields?.tangrow_bot_log) !== day || !current.endsWith(body) || /<!--|%%|^\s*(?:~~~|```)|^ {0,3}(?:=+|-+)[ \t]*\r?$/mu.test(body)) throw new WriteConflict();
  const rows = body.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const section = recordedEvent ? /^## (?:记下的|Recorded)$/u : /^## (?:今天发生的事|What happened today|Today's events)$/u;
  const headings = rows.flatMap((row, i) => section.test(row.trimEnd()) ? [i] : []);
  if (headings.length !== 1) throw new WriteConflict();
  let end = headings[0]! + 1;
  while (end < rows.length && !/^ {0,3}#+(?:\s|$)/u.test(rows[end]!)) end++;
  // The short visible receipt disambiguates separate events in one millisecond.
  if (rows.slice(headings[0]! + 1, end).some(row => row.startsWith('- ' + time + ' ') && row.trimEnd().endsWith(' · ' + input.id))) return persist(current);
  while (end > headings[0]! + 1 && !rows[end - 1]!.trim()) end--;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  rows.splice(end, 0, (rows[end - 1]!.endsWith('\n') ? '' : eol) + fact + eol);
  const next = current.slice(0, current.length - body.length) + rows.join('');
  if (!await host.replace(path, current, next, allowed)) throw new WriteConflict();
  await persist(next);
}

export interface JournalDelivery {
  (event: JournalEvent['event']): Promise<void>;
  token: string;
  make(event: JournalEvent['event'], source?: { day: string; id: string }): JournalEvent | undefined;
  send(row: JournalEvent): Promise<void>;
}

// Stage events with the status transition itself. Delivery can happen later.
export function* completionEvents(record: ChangeSetRecord, previous: ChangeSetRecord): Generator<JournalEvent['event']> {
  // Each approved card or filing is one receipt, even when it writes several files.
  // Only the final checkpoint knows which writes were kept after conflicts or a restart.
  if (record.taskId === 'distill-cards' || record.taskId === 'para-file' || record.taskId === 'complete-project') {
    if (record.state !== 'undone' || previous.state === 'undone') return;
    const results = record.changes.map(change => record.items[change.id]?.undo);
    if (!results.includes('done')) return;
    if (record.taskId === 'distill-cards') yield 'cardUndo';
    else if (record.taskId === 'complete-project') yield 'projectUndo';
    else yield results.includes('skipped') ? 'filingPartialUndo' : 'filingUndo';
    return;
  }
  for (const change of record.changes) {
    const item = record.items[change.id];
    const before = previous.items[change.id];
    if (item?.undo === 'done' && before?.undo !== 'done') {
      if (change.kind === 'edit-task') yield 'taskUndo';
      else if (change.kind === 'update-bot-memory') yield change.fact ? 'reverted' : 'undone';
    } else if (item?.status === 'done' && before?.status !== 'done') {
      if (change.kind === 'update-bot-memory') {
        // A capacity merge preserves the whole old decision as the first clause.
        // Keep the original stored edit format, including for resumed writes.
        const old = change.fact?.action === 'corrected' && change.original && decisionText(change.original);
        const next = old && change.replacement && decisionText(change.replacement);
        // A comma followed by a room or time only refines the same decision.
        const prior = old && decisionSpans(old);
        if (prior && next && (next.startsWith(old + '，') || next.startsWith(old + ', '))
          && (decisionSpans(next)?.length ?? 0) > prior.length) yield 'merged';
        else yield change.fact?.action ?? (!change.original ? 'added' : !change.replacement ? 'removed' : 'edited');
      } else if (change.kind === 'edit-task') {
        const edit = change.edit;
        if (edit.kind === 'date') yield edit.marker === '⏳' ? 'scheduled' : 'deadline';
        else if (edit.kind === 'status' && edit.done) yield 'completed';
        else if (edit.kind === 'tag' && edit.present) yield 'later';
      }
    }
  }
}
