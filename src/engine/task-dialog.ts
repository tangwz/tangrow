import type { App } from 'obsidian';
import type * as Dates from '../task-lists';
import { taskDescription, type TaskEdit } from '../task-edit';
import { taskPreview } from './task-patch';
import type { EditTaskChange } from './types';
import type { EngineRuntime } from './runtime';

interface BriefSource { planId?: string; preparedAt?: number }

export function taskSubmissions(engine: EngineRuntime, Notice: typeof import('obsidian').Notice,
  open: () => Promise<void> | undefined, t: (key: string) => string, brief: () => BriefSource | undefined) {
  async function show() {
    try {
      const opening = open();
      if (!opening) throw Error('Task review unavailable');
      await opening;
    } catch {
      const notice = new Notice(t('Changes saved for review. Could not open Bot.'), 12000);
      notice.messageEl.createEl('br');
      const retry = notice.messageEl.createEl('button', { text: t('Open proposal for review') });
      retry.addEventListener('click', () => { notice.hide(); void show(); }, { once: true });
    }
  }
  type Requests = Parameters<EngineRuntime['submitBot']>[0];
  async function save(requests: Requests, consent?: string, planId?: string, saved?: (id: string) => void) {
    const stored = await engine.submitBot(requests, consent, planId);
    saved?.(stored.proposal.id);
    // Keep the submitting card busy until review opens or the retry notice is ready.
    await show();
    return stored.proposal.id;
  }
  // A saved proposal changes the brief counts and can recreate its button before
  // navigation finishes. Share that operation only inside the same live brief.
  type Plans = { opening: Map<string, Promise<string>>; saved: Set<string> };
  const plans = new WeakMap<object, Plans>();
  // Restoring a brief creates a fresh object. Recover pending IDs only from
  // this preparation. Older pairs have no ID, so exclude reviews predating the brief.
  function restorePlans(source: BriefSource, consent: string) {
    const saved = new Set<string>();
    for (const { proposal, briefPlanId } of engine.proposals()) {
      if (proposal.source !== 'bot' || proposal.taskId !== 'edit-task' || briefPlanId !== source.planId) continue;
      if (!briefPlanId && !(source.preparedAt !== undefined && Date.parse(proposal.createdAt) >= source.preparedAt)) continue;
      if (proposal.changes.every(c => c.kind === 'edit-task' && c.briefConsent === consent)) saved.add(proposal.id);
    }
    return saved;
  }
  function remaining(ids: Set<string>, requests: Requests, consent: string) {
    for (const id of ids) {
      const entry = engine.proposal(id);
      if (!entry || engine.expired(entry)) { ids.delete(id); continue; }
      // Approval can leave just part of the original group. Compare the current rows.
      const changes = entry.proposal.changes;
      if (changes.length === requests.length && changes.every(change => change.kind === 'edit-task'
        && change.briefConsent === consent && requests.some(row => row.path === change.target
          && row.line === change.line && row.original === change.original && row.rowRevision === change.rowRevision
          && row.edit.kind === 'date' && change.edit.kind === 'date'
          && row.edit.marker === change.edit.marker && row.edit.date === change.edit.date))) return id;
    }
  }
  async function submitBatch(requests: Requests, consent?: string) {
    const source = consent && brief();
    if (!source || !consent) return save(requests, consent);
    const group = plans.get(source) ?? { opening: new Map<string, Promise<string>>(), saved: restorePlans(source, consent) };
    plans.set(source, group);
    const key = JSON.stringify([consent, requests]);
    const active = group.opening.get(key);
    if (active) return active;
    const pending = remaining(group.saved, requests, consent);
    const opening = pending ? show().then(() => pending) : save(requests, consent, source.planId);
    group.opening.set(key, opening);
    try {
      const id = await opening;
      group.saved.add(id);
      return id;
    } finally { group.opening.delete(key); }
  }
  return {
    submitBatch,
    apply: (id: string, selected: Set<string>) => engine.apply(id, selected),
    undo: (id: string) => engine.undo(id),
    dismiss: (id: string) => engine.dismiss(id),
    discardPending: () => engine.discardBotProposals({ removeLocalHistory: true }),
    async manualBatch(requests: Requests) { await submitBatch(requests); },
    async submit(request: Requests[number], saved?: (id: string) => void) { await save([request], undefined, undefined, saved); },
    async completeProject(target: string, consent: string, saved?: (id: string) => void) {
      const stored = await engine.submitProjectCompletion(target, consent);
      saved?.(stored.proposal.id);
      void show();
    }
  };
}

