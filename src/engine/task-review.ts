import { parseTaskDisplay, TASK_TOKENS } from '../task-display';
import { parseTaskDate, TASK_LINE } from '../task-tools';
import { taskWindowOpen, UNDO_WINDOW_MS } from './apply';
import { taskLines } from './context-rules';
import { PROPOSAL_TTL_MS } from './runs';
import type { EngineRuntime } from './runtime';
import { patchedContent, taskPatch } from './task-patch';
import type { EditTaskChange, EngineHost, PauseReason } from './types';

export interface TaskCard {
  id: string;
  deadline?: number;
  appliedAt?: number;
  state: 'pending' | 'applied' | 'undoing' | 'undone' | 'expired';
  edits: Array<{ change: EditTaskChange; restored?: boolean; paused: boolean; skipped: boolean; reason?: PauseReason }>;
  undoable: boolean;
  retryable?: boolean;
  reviewing?: boolean;
  selected?: ReadonlySet<string>;
  project?: { target: string; changeId: string; paused: boolean; skipped: boolean };
}

export interface PlanConflict {
  current: string;
  preview?: () => Promise<void>;
}

function identity(label: string) {
  const block = /\s+\^([a-z0-9-]+)\s*$/iu.exec(label)?.[1];
  const tokens = [...label.matchAll(TASK_TOKENS)];
  for (const marker of ['⏳', '📅']) {
    const fields = tokens.filter(token => token.groups?.dateMarker === marker);
    if (fields.length > 1 || label.split(marker).length !== fields.length + 1
      || fields.some(field => !parseTaskDate(field.groups!.date!))) return;
  }
  const title = parseTaskDisplay(label).title.replace(/\s+\^[a-z0-9-]+$/iu, '').trim();
  if (title) return { title, block, metadata: JSON.stringify(tokens.map(token => token[0])) };
}

function extendsTitle(title: string, original: string) {
  if (!title.startsWith(original)) return false;
  return title === original || /^[\s\p{P}\p{Ideographic}]/u.test(title.slice(original.length));
}

function matchesPlan(original: string, current: string, others: string[]) {
  const before = TASK_LINE.exec(original);
  const now = TASK_LINE.exec(current);
  if (!before?.[4] || !now?.[4] || ![' ', '/'].includes(now[2]!) || now[2] !== before[2] || now[1] !== before[1]) return false;
  const old = identity(before[4]);
  const live = identity(now[4]);
  if (!old || !live || old.metadata !== live.metadata || old.block !== live.block) return false;
  if (!old.block && !extendsTitle(live.title, old.title)) return false;
  return !others.some(line => {
    const label = TASK_LINE.exec(line)?.[4];
    if (!label) return false;
    const other = identity(label);
    if (old.block && other?.block === old.block) return true;
    return other && (extendsTitle(other.title, old.title) || other.title === live.title);
  });
}

