import assert from 'node:assert/strict';
import test from 'node:test';
import { filterCommands, findCommand, suggestCommand, suggestedActions } from '../src/ai-commands';
import { nextOutcome, proposedText, readStoredRun, runHistory, storedRun, type ChatRun } from '../src/chat-runs';
import { ChatSession } from '../src/chat-sessions';
import { translate } from '../src/i18n';

const ALL = new Set(['para-file', 'distill-cards', 'daily-review', 'connect-card', 'wiki-compile', 'weekly-review', 'monthly-review', 'task-review', 'project-brief', 'project-plan']);
const t = (source: string, values?: Record<string, string | number>) => translate('en', source, values);

test('the command menu filters by English or Chinese names and corrects a misspelling', () => {
  assert.deepEqual(filterCommands('', ALL).length, 10);
  assert.equal(filterCommands('dis', ALL)[0]!.task, 'distill-cards');
  assert.equal(filterCommands('归', ALL)[0]!.task, 'para-file');
  assert.equal(findCommand('归位', ALL)?.task, 'para-file');
  assert.equal(findCommand('file', new Set(['daily-review'])), undefined, 'a task that cannot run here is not offered');
  assert.equal(suggestCommand('distil', ALL)?.task, 'distill-cards');
  assert.equal(suggestCommand('zzz', ALL), undefined);
});

test('suggested actions fit the open object and are never more than three', () => {
  const kinds = (focus: Parameters<typeof suggestedActions>[0], recent = true) => suggestedActions(focus, { runnable: ALL, recent }).map((action) => action.kind === 'task' ? action.task : action.kind);
  assert.deepEqual(kinds(null), ['continue', 'para-file', 'daily-review']);
  assert.deepEqual(kinds(null, false), ['para-file', 'daily-review']);
  assert.deepEqual(kinds({ kind: '', focus: 'some text' }), ['ask', 'distill-cards']);
  assert.deepEqual(kinds({ kind: 'wiki' }), ['ask', 'wiki-compile']);
  assert.deepEqual(kinds({ kind: 'capture' }), ['distill-cards', 'para-file', 'ask']);
  assert.deepEqual(kinds({ kind: 'card' }), ['connect-card', 'ask']);
  assert.deepEqual(kinds({ kind: '', project: { path: 'p.md', name: 'p' } }), ['ask', 'distill-cards', 'project-brief']);
  for (const focus of [null, { kind: '' }]) assert.ok(kinds(focus).length <= 3);
});

test('a run outcome follows the run records: applied sets stay, a proposal that leaves without a change set was dismissed', () => {
  const open = nextOutcome(undefined, { open: true, expired: false, sets: [] });
  assert.deepEqual(open, { open: true, expired: false, dismissed: false, sets: [] });
  const partly = nextOutcome(open, { open: true, expired: false, sets: [{ id: 'cs1', done: 1, paused: 0, undone: false, skipped: 0 }] });
  assert.equal(partly.sets.length, 1);
  const applied = nextOutcome(partly, { open: false, expired: false, sets: [{ id: 'cs1', done: 1, paused: 0, undone: false, skipped: 0 }, { id: 'cs2', done: 1, paused: 0, undone: false, skipped: 0 }] });
  assert.equal(applied.dismissed, false, 'the last items were applied, not dismissed');
  const pruned = nextOutcome(applied, { open: false, expired: false, sets: [] });
  assert.deepEqual(pruned.sets.map((set) => set.id), ['cs1', 'cs2'], 'sets pruned from the records stay as they were last seen');
  const undone = nextOutcome(pruned, { open: false, expired: false, sets: [{ id: 'cs2', done: 1, paused: 0, undone: true, skipped: 0 }] });
  assert.equal(undone.sets.find((set) => set.id === 'cs2')!.undone, true);
  const dismissed = nextOutcome(partly, { open: false, expired: false, sets: [{ id: 'cs1', done: 1, paused: 0, undone: false, skipped: 0 }] });
  assert.equal(dismissed.dismissed, true);
  assert.equal(nextOutcome(undefined, { open: false, expired: false, sets: [] }).dismissed, true);
});