/** Only a local, manual task proposal can change actions. No model or vault write. */
export function editTaskDialog(Modal: typeof import('obsidian').Modal, Notice: typeof import('obsidian').Notice,
  dates: typeof Dates, app: App, engine: EngineRuntime, id: string, change: EditTaskChange, later: string, t: (s: string) => string,
  updates?: { subscribe(listener: () => void): () => void; refresh(): void }) {
  const { dateInputValue, DATE_INPUT_MIN, DATE_INPUT_MAX } = dates;
  const draft = engine.beginTaskEdit?.(id, change.id);
  const unavailable = t('Cannot preview this change. Check the task and access.');
  if (!draft) { new Notice(unavailable); return; }
  let saving = false;
  const dialog = new Modal(app);
  dialog.setTitle(t('Edit task'));
  const root = dialog.contentEl;
  const action = root.createEl('select', { attr: { 'aria-label': t('Edit task') } });
  for (const [key, label] of Object.entries({ '⏳': 'Change plan', '📅': 'Change deadline',
    'clear-plan': 'Clear plan', 'clear-due': 'Clear deadline', done: 'Mark complete', later: 'Move to Later' })) {
    if (key !== 'later' || later) action.createEl('option', { value: key, text: t(label) });
  }
  const date = root.createEl('input', { type: 'date', attr: { min: DATE_INPUT_MIN, max: DATE_INPUT_MAX } });
  if (change.edit.kind === 'date') {
    action.value = change.edit.date ? change.edit.marker : change.edit.marker === '⏳' ? 'clear-plan' : 'clear-due';
    date.value = change.edit.date ?? '';
  } else action.value = change.edit.kind === 'tag' ? 'later' : 'done';
  const info = root.createEl('p', { attr: { 'aria-live': 'polite' } });
  const diff = root.createEl('pre', { cls: 'tangrow-engine-diff' });
  function showDiff(text: string) {
    diff.textContent = text;
    diff.hidden = !text;
  }
  const done = root.createEl('button', { text: t('Done'), cls: 'mod-cta' });
  root.createEl('button', { text: t('Cancel') }).onclick = () => dialog.close();
  let revision = 0;
  function current() {
    const entry = engine.proposal(id);
    if (entry && !engine.expired(entry) && entry.proposal.changes.some(c => c.id === change.id)) return entry.proposal;
  }
  const unsubscribe = updates?.subscribe(() => {
    if (current()) return;
    revision++;
    done.disabled = true;
    showDiff('');
    info.textContent = unavailable;
  });
  dialog.onClose = () => {
    revision++;
    unsubscribe?.();
    if (!saving) draft.close();
  };
  function preview() {
    const turn = ++revision;
    const marker = action.value;
    date.hidden = marker !== '⏳' && marker !== '📅';
    date.setAttribute('aria-label', t(marker === '📅' ? 'Change deadline' : 'Change plan'));
    const day = dateInputValue(date.value, date.validity?.badInput);
    const edit: TaskEdit | undefined = marker === 'done' ? { kind: 'status', done: true }
      : marker === 'later' ? { kind: 'tag', tag: later, present: true }
      : marker === 'clear-plan' ? { kind: 'date', marker: '⏳', date: null }
      : marker === 'clear-due' ? { kind: 'date', marker: '📅', date: null }
      : day && (marker === '⏳' || marker === '📅') ? { kind: 'date', marker, date: day } : undefined;
    const proposal = current();
    const patch = edit && proposal && taskPreview(change.line, change.original, edit);
    if (!patch || typeof patch === 'string') {
      done.disabled = true;
      showDiff('');
      info.textContent = !edit ? t('Choose a valid date.') : unavailable;
      if (proposal && patch) {
        info.textContent = t('Checking the task line…');
        void engine.staleTargets({ ...proposal, changes: [change] }).catch(() => undefined).then(stale => {
          if (turn !== revision) return;
          const active = current();
          const valid = active && stale?.size === 0;
          showDiff(valid ? change.original : '');
          info.textContent = valid ? t(patch) : unavailable;
          if (!active) updates?.refresh();
        });
      }
      return;
    }
    info.textContent = taskDescription({ ...change, ...patch }, t);
    showDiff(change.original + '\n' + patch.replacement);
    done.disabled = saving;
    return patch.edit;
  }
  date.oninput = action.onchange = preview;
  done.onclick = async () => {
    const edit = preview();
    if (!edit || saving) return;
    saving = done.disabled = true;
    try { await draft.save(edit); dialog.close(); }
    catch { new Notice(t('Could not save the task edit. Check the task and access, then try again.')); }
    finally {
      saving = false;
      if (!root.isConnected) draft.close();
      else preview();
    }
  };
  preview();
  dialog.open();
}