export function taskReview(engine: EngineRuntime, host: EngineHost, canRead: (path: string) => boolean) {
  function eligible(id: string, changeId: string) {
    const entry = engine.changeSet(id);
    if (!entry || entry.source !== 'bot' || !engine.ownDevice(entry)) return;
    const { record } = entry;
    const item = record.items[changeId];
    const change = record.changes.find(c => c.id === changeId);
    if (record.state !== 'applied' || record.taskId !== 'edit-task' || !host.taskNow || !taskWindowOpen(record, host.taskNow())
      || item?.status !== 'paused' || item.pause !== 'conflict' || change?.kind !== 'edit-task' || change.relaySchedule
      || change.edit.kind !== 'date' || change.edit.marker !== '⏳' || !change.edit.date
      || record.renamedFrom?.[change.target] || !canRead(change.target) || (host.taskReady && host.taskReady(change) !== 'ready')
      || (change.briefConsent && !host.allowBriefPlan?.(change.briefConsent, change.edit))) return;
    return change;
  }

  async function inspect(id: string, changeId: string) {
    const change = eligible(id, changeId);
    if (!change) return;
    const content = await host.read(change.target);
    if (content === null || eligible(id, changeId)?.target !== change.target || !host.allowTaskEdit?.(change.target, content)) return;
    const { body } = host.split(content);
    const rows = body.split(/\r?\n/u);
    const line = change.line - (content.split('\n').length - rows.length);
    const current = rows[line];
    if (!current || !taskLines(body).some(row => row.line === line + 1)) return;
    const patch = taskPatch(change.line, current, { ...change.edit, precise: true });
    const canPreview = patch && matchesPlan(change.original, current, rows.filter((_, index) => index !== line))
      && patchedContent(host, content, { ...change, ...patch }) !== null;
    return { current, change, canPreview };
  }

  return {
    list(): TaskCard[] {
      const cards: TaskCard[] = [];
      for (const entry of engine.changeSets().reverse()) {
        const { record } = entry;
        if (entry.source !== 'bot' || !['edit-task', 'complete-project'].includes(record.taskId) || !engine.ownDevice(entry)
          || record.state === 'applying' || (record.state === 'undoing' && record.taskId !== 'edit-task')) continue;
        const edits = record.changes.flatMap(change => {
          if (change.kind !== 'edit-task') return [];
          const item = record.items[change.id];
          return [{ change, restored: item?.undo === 'done', paused: item?.status !== 'done',
            skipped: item?.undo === 'skipped', reason: item?.status === 'paused' ? item.pause : undefined }];
        });
        const change = record.changes[0];
        const project = change?.kind === 'set-property' ? { target: change.target, changeId: change.id,
          paused: record.items[change.id]?.status !== 'done', skipped: record.items[change.id]?.undo === 'skipped' } : undefined;
        const appliedAt = Date.parse(record.appliedAt);
        cards.push({ id: record.id, deadline: record.state === 'undoing' ? undefined : appliedAt + UNDO_WINDOW_MS + 1,
          appliedAt, state: record.state, edits, project, undoable: engine.undoable(entry),
          retryable: record.taskId === 'edit-task' && engine.retryable(entry) });
      }
      for (const entry of engine.proposals()) {
        const { proposal } = entry;
        if (proposal.source !== 'bot' || !['edit-task', 'complete-project'].includes(proposal.taskId)) continue;
        const project = proposal.taskId === 'complete-project' ? { target: proposal.changes[0]!.target,
          changeId: proposal.changes[0]!.id, paused: false, skipped: false } : undefined;
        const selected = engine.checkedItems(proposal.id);
        cards.push({ id: proposal.id, deadline: Date.parse(proposal.createdAt) + PROPOSAL_TTL_MS + 1,
          reviewing: engine.taskDraft === proposal.id || (!!project && !!selected), selected: selected && new Set(selected),
          state: engine.expired(entry) ? 'expired' : 'pending', undoable: false, project,
          edits: proposal.changes.flatMap(change => change.kind === 'edit-task' ? [{ change, paused: false, skipped: false }] : []) });
      }
      return cards;
    },
    check(id: string, before: ReadonlySet<string>, selected: ReadonlySet<string>) {
      const entry = engine.proposal(id);
      if (!entry || entry.proposal.source !== 'bot' || entry.proposal.taskId !== 'edit-task'
        || engine.expired(entry) || engine.taskDraft === id) return false;
      const ids = new Set(entry.proposal.changes.map(change => change.id));
      const current = engine.checkedItems(id) ?? ids;
      if (current.size !== before.size || [...before].some(key => !current.has(key))
        || [...selected].some(key => !ids.has(key))) return false;
      engine.check(id, selected);
      return true;
    },
    async conflict(id: string, changeId: string): Promise<PlanConflict | undefined> {
      const shown = await inspect(id, changeId);
      if (!shown) return;
      const { current, change } = shown;
      if (!shown.canPreview) return { current };
      return { current, preview: async () => {
        const fresh = await inspect(id, changeId);
        if (!fresh?.canPreview || fresh.current !== current || fresh.change.target !== change.target) throw new Error('Review changed');
        const match = TASK_LINE.exec(current)!;
        await engine.submitBot([{ path: change.target, line: change.line, label: match[4]!, status: match[2]!,
          original: current, edit: change.edit }], change.briefConsent);
      } };
    },
    async retry(id: string) {
      const entry = engine.changeSet(id);
      if (entry?.source !== 'bot' || entry.record.taskId !== 'edit-task' || !engine.retryable(entry)) throw new Error('Retry unavailable');
      await engine.retry(id);
    }
  };
}
