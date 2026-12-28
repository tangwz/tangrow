import { quickTaskEdit, type TaskEdit } from '../task-edit';
import { TASK_LINE } from '../task-tools';
import type { FollowResult } from '../engine/follow-recovery';
import type { Follow } from './follow-up';
import type { BotHost, TaskCards } from './host';

/** Capture the file and consent when the buttons are drawn, not after the engine queue drains. */
export function followAction(host: BotHost, tasks: TaskCards | undefined, row: Follow, acting: Set<string>,
  current: () => boolean, recheck: (result: Exclude<FollowResult, 'applied'>) => void) {
  const { path, line, raw: original } = row;
  const file = host.fileAt?.(path);
  const revision = host.note(path)?.revision;
  const match = TASK_LINE.exec(original);
  const direct = (edit: TaskEdit) => !!tasks?.followUp && !!file && !!revision && quickTaskEdit(original, edit);
  const valid = () => !!file && file === host.fileAt?.(path) && revision === host.note(path)?.revision && current();
  let used = false;
  return {
    direct,
    async run(edit: TaskEdit) {
      if (used || acting.has(row.id)) return;
      acting.add(row.id);
      let result: FollowResult = 'unchanged';
      try {
        if (tasks && match && current()) {
          const request = { path, line, original, status: match[2]!, label: match[4]!, edit };
          if (!direct(edit)) {
            await tasks.submit(request);
            return;
          }
          if (valid()) result = await tasks.followUp!(request, valid);
          if (result === 'applied') { used = true; return; }
        }
      } catch { result = 'unverified'; }
      finally { acting.delete(row.id); }
      used = true;
      recheck(result);
      return 'check' as const;
    }
  };
}
