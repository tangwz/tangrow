// From an answer to organizing (docs/AI-WORKSPACE.md 4.5, acceptance 11 and 12): what each action works on, the
// consent before sending more, edited items in the conversation, and what undo left alone.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatSessions, type ChatSessionsDeps, type RunOptions } from '../src/chat-sessions';
import { memoryChatStore } from '../src/chat-store';
import { answerHint, distillAddedScope, distillScope, wikiAddedScope, wikiScope, type NotMaterial } from '../src/chat-organize';
import { changeSetSummary, editedLines, runHistory, withEdits, type RunRecordView, type RunResult } from '../src/chat-runs';
import type { ChatTurnOutcome, ChatTurnRequest } from '../src/engine/chat';
import type { StoredChangeSet, StoredProposal } from '../src/engine/runs';
import { translate } from '../src/i18n';

const A = 'Resources/固定间隔压测.md';
const B = 'Resources/随机退避压测.md';
const D = 'Cards/重试会放大下游负载.md';
const TOPIC = 'Resources/Wiki/重试策略.md';
const E = 'Resources/排队素材.md';

const KINDS: Record<string, NotMaterial | null> = { [A]: null, [B]: null, [D]: 'card', [TOPIC]: 'wiki', [E]: null };
const judge = (path: string): NotMaterial | null => path in KINDS ? KINDS[path]! : 'other';