function run(extra: Partial<ChatRun> = {}): ChatRun {
  return { id: 1, task: 'para-file', path: '00-Inbox/Idea.md', name: 'Idea', state: 'proposal', started: 10, ...extra } as ChatRun;
}

test('a stored run keeps no live state, and one cut off mid-request comes back stopped or cancelled', () => {
  const live = run({ state: 'generating', generating: 20, focus: { focus: 'secret passage' }, controller: new AbortController() } as Partial<ChatRun>);
  const stored = storedRun(live);
  assert.ok(!('focus' in stored) && !('controller' in stored));
  assert.ok(!JSON.stringify(stored).includes('secret passage'), 'a passage is not stored');
  assert.equal(readStoredRun(JSON.parse(JSON.stringify(stored)))?.state, 'stopped');
  assert.equal(readStoredRun({ ...storedRun(run({ state: 'context' })) })?.state, 'cancelled');
  assert.equal(readStoredRun({ ...storedRun(run()), state: 'bogus' }), null);
  assert.equal(readStoredRun({ ...storedRun(run()), sent: [1] }), null);
});

test('a run result becomes an earlier turn, so a follow-up question sees it', () => {
  const labels = { task: (task: string) => task === 'para-file' ? 'PARA filing' : task, change: (kind: string) => kind, section: (id: string) => id, t };
  const history = runHistory(run({ result: { created: 0, modified: 1, changes: [{ id: 'c', kind: 'add-task', target: 'P.md', detail: 'Plant', reason: 'Garden.' }] } } as Partial<ChatRun>), labels);
  assert.ok(history);
  assert.ok(history.question.includes('PARA filing'));
  assert.ok(history.answer.includes('add-task · P.md · Plant (Garden.)'));
  assert.equal(runHistory(run({ state: 'stopped' }), labels), null);
});

test('a proposal that expired and was then cleaned out of the records stays expired', () => {
  const expired = nextOutcome(undefined, { open: true, expired: true, sets: [] });
  const pruned = nextOutcome(expired, { open: false, expired: false, sets: [] });
  assert.equal(pruned.expired, true);
  assert.equal(pruned.dismissed, false);
});

test('a proposal kept open only for follow-ups is not called dismissed when the last one is taken', () => {
  const applied = nextOutcome(undefined, { open: true, expired: false, pending: false, sets: [{ id: 'cs1', done: 2, paused: 0, undone: false, skipped: 0 }] });
  const closed = nextOutcome(applied, { open: false, expired: false, sets: [{ id: 'cs1', done: 2, paused: 0, undone: false, skipped: 0 }] });
  assert.equal(closed.dismissed, false);
  const waiting = nextOutcome(undefined, { open: true, expired: false, pending: true, sets: [] });
  assert.equal(nextOutcome(waiting, { open: false, expired: false, sets: [] }).dismissed, true);
});

test('a saved result follows renamed notes, so its links open them where they are', () => {
  const session = new ChatSession('s', 1);
  session.runs.push(run({ path: null, sent: ['Tasks.md'], result: { created: 0, modified: 1, changes: [{ id: 'c', kind: 'add-task', target: 'Tasks.md' }], report: { sections: [{ id: 'today', items: [{ text: 'Renew', notes: ['Tasks.md'] }] }] } } } as Partial<ChatRun>));
  session.rename('Tasks.md', 'Life/Tasks.md');
  const result = session.runs[0]!.result!;
  assert.equal(result.changes[0]!.target, 'Life/Tasks.md');
  assert.deepEqual(result.report!.sections[0]!.items[0]!.notes, ['Life/Tasks.md']);
  assert.deepEqual(session.runs[0]!.sent, ['Life/Tasks.md']);
});

