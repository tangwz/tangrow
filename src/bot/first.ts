import { scheduledRow, scheduledFirst, sameRow } from './relay';
import type { Row } from '../engine/assignment';
import type { BotHost } from './host';
import { load } from './store';
import type { SharedTransaction } from './storage/database';
import { changeFirstSteps, readFirstSteps, stageFirstSteps } from './storage/first';
import { taskKey } from './setup';
import { AccessChanged } from './access';

// An optional result of the existing brief request. The recipient is always
// the user. The model cannot specify paths, write actions or a delegation.
export interface FirstStep {
  row: Row;
  scheduled?: string;
  text: string;
  day: string;
  consent: string;
  version: string;
  removed?: boolean;
  previous?: string;
}

export function plainStep(value: unknown, limit = 180): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= limit
    && !/[\x00-\x1f\u2028\u2029<>#\[\]^\x60]|%%|📅|⏳|✅/u.test(value);
}

export function proposedFirst(json: unknown, tasks: { key: string; raw: string }[], day: string, consent: string): FirstStep | undefined {
  const result = json as { firstTask?: number; firstStep?: string };
  const id = result?.firstTask;
  if (!id || !Number.isSafeInteger(id) || !plainStep(result.firstStep)) return;
  const task = tasks[id - 1];
  if (!task) return;
  const [path, line] = JSON.parse(task.key);
  return { row: { path, line, original: task.raw }, text: result.firstStep.trim(), day, consent, version: crypto.randomUUID() };
}

export class FirstSteps {
  private items: FirstStep[] = [];
  constructor(private host: BotHost, private changed: () => void) {}
  clear() { this.items = []; }
  get list() {
    if (!this.items.length) return [];
    const grants = load(this.host);
    if (!grants || grants === 'removing') return [];
    return this.items.filter(step => step.consent === grants.briefConsent && plainStep(step.text));
  }

  // Insert together with the delivered brief. A refresh, restart or another
  // window must not replace an existing choice, including "No thanks".
  stage(shared: SharedTransaction, step: FirstStep | undefined) {
    if (!step) return;
    stageFirstSteps(shared, (all, save) => {
      const rows = all.filter(s => s.consent === step.consent);
      const current = scheduledRow(this.host, step.row);
      if (rows.some(s => taskKey(s.row) === taskKey(step.row) && sameRow(scheduledFirst(this.host, s), current))) return;
      save([step, ...rows.filter(s => taskKey(s.row) !== taskKey(step.row))]);
    });
  }
  async restore() {
    let items!: FirstStep[];
    const grants = load(this.host);
    const consent = grants && grants !== 'removing' && grants.briefConsent;
    await changeFirstSteps(this.host, (rows, save) => {
      items = rows;
      if (!consent || !rows.length) return;
      let changed = false;
      for (const step of rows) {
        if (step.consent !== consent) continue;
        const current = scheduledFirst(this.host, step).original;
        if (current === (step.scheduled ?? step.row.original)) continue;
        step.scheduled = current === step.row.original ? undefined : current;
        changed = true;
      }
      if (changed) save(rows);
    });
    this.items = items;
  }
  async change(step: FirstStep, action: 'replace' | 'remove' | 'undo', text = '') {
    if (action === 'replace' && !plainStep(text)) throw new AccessChanged();
    const next = { ...step, version: crypto.randomUUID(), removed: action === 'remove',
      previous: action === 'undo' ? undefined : step.text };
    const nextText = action === 'replace' ? text.trim() : action === 'undo' ? step.previous : step.text;
    if (!nextText) throw new AccessChanged();
    let updated = false;
    await changeFirstSteps(this.host, (rows, save) => {
      if (!this.list.some(s => s.version === step.version) || !rows.some(s => s.version === step.version)) return;
      save(rows.map(s => s.version === step.version ? { ...next, text: nextText, scheduled: s.scheduled } : s));
      updated = true;
    });
    await this.restore();
    this.changed();
    if (!updated) throw new AccessChanged();
  }
  async current(version: string) {
    const rows = await readFirstSteps(this.host);
    return rows?.some(s => s.version === version && !s.removed) === true;
  }
}
