import { editTaskLine, quickTaskEdit, type TaskLineRef, type TaskEdit } from '../task-edit';
import { revisionOf } from './revision';
import type { StoredProposal } from './runs';
import type { EngineRuntimeDeps } from './runtime';
import { patchedContent, taskPatch } from './task-patch';
import type { ContextPlan } from './types';
import { validateChanges } from './validate';

export type TaskRequest = TaskLineRef & { path: string; edit: TaskEdit; relaySchedule?: true; original?: string };

/** Build the same validated changes for review and explicit follow-up clicks.
 * A direct click also needs a unique, reversible row in the current note. */
export async function prepareTasks(deps: EngineRuntimeDeps, input: readonly TaskRequest[],
  briefConsent?: string, direct?: () => boolean): Promise<StoredProposal> {
  const { host } = deps;
  const targets = new Map<string, string>();
  const rows = new Set<string>();
  const raw = [];
  const changed = 'This task changed in its note. Open the note to review it.';
  for (const { path, line, status, label, edit, relaySchedule, original: shown } of input) {
    if (direct && (!direct() || !shown || relaySchedule !== undefined || !quickTaskEdit(shown, edit))) throw new Error(changed);
    if (!path.endsWith('.md') || /[\\\r\n]/u.test(path) || path.split('/').some(part => !part || part.startsWith('.'))) throw new Error(changed);
    const inspected = direct && host.readForWrite ? await host.readForWrite(path) : undefined;
    if (inspected?.fromEditor) throw new Error(changed);
    const current = inspected ? inspected.content : await host.read(path);
    const key = JSON.stringify([path, line]);
    if (current === null || !host.allowTaskEdit?.(path, current) || rows.has(key)) throw new Error(changed);
    rows.add(key);
    const original = current.split('\n')[line]?.replace(/\r$/u, '');
    const patch = taskPatch(line, original, { ...edit, precise: true });
    if (!patch || !original || (shown !== undefined && original !== shown) || editTaskLine(original, { line: 0, status, label }, patch.edit).content !== patch.replacement)
      throw new Error(changed);
    if (direct) {
      const change = { ...patch, target: path, id: '', kind: 'edit-task' as const, confidence: 'high' as const, reason: '', sources: [] };
      const next = patchedContent(host, current, change);
      if (next === null || patchedContent(host, next, change, true) !== current
        || host.taskReady && host.taskReady(change) !== 'ready' || !direct()) throw new Error(changed);
    }
    targets.set(path, revisionOf(host, current)!);
    if (patch.edit.kind === 'link') {
      const linked = await host.read(patch.edit.path);
      if (linked === null || !host.allowTaskEdit(patch.edit.path, linked)) throw new Error('This note no longer exists.');
      targets.set(patch.edit.path, revisionOf(host, linked)!);
    }
    if (briefConsent !== undefined && !host.allowBriefPlan?.(briefConsent, patch.edit)) throw new Error(changed);
    if (relaySchedule && !host.allowRelaySchedule?.(original)) throw new Error(changed);
    raw.push({ ...patch, briefConsent, relaySchedule, id: deps.id(), target: path, kind: 'edit-task', confidence: 'high', reason: '', sources: [] });
  }
  const plan: ContextPlan = { taskId: 'edit-task', taskVersion: 1, sources: [], createFolders: [], allowedChanges: ['edit-task'],
    targets: [...targets].map(([path, revision]) => ({ path, revision })) };
  const result = validateChanges(raw, plan, host);
  if (!result.changes.length || result.dropped.length) throw new Error(changed);
  return { sources: [], usage: null, proposal: { ...result, id: deps.id(), source: 'bot',
    createdAt: new Date(deps.now()).toISOString(), taskId: plan.taskId, taskVersion: 1, revisions: Object.fromEntries(targets) } };
}