test('suggested next steps stay with the result and are part of what a follow-up question sees', () => {
  const labels = { task: (task: string) => task, change: (kind: string) => kind, section: (id: string) => id, t };
  const result = { created: 0, modified: 0, changes: [], followUps: [{ task: 'distill-cards', path: '00-Inbox/Idea.md', reason: 'It holds two ideas.' }] };
  const stored = storedRun(run({ result } as Partial<ChatRun>));
  assert.deepEqual(readStoredRun(JSON.parse(JSON.stringify(stored)))?.result?.followUps, result.followUps);
  assert.ok(runHistory(run({ result } as Partial<ChatRun>), labels)!.answer.includes('Next: distill-cards · 00-Inbox/Idea.md (It holds two ideas.)'));
});

test('a proposal left waiting and cleaned out after its expiry, while Obsidian was closed, reads as expired', () => {
  const waiting = nextOutcome(undefined, { open: true, expired: false, pending: true, expiresAt: 1_000, sets: [] });
  const stored = JSON.parse(JSON.stringify(storedRun(run({ outcome: waiting } as Partial<ChatRun>))));
  const restored = readStoredRun(stored)!.outcome!;
  assert.equal(restored.expiresAt, 1_000);
  const later = nextOutcome(restored, { open: false, expired: false, sets: [] }, 2_000);
  assert.equal(later.expired, true);
  assert.equal(later.dismissed, false);
  assert.equal(nextOutcome(restored, { open: false, expired: false, sets: [] }, 500).dismissed, true, 'gone before its expiry: dismissed');
});

test('the status a follow-up question sees names a partial undo and does not call a fully applied proposal waiting', () => {
  const labels = { task: (task: string) => task, change: (kind: string) => kind, section: (id: string) => id, t };
  const result = { created: 0, modified: 1, changes: [{ id: 'c', kind: 'add-task', target: 'P.md' }] };
  const undone = runHistory(run({ result, outcome: { open: false, expired: false, dismissed: false, sets: [{ id: 'cs1', done: 1, paused: 0, undone: true, skipped: 1 }] } } as Partial<ChatRun>), labels)!;
  assert.ok(undone.answer.includes('Undone, except 1 edited after writing (left as they are).'), undone.answer);
  const followUpsOnly = runHistory(run({ result, outcome: { open: true, expired: false, dismissed: false, pending: false, sets: [{ id: 'cs1', done: 1, paused: 0, undone: false, skipped: 0 }] } } as Partial<ChatRun>), labels)!;
  assert.ok(!followUpsOnly.answer.includes('Waiting for confirmation'), followUpsOnly.answer);
});

test('paused writes are part of the status a follow-up question sees', () => {
  const labels = { task: (task: string) => task, change: (kind: string) => kind, section: (id: string) => id, t };
  const result = { created: 1, modified: 0, changes: [{ id: 'c', kind: 'create-note', target: 'N.md' }] };
  const history = runHistory(run({ result, outcome: { open: false, expired: false, dismissed: false, sets: [{ id: 'cs1', done: 0, paused: 1, undone: false, skipped: 0 }] } } as Partial<ChatRun>), labels)!;
  assert.ok(history.answer.includes('Applied 0 · 1 paused'), history.answer);
});

test('an open proposal shows the text it would write, without repeating the title and cut when long', () => {
  const base = { id: 'c', target: '50-Zettel/Ask first.md', reason: '', sources: [], confidence: 'high' as const };
  const note = (body: string, fields: Record<string, unknown> = { tangrow_kind: 'card' }) => proposedText({ ...base, kind: 'create-note', objectId: 'o', fields, body });
  assert.deepEqual(note('# Ask first\n\nOpen with the question.\n'), { text: 'Open with the question.', more: false });
  assert.deepEqual(note('# Another heading\n\nBody'), { text: '# Another heading\n\nBody', more: false });
  assert.equal(note('# Ask first\n'), null);
  const long = note('字'.repeat(1300))!;
  assert.deepEqual([long.text.length, long.more], [1200, true]);
  assert.deepEqual(proposedText({ ...base, kind: 'append-section', heading: 'Review', text: 'A good day.' }), { text: 'A good day.', more: false });
  assert.equal(proposedText({ ...base, kind: 'mark-processed', at: '2026-12-09T00:00:00Z' }), null);
});
