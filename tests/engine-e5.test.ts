// E5 organizing tasks (docs/AI-ENGINE.md 8.6–8.10): read-only results, the weekly and monthly review, reviewing open
// tasks, and the project brief and plan. Context rules, model-reply deviations, unchecked notes and stored results.

import assert from 'node:assert/strict';
import test from 'node:test';
import { ContextError, ContextLoader, type ContextReader } from '../src/engine/context';
import {
  linksTo, periodicReviewContext, projectContext, taskDate, taskLines, taskReviewContext, TASK_LINES_ROLE, TASK_REVIEW_LINES,
  type PeriodicReviewInput, type ProjectInput, type TaskReviewInput
} from '../src/engine/context-rules';
import { KnowledgeIndex, type NoteSnapshot } from '../src/engine/knowledge-query';
import { buildProposal, type TaskSpec } from '../src/engine/registry';
import { riskOf } from '../src/engine/risk';
import { plainText, readRunReport, reportMarkdown, scopeReport, type RunReport } from '../src/engine/run-report';
import { proposalActionable, proposalOpen, readEngineRuns, type StoredProposal } from '../src/engine/runs';
import { EngineRuntime } from '../src/engine/runtime';
import { createPeriodicReviewTask } from '../src/engine/tasks/periodic-review';
import { createProjectBriefTask } from '../src/engine/tasks/project-brief';
import { createProjectPlanTask, MAX_PLAN_TASKS, planTaskText } from '../src/engine/tasks/project-plan';
import { createTaskReviewTask } from '../src/engine/tasks/task-review';
import type { AddTaskChange, AppendSectionChange, ChangeSetRecord, CreateNoteChange, EngineHost } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

function split(content: string): { fields: Record<string, unknown> | null; body: string } {
  const info = getFrontMatterInfo(content);
  return info.exists ? { fields: parseYaml(info.frontmatter) as Record<string, unknown>, body: content.slice(info.contentStart) } : { fields: null, body: content };
}

class Vault implements ContextReader, ValidationHost, EngineHost {
  files = new Map<string, string>();
  async create(path: string, content: string): Promise<void> { if (this.files.has(path)) throw new Error('exists'); this.files.set(path, content); }
  async replace(path: string, expected: string, next: string): Promise<boolean> {
    if (this.files.get(path) !== expected) return false;
    this.files.set(path, next);
    return true;
  }
  async processFrontMatter(path: string, update: (fields: Record<string, unknown>) => void): Promise<boolean> {
    const content = this.files.get(path);
    if (content === undefined) throw new Error('missing');
    const { fields, body } = this.split(content);
    const next = { ...(fields ?? {}) };
    update(next);
    this.files.set(path, this.serialize(next, body));
    return true;
  }
  async trash(path: string, expected: string): Promise<boolean> { if (this.files.get(path) !== expected) return false; this.files.delete(path); return true; }
  serialize(fields: Record<string, unknown>, body: string): string { return `---\n${stringifyYaml(fields)}---\n${body}`; }
  records: ChangeSetRecord[] = [];
  async saveRecord(record: ChangeSetRecord): Promise<void> { this.records.push(structuredClone(record)); }
  reads: string[] = [];
  constructor(files: Record<string, string>) { for (const [path, content] of Object.entries(files)) this.files.set(path, content); }
  async read(path: string): Promise<string | null> { this.reads.push(path); return this.files.get(path) ?? null; }
  split = split;
  exists(path: string): boolean { return this.files.has(path); }
  resolveLink(linkpath: string): string | null {
    const wanted = linkpath.replace(/\.md$/u, '');
    for (const path of this.files.keys()) {
      const bare = path.replace(/\.md$/u, '');
      if (bare === wanted || bare.endsWith(`/${wanted}`)) return path;
    }
    return null;
  }
}