/** An answer citing A (sent whole), B (sent as a passage), card D and the topic page. */
function answer(text = '随机退避降低了峰值，但 B 没统计总量。'): ChatTurnOutcome {
  const cite = (path: string, letter: string) => ({ source: `S${letter}`, letter, path, title: path.replace(/^.*\//u, '').replace(/\.md$/u, ''), quote: '峰值', section: null });
  return {
    state: 'answered',
    answer: { title: '两次压测的峰值差异', blocks: [{ text, evidence: [cite(A, 'A'), cite(B, 'B')] }, { text: '旧卡片和主题页也提到负载。', evidence: [cite(D, 'C'), cite(TOPIC, 'D'), cite(A, 'A')] }], dropped: 0 },
    sent: [
      { letter: 'A', path: A, title: '固定间隔压测', passage: false },
      { letter: 'B', path: B, title: '随机退避压测', passage: true },
      { letter: 'C', path: D, title: '重试会放大下游负载', passage: false },
      { letter: 'D', path: TOPIC, title: '重试策略', passage: false }
    ],
    approval: null, sourceTokens: 10, usage: { input: 10, output: 5 }
  };
}

function setup(reply: () => ChatTurnOutcome = answer) {
  const organized: Array<{ task: string; path: string | null; options: RunOptions }> = [];
  let clock = 1_000;
  const deps: ChatSessionsDeps = {
    store: () => memoryChatStore(),
    askChat: async (request: ChatTurnRequest) => { request.onGenerating?.('Svc'); return reply(); },
    read: async () => null,
    allowed: () => () => true,
    exists: () => true,
    kind: () => '',
    t: (source, values) => translate('en', source, values),
    describeError: (error) => error instanceof Error ? error.message : String(error),
    organize: async (task, path, options) => { organized.push({ task, path, options }); return { state: 'proposal', proposalId: 'p1' }; },
    runResult: () => ({ result: { created: 1, modified: 0, changes: [{ id: 'page', kind: 'create-note', target: TOPIC }] }, sent: [A, B] }),
    runRecord: () => ({ open: true, expired: false, pending: true, sets: [] }),
    now: () => (clock += 1_000),
    id: (() => { let next = 0; return () => `s${++next}`; })()
  };
  return { manager: new ChatSessions(deps), organized, deps };
}

async function askedSession() {
  const fixture = setup();
  const session = fixture.manager.create([{ path: B, name: '随机退避压测', focus: '加入随机延迟后峰值降低', section: '结果' }, { path: A, name: '固定间隔压测' }]);
  const turn = await fixture.manager.ask(session, '两次实验有什么差别？');
  assert.equal(turn?.state, 'answered');
  return { ...fixture, session, turn: turn! };
}

test('acceptance 11: compiling takes only the answer\'s qualifying evidence and lists what was left out', async () => {
  const { session, turn } = await askedSession();
  const scope = wikiScope(turn, judge);
  assert.deepEqual(scope.materials, [A, B], 'A and B, in the order cited; nothing outside the evidence (E) is added');
  assert.deepEqual(scope.excluded, [{ path: D, reason: 'card' }, { path: TOPIC, reason: 'wiki' }]);
  // A went out whole in the turn; B only as a passage: its full text is new scope, and so are the topic pages.
  assert.deepEqual(wikiAddedScope(session, scope.materials), [{ kind: 'full', path: B }, { kind: 'wiki-topics' }]);
  // The answer goes along as a hint: its text, not its evidence quotes.
  assert.equal(answerHint(turn), '随机退避降低了峰值，但 B 没统计总量。\n\n旧卡片和主题页也提到负载。');
  // An answer without evidence offers no material, so the panel asks the user to pick one instead of using the vault.
  assert.deepEqual(wikiScope({ state: 'answered', answer: { title: null, blocks: [{ text: 'x', evidence: [] }], dropped: 0 } }, judge), { materials: [], excluded: [] });
  // A turn that did not answer offers nothing at all.
  assert.deepEqual(wikiScope({ state: 'error' }, judge).materials, []);
});

test('acceptance 11: declining the wider scope sends nothing and the conversation goes on; agreeing runs only the chosen scope', async () => {
  const { manager, session, turn, organized } = await askedSession();
  const scope = wikiScope(turn, judge);
  const asked: number[] = [];
  const spec = (agree: boolean) => ({
    task: 'wiki-compile', path: null, name: 'A · B', title: 'Compile into the Wiki · A · B', fromTurn: turn.id, hint: answerHint(turn),
    scope: scope.materials, excluded: scope.excluded, consent: async () => { asked.push(turn.id); return agree; }
  });
  const declined = await manager.runTask(session, spec(false));
  assert.equal(declined?.state, 'cancelled');
  assert.equal(organized.length, 0, 'cancelling sends nothing: no organizing request starts');
  assert.deepEqual([declined?.fromTurn, declined?.scope, declined?.excluded], [turn.id, [A, B], [{ path: D, reason: 'card' }, { path: TOPIC, reason: 'wiki' }]]);
  // The conversation can keep going.
  assert.equal((await manager.ask(session, '那重试总量呢？'))?.state, 'answered');

  const agreed = await manager.runTask(session, spec(true));
  assert.equal(agreed?.state, 'proposal');
  assert.equal(organized.length, 1);
  assert.equal(organized[0]!.task, 'wiki-compile');
  assert.deepEqual(organized[0]!.options.scope, [A, B], 'only A and B: E waiting in the queue is not part of the run');
  assert.equal(organized[0]!.options.hint, answerHint(turn));
  // Every note the conversation sent goes along for the live exclusion check before the hint is sent.
  assert.deepEqual([...organized[0]!.options.hintPaths!()].sort(), [A, B, D, TOPIC].sort());
  assert.deepEqual(asked, [turn.id, turn.id]);
  // A chosen material that moves is followed, so a retry from the run block still finds it.
  session.rename(B, 'Resources/改名后.md');
  assert.deepEqual(agreed?.scope, [A, 'Resources/改名后.md']);
  // The run block keeps where it came from, but never the answer text or note bodies.
  const stored = JSON.stringify(session.runs.map(({ controller: _c, ...run }) => run));
  assert.doesNotMatch(stored, /随机退避降低了峰值/u);
});

test('distilling offers the evidence notes (a selection as its passage) and asks before sending its section and similar cards', async () => {
  const { session, turn, manager, organized } = await askedSession();
  const { sources, excluded } = distillScope(turn, judge);
  assert.deepEqual(excluded, [{ path: D, reason: 'card' }]);
  assert.deepEqual(sources.map((source) => source.path), [A, B, TOPIC], 'cards are not distilled again');
  const passage = sources.find((source) => source.path === B)!;
  assert.deepEqual([passage.focus, passage.section], ['加入随机延迟后峰值降低', '结果']);
  // The passage is the one this turn sent: replacing or removing the selection afterwards changes nothing.
  session.addSource({ path: B, name: '随机退避压测', focus: '另一段无关的文字', section: '附录' });
  assert.deepEqual(distillScope(turn, judge).sources.find((source) => source.path === B)?.focus, '加入随机延迟后峰值降低');
  session.removeSource(B);
  assert.deepEqual(distillScope(turn, judge).sources.find((source) => source.path === B)?.focus, '加入随机延迟后峰值降低');
  // Once the passage is lost (a restart keeps no passage text), the source is the whole note, named as such in the scope dialog.
  const restarted = { ...turn, passages: undefined };
  const whole = distillScope(restarted, judge).sources.find((source) => source.path === B)!;
  assert.equal(whole.focus, undefined);
  assert.deepEqual(distillAddedScope(session, whole), [{ kind: 'full', path: B }, { kind: 'similar-cards' }]);
  assert.deepEqual(distillAddedScope(session, passage), [{ kind: 'section', path: B, section: '结果' }, { kind: 'similar-cards' }]);
  assert.deepEqual(distillAddedScope(session, sources[0]!), [{ kind: 'similar-cards' }], 'A was already sent whole');
  // No traceable source: nothing to distill from (the panel suggests /file).
  assert.deepEqual(distillScope({ state: 'answered', answer: { title: null, blocks: [{ text: 'x', evidence: [] }], dropped: 0 } }, judge), { sources: [], excluded: [] });

  const run = await manager.runTask(session, {
    task: 'distill-cards', path: B, name: '随机退避压测 · selection', title: 't', focus: { focus: passage.focus!, section: passage.section! },
    fromTurn: turn.id, hint: answerHint(turn), consent: async () => true
  });
  assert.equal(run?.state, 'proposal');
  assert.deepEqual([organized[0]!.path, organized[0]!.options.focus, organized[0]!.options.section, organized[0]!.options.hint], [B, passage.focus, '结果', answerHint(turn)]);
});

test('a Wiki run whose chosen materials exceed one batch keeps the count still waiting, and it survives a restart', async () => {
  const { manager, session, turn, deps } = await askedSession();
  deps.organize = async () => ({ state: 'proposal', proposalId: 'p1', deferred: 2 });
  const run = await manager.runTask(session, { task: 'wiki-compile', path: null, name: 'A · B', title: 't', fromTurn: turn.id, hint: answerHint(turn), scope: [A, B] });
  assert.equal(run?.deferred, 2);
  const { readStoredRun } = await import('../src/chat-runs');
  assert.equal(readStoredRun(JSON.parse(JSON.stringify({ ...run, controller: undefined })))?.deferred, 2);
  deps.organize = async () => ({ state: 'proposal', proposalId: 'p1' });
  const next = await manager.runTask(session, { task: 'wiki-compile', path: null, name: 'A · B', title: 't', fromTurn: turn.id, hint: answerHint(turn), scope: [A, B] });
  assert.equal(next?.deferred, undefined);
});

test('a note or folder renamed while the "send more" question is open: Continue works on the chosen notes where they are now', async () => {
  const { manager, session, turn, organized } = await askedSession();
  // Distilling B: B is renamed in another window, then the user continues.
  const renamedB = 'Resources/随机退避（改名）.md';
  const distill = await manager.runTask(session, {
    task: 'distill-cards', path: B, name: 'B', title: 't', fromTurn: turn.id, hint: answerHint(turn),
    consent: async () => { session.rename(B, renamedB); return true; }
  });
  assert.equal(distill?.state, 'proposal');
  assert.equal(organized[0]!.path, renamedB, 'the distill goes to the renamed note');
  // Compiling A and the renamed B: their folder is renamed meanwhile.
  const compile = await manager.runTask(session, {
    task: 'wiki-compile', path: null, name: 'A · B', title: 't', fromTurn: turn.id, hint: answerHint(turn), scope: [A, renamedB],
    consent: async () => { session.rename('Resources', 'Library'); return true; }
  });
  assert.equal(compile?.state, 'proposal');
  assert.deepEqual(organized[1]!.options.scope, ['Library/固定间隔压测.md', 'Library/随机退避（改名）.md'], 'no chosen material is lost');
  assert.deepEqual(compile?.scope, organized[1]!.options.scope);
});

test('acceptance 11: items edited in the full review are marked as edited in the conversation and its history', async () => {
  const { manager, session, deps } = await askedSession();
  let view: RunRecordView = { open: true, expired: false, pending: true, sets: [] };
  deps.runRecord = () => view;
  deps.runResult = () => ({ result: { created: 1, modified: 0, changes: [{ id: 'task', kind: 'add-task', target: 'Tasks.md', detail: 'Original' }] }, sent: [A] });
  const run = (await manager.runTask(session, { task: 'para-file', path: A, name: 'A', title: 't' }))!;
  assert.equal(run.result?.changes[0]?.edited, undefined);
  // The review edited the task text; then the proposal was applied there.
  view = { open: false, expired: false, sets: [{ id: 'cs', done: 1, paused: 0, undone: false, skipped: 0, targets: ['Tasks.md'] }], edited: [{ id: 'task', kind: 'add-task', target: 'Tasks.md', detail: 'My own words', edited: true }] };
  manager.syncRuns();
  assert.deepEqual(run.result?.changes[0], { id: 'task', kind: 'add-task', target: 'Tasks.md', detail: 'My own words', edited: true, proposed: 'Tasks.md' });
  const labels = { task: (task: string) => task, change: (kind: string) => kind, section: (id: string) => id, t: (source: string, values?: Record<string, string | number>) => translate('en', source, values) };
  const history = runHistory(run, labels)!;
  // Marked as edited in the history sent with later turns, but what the user typed in the review stays local.
  assert.match(history.answer, /^- add-task \[edited by the user\]$/mu);
  assert.doesNotMatch(history.answer, /My own words|Original/u);
  assert.match(history.answer, /Applied 1/u);
  // Nothing new to take in: no change.
  assert.equal(withEdits(run.result!, view.edited), null);
});

test('the links under an applied set follow renames and folder moves, and keep following after the next sync', async () => {
  const { manager, session, deps } = await askedSession();
  let view: RunRecordView = { open: true, expired: false, pending: true, sets: [] };
  deps.runRecord = () => view;
  deps.runResult = () => ({ result: { created: 1, modified: 1, changes: [{ id: 'page', kind: 'create-note', target: TOPIC }, { id: 'task', kind: 'add-task', target: 'Tasks.md' }] }, sent: [A] });
  const run = (await manager.runTask(session, { task: 'wiki-compile', path: null, name: 'A', title: 't' }))!;
  view = { open: false, expired: false, sets: [{ id: 'cs', done: 2, paused: 0, undone: false, skipped: 0, targets: [TOPIC, 'Tasks.md'] }] };
  manager.syncRuns();
  // The result page's folder is renamed, and the task note moved.
  session.rename('Resources/Wiki', 'Resources/百科');
  session.rename('Tasks.md', 'Areas/Tasks.md');
  const moved = ['Resources/百科/重试策略.md', 'Areas/Tasks.md'];
  assert.deepEqual(run.outcome?.sets[0]?.targets, moved);
  // The records still name the old paths; the next sync keeps the followed ones.
  manager.syncRuns();
  assert.deepEqual(run.outcome?.sets[0]?.targets, moved);
  assert.deepEqual(run.result?.changes.map((change) => change.target), moved);
  // Undone later, leaving the hand-edited page: the skipped item opens where the page is now.
  view = { open: false, expired: false, sets: [{ id: 'cs', done: 2, paused: 0, undone: true, skipped: 1, targets: [TOPIC, 'Tasks.md'], skippedItems: [{ kind: 'create-note', target: TOPIC }] }] };
  manager.syncRuns();
  assert.deepEqual(run.outcome?.sets[0]?.skippedItems, [{ kind: 'create-note', target: moved[0] }]);
  assert.deepEqual(run.outcome?.sets[0]?.targets, moved);
});

test('an edited card follows a new title given in the review, and a rename in the vault, each where it happened', async () => {
  const { manager, session, deps } = await askedSession();
  const OLD = 'Cards/旧标题.md';
  const NEW = 'Cards/新标题.md';
  let view: RunRecordView = { open: true, expired: false, pending: true, sets: [] };
  deps.runRecord = () => view;
  deps.runResult = () => ({ result: { created: 1, modified: 0, changes: [{ id: 'card', kind: 'create-note', target: OLD }] }, sent: [A] });
  const run = (await manager.runTask(session, { task: 'distill-cards', path: A, name: 'A', title: 't' }))!;
  const edit = (target: string) => [{ id: 'card', kind: 'create-note' as const, target, edited: true as const }];
  // First the body is edited (same target), then the title: the proposal now names another note.
  view = { ...view, edited: edit(OLD) };
  manager.syncRuns();
  assert.equal(run.result?.changes[0]?.target, OLD);
  view = { ...view, edited: edit(NEW) };
  manager.syncRuns();
  assert.equal(run.result?.changes[0]?.target, NEW, 'a new title in the review is followed');
  // Applied, then the card is renamed in the vault: the records keep the written path, the line follows the note.
  view = { open: false, expired: false, sets: [{ id: 'cs', done: 1, paused: 0, undone: false, skipped: 0, targets: [NEW] }], edited: edit(NEW) };
  manager.syncRuns();
  session.rename(NEW, 'Cards/改名后.md');
  manager.syncRuns();
  assert.equal(run.result?.changes[0]?.target, 'Cards/改名后.md', 'a rename in the vault is followed and kept');
  assert.deepEqual(run.outcome?.sets[0]?.targets, ['Cards/改名后.md']);
});

test('edited lines come from the open proposal and from change sets made from it', () => {
  const change = (id: string, text: string) => ({ id, kind: 'add-task' as const, target: 'Tasks.md', text, reason: '', sources: [], confidence: 'high' as const });
  const stored = { proposal: { id: 'p', changes: [change('b', 'Open edit')] }, edited: ['b'] } as unknown as StoredProposal;
  const set = { record: { changes: [change('a', 'Applied edit')] }, edited: ['a'] } as unknown as StoredChangeSet;
  assert.deepEqual(editedLines(stored, [set]).map((line) => [line.id, line.detail, line.edited]), [['a', 'Applied edit', true], ['b', 'Open edit', true]]);
  const result: RunResult = { created: 0, modified: 1, changes: [{ id: 'a', kind: 'add-task', target: 'Tasks.md', detail: 'Model text' }] };
  assert.equal(withEdits(result, editedLines(stored, [set]))?.changes[0]?.detail, 'Applied edit');
});

test('acceptance 12: an undone set lists the items it left alone because they were edited after writing', () => {
  const entry = {
    device: 'd', proposalId: 'p',
    record: {
      id: 'cs', state: 'undone',
      changes: [{ id: 'page', kind: 'create-note', target: TOPIC }, { id: 'card', kind: 'create-note', target: 'Cards/新卡片.md' }],
      items: { page: { status: 'done', undo: 'skipped' }, card: { status: 'done', undo: 'done' } }
    }
  } as unknown as StoredChangeSet;
  const summary = changeSetSummary(entry);
  assert.deepEqual([summary.undone, summary.skipped, summary.skippedItems], [true, 1, [{ kind: 'create-note', target: TOPIC }]]);
  assert.deepEqual(summary.targets, [TOPIC, 'Cards/新卡片.md'], '"Open result" knows what the set wrote');
});
