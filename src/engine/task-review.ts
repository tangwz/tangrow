import { parseTaskDisplay, TASK_TOKENS } from '../task-display';
import { parseTaskDate, TASK_LINE } from '../task-tools';
import { taskWindowOpen, UNDO_WINDOW_MS } from './apply';
import { taskLines } from './context-rules';
import { initialSelection, reviewItems } from './review-model';
import { PROPOSAL_TTL_MS, type StoredProposal } from './runs';
import type { EngineRuntime } from './runtime';
import { patchedContent, taskPatch } from './task-patch';
import type { Change, ChangeSetRecord, EditTaskChange, EngineHost, PauseReason } from './types';

export interface TaskCard {
  id: string;
  tomorrow?: 'confirmed' | 'history' | 'expired' | NonNullable<ChangeSetRecord['followUp']>['issue'];
  proposalId?: string;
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

export type ConflictReader = (id: string, requested: ReadonlySet<string>, denied: () => void) => Promise<{
  rows: ReadonlyMap<string, PlanConflict>;
  unavailable: ReadonlySet<string>;
} | undefined>;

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

function planNote(host: EngineHost, content: string) {
  const { body } = host.split(content);
  const rows = body.split(/\r?\n/u);
  const lines = content.split('\n');
  const offset = lines.length - rows.length;
  const positions = new Set(taskLines(body).map(row => row.line - 1));
  const copies = new Map<string, number>();
  const identities = new Map<number, NonNullable<ReturnType<typeof identity>>>();
  lines.forEach((raw, index) => {
    const text = raw.replace(/\r$/u, '');
    const label = TASK_LINE.exec(text)?.[4];
    if (!label) return;
    copies.set(text, (copies.get(text) ?? 0) + 1);
    const task = index >= offset && identity(label);
    if (task) identities.set(index - offset, task);
  });
  return { content, rows, offset, positions, copies, identities };
}

function matchesPlan(original: string, note: ReturnType<typeof planNote>, line: number) {
  const before = TASK_LINE.exec(original);
  const now = TASK_LINE.exec(note.rows[line]!);
  if (!before?.[4] || !now?.[4] || ![' ', '/'].includes(now[2]!) || now[2] !== before[2] || now[1] !== before[1]) return false;
  const old = identity(before[4]);
  const live = note.identities.get(line);
  if (!old || !live || old.metadata !== live.metadata || old.block !== live.block) return false;
  if (!old.block && !extendsTitle(live.title, old.title)) return false;
  for (const [index, other] of note.identities) {
    if (index === line) continue;
    if (old.block && other.block === old.block) return false;
    if (extendsTitle(other.title, old.title) || other.title === live.title) return false;
  }
  return true;
}

export function taskReview(engine: EngineRuntime, host: EngineHost, canRead: (path: string, consent?: string) => boolean,
  linkReplan?: (previous: string, next: string, change: EditTaskChange) => void) {
  const watched = new Map<string, { path: string; consent?: string; allowed: boolean }>();
  let last = engine.revision;
  let revision = 0;
  // The picker chooses what to propose. Approval starts with the same risk defaults as expanded review.
  function selection(entry: StoredProposal) {
    return engine.checkedItems(entry.proposal.id) ?? initialSelection(reviewItems(entry));
  }
  function accessCheck() {
    const checked = new Map<string, boolean>();
    return (path: string, consent?: string) => {
      const key = JSON.stringify([path, consent]);
      const previous = checked.get(key);
      if (previous !== undefined) return previous;
      const current = canRead(path, consent);
      checked.set(key, current);
      if (!watched.has(key)) watched.set(key, { path, consent, allowed: current });
      return current;
    };
  }
  function visible(changes: readonly Change[], proposal = false, allowed = accessCheck()) {
    return changes.every(c => c.kind !== 'edit-task' || (allowed(c.target, proposal ? c.briefConsent : undefined)
      && (c.edit.kind !== 'link' || allowed(c.edit.path))));
  }
  function history(record: ChangeSetRecord, allowed = accessCheck()) {
    if (!visible(record.changes, false, allowed)) return [];
    return record.changes.filter(c => c.kind !== 'edit-task' || record.items[c.id]?.status !== 'paused'
      || !c.briefConsent || allowed(c.target, c.briefConsent));
  }
  function changed(path?: string) {
    for (const item of watched.values()) {
      if ((!path || path === item.path) && item.allowed !== canRead(item.path, item.consent)) return true;
    }
    return false;
  }
  function version() {
    if (last !== engine.revision || changed()) {
      last = engine.revision;
      watched.clear();
      revision++;
    }
    return revision;
  }

  function eligible(id: string, requested: ReadonlySet<string>) {
    const entry = engine.changeSet(id);
    if (!entry || entry.source !== 'bot' || !engine.ownDevice(entry)) return;
    const { record } = entry;
    const allowed = accessCheck();
    if (record.followUp || record.state !== 'applied' || record.taskId !== 'edit-task' || !visible(record.changes, false, allowed)) return;
    const active = host.taskNow && taskWindowOpen(record, host.taskNow());
    const rows = new Map<string, EditTaskChange>();
    const targets = new Set<string>();
    for (const change of record.changes) {
      if (change.kind !== 'edit-task') continue;
      targets.add(change.target);
      if (change.edit.kind === 'link') targets.add(change.edit.path);
      const item = record.items[change.id];
      if (!requested.has(change.id)) continue;
      if (item?.status !== 'paused' || item.pause !== 'conflict' || !allowed(change.target, change.briefConsent)) return;
      if (!active || change.relaySchedule || change.edit.kind !== 'date' || change.edit.marker !== '⏳' || !change.edit.date
        || record.renamedFrom?.[change.target] || (host.taskReady && host.taskReady(change) !== 'ready')
        || (change.briefConsent && !host.allowBriefPlan?.(change.briefConsent, change.edit))) continue;
      rows.set(change.id, change);
    }
    return { rows, targets };
  }

  async function readNote(path: string) {
    const content = await host.read(path);
    if (content === null) return;
    if (!canRead(path) || !host.allowTaskEdit?.(path, content)) return { denied: true };
    return { note: planNote(host, content) };
  }

  function inspectRow(change: EditTaskChange, note: ReturnType<typeof planNote>) {
    const line = change.line - note.offset;
    const current = note.rows[line];
    if (!current || !note.positions.has(line)) return;
    const patch = taskPatch(change.line, current, { ...change.edit, precise: true });
    const canPreview = patch && note.copies.get(current) === 1 && !note.copies.has(patch.replacement)
      && matchesPlan(change.original, note, line);
    return { current, change, content: note.content, patch: canPreview ? patch : null };
  }

  async function inspect(id: string, requested: ReadonlySet<string>, read = readNote) {
    const before = eligible(id, requested);
    if (!before) return;
    const notes = new Map(await Promise.all(Array.from(before.targets, async path =>
      [path, await read(path).catch(() => undefined)] as const)));
    const after = eligible(id, requested);
    if (!after || after.targets.size !== notes.size || [...after.targets].some(target => !notes.has(target))) return;
    const unavailable = new Set<string>();
    for (const [path, result] of notes) {
      if (result?.denied) return;
      if (!result) unavailable.add(path);
    }
    const rows = new Map<string, NonNullable<ReturnType<typeof inspectRow>>>();
    for (const [changeId, change] of after.rows) {
      const note = notes.get(change.target)?.note;
      if (!note || before.rows.get(changeId)?.target !== change.target) continue;
      const row = inspectRow(change, note);
      if (row) rows.set(changeId, row);
    }
    return { rows, unavailable };
  }

  function conflict(id: string, shown: NonNullable<ReturnType<typeof inspectRow>>, denied?: () => void): PlanConflict {
    const { current, change } = shown;
    if (!shown.patch) return { current };
    return { current, preview: async () => {
      const latest = await inspect(id, new Set([change.id]));
      if (!latest || latest.unavailable.size) {
        denied?.();
        throw new Error('Cannot verify all targets');
      }
      const fresh = latest.rows.get(change.id);
      if (!fresh?.patch || fresh.current !== current || fresh.change.target !== change.target
        || patchedContent(host, fresh.content, { ...change, ...fresh.patch }) === null) throw new Error('Review changed');
      const match = TASK_LINE.exec(current)!;
      const { proposal } = await engine.submitBot([{ path: change.target, line: change.line, label: match[4]!, status: match[2]!,
        original: current, edit: change.edit }], change.briefConsent);
      const next = proposal.changes[0];
      const previous = change.briefConsent && engine.changeSet(id)?.proposalId;
      if (previous && next?.kind === 'edit-task') {
        try { linkReplan?.(previous, proposal.id, next); }
        catch { console.warn('Tangrow could not verify the source brief for the saved proposal.'); }
      }
    } };
  }

  return {
    visible: (changes: readonly Change[], proposal = false) => visible(changes, proposal),
    history: (record: ChangeSetRecord) => history(record), changed, revision: version,
    list(): TaskCard[] {
      const cards: TaskCard[] = [];
      const allowed = accessCheck();
      for (const entry of engine.changeSets().reverse()) {
        const { record } = entry;
        if (entry.source !== 'bot' || !['edit-task', 'complete-project'].includes(record.taskId) || !engine.ownDevice(entry)
          || record.state === 'applying' || record.id === engine.savingTomorrow || (record.state === 'undoing' && record.taskId !== 'edit-task')) continue;
        const edits = history(record, allowed).flatMap(change => {
          if (change.kind !== 'edit-task') return [];
          const item = record.items[change.id];
          return [{ change, restored: item?.undo === 'done', paused: item?.status !== 'done',
            skipped: item?.undo === 'skipped', reason: item?.status === 'paused' ? item.pause : undefined }];
        });
        if (record.taskId === 'edit-task' && !edits.length && !record.followUp) continue;
        const change = record.changes[0];
        const project = change?.kind === 'set-property' ? { target: change.target, changeId: change.id,
          paused: record.items[change.id]?.status !== 'done', skipped: record.items[change.id]?.undo === 'skipped' } : undefined;
        const appliedAt = Date.parse(record.appliedAt);
        const undoable = (!!edits.length || !!project) && engine.undoable(entry);
        let tomorrow: TaskCard['tomorrow'] = record.followUp && (record.followUp.issue ?? 'confirmed');
        if (tomorrow && engine.history?.readable === false) tomorrow = 'history';
        else if (tomorrow && !edits.length) tomorrow = 'unavailable';
        else if (tomorrow && record.state === 'applied' && !edits[0]!.paused && !undoable)
          tomorrow = host.taskNow && !taskWindowOpen(record, host.taskNow()) ? 'expired' : 'unavailable';
        cards.push({ id: record.id, deadline: record.state === 'undoing' ? undefined : appliedAt + UNDO_WINDOW_MS + 1,
          ...(tomorrow ? { tomorrow } : {}),
          appliedAt, proposalId: entry.proposalId, state: record.state, edits, project, undoable,
          retryable: record.taskId === 'edit-task' && engine.retryable(entry) });
      }
      for (const entry of engine.proposals()) {
        const { proposal } = entry;
        if (proposal.source !== 'bot' || !['edit-task', 'complete-project'].includes(proposal.taskId) || !visible(proposal.changes, true, allowed)) continue;
        const project = proposal.taskId === 'complete-project' ? { target: proposal.changes[0]!.target,
          changeId: proposal.changes[0]!.id, paused: false, skipped: false } : undefined;
        const selected = project ? engine.checkedItems(proposal.id) : selection(entry);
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
        || !visible(entry.proposal.changes, true) || engine.expired(entry) || engine.taskDraft === id) return false;
      const ids = new Set(entry.proposal.changes.map(change => change.id));
      const current = selection(entry);
      if (current.size !== before.size || [...before].some(key => !current.has(key))
        || [...selected].some(key => !ids.has(key))) return false;
      engine.check(id, selected);
      return true;
    },
    async conflict(id: string, changeId: string) {
      const group = await inspect(id, new Set([changeId]));
      const row = group?.rows.get(changeId);
      return row && !group?.unavailable.size ? conflict(id, row) : undefined;
    },
    conflictReader(): ConflictReader {
      const pending = new Map<string, ReturnType<typeof readNote>>();
      function read(path: string) {
        let note = pending.get(path);
        if (!note) {
          note = readNote(path).finally(() => pending.delete(path));
          pending.set(path, note);
        }
        return note;
      }
      return async (id, requested, denied) => {
        const group = await inspect(id, requested, read);
        if (!group) return;
        const rows = new Map<string, PlanConflict>();
        for (const [key, shown] of group.rows) rows.set(key, conflict(id, shown, denied));
        return { rows, unavailable: group.unavailable };
      };
    },
    async retry(id: string) {
      const entry = engine.changeSet(id);
      if (entry?.source !== 'bot' || entry.record.taskId !== 'edit-task' || !visible(entry.record.changes) || !engine.retryable(entry)) throw new Error('Retry unavailable');
      await engine.retry(id);
    }
  };
}
