import type { Follow } from '../follow-up';
import type { BotHost } from '../host';
import { stageTrial } from './trial-counts';
import { withStore, type SharedTransaction } from './database';

const key = ['follow-up', 'v1'];

export interface Ledger {
  rows: Follow[];
  day: string;
  count: number;
  next: number;
  latest?: string;
  questionId?: string;
  project?: string;
  askedProjects?: [string, string][];
}

// Only a committed daily slot is a new question. A later scan can keep the same
// card across midnight or ask about the same task again with a new identity.
function stageQuestion(shared: SharedTransaction, today: string, before: Ledger | undefined, next: Ledger, reply?: Follow) {
  if (next.count && (next.day !== before?.day || next.count !== before.count)) {
    const id = next.questionId = crypto.randomUUID();
    const task = next.rows.find(r => r.id === next.latest);
    if (task) {
      task.questionId = id;
      delete task.reminderQuestion;
      delete task.previousQuestion;
    }
    stageTrial(shared, today, [{ kind: 'ask', id }]);
  }
  if (!reply) return;
  // The card in another window can refer to an earlier question about the
  // same task. Undo belongs to the reminder, even after the card is replaced.
  const task = next.rows.find(r => r.id === reply.id);
  if (!task) return;
  const undo = task.history.at(-1)?.kind === 'undo';
  const id = undo ? task.reminderQuestion : reply.questionId;
  if (undo) {
    task.reminderQuestion = task.previousQuestion;
    delete task.previousQuestion;
  } else if (!task.ignored) {
    task.previousQuestion = task.reminderQuestion;
    task.reminderQuestion = id;
  }
  if (id) stageTrial(shared, today, [{ kind: 'reply', id,
    answer: task.ignored ? 'ignored' : task.reminderQuestion === id ? 'snoozed' : 'none' }]);
}

/** Runs after the read succeeds. Saving queues the ledger and returns the same transaction for the journal. */
export function changeFollowUps(host: BotHost,
  change: (stored: Ledger | undefined, save: (next: Ledger, reply?: Follow) => SharedTransaction) => void) {
  return withStore(host, 'readwrite', store => {
    const read: IDBRequest<Ledger | undefined> = store.get(key);
    read.onsuccess = () => change(read.result, (next, reply) => {
      if (host.ownerTrial) stageQuestion(store, host.today(), read.result, next, reply);
      store.put(next, key);
      return store;
    });
  }, 'strict');
}
