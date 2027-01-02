import type { TaskEdit } from '../task-edit';
import { TASK_LINE } from '../task-tools';
import { tomorrowLine, type TomorrowResult } from '../task-tomorrow';
import type { Trial } from './trial';
import type { Follow } from './follow-up';
import type { BotHost, TaskCards } from './host';

/** Every other quick answer still waits for approval. */
export async function reviewTask(tasks: TaskCards | undefined, { path, line, raw: original, questionId }: Follow, edit: TaskEdit, current: () => boolean, trial?: Trial) {
  if (!tasks || !current()) return false;
  const match = TASK_LINE.exec(original)!;
  const request = { path, line, original, status: match[2]!, label: match[4]!, edit };
  await tasks.submit(request, questionId ? id => trial?.link(questionId, id) : undefined);
  return true;
}

export class FollowActions {
  private acting = new Set<string>();
  last?: {
    result: TomorrowResult;
    id?: string;
    row: string;
    failed?: () => { path: string; line: number; original: string; replacement?: string } | undefined;
  };

  receipt(tasks?: TaskCards) {
    const id = this.last?.id;
    if (id) return tasks?.list().find(card => card.id === id);
  }

  // A rerender can replace the button while a click is waiting for the engine.
  capture(host: BotHost, tasks: TaskCards | undefined, row: Follow, day: string, current: () => boolean, refresh: () => void, trial?: Trial) {
    const { path, line, raw: original } = row;
    const send = tasks?.planTomorrow;
    const replacement = tomorrowLine(original, day);
    if (!send || !replacement) return;
    const shown = host.followFile?.(path);
    const version = host.note(path)?.revision;
    const valid = () => {
      const now = host.followFile?.(path);
      return !!shown && shown.file === now?.file && shown.revision === now.revision
        && !!version && host.note(path)?.revision === version && current();
    };
    let used = false;
    return async () => {
      if (used || this.acting.has(row.id)) return;
      used = true;
      this.acting.add(row.id);
      let result: TomorrowResult = 'unchanged';
      let id: string | undefined;
      try {
        if (shown && valid()) {
          const question = row.questionId;
          result = await send({ path, line, original, day, revision: shown.revision }, valid, saved => { id = saved; },
            question ? staged => trial?.link(question, staged) : undefined);
        }
        if (!id && (result === 'applied' || result === 'unchanged')) {
          id = tasks.list().reverse().find(card => card.tomorrow === (result === 'applied' ? 'confirmed' : 'unchanged') && card.state === 'applied'
            && card.edits.some(({ change, paused }) => paused === (result !== 'applied') && change.target === path && change.line === line
              && change.original === original && change.edit.kind === 'date' && change.edit.date === day))?.id;
        }
      } catch { result = 'unverified'; }
      finally { this.acting.delete(row.id); }
      // Readback can fail after the write, so pin the file, not its pre-write revision.
      const failed = result === 'applied' ? undefined : () => {
        if (!shown || host.followFile?.(path)?.file !== shown.file) return;
        return { path, line, original, replacement: result === 'unchanged' ? undefined : replacement };
      };
      this.last = { result, id, row: row.id, failed };
      refresh();
      return result;
    };
  }
}