function index(vault: Vault): KnowledgeIndex {
  const knowledge = new KnowledgeIndex();
  knowledge.build([...vault.files.entries()].map(([path, content]): NoteSnapshot => {
    const parts = split(content);
    return { path, title: path.replace(/^.*\//u, '').replace(/\.md$/u, ''), fields: parts.fields, links: [], excerpt: parts.body.trim() };
  }));
  return knowledge;
}

const NOW = '2026-12-10T20:00:00.000Z';
const BUDGET = { limit: 100_000, reserved: 0 };
const EXCLUSIONS = { supportFolder: '99-Tangrow', archiveFolder: '90-Archive', aiExcludedFolders: ['Private'] };
const deps = (vault: Vault, omit?: Set<string>) => ({ loader: new ContextLoader(vault), index: index(vault), exclusions: EXCLUSIONS, budget: BUDGET, ...(omit ? { omit } : {}) });

// ---------------------------------------------------------------------------
// Task lines

test('task lines are read outside code fences, from lists, numbered lists and quotes, without comments', () => {
  const body = [
    '- [ ] Open task 📅 2026-12-09',
    '  * [x] Done task ✅ 2026-12-08',
    '> - [/] Quoted, in progress',
    '1. [-] Cancelled',
    '```',
    '- [ ] Inside a fence',
    '```',
    '- [ ] Has <!-- secret --> a comment',
    '- [ ]',
    '- plain item'
  ].join('\n');
  assert.deepEqual(taskLines(body), [
    { line: 1, status: ' ', text: 'Open task 📅 2026-12-09' },
    { line: 2, status: 'x', text: 'Done task ✅ 2026-12-08' },
    { line: 3, status: '/', text: 'Quoted, in progress' },
    { line: 4, status: '-', text: 'Cancelled' },
    { line: 8, status: ' ', text: 'Has a comment' }
  ]);
  assert.equal(taskDate('Pay rent 📅 2026-12-01 ✅ 2026-12-02', 'due'), '2026-12-01');
  assert.equal(taskDate('Pay rent 📅 2026-12-01 ✅ 2026-12-02', 'done'), '2026-12-02');
  assert.equal(taskDate('Pay rent 📅 2026-12-011', 'due'), null);
  // A date inside inline code is literal text, as in the task index; the real marker after it counts.
  assert.equal(taskDate('Explain `📅 2026-12-31` in the task guide 📅 2026-12-10', 'due'), '2026-12-10');
  assert.equal(taskDate('Note `✅ 2026-12-01` syntax', 'done'), null);
  assert.ok(linksTo('Draft the post [[20-Project/Launch/Launch|Launch]]', '20-Project/Launch/Launch.md'));
  assert.ok(linksTo('Draft the post [[Launch]]', '20-Project/Launch/Launch.md'));
  // A link written as inline code is documentation, not a project link, as in the task workbench.
  assert.equal(linksTo('Document the `[[Launch]]` syntax', '20-Project/Launch/Launch.md', '', () => '20-Project/Launch/Launch.md'), false);
  assert.equal(linksTo('Explain ``[x](Launch.md)`` links', '20-Project/Launch/Launch.md'), false);
  assert.ok(linksTo('`code` then [[Launch]]', '20-Project/Launch/Launch.md'));
  assert.ok(linksTo('Draft the post [Launch](20-Project/Launch/Launch.md)', '20-Project/Launch/Launch.md'));
  assert.ok(!linksTo('Draft the post [[Launch party]]', '20-Project/Launch/Launch.md'));
  assert.ok(!linksTo('Launch the site', '20-Project/Launch/Launch.md'));
  // With Obsidian's resolution, a bare name links only the note it resolves to, not every note with that name.
  const resolve = (link: string) => link === 'Launch' ? '20-Project/A/Launch.md' : null;
  assert.ok(linksTo('Book [[Launch]]', '20-Project/A/Launch.md', 'Tasks.md', resolve));
  assert.ok(!linksTo('Book [[Launch]]', '20-Project/B/Launch.md', 'Tasks.md', resolve));
});

test('task lines inside HTML or Obsidian comments are not tasks', () => {
  const body = [
    '- [ ] Visible', '<!--', '- [ ] Removed in an HTML comment', '-->', '%%', '- [ ] Removed in an Obsidian comment', '%%',
    '- [ ] Inline %%hidden%% kept', '- [ ] Half <!-- starts here', '- [ ] still hidden -->', '- [x] After'
  ].join('\n');
  assert.deepEqual(taskLines(body).map((line) => [line.line, line.text]), [[1, 'Visible'], [8, 'Inline kept'], [9, 'Half'], [11, 'After']]);
});

test('fenced examples inside blockquotes and list items are not tasks', () => {
  const body = ['- [ ] Real', '> ```markdown', '> - [ ] Example only', '> ```', '- Steps:', '  ```', '  - [ ] Listed example', '  ```', '- [ ] Also real'].join('\n');
  assert.deepEqual(taskLines(body).map((line) => line.text), ['Real', 'Also real']);
});

test('indented code examples are not tasks, while nested list tasks still are', () => {
  const body = ['Write tasks like this:', '', '    - [ ] Example only', '    - [x] Another example', '', '- [ ] Real', '    - [ ] Nested real', '', '        - [ ] Deep nested real', 'Paragraph.', '', '\t- [ ] Tab-indented example'].join('\n');
  assert.deepEqual(taskLines(body).map((line) => line.text), ['Real', 'Nested real', 'Deep nested real']);
});

test('a comment opener written as inline code is literal text and hides nothing', () => {
  const body = ['- [ ] Document the `<!--` marker', '- [ ] Explain `%%` comments', '- [ ] Still a task', 'Use `<!--` in prose.', '- [x] Done too'].join('\n');
  assert.deepEqual(taskLines(body).map((line) => line.line), [1, 2, 3, 5]);
});

// ---------------------------------------------------------------------------
// Weekly and monthly review (8.7)

const WEEK = 'Journal/2026-W50.md';
const LAST_WEEK = 'Journal/2026-W49.md';
const MONDAY = 'Journal/2026-12-07.md';
const TODAY = 'Journal/2026-12-10.md';
const TASKS = '10-Life/Tasks.md';
const CAPTURE = '00-Inbox/Small launches.md';

function weekFiles(week = true): Vault {
  return new Vault({
    ...(week ? { [WEEK]: '# 2026-W50\n\nFocus: launch.\n' } : {}),
    [LAST_WEEK]: '# 2026-W49\n\nPlanned the launch.\n',
    [MONDAY]: '# 2026-12-07\n\nWrote the plan.\n\n- [ ] Call the printer 📅 2026-12-09\n',
    [TODAY]: '# 2026-12-10\n\nShipped the beta.\n',
    [CAPTURE]: '---\ntangrow_kind: capture\n---\nSmall launches teach more.\n\n- [ ] Ask Ana 📅 2026-12-11\n',
    [TASKS]: [
      '# Tasks', '',
      '- [ ] Send the flyers 📅 2026-12-12',
      '- [ ] Book the venue 📅 2027-01-20',
      '- [ ] Someday maybe',
      '- [x] Print the flyers ✅ 2026-12-08',
      '- [x] Old chore ✅ 2026-11-30'
    ].join('\n'),
    '10-Life/Errands.md': '- [ ] Undated errand\n- [x] Long done ✅ 2026-10-01\n',
    'Private/Diary.md': '- [ ] Secret errand 📅 2026-12-09\n'
  });
}

function weekInput(extra: Partial<PeriodicReviewInput> = {}): PeriodicReviewInput {
  return {
    taskVersion: 1, period: 'weekly', start: '2026-12-07', end: '2026-12-13', today: '2026-12-10', title: '2026-W50',
    note: { path: WEEK, exists: true }, previous: LAST_WEEK, journals: [TODAY, MONDAY], captures: [CAPTURE], cards: [],
    taskNotes: [TASKS, MONDAY, CAPTURE, '10-Life/Errands.md', 'Private/Diary.md'], ...extra
  };
}

test('the weekly review sends the week by role and only the task lines due by its end or done in it', async () => {
  const vault = weekFiles();
  const selection = await periodicReviewContext(weekInput(), deps(vault));
  assert.deepEqual(selection.notes.map((note) => [note.path, note.role, note.sent]), [
    [WEEK, 'period-note', 'full'], [TODAY, 'daily-journal', 'full'], [MONDAY, 'daily-journal', 'full'],
    [TASKS, TASK_LINES_ROLE, 'section'], [CAPTURE, 'new-capture', 'excerpt'], [LAST_WEEK, 'previous-period-note', 'excerpt']
  ]);
  const tasks = selection.notes.find((note) => note.path === TASKS)!;
  // The review looks back from today: a task due later this week is not part of it yet.
  assert.equal(tasks.text, '- [x] Print the flyers ✅ 2026-12-08');
  const sunday = await periodicReviewContext(weekInput({ today: '2026-12-13' }), deps(weekFiles()));
  assert.equal(sunday.notes.find((note) => note.path === TASKS)!.text, '- [ ] Send the flyers 📅 2026-12-12\n- [x] Print the flyers ✅ 2026-12-08');
  // A note with no task lines in the period is left out; an excluded one is title-only and never read.
  assert.ok(!selection.notes.some((note) => note.path === '10-Life/Errands.md'));
  assert.ok(!vault.reads.includes('Private/Diary.md'));
  assert.deepEqual(selection.plan.titleOnly?.map((entry) => entry.path), ['Private/Diary.md']);
  assert.deepEqual(selection.plan.allowedChanges, ['append-section']);
  assert.deepEqual(selection.plan.targets, []);
  assert.match(selection.blocks[0]!.text, /^Week 2026-W50: 2026-12-07 to 2026-12-13\. Today is 2026-12-10\.$/u);
});

test('task notes with nothing for the period do not use up the note limit', async () => {
  const vault = weekFiles();
  const filler = Array.from({ length: 35 }, (_, index) => `10-Life/Old ${index}.md`);
  for (const path of filler) vault.files.set(path, '- [x] Done long ago\n');
  const selection = await periodicReviewContext(weekInput({ taskNotes: [...filler, TASKS] }), deps(vault));
  assert.ok(selection.notes.some((note) => note.path === TASKS), 'the note with an overdue task is still sent');
  assert.ok(!selection.notes.some((note) => note.path.startsWith('10-Life/Old')));
});

test('unchecking a task note in the send preview sends none of its task lines', async () => {
  const vault = weekFiles();
  const selection = await periodicReviewContext(weekInput(), deps(vault, new Set([TASKS])));
  assert.ok(!selection.notes.some((note) => note.path === TASKS));
  assert.ok(!selection.notes.some((note) => note.text.includes('Send the flyers') || note.text.includes('Print the flyers')));
  assert.deepEqual(selection.preview.omitted.map((entry) => [entry.path, entry.role]), [[TASKS, TASK_LINES_ROLE]]);
});

test('a missing weekly note is created first and the review depends on it; an empty week is empty', async () => {
  const vault = weekFiles(false);
  const input = weekInput({ note: { path: WEEK, exists: false } });
  const selection = await periodicReviewContext(input, deps(vault));
  assert.deepEqual(selection.plan.allowedChanges, ['create-note', 'append-section']);
  assert.deepEqual(selection.plan.createFolders, ['Journal']);
  const task = createPeriodicReviewTask({ period: 'weekly', selection, note: { path: WEEK, create: { fields: { journal: 'Weekly' }, body: '# 2026-W50\n' } }, locale: 'zh-CN' });
  const proposal = buildProposal(task as TaskSpec, { review: '## 本周\n- 发布了测试版 [[Journal/2026-12-10.md]]，还有 [[Nowhere]]。', reason: '基于本周日记。', confidence: 'high' }, selection.plan, vault, { id: 'p', now: NOW });
  assert.deepEqual(proposal.dropped, []);
  const [note, review] = proposal.changes as [CreateNoteChange, AppendSectionChange];
  assert.deepEqual([note.kind, note.target, note.fields], ['create-note', WEEK, { journal: 'Weekly' }]);
  assert.deepEqual([review.kind, review.target, review.heading, review.requires], ['append-section', WEEK, '周回顾', [note.id]]);
  assert.ok(review.text.startsWith('**本周**'), 'headings would split the review section');
  assert.ok(review.text.includes('[[Journal/2026-12-10|2026-12-10]]') && review.text.includes('还有 Nowhere。'), review.text);
  assert.equal(riskOf(review, { todayJournal: WEEK }), 'low');
  // An empty draft proposes nothing, not even the note.
  assert.equal(buildProposal(task as TaskSpec, { review: '   ' }, selection.plan, vault, { id: 'q', now: NOW }).changes.length, 0);
  assert.equal(buildProposal(task as TaskSpec, { review: 42 }, selection.plan, vault, { id: 'r', now: NOW }).changes.length, 0);
  const quiet = new Vault({ [TASKS]: '- [ ] Someday maybe\n' });
  await assert.rejects(periodicReviewContext(weekInput({ note: { path: WEEK, exists: false }, previous: null, journals: [], captures: [], taskNotes: [TASKS] }), deps(quiet)),
    (error: unknown) => error instanceof ContextError && error.code === 'empty');
});

test('links from the user\'s periodic-note template are kept when the note is created', async () => {
  const vault = weekFiles(false);
  const selection = await periodicReviewContext(weekInput({ note: { path: WEEK, exists: false } }), deps(vault));
  const create = { fields: { up: '[[Reviews]]' }, body: '# 2026-W50\n\nSee [[Projects]].\n' };
  const task = createPeriodicReviewTask({ period: 'weekly', selection, note: { path: WEEK, create }, locale: 'en' });
  const proposal = buildProposal(task as TaskSpec, { review: '- A good week.', reason: '', confidence: 'high' }, selection.plan, vault, { id: 'p', now: NOW });
  assert.deepEqual(proposal.dropped, []);
  assert.deepEqual(proposal.changes.map((change) => change.kind), ['create-note', 'append-section']);
});

test('the monthly review sends daily Journals as excerpts and writes under its own heading', async () => {
  const vault = new Vault({ 'Journal/2026-12.md': '# 2026-12\n', [TODAY]: `# 2026-12-10\n\n${'Long day. '.repeat(200)}\n` });
  const selection = await periodicReviewContext({
    taskVersion: 1, period: 'monthly', start: '2026-12-01', end: '2026-12-31', today: '2026-12-10', title: '2026-12',
    note: { path: 'Journal/2026-12.md', exists: true }, previous: null, journals: [TODAY], captures: [], cards: [], taskNotes: []
  }, deps(vault));
  assert.deepEqual(selection.notes.map((note) => [note.path, note.sent]), [['Journal/2026-12.md', 'full'], [TODAY, 'excerpt']]);
  assert.ok(selection.notes[1]!.text.length <= 610);
  const task = createPeriodicReviewTask({ period: 'monthly', selection, note: { path: 'Journal/2026-12.md', create: null }, locale: 'en' });
  const proposal = buildProposal(task as TaskSpec, { review: '- A long month.', reason: '', confidence: 'medium' }, selection.plan, vault, { id: 'p', now: NOW });
  assert.deepEqual(proposal.changes.map((change) => [change.kind, (change as AppendSectionChange).heading]), [['append-section', 'Monthly review']]);
});

// ---------------------------------------------------------------------------
// Review open tasks (8.8)

const REVIEW_FILES = {
  [TASKS]: '# Tasks\n\n- [ ] Send the flyers 📅 2026-12-01\n- [ ] Send flyers to the printer\n- [x] Done already\n- [ ] Learn the harp\n',
  '10-Life/Errands.md': '# Errands\n\nSome prose that is never sent.\n\n- [ ] Renew the passport\n',
  '10-Life/Quiet.md': '---\ntangrow_ai: false\n---\n- [ ] Quiet errand\n'
};
function reviewInput(): TaskReviewInput {
  return { taskVersion: 1, today: '2026-12-10', notes: [{ path: TASKS, modified: '2026-12-01' }, { path: '10-Life/Errands.md', modified: null }, { path: '10-Life/Quiet.md', modified: null }] };
}

test('reviewing open tasks sends only open task lines with ids and may change nothing', async () => {
  const vault = new Vault(REVIEW_FILES);
  const selection = await taskReviewContext(reviewInput(), deps(vault));
  assert.deepEqual(selection.notes.map((note) => [note.path, note.role, note.sent]), [[TASKS, TASK_LINES_ROLE, 'section'], ['10-Life/Errands.md', TASK_LINES_ROLE, 'section']]);
  assert.equal(selection.notes[0]!.text, '(note last edited 2026-12-01)\n[t1-3] - [ ] Send the flyers 📅 2026-12-01\n[t1-4] - [ ] Send flyers to the printer\n[t1-6] - [ ] Learn the harp');
  assert.equal(selection.notes[1]!.text, '[t2-5] - [ ] Renew the passport');
  assert.ok(!selection.notes.some((note) => note.text.includes('prose')));
  assert.deepEqual(selection.plan.allowedChanges, []);
  assert.deepEqual(selection.plan.titleOnly?.map((entry) => entry.reason), ['opt-out']);
  await assert.rejects(taskReviewContext({ ...reviewInput(), notes: [{ path: '10-Life/Quiet.md', modified: null }] }, deps(vault)),
    (error: unknown) => error instanceof ContextError && error.code === 'empty');
});

test('a task review result keeps only sent task ids, each task once, and changes nothing', async () => {
  const vault = new Vault(REVIEW_FILES);
  const selection = await taskReviewContext(reviewInput(), deps(vault, new Set(['10-Life/Errands.md'])));
  const task = createTaskReviewTask({ selection });
  const output = {
    today: [{ tasks: ['t1-3'], reason: 'It is overdue.' }, { tasks: ['t2-5'], reason: 'The note was unchecked.' }],
    decide: [{ tasks: ['[t1-3]', 't1-4'], reason: 'These look like duplicates.' }, { tasks: ['t9-9', 42], reason: 'Unknown.' }],
    drop: [{ tasks: ['t1-6'], reason: 'Not touched in <!-- x --> months [[Somewhere]].' }, 'nonsense'],
    extra: [{ tasks: ['t1-6'] }]
  };
  assert.deepEqual(task.toChanges(output as never, selection.plan), []);
  const report = scopeReport(task.report!(output as never, selection.plan), selection.plan);
  assert.deepEqual(report, { sections: [
    { id: 'today', items: [{ text: 'Send the flyers 📅 2026-12-01', reason: 'It is overdue.', notes: [TASKS] }] },
    { id: 'decide', items: [{ text: 'Send flyers to the printer', reason: 'These look like duplicates.', notes: [TASKS] }] },
    { id: 'drop', items: [{ text: 'Learn the harp', reason: 'Not touched in months Somewhere.', notes: [TASKS] }] }
  ] });
  assert.equal(task.report!({ today: [], decide: [], drop: [] }, selection.plan), null);
  assert.equal(task.report!(null as never, selection.plan), null);
  // A model reply with no proposal and no result is not kept.
  const proposal = buildProposal(task as TaskSpec, output, selection.plan, vault, { id: 'p', now: NOW });
  assert.deepEqual(proposal.changes, []);
});

// ---------------------------------------------------------------------------
// Read-only results (8.6)

test('a result stays within its run, survives a reload, is not pending and copies as Markdown', async () => {
  const plan = { sources: [{ path: TASKS, revision: 'r', role: TASK_LINES_ROLE, sent: 'section' as const }] };
  const raw = { sections: [
    { id: 'today', items: [{ text: '  Pay [[Bills|the bills]] <b>now</b>  ', reason: '```Due``` today', notes: [TASKS, 'Elsewhere.md', TASKS] }, { text: '   ', notes: [] }] },
    { id: 'today', items: [{ text: 'Twice', notes: [] }] },
    { id: 'invented', items: [{ text: 'Unknown section', notes: [] }] }
  ] } as unknown as RunReport;
  const report = scopeReport(raw, plan)!;
  assert.deepEqual(report, { sections: [{ id: 'today', items: [{ text: 'Pay the bills now', reason: 'Due today', notes: [TASKS] }] }] });
  assert.equal(plainText('<!-- hidden'), '');
  assert.equal(scopeReport({ sections: [] }, plan), null);
  const stored: StoredProposal = { proposal: { id: 'p', taskId: 'task-review', taskVersion: 1, changes: [], revisions: {}, dropped: [], createdAt: NOW }, sources: [], usage: null, report };
  assert.equal(proposalActionable(stored), false);
  assert.equal(proposalOpen(stored), true);
  const runs = readEngineRuns({ version: 1, proposals: [stored, { ...stored, proposal: { ...stored.proposal, id: 'q' }, report: { sections: 'bad' } }], changeSets: [], usage: {} }, Date.parse(NOW));
  assert.deepEqual(runs.proposals.map((entry) => [entry.proposal.id, entry.report]), [['p', report]]);
  assert.equal(readRunReport({ sections: [{ id: 'goal', items: [{ text: '', notes: [] }, { text: 'Ship', notes: ['a.md', 3] }] }] })?.sections[0]?.items.length, 1);
  assert.equal(reportMarkdown(report, 'Open task review', (text) => text), `## Open task review\n\n### Do today\n\n- Pay the bills now — Due today [[10-Life/Tasks|Tasks]]\n`);
});

test('a read-only run is stored for reading but does not count as pending', async () => {
  const vault = new Vault(REVIEW_FILES);
  const selection = await taskReviewContext(reviewInput(), deps(vault));
  let n = 0;
  const runtime = new EngineRuntime({
    host: vault, persist: async () => undefined, canUse: () => true, device: () => 'd', now: () => Date.parse(NOW),
    id: () => `id${++n}`, locale: () => 'en', notify: () => undefined
  });
  const reply = (json: unknown) => ({ id: 'fake', generate: async () => ({ json, text: '', usage: { input: 10, output: 5 } }) });
  const task = createTaskReviewTask({ selection }) as TaskSpec;
  const stored = await runtime.run({ task, plan: selection.plan, provider: reply({ today: [{ tasks: ['t2-5'], reason: 'Quick.' }], decide: [], drop: [] }) as never });
  assert.ok(stored?.report);
  assert.deepEqual(stored.proposal.changes, []);
  assert.equal(runtime.pendingCount(), 0);
  assert.ok(runtime.proposal(stored.proposal.id)?.report);
  assert.equal(runtime.usage().input, 10);
  // Nothing usable in the reply: no record is kept, but the usage still counts.
  assert.equal(await runtime.run({ task, plan: selection.plan, provider: reply({ today: [{ tasks: ['t7-1'], reason: 'Invented.' }] }) as never }), null);
  assert.equal(runtime.usage().input, 20);
  await runtime.dismiss(stored.proposal.id);
  assert.equal(runtime.proposal(stored.proposal.id), undefined);
});

// ---------------------------------------------------------------------------
// Project brief and plan (8.9, 8.10)

const PROJECT = '20-Project/Launch/Launch.md';
const MEMBER = '20-Project/Launch/Venue options.md';
const OVERVIEW = '10-Life/Tasks.md';

function projectFiles(extra: Record<string, string> = {}): Vault {
  return new Vault({
    [PROJECT]: '---\ntangrow_kind: project\n---\n# Launch\n\nGoal: ship the beta by January.\n\n- [x] Pick a name\n- [ ] Write the press note\n',
    [MEMBER]: '# Venue options\n\nThe hall or the café; undecided since November.\n',
    [OVERVIEW]: '# Tasks\n\n- [ ] Book the venue [[Launch]]\n- [ ] Buy milk\n- [x] Draft the invite [[20-Project/Launch/Launch|Launch]]\n',
    'Private/Launch budget.md': '# Budget\n\nSecret numbers.\n',
    ...extra
  });
}

function projectInput(taskId: ProjectInput['taskId'], extra: Partial<ProjectInput> = {}): ProjectInput {
  return { taskId, taskVersion: 1, notePath: PROJECT, members: [MEMBER, PROJECT, OVERVIEW, 'Private/Launch budget.md'], overview: OVERVIEW, ...extra };
}

test('a project brief sends the project note, member excerpts and only the overview lines linking the project', async () => {
  const vault = projectFiles();
  const selection = await projectContext(projectInput('project-brief'), deps(vault));
  assert.deepEqual(selection.notes.map((note) => [note.path, note.role, note.sent]), [
    [PROJECT, 'project-note', 'full'], [OVERVIEW, TASK_LINES_ROLE, 'section'], [MEMBER, 'project-member', 'excerpt']
  ]);
  assert.equal(selection.notes[1]!.text, '- [ ] Book the venue [[Launch]]\n- [x] Draft the invite [[20-Project/Launch/Launch|Launch]]');
  assert.deepEqual(selection.plan.allowedChanges, []);
  assert.deepEqual(selection.plan.targets, []);
  assert.ok(!vault.reads.includes('Private/Launch budget.md'));
  const task = createProjectBriefTask({ selection });
  const report = scopeReport(task.report!({
    goal: [{ text: 'Ship the beta by January.', notes: [PROJECT] }, { text: 'A second goal', notes: [] }],
    status: [{ text: 'The name is picked.', notes: ['Launch', 'Private/Launch budget.md', 'Nowhere.md'] }, { text: '', notes: [] }],
    stuck: [{ text: 'The venue is undecided.', notes: [MEMBER] }],
    next: 'nonsense'
  } as never, selection.plan), selection.plan)!;
  assert.deepEqual(report.sections.map((section) => [section.id, section.items.map((item) => [item.text, item.notes])]), [
    ['goal', [['Ship the beta by January.', [PROJECT]]]],
    ['status', [['The name is picked.', [PROJECT]]]],
    ['stuck', [['The venue is undecided.', [MEMBER]]]]
  ]);
  assert.deepEqual(task.toChanges({ goal: [] }, selection.plan), []);
});

test('a missing or excluded project note stops the run; unchecking the overview sends none of its lines', async () => {
  const vault = projectFiles();
  vault.files.delete(PROJECT);
  await assert.rejects(projectContext(projectInput('project-brief'), deps(vault)), (error: unknown) => error instanceof ContextError && error.code === 'source-missing');
  const excluded = projectFiles({ [PROJECT]: '---\ntangrow_kind: project\ntangrow_ai: false\n---\n# Launch\n' });
  await assert.rejects(projectContext(projectInput('project-brief'), deps(excluded)), (error: unknown) => error instanceof ContextError && error.code === 'source-excluded');
  const unchecked = await projectContext(projectInput('project-plan'), deps(projectFiles(), new Set([OVERVIEW, MEMBER])));
  assert.deepEqual(unchecked.notes.map((note) => note.path), [PROJECT]);
  assert.ok(!unchecked.notes.some((note) => note.text.includes('Book the venue')));
});

test('project selection uses link positions from the original task paragraph', async () => {
  const overview = [
    '- [ ] Document `[[Launch]]',
    '  syntax`',
    '- [ ] Hidden %% [[Launch]] %%',
    '- [ ] Review `example` <!-- draft --> [[Launch]]'
  ].join('\r\n');
  const vault = projectFiles({ [OVERVIEW]: overview });
  const selection = await projectContext(projectInput('project-brief'), deps(vault));
  assert.equal(selection.notes.find(note => note.path === OVERVIEW)?.text, '- [ ] Review `example` [[Launch]]');
});

test('a project plan adds new tasks to the overview with a project link, never repeating one, at most eight', async () => {
  const vault = projectFiles();
  const selection = await projectContext(projectInput('project-plan'), deps(vault));
  assert.deepEqual(selection.plan.allowedChanges, ['add-task']);
  const task = createProjectPlanTask({ selection, project: { path: PROJECT, name: 'Launch' }, overview: OVERVIEW });
  const tasks = [
    { text: '- [ ] Write the press note', reason: 'Already in the project note.', confidence: 'high' },
    { text: 'Book the venue 📅 2027-01-02', reason: 'Already in the overview.', confidence: 'high' },
    { text: 'Ask the hall about [[Venue options|dates]] <!-- x -->', reason: 'The venue is undecided.', confidence: 'high' },
    { text: 'ask the hall about dates', reason: 'Duplicate.', confidence: 'high' },
    { text: '   ', reason: 'Empty.', confidence: 'high' },
    { text: 42, reason: 'Not text.' },
    ...Array.from({ length: 10 }, (_, n) => ({ text: `Step ${n + 1}`, reason: 'More.', confidence: 'medium' }))
  ];
  const proposal = buildProposal(task as TaskSpec, { tasks }, selection.plan, vault, { id: 'p', now: NOW });
  const changes = proposal.changes as AddTaskChange[];
  assert.equal(changes.length, MAX_PLAN_TASKS);
  assert.deepEqual(changes.slice(0, 2).map((change) => [change.kind, change.target, change.text]), [
    ['add-task', OVERVIEW, 'Ask the hall about dates [[20-Project/Launch/Launch|Launch]]'],
    ['add-task', OVERVIEW, 'Step 1 [[20-Project/Launch/Launch|Launch]]']
  ]);
  assert.ok(changes.every((change) => riskOf(change, {}) === 'low'));
  assert.equal(planTaskText('- [x] Done [link](http://example.com) %%hidden%% ✅ 2026-12-01'), 'Done link');
  assert.equal(planTaskText('Plan <!-- unterminated'), 'Plan');
});

test('without a task overview, or with it excluded, a plan adds its tasks to the end of the project note', async () => {
  const vault = projectFiles();
  const noOverview = await projectContext(projectInput('project-plan', { overview: null, members: [MEMBER] }), deps(vault));
  const plan = createProjectPlanTask({ selection: noOverview, project: { path: PROJECT, name: 'Launch' }, overview: null });
  const proposal = buildProposal(plan as TaskSpec, { tasks: [{ text: 'Call the hall', reason: 'Venue.', confidence: 'medium' }] }, noOverview.plan, vault, { id: 'p', now: NOW });
  assert.deepEqual(proposal.changes.map((change) => [change.target, (change as AddTaskChange).text]), [[PROJECT, 'Call the hall']]);
  const hidden = await projectContext(projectInput('project-plan', { members: [MEMBER] }), { ...deps(vault), exclusions: { ...EXCLUSIONS, aiExcludedFolders: ['10-Life'] } });
  assert.deepEqual(hidden.plan.targets, []);
  const fallback = createProjectPlanTask({ selection: hidden, project: { path: PROJECT, name: 'Launch' }, overview: OVERVIEW });
  const second = buildProposal(fallback as TaskSpec, { tasks: [{ text: 'Call the hall', reason: 'Venue.', confidence: 'medium' }] }, hidden.plan, vault, { id: 'q', now: NOW });
  assert.deepEqual(second.changes.map((change) => change.target), [PROJECT]);
  assert.deepEqual(buildProposal(fallback as TaskSpec, { tasks: [] }, hidden.plan, vault, { id: 'r', now: NOW }).changes, []);
});

test('project task lines may link the project relatively; planned tasks rest on every sent note and apply in batches', async () => {
  const vault = projectFiles({ [OVERVIEW]: '# Tasks\n\n- [ ] Book the venue [venue](../20-Project/Launch/Launch.md)\n- [ ] Ask Ana [x](<./Launch.md>)\n' });
  const selection = await projectContext(projectInput('project-plan'), deps(vault));
  assert.equal(selection.notes.find((note) => note.path === OVERVIEW)!.text, '- [ ] Book the venue [venue](../20-Project/Launch/Launch.md)');
  assert.ok(linksTo('x [l](<../20-Project/Launch/Launch.md> "title")', PROJECT, OVERVIEW));
  assert.ok(!linksTo('x [l](../Launch.md)', PROJECT, OVERVIEW));
  const task = createProjectPlanTask({ selection, project: { path: PROJECT, name: 'Launch' }, overview: OVERVIEW });
  const output = { tasks: [{ text: 'book the venue', reason: 'Duplicate.', confidence: 'high' },
    { text: 'Call the hall', reason: 'Venue.', confidence: 'high' }, { text: 'Draft the invite', reason: 'Invite.', confidence: 'high' }] };
  let n = 0;
  const runtime = new EngineRuntime({
    host: vault, persist: async () => undefined, canUse: () => true, device: () => 'd', now: () => Date.parse(NOW),
    id: () => `id${++n}`, locale: () => 'en', notify: () => undefined
  });
  vault.saveRecord = (record) => runtime.saveRecord(record);
  const stored = (await runtime.run({ task: task as TaskSpec, plan: selection.plan, provider: { id: 'fake', generate: async () => ({ json: output, text: '', usage: { input: 1, output: 1 } }) } as never }))!;
  assert.deepEqual(stored.proposal.changes.map((change) => change.sources), [[PROJECT, OVERVIEW, MEMBER], [PROJECT, OVERVIEW, MEMBER]]);
  const first = await runtime.apply(stored.proposal.id, new Set(['task-1']));
  assert.equal(first.summary.paused.length, 0);
  const second = await runtime.apply(stored.proposal.id, new Set(['task-2']));
  assert.equal(second.summary.paused.length, 0);
  assert.match(vault.files.get(OVERVIEW)!, /Call the hall .*\n.*Draft the invite /u);
  // A member note edited after the plan was made pauses the tasks built on it.
  const fresh = await projectContext(projectInput('project-plan'), deps(vault));
  const later = createProjectPlanTask({ selection: fresh, project: { path: PROJECT, name: 'Launch' }, overview: OVERVIEW });
  const again = (await runtime.run({ task: later as TaskSpec, plan: fresh.plan, provider: { id: 'fake', generate: async () => ({ json: { tasks: [{ text: 'Print flyers', reason: 'Flyers.', confidence: 'high' }] }, text: '', usage: { input: 1, output: 1 } }) } as never }))!;
  vault.files.set(MEMBER, '# Venue options\n\nThe hall is booked.\n');
  const paused = await runtime.apply(again.proposal.id, new Set(['task-1']));
  assert.equal(paused.summary.paused.length, 1);
  assert.doesNotMatch(vault.files.get(OVERVIEW)!, /Print flyers/u);
});

test('a task review sends at most 300 task lines across all notes, 30 per note', async () => {
  const files: Record<string, string> = {};
  const notes = Array.from({ length: 12 }, (_, n) => {
    const path = `Tasks/List ${n + 1}.md`;
    files[path] = Array.from({ length: 40 }, (_, line) => `- [ ] Task ${n + 1}.${line + 1}`).join('\n');
    return { path, modified: null };
  });
  const vault = new Vault(files);
  const selection = await taskReviewContext({ taskVersion: 1, today: '2026-12-10', notes }, deps(vault));
  const sent = selection.notes.map((note) => note.text.split('\n').filter((line) => line.startsWith('[t')).length);
  assert.equal(sent.reduce((sum, count) => sum + count, 0), TASK_REVIEW_LINES);
  assert.deepEqual(sent, [30, 30, 30, 30, 30, 30, 30, 30, 30, 30]);
  assert.match(selection.notes[0]!.text, /- … 10 more$/u);
  // Unchecking a note leaves its share to the next one.
  const unchecked = await taskReviewContext({ taskVersion: 1, today: '2026-12-10', notes }, deps(vault, new Set([notes[0]!.path])));
  assert.equal(unchecked.notes.length, 10);
  assert.equal(unchecked.notes.at(-1)!.path, 'Tasks/List 11.md');
});
