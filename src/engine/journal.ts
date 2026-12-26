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
  brief: ['Prepared a brief', '准备简报']
} as const;
export interface JournalEvent {
  id: string;
  path: string;
  grant: string;
  day: string;
  time: string;
  event: keyof typeof events;
}

/** No model output, conversation, note title, tag or arbitrary Markdown can enter a fact. */
export async function writeJournal(host: EngineHost, input: JournalEvent) {
  const { path, grant, day, time, event } = input;
  if (typeof input.id !== 'string' || !/^[a-f0-9]{8}$/u.test(input.id) || !/^\d{4}-\d\d-\d\d$/u.test(day) || new Date(day).toISOString().slice(0, 10) !== day
    || !path.endsWith('/' + day + '.md') || !/\/Bot (?:日志|log)\/[^/]+$/u.test(path)
    || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}$/u.test(time) || !Object.hasOwn(events, event)) throw new WriteConflict();
  const en = path.includes('/Bot log/');
  const fact = '- ' + time + ' ' + events[event][en ? 0 : 1] + ' · ' + input.id;
  if (!host.allowMemory?.(path, null, grant, true)) throw new WriteConflict();
  const current = await host.read(path);
  const allowed = () => !!host.allowMemory?.(path, current, grant, true);
  if (!allowed()) throw new WriteConflict();
  if (current === null) {
    const heading = en ? 'What happened today' : '今天发生的事';
    const recorded = en ? 'Recorded' : '记下的';
    await host.create(path, '---\ntangrow_bot_log: ' + day + '\n---\n## ' + heading + '\n' + fact + '\n\n## ' + recorded + '\n', allowed);
    return;
  }
  const { fields, body } = host.split(current);
  if (String(fields?.tangrow_bot_log) !== day || !current.endsWith(body) || /<!--|%%|^\s*(?:~~~|```)|^ {0,3}(?:=+|-+)[ \t]*\r?$/mu.test(body)) throw new WriteConflict();
  const rows = body.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const headings = rows.flatMap((row, i) => /^## (?:今天发生的事|What happened today|Today's events)$/u.test(row.trimEnd()) ? [i] : []);
  if (headings.length !== 1) throw new WriteConflict();
  let end = headings[0]! + 1;
  while (end < rows.length && !/^ {0,3}#+(?:\s|$)/u.test(rows[end]!)) end++;
  // The short visible receipt disambiguates separate events in one millisecond.
  if (rows.slice(headings[0]! + 1, end).some(row => row.startsWith('- ' + time + ' ') && row.trimEnd().endsWith(' · ' + input.id))) return;
  while (end > headings[0]! + 1 && !rows[end - 1]!.trim()) end--;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  rows.splice(end, 0, (rows[end - 1]!.endsWith('\n') ? '' : eol) + fact + eol);
  if (!await host.replace(path, current, current.slice(0, current.length - body.length) + rows.join(''), allowed)) throw new WriteConflict();
}

/** Capture permissions and the pre-operation items. Enqueue facts only after the
 * exclusive engine operation has finished, since the journal also uses that queue. */
export function captureCompletion(host: EngineHost, previous?: ChangeSetRecord) {
  const journal = host.journal?.();
  if (!journal) return;
  return async (record: ChangeSetRecord) => {
    if (record.state === 'undone') {
      if (record.changes.some(c => record.items[c.id]?.undo === 'done' && previous?.items[c.id]?.undo !== 'done')) {
        await journal(record.taskId === 'edit-task' ? 'taskUndo' : 'undone').catch(() => {});
      }
      return;
    }
    for (const change of record.changes) {
      if (record.items[change.id]?.status !== 'done' || previous?.items[change.id]?.status === 'done') continue;
      if (change.kind === 'update-bot-memory') {
        await journal(!change.original ? 'added' : !change.replacement ? 'removed' : 'edited').catch(() => {});
      } else if (change.kind === 'edit-task') {
        const edit = change.edit;
        const event = edit.kind === 'date' ? edit.marker === '⏳' ? 'scheduled' : 'deadline'
          : edit.kind === 'status' && edit.done ? 'completed' : edit.kind === 'tag' && edit.present ? 'later' : null;
        if (event) await journal(event).catch(() => {});
      }
    }
  };
}
