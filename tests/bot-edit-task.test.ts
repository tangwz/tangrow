import { planToday } from '../src/bot/task-approval';
import type { BotHost, TaskCards, TaskEditRequest } from '../src/bot/host';
import { translator } from '../src/bot/view/labels';
import { renderTaskCards } from '../src/bot/view/tasks';
import { ViewElement } from './fixtures/bot-view';
import assert from 'node:assert/strict';
import test from 'node:test';
import { EngineRuntime } from '../src/engine/runtime';
import { prepareExternalProposal } from '../src/engine/external-proposal';
import { DEFAULT_SETTINGS } from '../src/types';
import { readChange } from '../src/engine/validate';
import { duplicateTaskRevisions, taskPatch, taskPreview } from '../src/engine/task-patch';
import { editTaskDialog, taskSubmissions } from '../src/engine/task-dialog';
import * as dates from '../src/task-lists';
import { taskReview } from '../src/engine/task-review';
import { taskDescription, type TaskEdit } from '../src/task-edit';
import { defaultSelected } from '../src/engine/risk';
import type { EngineHost } from '../src/engine/types';
import { initialSelection, insertionPreview, reviewItems } from '../src/engine/review-model';
import type { ValidationHost } from '../src/engine/validate';
import { app } from './fixtures/bot-app';

const path = 'Work/Tasks.md';
const label = 'Demo 📅 2026-12-21 ^x  ';
const original = '# Title\r\n> 1. [/]  ' + label + '\r\n- [ ] Other\n';
const plan = { kind: 'date', marker: '⏳', date: '2026-12-23' } as const;
const request = (edit: TaskEdit = plan) => ({ path, line: 1, status: '/', label, edit });
function fixture() {
  const state = { clock: Date.UTC(2026, 11, 26), text: original, allow: true, fail: false, race: false };
  let serial = 0;
  const host: EngineHost & ValidationHost = {
    allowTaskEdit: () => state.allow,
    read: async file => file === path ? state.text : 'Result',
    replace: async (_, before, next) => {
      if (state.race) state.text += 'Concurrent';
      if (before !== state.text) return false;
      state.text = next;
      return true;
    },
    split: body => ({ body, fields: null }), serialize: (_, body) => body,
    saveRecord: async record => runtime.saveRecord(record),
    create: async () => assert.fail(), processFrontMatter: async () => assert.fail(), trash: async () => assert.fail(),
    resolveLink: link => link, exists: () => true
  };
  const runtime = new EngineRuntime({ host, persist: async () => { if (state.fail) throw new Error('disk'); },
    canUse: () => true, now: () => state.clock, device: () => 'test', notify() {}, locale: () => 'en', id: () => 'c' + ++serial });
  return { host, state, runtime };
}

for (const [edit, after] of [
  [plan, 'Demo ⏳ 2026-12-23 📅 2026-12-21'],
  [{ ...plan, marker: '📅' }, 'Demo 📅 2026-12-23'],
  [{ ...plan, marker: '📅', date: null }, 'Demo ^x'],
  [{ kind: 'tag', tag: '以后', present: true }, 'Demo #以后 📅'],
  [{ kind: 'status', done: true }, '[x]  Demo'],
  [{ kind: 'link', path: 'Results/Done.md' }, 'Demo [[Results/Done]] 📅']
] as const) test('approved task edit and restart undo: ' + after, async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request(edit)]);
  const change = proposal.changes[0]!;
  assert.equal(defaultSelected(change, new Set()), false);
  assert.ok(change.kind === 'edit-task');
  assert.equal(insertionPreview(change, '', 'en')?.removed?.[0], change.original);
  if (edit === plan) assert.match(taskDescription(change, k => k), /Unchanged.*overdue/);
  assert.equal(state.text, original);
  runtime.load(runtime.toJSON());
  const result = await runtime.apply(proposal.id, new Set([change.id]));
  assert.deepEqual(result.summary.done, [change.id]);
  assert.ok(state.text.includes(after));
  assert.equal(runtime.activeRuns().changeSets[0]?.source, 'bot');
  runtime.load(runtime.toJSON());
  state.text += 'Unrelated';
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, original + 'Unrelated');
});

for (const marker of ['📅', '⏳'] as const) test('clearing a missing date ignores literal markers and link names ' + marker, () => {
  const edit = { kind: 'date', marker, date: null } as const;
  const expected = marker === '📅' ? 'There is no deadline to clear.' : 'There is no planned date to clear.';
  for (const text of ['[[📅 Calendar]]', '[[⏳ Plan|Today]]', '[📅 2026-11-01](Calendar)', '`⏳ 2026-11-01`',
    '<!-- 📅 ⏳ -->', '[[📅 2026-11-01 ⏳ 2026-11-02]]']) {
    const row = '- [ ] Review ' + text;
    assert.equal(taskPreview(0, row, edit), expected);
    assert.equal(taskPatch(0, row, edit), null);
    const patch = taskPreview(0, row + ' ' + marker + ' 2026-12-23', edit);
    assert.ok(patch && typeof patch !== 'string');
    assert.equal(patch.replacement, row);
  }
  for (const tail of [' 2026-02-30', ' 2026-12-24 ' + marker + ' 2026-12-25']) {
    assert.equal(taskPreview(0, '- [ ] Review ' + marker + tail, edit), null);
  }
});

test('one stale task pauses independently in one note, changed replacement is never undone', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
  state.text = original.replace('Demo', 'Changed');
  const result = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  assert.equal(result.summary.paused[0]?.reason, 'conflict');
  assert.equal(result.summary.done.length, 1);
  const changed = state.text = state.text.replace('Other', 'Latest');
  assert.deepEqual((await runtime.undo(result.changeSetId)).skipped, result.summary.done);
  assert.equal(state.text, changed);
});

test('cancel, failed persistence, atomic races and revoked access never write', async () => {
  for (const mode of ['cancel', 'fail', 'race', 'revoke', 'fenced']) {
    const { runtime, state } = fixture();
    const { proposal } = await runtime.submitBot([request()]);
    if (mode === 'cancel') await runtime.dismiss(proposal.id);
    if (mode === 'fail') state.fail = true;
    if (mode === 'race') state.race = true;
    if (mode === 'revoke') state.allow = false;
    if (mode === 'fenced') state.text = original.replace('# Title', '```');
    const before = state.text;
    const apply = runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
    if (mode === 'cancel' || mode === 'fail') await assert.rejects(apply);
    else assert.equal((await apply).summary.paused[0]?.reason, 'conflict');
    assert.equal(state.text, before + (state.race ? 'Concurrent' : ''));
  }
});

test('reject invalid operations, arbitrary replacements, external submissions and release recovery', async () => {
  const { host, runtime, state } = fixture();
  for (const edit of [{ ...plan, date: '2026-02-30' }, { ...plan, marker: '✅' },
    { kind: 'link', path: 'x]]\nInjected.md' }, { kind: 'status', done: 'yes' }]) {
    assert.equal(taskPatch(1, '- [ ] Task', edit), null);
  }
  const { proposal } = await runtime.submitBot([request()]);
  assert.equal(readChange({ ...proposal.changes[0], replacement: '- [ ] Rewrite' }), null);
  const intake = await prepareExternalProposal({ ...proposal, source: 'external' }, host, DEFAULT_SETTINGS,
    { id: 'external', now: proposal.createdAt, newObjectId: () => 'new' });
  assert.equal(intake.proposal.dropped[0]?.reason, 'kind-not-allowed');
  const saved = runtime.toJSON();
  await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  saved.changeSets = runtime.toJSON().changeSets;
  delete host.allowTaskEdit;
  runtime.load(saved);
  assert.equal(runtime.proposals().length + runtime.changeSets().length, 0);
  assert.deepEqual(await runtime.recover(), []);
  assert.ok(state.text.includes(plan.date));
});

test('interruption after the host write recovers once, without repeating the edit', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  let checkpoint = runtime.toJSON();
  const save = host.saveRecord;
  host.saveRecord = async record => {
    if (Object.values(record.items).some(item => item.status === 'done')) throw new Error('interrupted');
    await save(record);
    checkpoint = runtime.toJSON();
  };
  await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /interrupted/);
  host.saveRecord = save;
  runtime.load(checkpoint);
  const [id] = await runtime.recover();
  assert.ok(id);
  assert.equal(state.text.split('⏳').length, 2);
  await runtime.undo(id);
  assert.equal(state.text, original);
});

test('recovery after an unrelated edit resumes the remaining approved task in the same note', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
  let checkpoint = runtime.toJSON();
  const save = host.saveRecord;
  host.saveRecord = async record => {
    if (Object.values(record.items).some(item => item.status === 'done')) throw new Error('interrupted');
    await save(record);
    checkpoint = runtime.toJSON();
  };
  await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /interrupted/);
  host.saveRecord = save;
  assert.equal(state.text.split('⏳').length, 2);
  state.text += 'Unrelated';
  runtime.load(checkpoint);
  const [id] = await runtime.recover();
  assert.ok(id);
  assert.equal(state.text.split('⏳').length, 3);
  await runtime.undo(id);
  assert.equal(state.text, original + 'Unrelated');
});

test('reloading a forged edit cannot turn the original into freeform text on undo', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const saved = runtime.activeRuns();
  const change = saved.changeSets[0]!.record.changes[0]!;
  assert.ok(change.kind === 'edit-task');
  change.original = '- [ ] Rewrite';
  runtime.load(saved);
  assert.deepEqual(runtime.changeSets(), []);
  assert.ok(state.text.includes(plan.date));
});

test('stale card cannot override the subset checked in expanded review', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
  const selected = new Set([proposal.changes[0]!.id]);
  runtime.check(proposal.id, selected);
  await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /changed elsewhere/);
  assert.equal(state.text, original);
  await runtime.apply(proposal.id, selected);
  assert.equal(state.text, original.replace('Demo', 'Demo ⏳ 2026-12-23'));
});

test('brief planToday resolves original rows, requires approval and only schedules unchanged rows', async () => {
  const { runtime, state, host: engine } = fixture();
  const day = '2026-12-26';
  let today = day;
  engine.allowBriefPlan = (token, edit) => token === 'grant' && edit.kind === 'date' && edit.date === today;
  const rows = [1, 2].map(line => ({ key: JSON.stringify([path, line]), raw: original.split(/\r?\n/)[line]! }));
  const host = {
    today: () => day,
    index: () => ({ ready: true, tasks: [1, 2].map(line => ({ path, line, done: false })),
      notes: [{ path, modified: 0 }], exclusions: {}, original: ({ line }: { line: number }) => rows[line - 1]!.raw }),
    ...app({ tasks: { submitBatch: async (requests: TaskEditRequest[], token: string) => (await runtime.submitBot(requests, token)).proposal.id } })
  } as unknown as BotHost;
  assert.equal(await planToday(host, '2026-12-25', rows, 'grant'), null);
  assert.equal(await planToday(host, day, [rows[0]!, rows[0]!], 'grant'), null);
  assert.equal(await planToday(host, day, [{ ...rows[0]!, raw: '- [ ] Other' }], 'grant'), null);
  state.text = original.replace('1.', '2.');
  await assert.rejects(planToday(host, day, rows, 'grant'), /task changed/);
  assert.equal(runtime.pendingCount(), 0);
  state.text = original;
  const id = await planToday(host, day, rows, 'grant');
  assert.ok(id);
  assert.equal(state.text, original);
  const before = state.text = original.replace('Demo', 'Changed');
  const result = await runtime.apply(id, new Set(runtime.proposal(id)!.proposal.changes.map(c => c.id)));
  assert.equal(result.summary.paused.length, 1);
  assert.equal(taskReview(runtime, engine, () => true).list()[0]?.proposalId, id);
  assert.equal(state.text, before.replace('Other', 'Other ⏳ ' + day));
  today = '2026-12-27';
  runtime.load(runtime.toJSON());
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, before);
});

function legacyBotHistory(now: number) {
  const appliedAt = new Date(now).toISOString();
  const task = { id: 'line', kind: 'edit-task', target: path, line: 1, action: { kind: 'plan', date: plan.date },
    before: '- [ ] Old', after: '- [ ] Old ⏳ ' + plan.date, confidence: 'high', sources: [], reason: '' };
  const memory = { id: 'rule', kind: 'update-bot-memory', authority: 'old', target: 'Support/Bot memory.md',
    edit: { type: 'rules', lines: ['- Keep this'] }, confidence: 'high', sources: [], reason: '' };
  const proposal = { id: 'old', source: 'bot', taskId: 'bot-task-edit', taskVersion: 1,
    changes: [task], createdAt: appliedAt, revisions: {}, dropped: [] };
  const record = { version: 1, id: 'change', taskId: 'bot-task-edit', taskVersion: 1, state: 'applied', appliedAt,
    changes: [task], items: { line: { status: 'done', seq: 0 } }, chain: { [path]: 'r:task' }, broken: [], sources: {} };
  const entry = { device: 'test', source: 'bot', proposalId: proposal.id, record };
  return {
    proposals: [{ proposal, sources: [], usage: null }],
    changeSets: [entry, { ...entry, record: { ...record, id: 'memory', taskId: 'bot-memory', changes: [memory],
      items: { rule: { status: 'pending' } }, chain: { [memory.target]: null }, state: 'applying' } },
      { ...entry, record: { ...record, id: 'finished', state: 'undone' } }]
  };
}

test('legacy Bot records survive owner saves without entering review, recovery or the working undo list', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const current = runtime.activeRuns();
  const old = legacyBotHistory(state.clock);
  const mixed = { ...current, proposals: [...old.proposals, ...current.proposals], changeSets: old.changeSets };
  runtime.load(structuredClone(mixed));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(runtime.legacyCounts(), { pending: 1, changes: 3 });
    assert.deepEqual(runtime.activeRuns(), current);
    assert.equal(runtime.proposal('old'), undefined);
    assert.deepEqual(await runtime.recover(), []);
    assert.equal(state.text, original);
    const disk = runtime.toJSON();
    assert.deepEqual(disk.changeSets, old.changeSets);
    assert.deepEqual(disk.proposals, [...current.proposals, ...old.proposals]);
    runtime.load(JSON.parse(JSON.stringify(disk)));
    disk.changeSets.length = 0;
  }
  const result = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  runtime.load(runtime.toJSON());
  assert.equal(runtime.changeSets().length, 1);
  assert.equal((await runtime.undo(result.changeSetId)).undone.length, 1);
  assert.equal(state.text, original);
  assert.deepEqual(runtime.toJSON().changeSets.slice(1), old.changeSets);
  runtime.load(current);
  assert.equal(runtime.legacyCounts(), undefined);
  assert.deepEqual(runtime.toJSON(), current);
});

test('removal rolls back legacy history on failed saves and keeps live undo and unfinished recovery only', async () => {
  const { runtime, state } = fixture();
  const old = legacyBotHistory(state.clock);
  const entry = old.changeSets[0]!;
  const foreign = { ...entry, device: 'other' };
  const undoing = { ...foreign, record: { ...entry.record, state: 'undoing', id: 'interrupted' } };
  const incomplete = { id: 'line', target: path };
  const memory = old.changeSets[1]!.record;
  const extra = [
    { ...entry, record: { ...entry.record, id: 'empty-item', state: 'applying', items: { line: {} } } },
    { ...entry, record: { ...entry.record, id: 'no-edit', changes: [incomplete] } },
    { ...entry, record: { ...entry.record, id: 'no-action', state: 'applying', changes: [{ ...incomplete, kind: 'edit-task' }] } },
    { ...entry, record: { ...entry.record, id: 'mismatch', changes: [{ ...entry.record.changes[0], after: 'Wrong' }] } },
    { ...entry, record: { ...entry.record, id: 'no-clock', state: 'undoing', appliedAt: 'invalid' } },
    { ...entry, record: { ...memory, id: 'no-payload', changes: [{ ...memory.changes[0], edit: { type: 'rules', lines: [] } }] } },
    { ...entry, record: { ...memory, id: 'wrong-kind', taskId: 'bot-task-edit' } },
    { ...entry, device: undefined },
    { ...entry, proposalId: '' },
    { ...entry, record: { ...entry.record, id: undefined } },
    { ...entry, record: { ...entry.record, id: 'missing-snapshot', chain: {} } },
    { ...entry, record: { ...entry.record, id: 'paused', items: { line: { status: 'paused' } } } },
    { ...entry, record: { ...entry.record, id: 'unknown', state: 'invalid' } },
    { ...foreign, record: { ...entry.record, id: 'done', state: 'undone' } },
    { ...foreign, record: { ...entry.record, id: 'expired', appliedAt: new Date(state.clock - 8 * 86400000).toISOString() } },
    undoing
  ];
  const saved = { ...runtime.activeRuns(), ...old, changeSets: [...old.changeSets, ...extra] };
  runtime.load(saved);
  state.fail = true;
  await assert.rejects(runtime.discardBotProposals(), /disk/);
  assert.deepEqual(runtime.toJSON(), saved);
  state.fail = false;
  await runtime.discardBotProposals();
  assert.deepEqual(runtime.toJSON().proposals, []);
  assert.deepEqual(runtime.toJSON().changeSets, [...old.changeSets.slice(0, 2), undoing]);
  const afterRemoval = runtime.toJSON();
  state.clock += 8 * 86400000;
  runtime.load(afterRemoval);
  assert.deepEqual(runtime.toJSON().changeSets, [old.changeSets[1], undoing]);
});

test('removal preserves interrupted edits from every earlier task and memory action', async () => {
  const { runtime, state } = fixture();
  const history = legacyBotHistory(state.clock);
  const task = history.changeSets[0]!;
  const memory = history.changeSets[1]!;
  const tasks = [
    { action: { kind: 'complete' }, after: '- [x] Old' },
    { action: { kind: 'later', tag: 'later' }, after: '- [ ] Old #later' },
    { action: { kind: 'due', date: plan.date }, after: '- [ ] Old 📅 ' + plan.date }
  ].map(change => ({ ...task, record: { ...task.record, id: change.action.kind, state: 'undoing',
    changes: [{ ...task.record.changes[0], ...change }] } }));
  const edits = [
    { type: 'manual', heading: 'Your rules', row: { at: 0, before: '- Keep this', after: null } },
    { type: 'rename', from: 'Project · Old', to: 'Project · New' },
    { type: 'learn', heading: 'About you', rows: [{ at: 0, before: null, after: '- Use examples. (You said · 2026-12-27)' }],
      proof: { path: 'Support/Bot log/2026-12-27.md', line: '- 12:10 User decision · About you: Use examples.' } }
  ].map(edit => ({ ...memory, record: { ...memory.record, id: edit.type, changes: [{ ...memory.record.changes[0], edit }] } }));
  const changeSets = [...history.changeSets.slice(0, 2), ...tasks, ...edits];
  runtime.load({ ...runtime.activeRuns(), changeSets });
  await runtime.discardBotProposals();
  runtime.load(runtime.toJSON());
  assert.deepEqual(runtime.toJSON().changeSets, changeSets);
  assert.deepEqual(await runtime.recover(), []);
});

test('a single legacy undo survivor expires without another removal, while untouched archives stay intact', async () => {
  const { runtime, state } = fixture();
  const old = legacyBotHistory(state.clock);
  const raw = { ...runtime.activeRuns(), changeSets: [old.changeSets[0]] };
  runtime.load(raw);
  state.fail = true;
  await assert.rejects(runtime.discardBotProposals(), /disk/);
  assert.deepEqual(runtime.toJSON(), raw);
  state.fail = false;
  await runtime.discardBotProposals();
  const saved = JSON.parse(JSON.stringify(runtime.toJSON()));
  assert.deepEqual(saved.changeSets, raw.changeSets);
  state.clock += 7 * 86400000;
  assert.deepEqual(runtime.toJSON().changeSets, raw.changeSets);
  state.clock++;
  assert.deepEqual(runtime.toJSON(), runtime.activeRuns());
  const restarted = fixture();
  restarted.state.clock = state.clock;
  restarted.runtime.load(saved);
  assert.equal(restarted.runtime.legacyCounts(), undefined);
  assert.deepEqual(restarted.runtime.toJSON(), restarted.runtime.activeRuns());
  restarted.runtime.load(raw);
  assert.deepEqual(restarted.runtime.toJSON(), raw);
});

test('legacy mixed snapshots lose owner credentials through the release decoder alone', async () => {
  const { runtime, host, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const owner = runtime.activeRuns();
  const id = 'legacy';
  const record = { ...owner.changeSets[0]!.record, id, taskId: 'distill-cards',
    changes: [{ id, target: path, kind: 'add-task' as const, text: 'Legacy', reason: '', sources: [], confidence: 'high' as const }],
    items: { [id]: { status: 'done' as const } } };
  const ordinary = { record, device: 'test', proposalId: id };
  owner.changeSets.push(ordinary);
  const text = state.text;
  delete host.allowTaskEdit;
  runtime.load(owner);
  const release = runtime.toJSON();
  assert.deepEqual(release.changeSets, [ordinary]);
  assert.equal(owner.changeSets.length, 2);
  host.allowTaskEdit = () => true;
  runtime.load(release);
  assert.deepEqual(runtime.changeSets(), [ordinary]);
  assert.equal(state.text, text);
});

test('interrupted before write resumes only an unchanged approved row with live permission', async () => {
  for (const mode of ['unrelated', 'changed', 'revoked']) {
    const { runtime, state, host } = fixture();
    const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
    const save = host.saveRecord;
    host.saveRecord = async record => {
      await save(record);
      if (Object.values(record.items).some(item => item.status === 'writing')) throw new Error('interrupted');
    };
    await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /interrupted/);
    assert.equal(state.text, original);
    host.saveRecord = save;
    runtime.load(runtime.toJSON());
    state.allow = mode !== 'revoked';
    const before = state.text = (mode === 'changed' ? original.replace('Demo', 'Changed') : original) + 'Unrelated';
    const [id] = await runtime.recover();
    assert.ok(id);
    const first = mode === 'unrelated' ? before.replace('Demo', 'Demo ⏳ ' + plan.date) : before;
    assert.equal(state.text, state.allow ? first.replace('Other', 'Other ⏳ ' + plan.date) : before);
    if (state.allow) await runtime.undo(id);
    assert.equal(state.text, before);
  }
});

test('a restored brief proposal rejects midnight, changed grants and loss of consent at write time', async () => {
  const { host, runtime, state } = fixture();
  let consent = 'accepted';
  let today = plan.date as string;
  host.allowBriefPlan = (token, edit) => token === consent && edit.kind === 'date' && edit.date === today;
  const { proposal } = await runtime.submitBot([request()], consent);
  const selected = new Set(proposal.changes.map(c => c.id));
  runtime.load(JSON.parse(JSON.stringify(runtime.toJSON())));
  assert.equal(state.text, original);
  today = '2026-12-24';
  await assert.rejects(runtime.apply(proposal.id, selected), /expired/);
  today = plan.date;
  consent = 'reconfirmed';
  await assert.rejects(runtime.apply(proposal.id, selected), /expired/);
  assert.equal(state.text, original);
  consent = 'accepted';
  const save = host.saveRecord;
  host.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(item => item.status === 'writing')) consent = 'revoked';
  };
  const result = await runtime.apply(proposal.id, selected);
  assert.equal(result.summary.paused.length, 1);
  assert.equal(state.text, original);
});

test('removal retries pending Bot cleanup without deleting unrelated proposals or undo credentials', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const { changeSetId } = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const pending = await runtime.submitBot([{ path, line: 2, status: ' ', label: 'Other', edit: plan }]);
  const data = runtime.toJSON();
  const ordinary = { ...pending.proposal, id: 'ordinary', taskId: 'distill-cards', source: undefined,
    changes: [{ id: 'add', target: path, kind: 'add-task' as const, text: 'Other', reason: '', sources: [], confidence: 'high' as const }] };
  data.proposals.push({ ...pending, proposal: ordinary });
  runtime.load(data);
  const id = pending.proposal.id;
  const selected = new Set(pending.proposal.changes.map(c => c.id));
  runtime.check(id, selected);
  state.fail = true;
  await assert.rejects(runtime.discardBotProposals(), /disk/);
  assert.ok(runtime.proposal(id));
  state.fail = false;
  await runtime.discardBotProposals();
  assert.equal(runtime.checkedItems(id), undefined);
  runtime.load(runtime.toJSON());
  assert.ok(runtime.proposal('ordinary'));
  await assert.rejects(runtime.apply(id, selected), /no longer available/);
  assert.equal(state.text, original.replace('Demo', 'Demo ⏳ ' + plan.date));
  await runtime.undo(changeSetId);
  assert.equal(state.text, original);
  await runtime.discardBotProposals();
  assert.equal(runtime.changeSets().length, 0);
  assert.ok(runtime.proposal('ordinary'));
});

async function projectFixture() {
  const { host, state, runtime } = fixture();
  const before = state.text = '{"tangrow_status":"open","extra":1}\nProject';
  host.split = text => ({ fields: JSON.parse(text.split('\n')[0]!), body: text.slice(text.indexOf('\n') + 1) });
  host.allowProjectCompletion = (file, consent, fields) => state.allow && consent === 'session' && file === path
    && (fields === undefined || fields?.tangrow_status === 'open');
  host.processFrontMatter = async (_, update, unchanged) => {
    if (state.race) state.text += 'Concurrent';
    if (unchanged && !unchanged(state.text)) return false;
    const { fields, body } = host.split(state.text);
    update(fields!);
    state.text = JSON.stringify(fields) + '\n' + body;
    return true;
  };
  const { proposal } = await runtime.submitProjectCompletion(path, 'session');
  const change = proposal.changes[0]!;
  const apply = () => runtime.apply(proposal.id, new Set([change.id]));
  return { host, state, before, runtime, change, apply };
}

test('project completion requires approval of a single fixed property, survives restart and undoes', async () => {
  const { state, before, runtime, change, apply } = await projectFixture();
  assert.equal(defaultSelected(change, new Set()), false);
  assert.equal(state.text, before);
  await assert.rejects(runtime.submitProjectCompletion(path, 'session'));
  await assert.rejects(runtime.submitProjectCompletion(path, 'other'));
  for (const patch of [{ key: 'status' }, { value: 'open' }, { merge: true }]) assert.equal(readChange({ ...change, ...patch }), null);
  runtime.load(runtime.toJSON());
  const result = await apply();
  assert.equal(state.text, before.replace('open', 'done'));
  runtime.load(runtime.toJSON());
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, before);
});

test('project completion checks privileges before approval and again at atomic write', async () => {
  const { state, before, host, apply } = await projectFixture();
  state.allow = false;
  await assert.rejects(apply());
  state.allow = true;
  const save = host.saveRecord;
  host.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(i => i.status === 'writing')) state.allow = false;
  };
  assert.equal((await apply()).summary.paused[0]?.reason, 'conflict');
  assert.equal(state.text, before);
});

test('same status on a replacement note never authorizes undo, even during atomic update', async () => {
  for (const race of [false, true]) {
    const { state, before, runtime, apply, change } = await projectFixture();
    const result = await apply();
    if (race) state.race = true;
    else state.text += 'Concurrent';
    assert.deepEqual((await runtime.undo(result.changeSetId)).skipped, [change.id]);
    assert.equal(state.text, before.replace('open', 'done') + 'Concurrent');
  }
});

test('host failure counts as applied only on exact project revision', async () => {
  for (const replace of [false, true]) {
    const { host, apply, state } = await projectFixture();
    const write = host.processFrontMatter;
    host.processFrontMatter = async (...args) => {
      await write(...args);
      if (replace) state.text += 'Other';
      throw new Error('lost response');
    };
    const result = await apply();
    assert.equal(result.summary.done.length, replace ? 0 : 1);
  }
});

test('only a relay date proposal expires when the task becomes Later, even during a write', async () => {
  const { host, runtime, state } = fixture();
  let later = false;
  host.allowRelaySchedule = raw => !later && raw.endsWith(label);
  const action = { ...request(), relaySchedule: true as const };
  const { proposal } = await runtime.submitBot([action]);
  const selected = new Set(proposal.changes.map(c => c.id));
  runtime.load(JSON.parse(JSON.stringify(runtime.toJSON())));
  later = true;
  await assert.rejects(runtime.submitBot([action]));
  await assert.rejects(runtime.apply(proposal.id, selected), /expired/);
  assert.equal(state.text, original);
  later = false;
  const save = host.saveRecord;
  host.saveRecord = async record => {
    await save(record);
    if (Object.values(record.items).some(item => item.status === 'writing')) later = true;
  };
  const result = await runtime.apply(proposal.id, selected);
  assert.equal(result.summary.paused.length, 1);
  assert.equal(state.text, original);
  const normal = (await runtime.submitBot([request()])).proposal;
  const ok = await runtime.apply(normal.id, new Set(normal.changes.map(c => c.id)));
  assert.equal(ok.summary.done.length, 1);
  assert.ok(state.text.includes(plan.date));
});

test('task apply and undo keep writing receipts until disk confirmation, recovery only verifies', async t => {
  for (const undo of [false, true]) {
    const { host, runtime, state } = fixture();
    let blocked = !undo;
    let disk = original;
    const checks: boolean[] = [];
    host.saveTask = async (file, expected, valid, options) => {
      assert.equal(file, path);
      assert.equal(expected, state.text);
      assert.ok(valid());
      checks.push(!!options?.verifyOnly);
      if (!blocked && !options?.verifyOnly) disk = expected;
      return disk === expected;
    };
    const { proposal } = await runtime.submitBot([request()]);
    const id = proposal.changes[0]!.id;
    const apply = () => runtime.apply(proposal.id, new Set([id]));
    if (undo) {
      const applied = await apply();
      blocked = true;
      await assert.rejects(runtime.undo(applied.changeSetId));
    } else await assert.rejects(apply());
    assert.notEqual(disk, state.text);
    const receipt = () => runtime.activeRuns().changeSets[0]!.record.items[id]!;
    assert.equal(undo ? receipt().undo : receipt().status, 'writing');
    runtime.load(runtime.toJSON());
    const errors = t.mock.method(console, 'error', () => {});
    try { assert.deepEqual(await runtime.recover(), []); }
    finally { errors.mock.restore(); }
    assert.equal(undo ? receipt().undo : receipt().status, 'writing');
    disk = state.text;
    assert.equal((await runtime.recover()).length, 1);
    assert.equal(undo ? receipt().undo : receipt().status, 'done');
    assert.deepEqual(checks, [...(undo ? [false] : []), false, true, true]);
  }
});

const week = 604800000;
const done = { kind: 'status', done: true } as const;

test('E distinguishes an unchanged or missing date from stale access and keeps edits after a save failure', async () => {
  const { runtime, host, state } = fixture();
  runtime.taskScope = taskReview(runtime, host, () => state.allow);
  const { proposal } = await runtime.submitBot([request({ ...plan, marker: '📅', date: null })]);
  const change = proposal.changes[0]!;
  assert.ok(change.kind === 'edit-task');
  const root = Object.assign(new ViewElement(), { isConnected: true });
  const notices: string[] = [];
  const listeners = new Set<() => void>();
  let updates = 0;
  class Modal {
    contentEl = root;
    onClose?(): void;
    setTitle() {}
    open() {}
    close() { root.isConnected = false; this.onClose?.(); }
  }
  class Notice { constructor(text: string) { notices.push(text); } }
  editTaskDialog(Modal as unknown as typeof import('obsidian').Modal, Notice as unknown as typeof import('obsidian').Notice,
    dates, {} as import('obsidian').App, runtime, proposal.id, change, 'later', key => key, {
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      refresh() { updates++; listeners.forEach(listener => listener()); }
    });
  const action = root.children.find(el => el.tag === 'select') as unknown as HTMLSelectElement;
  const date = root.children.find(el => el.tag === 'input') as unknown as HTMLInputElement;
  const save = root.children.find(el => el.tag === 'button') as unknown as HTMLButtonElement;
  const info = () => root.children.find(el => el.tag === 'p')!.text;
  const diff = () => root.children.find(el => el.tag === 'pre')!.text;
  const select = async (value: string, day = '') => {
    action.value = value;
    date.value = day;
    action.onchange!(new Event('change'));
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(action.value, 'clear-due');
  assert.ok(!save.disabled);
  await select('clear-plan');
  assert.match(info(), /There is no planned date to clear/);
  assert.ok(save.disabled);
  await select('📅', '2026-12-21');
  assert.match(info(), /The deadline is the same as the original/);
  assert.equal(diff(), change.original);
  assert.ok(save.disabled);
  const checking = select('📅', '2026-12-21');
  state.allow = false;
  await checking;
  assert.equal(updates, 1);
  assert.match(info(), /Cannot preview/);
  assert.equal(diff(), '');
  assert.ok(save.disabled);
  state.allow = true;
  await select('⏳', '2026-12-24');
  assert.match(diff(), /Demo/);
  state.allow = false;
  listeners.forEach(listener => listener());
  assert.equal(diff(), '');
  assert.ok(save.disabled);
  state.allow = true;
  const expiring = select('clear-plan');
  state.clock += week + 1;
  await expiring;
  assert.match(info(), /Cannot preview/);
  assert.equal(diff(), '');
  state.clock -= week + 1;
  const read = host.read;
  host.read = async () => { throw Error('unavailable'); };
  await select('clear-plan');
  assert.match(info(), /Cannot preview/);
  assert.equal(diff(), '');
  await Promise.all([select('clear-plan'), select('⏳', '2026-12-24')]);
  assert.match(diff(), /⏳ 2026-12-24/);
  host.read = read;
  state.text = original.replace('Demo', 'Changed');
  await select('📅', '2026-12-21');
  assert.match(info(), /Cannot preview/);
  assert.equal(diff(), '');
  state.text = original;
  state.allow = false;
  await select('📅', '2026-12-21');
  assert.match(info(), /Cannot preview/);
  state.allow = true;
  await select('⏳', '2026-02-30');
  assert.match(info(), /Choose a valid date/);
  await select('⏳', '2026-12-24');
  assert.ok(!save.disabled);
  state.fail = true;
  await save.onclick!(new Event('click') as PointerEvent);
  assert.match(notices[0]!, /Could not save/);
  assert.ok(!save.disabled && root.isConnected);
  state.fail = false;
  await save.onclick!(new Event('click') as PointerEvent);
  assert.ok(!root.isConnected);
  assert.equal(listeners.size, 0);
  assert.match((runtime.proposal(proposal.id)!.proposal.changes[0] as typeof change).replacement, /⏳ 2026-12-24/);
  assert.equal(state.text, original);
});

test('manual task review locks approval, rolls back failed edits, and invalidates stale actions after save', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const old = proposal.changes[0]!.id;
  runtime.check(proposal.id, new Set([old]));
  const draft = runtime.beginTaskEdit!(proposal.id, old)!;
  assert.ok(draft);
  assert.equal(runtime.beginTaskEdit!(proposal.id, old), undefined);
  runtime.check(proposal.id, new Set());
  assert.ok(runtime.checkedItems(proposal.id)?.has(old));
  await assert.rejects(runtime.apply(proposal.id, new Set([old])));
  state.fail = true;
  await assert.rejects(draft.save(done), /disk/);
  assert.deepEqual(runtime.proposal(proposal.id)?.proposal, proposal);
  state.fail = false;
  await draft.save(done);
  const fresh = runtime.proposal(proposal.id)!.proposal.changes[0]!.id;
  assert.notEqual(fresh, old);
  assert.ok(runtime.checkedItems(proposal.id)?.has(fresh));
  await assert.rejects(runtime.apply(proposal.id, new Set([old])));
  assert.equal(state.text, original);
  runtime.load(runtime.toJSON());
  const result = await runtime.apply(proposal.id, new Set([fresh]));
  assert.equal(state.text, original.replace('[/]', '[x]'));
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, original);
});

test('precise field replacement and insertion preserve separators, reject ambiguous duplicate dates', async () => {
  const { runtime, state } = fixture();
  const dirty = label.replace(' 📅 ', '   📅   ');
  state.text = original.replace(label, dirty);
  const { proposal } = await runtime.submitBot([{ ...request({ ...plan, marker: '📅' }), label: dirty }]);
  runtime.load(runtime.toJSON());
  const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  assert.equal(state.text, original.replace(label, dirty.replace('2026-12-21', plan.date)));
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, original.replace(label, dirty));
  const twice = 'Demo ⏳ 2026-12-25 ⏳ 2026-12-26';
  state.text = original.replace(label, twice);
  await assert.rejects(runtime.submitBot([{ ...request(), label: twice }]));
  await assert.rejects(runtime.submitBot(Array(51).fill(request())), /50/);
});

test('duplicate results block all checked rows, but the subset is approvable and undo rejects a duplicate', async () => {
  const { runtime, state } = fixture();
  const labels = ['Same ⏳ 2026-12-25', 'Same ⏳ 2026-12-26'];
  const before = state.text = labels.map(l => '- [ ] ' + l).join('\n');
  const { proposal } = await runtime.submitBot(labels.map((label, line) => ({ ...request(), status: ' ', line, label })));
  await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /identical/);
  assert.equal(state.text, before);
  const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  assert.equal(runtime.proposal(proposal.id)?.proposal.changes.length, 1);
  state.text += '\n' + state.text.split('\n')[0];
  const duplicated = state.text;
  assert.deepEqual((await runtime.undo(result.changeSetId)).skipped, result.summary.done);
  assert.equal(state.text, duplicated);
});

test('Later changes and a seven-day crossing inside the atomic operation each stop a task write', async () => {
  for (const expiry of [true, false]) {
    const { runtime, state, host } = fixture();
    let tag = 'Later';
    host.laterTag = () => tag;
    const { proposal } = await runtime.submitBot([request({ kind: 'tag', tag, present: true })]);
    host.replace = async (_path, _before, _next, guard) => {
      if (expiry) state.clock += week + 1;
      else tag = 'Deferred';
      assert.equal(guard!(), false);
      return false;
    };
    assert.equal((await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]))).summary.done.length, 0);
    assert.equal(state.text, original);
  }
});

test('busy editor retains undo and defers interrupted recovery until metadata is ready', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  host.taskReady = () => 'busy';
  await assert.rejects(runtime.undo(result.changeSetId));
  assert.ok(runtime.undoable(runtime.changeSet(result.changeSetId)!));
  const data = runtime.activeRuns();
  data.changeSets[0]!.record.state = 'undoing';
  runtime.load(data);
  assert.deepEqual(await runtime.recover(), []);
  assert.ok(state.text.includes(plan.date));
  host.taskReady = () => 'ready';
  assert.deepEqual(await runtime.recover(), [result.changeSetId]);
  runtime.load(runtime.toJSON());
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(state.text, original);
});

for (const phase of ['applying', 'undoing'] as const) test('after seven days only a previously started undo may finish on restart · ' + phase, async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  const data = runtime.activeRuns();
  const record = data.changeSets[0]!.record;
  record.state = phase;
  const item = record.items[proposal.changes[0]!.id]!;
  if (phase === 'applying') { item.status = 'writing'; state.text = original; }
  else item.undo = 'writing';
  let writes = 0;
  const replace = host.replace;
  host.replace = async (...args) => { writes++; return replace(...args); };
  const before = state.text;
  state.clock += week + 1;
  runtime.load(data);
  if (phase === 'undoing') {
    host.taskReady = () => 'busy';
    assert.deepEqual(await runtime.recover(), []);
    await assert.rejects(runtime.undo(record.id));
    assert.equal(runtime.changeSet(record.id)?.record.state, 'undoing');
    assert.equal(writes, 0);
    assert.equal(state.text, before);
    host.taskReady = () => 'ready';
  }
  await runtime.recover();
  runtime.load(runtime.toJSON());
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(writes, phase === 'undoing' ? 1 : 0);
  assert.equal(state.text, original);
  assert.equal(runtime.changeSets().length, 0);
});

test('interrupted task waits for a quiet editor, coalesces metadata events and does not retry unrelated records', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  const data = runtime.activeRuns();
  data.changeSets[0]!.record.state = 'undoing';
  runtime.load(data);
  host.taskReady = () => 'busy';
  assert.deepEqual(await runtime.recover(), []);
  assert.notEqual(state.text, original);
  host.taskReady = () => 'ready';
  let calls = 0;
  const replace = host.replace;
  host.replace = async (...args) => { calls++; return replace(...args); };
  for (let i = 0; i < 30; i++) runtime.wakeTasks!();
  await runtime.whenIdle();
  assert.equal(calls, 1);
  assert.equal(state.text, original);
  assert.equal(runtime.changeSet(result.changeSetId)?.record.state, 'undone');
});

test('task retry keeps the original deadline across a failed write and restart', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  host.replace = async () => { throw new Error('busy disk'); };
  const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  state.clock += week;
  runtime.load(runtime.toJSON());
  const entry = runtime.changeSet(result.changeSetId)!;
  assert.equal(runtime.retryable(entry), true);
  state.clock++;
  assert.equal(runtime.retryable(entry), false);
  await assert.rejects(runtime.retry(result.changeSetId));
  assert.equal(state.text, original);
});

test('the 201st group removes live Bot undo without evicting an unfinished recovery', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  const data = runtime.activeRuns();
  const first = data.changeSets[0]!;
  data.changeSets = Array.from({ length: 200 }, (_, i) => ({ ...first, record: { ...first.record, id: 'edit-' + i,
    state: i === 199 ? 'applying' as const : 'applied' as const } }));
  runtime.load(data);
  assert.equal(runtime.changeSets().length, 200);
  const stale = runtime.changeSet('edit-0')!;
  assert.ok(runtime.undoable(stale));
  state.clock++;
  const second = await runtime.submitBot([{ ...request(done), line: 2, status: ' ', label: 'Other' }]);
  await runtime.apply(second.proposal.id, new Set([second.proposal.changes[0]!.id]));
  assert.equal(runtime.changeSets().length, 200);
  assert.equal(runtime.changeSet('edit-199')?.record.state, 'applying');
  assert.equal(runtime.undoable(stale), false);
  await assert.rejects(runtime.undo('edit-0'));
  assert.ok(state.text.includes(plan.date));
});

test('deferred task undo delivers its journal event after the engine queue, without another restart', async () => {
  const { runtime, host, state } = fixture();
  const sent: string[] = [];
  const token = 'grant';
  const queue = Object.assign(async () => {}, {
    token,
    make: (event: import('../src/engine/journal').JournalEvent['event']) => ({
      id: crypto.randomUUID(), path: 'Log.md', grant: token, event, day: '2026-12-26', time: '10:00'
    }),
    send: async (row: import('../src/engine/journal').JournalEvent) => {
      await runtime.whenIdle();
      sent.push(row.event);
    }
  });
  host.journal = () => queue;
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  assert.deepEqual(sent, ['scheduled']);
  const data = runtime.activeRuns();
  data.changeSets[0]!.record.state = 'undoing';
  runtime.load(data);
  host.taskReady = () => 'busy';
  assert.deepEqual(await runtime.recover(), []);
  host.taskReady = () => 'ready';
  for (let i = 0; i < 10; i++) runtime.wakeTasks!();
  await runtime.whenIdle();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.text, original);
  assert.deepEqual(sent, ['scheduled', 'taskUndo']);
  assert.equal(runtime.toJSON().pendingLog?.length ?? 0, 0);
  runtime.load(runtime.toJSON());
  await runtime.recover();
  assert.deepEqual(sent, ['scheduled', 'taskUndo']);
});

async function conflictPage(count = 2, other = path, grant?: string) {
  const { runtime, state, host } = fixture();
  const header = '---\r\ntitle: Tasks\n---\r\n';
  const input = Array.from({ length: count }, (_, index) => ({
    path: index % 2 ? other : path, line: index + 3, status: ' ', label: 'Task ' + index, edit: plan
  }));
  const content = (suffix: string) => header + input.map(row => '- [ ] ' + row.label + suffix).join('\r\n');
  const counts = { reads: 0, splits: 0 };
  host.read = async () => { counts.reads++; return state.text; };
  host.split = text => { counts.splits++; return { fields: {}, body: text.slice(header.length) }; };
  state.text = content('');
  host.allowBriefPlan = token => token === grant;
  const { proposal } = await runtime.submitBot(input, grant);
  state.text = content(' with Ana');
  const result = await runtime.apply(proposal.id, new Set(proposal.changes.map(change => change.id)));
  assert.equal(result.summary.paused.length, count);
  counts.reads = counts.splits = 0;
  const checks: Array<{ file: string; consent?: string }> = [];
  const denied = new Set<string>();
  const review = taskReview(runtime, host, (file, consent) => {
    checks.push({ file, consent });
    return state.allow && !denied.has(file) && (!consent || consent === grant);
  });
  runtime.taskScope = review;
  const cards: Pick<TaskCards, 'list' | 'check' | 'conflict' | 'conflictReader' | 'retry' | 'revision'> = review;
  const show = (root = new ViewElement()) => {
    root.empty();
    renderTaskCards(root as unknown as HTMLElement, translator(() => 'en'), cards as TaskCards);
    return root;
  };
  const actions = (root: ViewElement, name: string) => root.all().filter(el => el.tag === 'button' && el.text === name);
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  return { counts, checks, denied, review, runtime, host, state, content, show, actions, settle };
}

test('a conflict group checks each path and grant once per synchronous authorization step', async () => {
  for (const count of [1, 50]) {
    for (const grant of [undefined, 'brief']) {
      const { checks, show, actions, settle } = await conflictPage(count, path, grant);
      const root = show();
      await settle();
      assert.equal(actions(root, 'Review current version').length, count);
      assert.equal(checks.filter(check => !check.consent).length, 5);
      assert.equal(checks.filter(check => check.consent === 'brief').length, grant ? 3 : 0);
      checks.length = 0;
      show(root);
      await settle();
      assert.equal(checks.length, grant ? 8 : 5);
    }
  }
});

test('revoking a finished target while another is pending withholds every current line', async () => {
  const other = 'Work/Other.md';
  const { review, host, content, denied, show, settle, actions, runtime } = await conflictPage(4, other);
  let finish!: (text: string) => void;
  const pending = new Promise<string>(resolve => { finish = resolve; });
  host.read = async file => file === other ? pending : content(' with Ana');
  const root = show();
  await settle();
  assert.match(root.text, /Checking the task line/);
  assert.doesNotMatch(root.text, /Task \d|When approved|with Ana|Work\//);
  denied.add(path);
  finish(content(' with Bob'));
  await settle();
  assert.doesNotMatch(root.text, /Current line|with Ana|with Bob|Review current version/);
  assert.ok(review.changed(path));
  show(root);
  assert.equal(root.text, '');
  denied.clear();
  show(root);
  await settle();
  assert.equal(actions(root, 'Review current version').length, 4);
  denied.add(other);
  actions(root, 'Review current version')[0]!.click();
  await settle();
  assert.equal(runtime.pendingCount(), 0);
  assert.match(root.text, /Cannot verify this task/);
  assert.doesNotMatch(root.text, /Task \d|with Ana|with Bob|Review current version/);
});

test('a live content exclusion hides every current line before cached access changes', async () => {
  const other = 'Work/Other.md';
  const { host, show, settle, actions } = await conflictPage(4, other);
  host.allowTaskEdit = file => file !== other;
  const root = show();
  await settle();
  assert.doesNotMatch(root.text, /Task \d|Current line|with Ana|Review current version/);
  assert.equal(actions(root, 'Check again').length, 1);
  host.allowTaskEdit = () => true;
  actions(root, 'Check again')[0]!.click();
  await settle();
  assert.equal(actions(root, 'Review current version').length, 4);
});

test('a group stays hidden when a sibling read fails after denial or another target loses access during preview', async () => {
  const other = 'Work/Other.md';
  for (const during of [true, false]) {
    const { host, actions, denied, show, content, runtime, settle } = await conflictPage(4, other);
    if (!during) host.allowTaskEdit = file => file !== other;
    const root = show();
    await settle();
    const read = host.read;
    const late = Promise.withResolvers<string>();
    host.read = async file => file === other ? late.promise : content(' with Ana');
    host.allowTaskEdit = () => true;
    actions(root, during ? 'Review current version' : 'Check again')[0]!.click();
    await settle();
    if (during) denied.add(path);
    late.reject(new Error('Read failed'));
    await settle();
    assert.equal(runtime.pendingCount(), 0);
    assert.doesNotMatch(root.text, /Task \d|When approved|with Ana|Work\//);
    assert.equal(actions(root, 'Check again').length, 1);
    denied.clear();
    host.read = read;
    actions(root, 'Check again')[0]!.click();
    await settle();
    assert.equal(actions(root, 'Review current version').length, 4);
  }
});

test('a replacement preview and a single-row recheck validate every sibling against live contents', async () => {
  const other = 'Work/Other.md';
  for (const unavailable of [false, true]) {
    const { host, content, show, settle, actions, runtime, state } = await conflictPage(4, other);
    const root = show();
    await settle();
    const before = state.text;
    const reads: string[] = [];
    host.read = async file => {
      reads.push(file);
      if (file !== other) return before;
      if (unavailable) throw new Error('Not ready');
      return content(' private');
    };
    host.allowTaskEdit = (_file, text) => !text.includes(' private');
    actions(root, 'Review current version')[0]!.click();
    await settle();
    assert.equal(runtime.pendingCount(), 0);
    assert.equal(state.text, before);
    assert.deepEqual(reads, [path, other]);
    assert.match(root.text, /Cannot verify this task/);
    assert.doesNotMatch(root.text, /Task \d|with Ana|Review current version/);
    actions(root, 'Check again')[0]!.click();
    await settle();
    assert.deepEqual(reads, [path, other, path, other]);
    assert.equal(actions(root, 'Review current version').length, 0);
    assert.doesNotMatch(root.text, /private/);
  }
});

test('one conflict render shares the current note and parsed positions across all 50 rows', async () => {
  const { counts, state, content, show, actions, settle } = await conflictPage(50);
  const root = show();
  await settle();
  assert.deepEqual(counts, { reads: 1, splits: 1 });
  assert.equal(actions(root, 'Review current version').length, 50);
  const rows = root.all().filter(el => el.tag === 'pre').map(el => el.text);
  assert.deepEqual(rows.slice(0, 2), ['- [ ] Task 0', '- [ ] Task 0 with Ana']);
  assert.deepEqual(rows.slice(-2), ['- [ ] Task 49', '- [ ] Task 49 with Ana']);
  state.text = content(' with Bob');
  show(root);
  await settle();
  assert.deepEqual(counts, { reads: 2, splits: 2 });
  assert.match(root.text, /Task 49 with Bob/);
  assert.doesNotMatch(root.text, /with Ana/);
});

test('each conflict target is read independently and a failed group can be rechecked', async () => {
  const other = 'Work/Other.md';
  const { counts, host, content, show, actions, settle } = await conflictPage(4, other);
  const reads: string[] = [];
  host.read = async file => {
    reads.push(file);
    if (file === other && reads.length <= 4) throw new Error('Unavailable');
    return content(file === path ? ' with Ana' : ' with Bob');
  };
  const root = show();
  await settle();
  assert.deepEqual(reads, [path, other]);
  assert.equal(counts.splits, 1);
  assert.equal(actions(root, 'Check again').length, 2);
  assert.equal(actions(root, 'Review current version').length, 2);
  assert.doesNotMatch(root.text, /Task [13]|Work\/Other/);
  actions(root, 'Check again')[0]!.click();
  await settle();
  assert.deepEqual(reads, [path, other, path, other]);
  assert.equal(actions(root, 'Review current version').length, 2);
  assert.equal(actions(root, 'Check again').length, 2);
  assert.doesNotMatch(root.text, /Task [13]|Work\/Other/);
  actions(root, 'Check again')[0]!.click();
  await settle();
  assert.deepEqual(reads, [path, other, path, other, path, other]);
  assert.match(root.text, /Task 0 with Ana.*Task 1 with Bob.*Task 2 with Ana.*Task 3 with Bob/s);
  assert.doesNotMatch(root.text, /Task [13] with Ana|Task [02] with Bob/);
});

test('access revoked during a shared conflict read hides every current line', async () => {
  const { counts, host, state, show, actions, settle } = await conflictPage();
  const read = host.read;
  host.read = async file => {
    const content = await read(file);
    state.allow = false;
    return content;
  };
  const root = show();
  await settle();
  assert.deepEqual(counts, { reads: 1, splits: 0 });
  assert.equal(actions(root, 'Check again').length, 1);
  assert.doesNotMatch(root.text, /Task \d|Current line|with Ana|Review current version/);
});

test('overlapping renders cannot share old reads and a replacement preview always checks again', async () => {
  const { host, state, content, show, actions, settle, runtime } = await conflictPage();
  let finish!: (text: string) => void;
  const old = new Promise<string>(resolve => { finish = resolve; });
  const read = host.read;
  let started = false;
  host.read = () => { started = true; return old; };
  const root = show();
  await settle();
  assert.ok(started);
  host.read = read;
  state.text = content(' with Bob');
  show(root);
  await settle();
  assert.match(root.text, /Task 0 with Bob/);
  finish(content(' with Ana'));
  await settle();
  assert.doesNotMatch(root.text, /with Ana/);
  state.text = content(' updated');
  actions(root, 'Review current version')[0]!.click();
  await settle();
  assert.equal(runtime.pendingCount(), 0);
  actions(root, 'Check again')[0]!.click();
  await settle();
  assert.match(root.text, /Task 0 updated/);
  actions(root, 'Review current version')[0]!.click();
  await settle();
  const pending = runtime.proposals()[0]!.proposal;
  const row = pending.changes[0]!;
  assert.ok(row.kind === 'edit-task');
  assert.equal(row.original, '- [ ] Task 0 updated');
  state.text = content(' newer');
  const applied = await runtime.apply(pending.id, new Set([row.id]));
  assert.equal(applied.summary.paused[0]?.reason, 'conflict');
  assert.equal(state.text, content(' newer'));
});

test('a changed brief row gets its own exact preview, consent, approval and undo, and its siblings stay applied', async () => {
  const { runtime, state, host } = fixture();
  const links: unknown[] = [];
  const cards = taskReview(runtime, host, () => state.allow, (...args) => links.push(args));
  let consent = 'grant';
  host.allowBriefPlan = (token, edit) => token === consent && edit.kind === 'date' && edit.date === plan.date;
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }], consent);
  const edited = state.text = original.replace('Demo', 'My revised title');
  const first = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const after = edited.replace('Other', 'Other ⏳ ' + plan.date);
  assert.equal(state.text, after);
  const id = first.summary.paused[0]!.id;
  const conflict = await cards.conflict(first.changeSetId, id);
  assert.equal(conflict?.current, after.split('\r\n')[1]);
  assert.equal(await cards.conflict(first.changeSetId, first.summary.done[0]!), undefined);
  assert.ok(conflict?.preview);
  consent = 'other';
  await assert.rejects(conflict.preview);
  assert.equal(await cards.conflict(first.changeSetId, id), undefined);
  consent = 'grant';
  state.text = after.replace('My revised title', 'Newer edit');
  await assert.rejects(conflict.preview);
  assert.equal(runtime.pendingCount(), 0);
  assert.deepEqual(links, []);
  state.text = after;
  await conflict.preview();
  assert.equal(state.text, after);
  const next = cards.list().find(card => card.state === 'pending')!;
  assert.equal(next.edits.length, 1);
  const row = next.edits[0]!.change;
  assert.deepEqual(links, [[proposal.id, next.id, row]]);
  assert.equal(row.briefConsent, 'grant');
  assert.equal(row.original, conflict.current);
  assert.equal(row.replacement, row.original.replace(' 📅', ' ⏳ ' + plan.date + ' 📅'));
  consent = 'other';
  await assert.rejects(runtime.apply(next.id, new Set([row.id])));
  consent = 'grant';
  const second = await runtime.apply(next.id, new Set([row.id]));
  assert.equal(state.text, after.replace(row.original, row.replacement));
  await runtime.undo(second.changeSetId);
  assert.equal(state.text, after);
  await runtime.undo(first.changeSetId);
  assert.equal(state.text, edited);
});

test('a brief lookup error after saving the current version cannot prompt another submission', async t => {
  const { runtime, state, host } = fixture();
  host.allowBriefPlan = () => true;
  const cards = taskReview(runtime, host, () => state.allow, () => { throw Error('index unavailable'); });
  const { proposal } = await runtime.submitBot([request()], 'grant');
  const id = proposal.changes[0]!.id;
  const edited = state.text = original.replace('Demo', 'Demo  ');
  const first = await runtime.apply(proposal.id, new Set([id]));
  const conflict = await cards.conflict(first.changeSetId, id);
  assert.ok(conflict?.preview);
  const warning = t.mock.method(console, 'warn', () => {});
  await conflict.preview();
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(runtime.pendingCount(), 1);
  assert.equal(state.text, edited);
});

test('a safe title extension is reviewable, unrelated or ambiguous rows and changed dates are not', async () => {
  const { runtime, state, host } = fixture();
  const cards = taskReview(runtime, host, () => state.allow);
  const base = 'Send report ⏳ 2026-12-24 📅 2026-12-25';
  const old = state.text = '- [ ] ' + base;
  const { proposal } = await runtime.submitBot([{ ...request(), line: 0, label: base, status: ' ' }]);
  const live = state.text = old.replace('report', 'report with Ana');
  const id = proposal.changes[0]!.id;
  const { changeSetId } = await runtime.apply(proposal.id, new Set([id]));
  const read = () => cards.conflict(changeSetId, id);
  assert.ok((await read())?.preview);
  for (const text of [
    live.replace('Send report with Ana', 'Other work'), live.replace('[ ]', '[/]'), live.replace('[ ]', '[x]'),
    live.replace('12-25', '12-26'), live.replace('12-24', '12-22'), live + ' 📅 2026-12-22', live + ' ⏳ invalid',
    live + '\n' + old, live + '\n' + live, live + '\n' + live.replace('Ana', 'Bob'), live + '\n' + live.replace('2026-12-24', plan.date),
    live + '\n' + old.replace('12-25', '12-26'), '# Heading\n' + live
  ]) {
    state.text = text;
    assert.equal((await read())?.preview, undefined, text);
  }
  state.text = live;
  state.allow = false;
  const load = host.read;
  host.read = async () => assert.fail('Excluded task must not be read.');
  assert.equal(await read(), undefined);
  state.allow = true;
  host.read = async file => {
    state.allow = false;
    return load(file);
  };
  assert.equal(await read(), undefined);
  host.read = load;
  state.allow = true;
  host.taskReady = () => 'busy';
  assert.equal(await read(), undefined);
  host.taskReady = () => 'ready';
  state.clock += week + 1;
  assert.equal(await read(), undefined);
  assert.equal(runtime.pendingCount(), 0);
  assert.equal(state.text, live);
});

test('the current task scope hides a group across panes, checked links, reload and undo without changing the ledger', async () => {
  const { host, runtime, state } = fixture();
  const denied = new Set<string>();
  const cards = taskReview(runtime, host, target => !denied.has(target));
  runtime.taskScope = cards;
  const link = 'Results/Done.md';
  const { proposal } = await runtime.submitBot([request(),
    { ...request({ kind: 'link', path: link }), line: 2, label: 'Other', status: ' ' }]);
  const ids = new Set(proposal.changes.map(c => c.id));
  const initial = cards.revision();
  assert.equal(cards.list()[0]?.edits.length, 2);
  const data = runtime.toJSON();
  const fixed = runtime.revision;
  denied.add(link);
  assert.equal(cards.changed('Other.md'), false);
  assert.equal(cards.changed(link), true);
  assert.equal(runtime.revision, fixed);
  assert.notEqual(cards.revision(), initial);
  assert.deepEqual(cards.list(), []);
  assert.equal(cards.check(proposal.id, ids, new Set()), false);
  await assert.rejects(runtime.apply(proposal.id, ids));
  assert.deepEqual(runtime.toJSON(), data);
  runtime.load(data);
  assert.deepEqual(cards.list(), []);
  denied.clear();
  const current = cards.revision();
  assert.equal(cards.list()[0]?.edits.length, 2);
  assert.equal(cards.revision(), current);
  assert.equal(state.text, original);
  const { changeSetId } = await runtime.apply(proposal.id, ids);
  const written = state.text;
  assert.notEqual(written, original);
  denied.add(path);
  assert.deepEqual(cards.list(), []);
  await assert.rejects(runtime.undo(changeSetId));
  assert.equal(state.text, written);
  denied.clear();
  assert.ok(cards.list()[0]?.undoable);
  await runtime.undo(changeSetId);
  assert.equal(state.text, original);
});

test('write errors and conflicts are hidden on exclusion and cannot be retried under a replacement brief grant', async () => {
  const { host, runtime, state } = fixture();
  let grant = 'first';
  let readable = true;
  const cards = taskReview(runtime, host, (_, consent) => readable && (!consent || consent === grant));
  runtime.taskScope = cards;
  host.allowBriefPlan = token => token === grant;
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }], grant);
  grant = 'second';
  assert.deepEqual(cards.list(), []);
  grant = 'first';
  const edited = state.text = original.replace('Other', 'Other revised');
  const replace = host.replace;
  host.replace = async () => { throw new Error('disk'); };
  const { changeSetId } = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  host.replace = replace;
  const record = cards.list()[0]!;
  const changed = record.edits[1]!.change;
  assert.equal(record.retryable, true);
  assert.equal(record.edits[0]?.reason, 'error');
  const conflict = await cards.conflict(changeSetId, changed.id);
  assert.ok(conflict?.preview);
  readable = false;
  assert.deepEqual(cards.list(), []);
  assert.equal(await cards.conflict(changeSetId, changed.id), undefined);
  await assert.rejects(conflict.preview);
  await assert.rejects(cards.retry(changeSetId));
  await assert.rejects(runtime.retry(changeSetId));
  readable = true;
  assert.ok(cards.list()[0]?.retryable);
  grant = 'second';
  assert.deepEqual(cards.list(), []);
  await assert.rejects(runtime.retry(changeSetId));
  assert.equal(state.text, edited);
  assert.equal(runtime.pendingCount(), 0);
});

test('inline selection shares the review checks and rejects a stale toggle, draft, changed row id or expiry', async () => {
  const { runtime, state, host } = fixture();
  const cards = taskReview(runtime, host, () => state.allow);
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
  const all = new Set(proposal.changes.map(c => c.id));
  const first = proposal.changes[0]!.id;
  const subset = new Set([first]);
  const initial = initialSelection(reviewItems(runtime.proposal(proposal.id)!));
  assert.equal(initial.size, 0);
  assert.deepEqual(cards.list()[0]?.selected, initial);
  assert.equal(runtime.checkedItems(proposal.id), undefined, 'rendering a card is not a user choice');
  assert.equal(cards.check(proposal.id, all, subset), false, 'an old all-checked card is stale');
  assert.equal(cards.check(proposal.id, initial, subset), true);
  assert.deepEqual(cards.list()[0]?.selected, subset);
  assert.deepEqual(runtime.checkedItems(proposal.id), subset);
  runtime.check(proposal.id, new Set());
  assert.equal(cards.check(proposal.id, subset, all), false);
  assert.equal(cards.list()[0]?.selected?.size, 0);
  const draft = runtime.beginTaskEdit!(proposal.id, first)!;
  assert.ok(cards.list()[0]?.reviewing);
  assert.equal(cards.check(proposal.id, new Set(), all), false);
  await draft.save(done);
  assert.equal(cards.check(proposal.id, new Set(), subset), false);
  const updated = cards.list()[0]!.edits[0]!.change;
  assert.ok(updated.edit.kind === 'status');
  state.clock += week + 1;
  assert.equal(cards.list()[0]?.state, 'expired');
  assert.equal(cards.check(proposal.id, new Set(), new Set([updated.id])), false);
  assert.equal(state.text, original);
});

test('retry on this device reuses only failed writes, never completed tasks or scheduling conflicts', async () => {
  const { runtime, state, host } = fixture();
  state.text += '- [ ] Third\n';
  const cards = taskReview(runtime, host, () => state.allow);
  const { proposal } = await runtime.submitBot([request(), ...['Other', 'Third'].map((label, i) =>
    ({ ...request(), line: 2 + i, label, status: ' ' }))]);
  const edited = state.text = state.text.replace('Third', 'Third revised');
  const replace = host.replace;
  let writes = 0;
  host.replace = async (...args) => {
    if (++writes === 1) throw new Error('disk');
    return replace(...args);
  };
  const { changeSetId } = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
  const record = cards.list()[0]!;
  assert.equal(record.retryable, true);
  assert.deepEqual(record.edits.map(item => item.reason), ['error', undefined, 'conflict']);
  const data = runtime.activeRuns();
  runtime.load({ ...data, changeSets: data.changeSets.map(item => ({ ...item, device: 'another' })) });
  assert.equal(cards.list().length, 0);
  await assert.rejects(cards.retry(changeSetId));
  runtime.load(data);
  await cards.retry(changeSetId);
  assert.equal(writes, 3);
  assert.equal(state.text, edited.replace('Demo', 'Demo ⏳ ' + plan.date).replace('Other', 'Other ⏳ ' + plan.date));
  assert.equal(cards.list()[0]!.retryable, false);
  await assert.rejects(cards.retry(changeSetId));
  await runtime.undo(changeSetId);
  assert.equal(state.text, edited);
});

test('after an older build, recognize the one landed edit but never replay the remaining approved line', async () => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request(), { ...request(), line: 2, label: 'Other', status: ' ' }]);
  const save = host.saveRecord;
  host.saveRecord = async record => {
    if (Object.values(record.items).some(item => item.status === 'done')) state.fail = true;
    await save(record);
  };
  await assert.rejects(runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id))), /disk/);
  const checkpoint = runtime.activeRuns();
  const first = checkpoint.changeSets[0]!.record;
  assert.equal(first.items[proposal.changes[0]!.id]?.status, 'writing');
  assert.equal(state.text.split('⏳').length, 2);
  const landed = state.text;
  state.fail = false;
  host.saveRecord = save;
  runtime.load(checkpoint);
  runtime.verifyOnly = id => id === first.id;
  host.taskReady = () => 'busy';
  assert.deepEqual(await runtime.recover(), []);
  host.taskReady = () => 'ready';
  runtime.wakeTasks?.();
  await runtime.whenIdle();
  assert.equal(state.text, landed);
  const items = runtime.changeSet(first.id)!.record.items;
  assert.equal(items[proposal.changes[0]!.id]?.status, 'done');
  assert.equal(items[proposal.changes[1]!.id]?.pause, 'conflict');
  assert.deepEqual(await runtime.recover(), []);
  await runtime.undo(first.id);
  assert.equal(state.text, original);
});

for (const elapsed of [0, week + 1]) test('held undo waits for an explicit, unexpired action · ' + elapsed, async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  const data = runtime.activeRuns();
  const entry = data.changeSets[0]!;
  entry.record.state = 'undoing';
  const before = state.text;
  state.clock += elapsed;
  runtime.verifyOnly = () => true;
  runtime.load(data);
  assert.deepEqual(await runtime.recover(), []);
  assert.equal(state.text, before);
  assert.equal(runtime.undoable(entry), !elapsed);
  if (elapsed) await assert.rejects(runtime.undo(entry.record.id));
  else await runtime.undo(entry.record.id);
  assert.equal(state.text, elapsed ? before : original);
});

test('explicit removal clears live and interrupted local work only after successful persistence', async () => {
  const { runtime, state } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
  const saved = runtime.activeRuns();
  const live = saved.changeSets[0]!;
  const interrupted = structuredClone(live);
  interrupted.record.id = 'in-flight';
  interrupted.record.state = 'applying';
  saved.changeSets.push(interrupted);
  const manual = { device: 'test', proposalId: 'manual', record: {
    ...live.record, id: 'manual', taskId: 'distill-cards',
    changes: [{ id: 'm', target: path, kind: 'add-task' as const, text: 'Manual', reason: '', sources: [], confidence: 'high' as const }],
    items: { m: { status: 'done' as const } }
  } };
  saved.changeSets.push(manual);
  const before = state.text;
  runtime.load(saved);
  const previous = runtime.toJSON();
  assert.equal(previous.changeSets.length, 3);
  state.fail = true;
  await assert.rejects(runtime.discardBotProposals({ removeLocalHistory: true }), /disk/);
  assert.deepEqual(runtime.toJSON(), previous);
  state.fail = false;
  await runtime.discardBotProposals({ removeLocalHistory: true });
  assert.deepEqual(runtime.toJSON().changeSets, [manual]);
  assert.equal(runtime.undoable(live), false);
  await assert.rejects(runtime.undo(live.record.id));
  assert.equal(state.text, before);
});

test('a second interruption during verification cannot turn a matching manual edit into Bot work', async t => {
  const { runtime, state, host } = fixture();
  const { proposal } = await runtime.submitBot([request()]);
  const id = proposal.changes[0]!.id;
  const save = host.saveRecord;
  host.saveRecord = async () => { throw Error('before writing'); };
  await assert.rejects(runtime.apply(proposal.id, new Set([id])), /before writing/);
  const checkpoint = runtime.activeRuns();
  const record = checkpoint.changeSets[0]!.record;
  assert.equal(record.items[id]?.status, 'pending');
  runtime.load(checkpoint);
  runtime.verifyOnly = () => true;
  const persisted: string[] = [];
  host.saveRecord = async current => {
    if (current.items[id]?.status === 'paused') throw Error('cut');
    await save(current);
    persisted.push(current.items[id]!.status);
  };
  const log = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await runtime.recover(), []);
  log.mock.restore();
  assert.deepEqual(persisted, []);
  assert.equal(state.text, original);
  const manual = state.text = original.replace('Demo', 'Demo ⏳ 2026-12-23');
  host.saveRecord = save;
  runtime.load(runtime.toJSON());
  await runtime.recover();
  assert.equal(runtime.changeSet(record.id)?.record.items[id]?.status, 'paused');
  await assert.rejects(runtime.undo(record.id));
  assert.equal(state.text, manual);
});

for (const failed of ['bot', 'ordinary']) test('editing another store cannot clear an unsaved ' + failed + ' edit', async () => {
  const { runtime, state } = fixture();
  const proposal = (id: string) => ({ proposal: { id, taskId: 'distill-cards', taskVersion: 1,
    ...(id === 'bot' ? { source: 'bot' } : {}), createdAt: new Date(state.clock).toISOString(), revisions: {}, dropped: [],
    changes: [{ kind: 'add-task', target: path, text: 'Before', id: 'x', sources: [], reason: '', confidence: 'high' }]
  }, sources: [], usage: null });
  runtime.load({ ...runtime.activeRuns(), proposals: [proposal('bot'), proposal('ordinary')] });
  const other = failed === 'bot' ? 'ordinary' : 'bot';
  state.fail = true;
  await assert.rejects(runtime.edit(failed, 'x', { text: 'After' }), /disk/);
  state.fail = false;
  await runtime.edit(other, 'x', { text: 'Unrelated' });
  assert.equal(runtime.editUnsaved(failed, 'x'), true);
  await runtime.edit(failed, 'x', { text: 'After' });
  assert.equal(runtime.editUnsaved(failed, 'x'), false);
});

test('a reviewed duplicate task changes only the selected line and undoes exactly after reload (#218)', async () => {
  const { revisionOfParts } = await import('../src/engine/revision');
  for (const edit of [plan, { kind: 'status', done: true }] as const) {
    const { runtime, state } = fixture();
    const raw = '- [ ] 回邮件';
    const before = state.text = '# A\r\n' + raw + '\r\n# B\n' + raw + '\r\nKEEP  \n';
    const row = { path, line: 3, status: ' ', label: '回邮件', original: raw, edit,
      rowRevision: revisionOfParts(null, before, before) };
    const { proposal } = await runtime.submitBot([row]);
    assert.equal(state.text, before);
    const change = proposal.changes[0]!;
    assert.ok(change.kind === 'edit-task' && change.line === 3);
    runtime.load(runtime.toJSON());
    const result = await runtime.apply(proposal.id, new Set([change.id]));
    assert.deepEqual(result.summary.done, [change.id]);
    const expected = edit.kind === 'status' ? '- [x] 回邮件' : raw + ' ⏳ 2026-12-23';
    assert.equal(state.text, before.replace('# B\n' + raw, '# B\n' + expected));
    runtime.load(runtime.toJSON());
    await runtime.undo(result.changeSetId);
    assert.equal(state.text, before);
  }
});

test('duplicate context is checked at submission, approval, atomic replacement and undo (#218)', async () => {
  const { revisionOfParts } = await import('../src/engine/revision');
  const { duplicateTaskRevisions } = await import('../src/engine/task-patch');
  const repeated = '- [ ] 回邮件';
  const before = ['# A', repeated, '# B', repeated, '# C', repeated].join('\n');
  const rowRevision = revisionOfParts(null, before, before);
  const lines = new Map([1, 3, 5].map(line => [line, repeated]));
  assert.deepEqual([...duplicateTaskRevisions(lines, before)!.keys()], [1, 3, 5]);
  assert.equal(duplicateTaskRevisions(new Map([[1, repeated]]), before), undefined);
  const row = { path, line: 3, status: ' ', label: '回邮件', original: repeated, edit: plan, rowRevision };
  for (const mode of ['insert', 'delete', 'move', 'changed', 'race', 'undo', 'legacy', 'collision']) {
    const { runtime, state } = fixture();
    const current = state.text = mode === 'collision' ? before + '\n' + repeated + ' ⏳ ' + plan.date : before;
    await assert.rejects(runtime.submitBot([{ ...row, rowRevision: 'r:' + '0'.repeat(64) }]));
    const { proposal } = await runtime.submitBot([{ ...row, rowRevision: mode === 'legacy' ? undefined : revisionOfParts(null, current, current) }]);
    const id = proposal.changes[0]!.id;
    runtime.load(runtime.toJSON());
    if (mode === 'insert') state.text = '# new\n' + repeated + '\n' + before;
    if (mode === 'delete') state.text = before.split('\n').slice(2).join('\n');
    if (mode === 'move') state.text = before.replace('# A', '# X').replace('# B', '# A').replace('# X', '# B');
    if (mode === 'changed') state.text += '\nKEEP';
    if (mode === 'race') state.race = true;
    const seen = state.text;
    const result = await runtime.apply(proposal.id, new Set([id]));
    if (mode === 'undo') {
      assert.deepEqual(result.summary.done, [id]);
      const user = state.text = state.text.replace('# A', '# USER');
      runtime.load(runtime.toJSON());
      assert.deepEqual((await runtime.undo(result.changeSetId)).skipped, [id]);
      assert.equal(state.text, user);
    } else {
      assert.equal(result.summary.paused[0]?.reason, 'conflict', mode);
      assert.equal(state.text, seen + (mode === 'race' ? 'Concurrent' : ''), mode);
    }
  }
});

test('approved siblings in a repeated task note work in either order without authorizing foreign edits (#218)', async () => {
  const { revisionOfParts } = await import('../src/engine/revision');
  for (const order of ['unique', 'repeated', 'interrupted']) {
    const { host, runtime, state } = fixture();
    const raw = '- [ ] 回邮件';
    const before = state.text = [raw, '- [ ] Private', raw, 'END'].join('\r\n');
    const one = { path, line: 1, status: ' ', label: 'Private', edit: done };
    const two = { path, line: 2, status: ' ', label: '回邮件', original: raw, edit: plan,
      rowRevision: revisionOfParts(null, before, before) };
    const { proposal } = await runtime.submitBot(order === 'repeated' ? [two, one] : [one, two]);
    const save = host.saveRecord;
    let injected = false;
    if (order === 'interrupted') host.saveRecord = async record => {
      await save(record);
      if (!injected && Object.values(record.items).some(item => item.status === 'done')) {
        injected = true;
        state.text += '\nUser';
      }
    };
    const result = await runtime.apply(proposal.id, new Set(proposal.changes.map(c => c.id)));
    const partial = before.replace('[ ] Private', '[x] Private');
    if (order === 'interrupted') {
      assert.equal(result.summary.done.length, 1);
      assert.equal(state.text, partial + '\nUser');
      continue;
    }
    assert.equal(result.summary.done.length, 2);
    assert.equal(state.text, partial.replace('Private\r\n' + raw, 'Private\r\n' + raw + ' ⏳ ' + plan.date));
    runtime.load(runtime.toJSON());
    await runtime.undo(result.changeSetId);
    assert.equal(state.text, before);
  }
});

test('a repeated task must not replace a divergent buffer or save it over disk, on apply or undo (#218)', async () => {
  const { revisionOfParts } = await import('../src/engine/revision');
  for (const mode of ['apply', 'undo']) {
    const { host, runtime, state } = fixture();
    const raw = '- [ ] 回邮件';
    const before = state.text = raw + '\n# Other\n' + raw;
    const { proposal } = await runtime.submitBot([{ path, line: 2, original: raw, label: '回邮件', status: ' ',
      edit: done, rowRevision: revisionOfParts(null, before, before) }]);
    const replace = host.replace;
    let protectedWrites = 0;
    let diverged = mode === 'apply';
    host.replace = async (target, expected, next, check) => {
      if (check?.diskOnly) { protectedWrites++; if (diverged) return false; }
      return replace(target, expected, next, check);
    };
    host.saveTask = async (_path, _expected, _check, options) => !!options?.verifyOnly && !diverged;
    const result = await runtime.apply(proposal.id, new Set([proposal.changes[0]!.id]));
    if (mode === 'undo') {
      const applied = state.text;
      diverged = true;
      assert.deepEqual((await runtime.undo(result.changeSetId)).skipped, result.summary.done);
      assert.equal(state.text, applied);
      assert.equal(protectedWrites, 2);
    } else {
      assert.deepEqual(result.summary.done, []);
      assert.equal(state.text, before);
      assert.equal(protectedWrites, 1);
    }
  }
});

test('recovery cannot count a matching buffer and reordered YAML as a saved duplicate edit (#218)', async t => {
  const { revisionOfParts } = await import('../src/engine/revision');
  const { host, runtime, state } = fixture();
  host.split = text => ({ fields: { x: 1, y: 2 }, body: text.split('---\n').at(-1)! });
  const raw = '- [ ] A';
  const before = state.text = '---\nx: 1\ny: 2\n---\n' + raw + '\n' + raw;
  let disk = before;
  host.saveTask = async (_path, expected, _check, options) => !!options?.verifyOnly && expected === disk;
  const { proposal } = await runtime.submitBot([{ path, line: 5, label: 'A', original: raw, status: ' ', edit: done,
    rowRevision: revisionOfParts(null, before, before) }]);
  const id = proposal.changes[0]!.id;
  await assert.rejects(runtime.apply(proposal.id, new Set([id])));
  const written = state.text;
  state.text = written.replace('x: 1\ny: 2', 'y: 2\nx: 1');
  runtime.load(runtime.toJSON());
  const errors = t.mock.method(console, 'error', () => {});
  try { assert.deepEqual(await runtime.recover(), []); }
  finally { errors.mock.restore(); }
  const receipt = () => runtime.activeRuns().changeSets[0]!.record.items[id]!;
  assert.equal(receipt().status, 'writing');
  assert.equal(disk, before);
  disk = state.text = written;
  assert.equal((await runtime.recover()).length, 1);
  assert.equal(receipt().status, 'done');
});

test('reopening a brief after editing a note with identical tasks creates a new reviewed proposal', async () => {
  const { taskSubmissions } = await import('../src/engine/task-dialog');
  const { duplicateTaskRevisions } = await import('../src/engine/task-patch');
  const { runtime, state, host: engine } = fixture();
  const day = '2026-12-26';
  engine.allowBriefPlan = (token, edit) => token === 'grant' && edit.kind === 'date' && edit.date === day;
  const raw = '- [ ] 回邮件';
  state.text = ['# A', raw, '# B', raw].join('\n');
  const lines = new Map([[1, raw], [3, raw]]);
  const revision = () => duplicateTaskRevisions(lines, state.text)!.get(3)!;
  const brief = {};
  class Notice { constructor() { assert.fail('unexpected task review notice'); } }
  const tasks = taskSubmissions(runtime, Notice as unknown as typeof import('obsidian').Notice, async () => {}, k => k, () => brief);
  const host = {
    today: () => day,
    index: () => ({ ready: true, tasks: [1, 3].map(line => ({ path, line, done: false })),
      notes: [{ path, modified: 0 }], exclusions: {}, original: () => raw, duplicateRevision: revision }),
    ...app({ tasks })
  } as unknown as BotHost;
  const row = () => ({ key: JSON.stringify([path, 3]), raw, rowRevision: revision() });
  const click = () => planToday(host, day, [row()], 'grant');
  const firstRow = row();
  const first = await click();
  assert.ok(first);
  assert.equal(await click(), first);
  const edited = state.text = state.text + '\nUser note';
  assert.equal(await planToday(host, day, [firstRow], 'grant'), null);
  const next = await click();
  assert.ok(next);
  assert.notEqual(next, first);
  assert.equal(await click(), next);
  assert.equal(state.text, edited);
  const apply = (id: string) => runtime.apply(id, new Set(runtime.proposal(id)!.proposal.changes.map(c => c.id)));
  assert.equal((await apply(first)).summary.paused[0]?.reason, 'conflict');
  assert.equal(state.text, edited);
  const result = await apply(next);
  assert.equal(state.text, edited.replace('# B\n' + raw, '# B\n' + raw + ' ⏳ ' + day));
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, edited);
});

function briefSession(legacy = false) {
  const { runtime, state, host: engine } = fixture();
  const day = '2026-12-26';
  let grant = 'grant';
  engine.allowBriefPlan = (token, edit) => token === grant && edit.kind === 'date' && edit.date === day;
  const brief = { day, consent: grant, preparedAt: state.clock, planId: legacy ? undefined : 'first' };
  let opened = 0;
  class Notice { constructor() { assert.fail('unexpected task review notice'); } }
  const buttons = (source = brief) => {
    const tasks = taskSubmissions(runtime, Notice as unknown as typeof import('obsidian').Notice, async () => { opened++; },
      k => k, () => source);
    const raw = (line: number) => state.text.split(/\r?\n/)[line]!;
    const revision = ({ line }: { line: number }) =>
      duplicateTaskRevisions(new Map([[1, raw(1)], [2, raw(2)]]), state.text)?.get(line);
    const host = {
      today: () => day,
      index: () => ({ ready: true, tasks: [1, 2].map(line => ({ path, line, done: false })),
        notes: [{ path, modified: 0 }], exclusions: {}, original: ({ line }: { line: number }) => raw(line), duplicateRevision: revision }),
      ...app({ tasks })
    } as unknown as BotHost;
    return (...lines: number[]) => planToday(host, day,
      lines.map(line => ({ key: JSON.stringify([path, line]), raw: raw(line), rowRevision: revision({ line }) })), source.consent);
  };
  const reload = (source = brief) => {
    runtime.load(JSON.parse(JSON.stringify(runtime.toJSON())));
    return buttons(structuredClone(source));
  };
  function reauthorize() {
    grant = 'new';
    return { ...brief, consent: grant };
  }
  return { state, runtime, brief, buttons, reload, opened: () => opened, reauthorize };
}

test('a restarted brief reopens the pending review without saving, approving or duplicating it', async () => {
  const { state, runtime, brief, buttons, reload, opened } = briefSession();
  // A local clock correction between preparing and saving must not change the identity.
  state.clock = brief.preparedAt - 1000;
  const saved = await buttons()(2);
  assert.ok(saved);
  const restored = reload();
  const snapshot = runtime.toJSON();
  state.fail = true; // Reopening must not require another save.
  assert.deepEqual(await Promise.all([restored(2), restored(2)]), [saved, saved]);
  state.fail = false;
  assert.equal(opened(), 2);
  assert.equal(runtime.pendingCount(), 1);
  assert.deepEqual(runtime.toJSON(), snapshot);
  assert.equal(state.text, original);
  const result = await runtime.apply(saved, new Set([runtime.proposal(saved)!.proposal.changes[0]!.id]));
  assert.equal(state.text, original.replace('Other', 'Other ⏳ 2026-12-26'));
  assert.equal(runtime.pendingCount(), 0);
  await runtime.undo(result.changeSetId);
  assert.equal(state.text, original);
});

test('a restarted brief reopens only the remaining rows of a partially approved proposal', async () => {
  const { state, runtime, buttons, reload } = briefSession();
  const saved = await buttons()(1, 2);
  assert.ok(saved);
  const applied = await runtime.apply(saved, new Set([runtime.proposal(saved)!.proposal.changes[0]!.id]));
  const partial = state.text;
  assert.notEqual(partial, original);
  assert.equal(await reload()(2), saved);
  assert.equal(runtime.pendingCount(), 1);
  assert.equal(state.text, partial);
  await runtime.undo(applied.changeSetId);
  assert.equal(state.text, original);
});

test('restoring a brief never reuses a manual edit, another batch, grant, expired or dismissed proposal', async () => {
  for (const mode of ['manual', 'batch', 'grant', 'expired', 'dismissed', 'changed', 'newer', 'fresh']) {
    const { runtime, state, buttons, reload, brief, reauthorize } = briefSession();
    const saved = mode === 'manual'
      ? (await runtime.submitBot([{ ...request({ ...plan, date: brief.day }), original: original.split('\r\n')[1]! }])).proposal.id
      : await buttons()(...(mode === 'batch' ? [1, 2] : [1]));
    assert.ok(saved);
    if (mode === 'dismissed') await runtime.dismiss(saved);
    if (mode === 'expired') state.clock += 8 * 86400000;
    if (mode === 'changed') state.text = original.replace('Demo', 'Edited');
    const before = state.text;
    const source = mode === 'grant' ? reauthorize() : mode === 'newer' ? { ...brief, planId: 'second' } : brief;
    const click = mode === 'fresh' ? buttons({ ...source, planId: 'fresh' }) : reload(source);
    const next = await click(1);
    assert.ok(next, mode);
    assert.notEqual(next, saved, mode);
    assert.equal(await click(1), next, mode);
    assert.equal(state.text, before, mode);
  }
});

test('legacy pending plans reopen only when the saved brief can account for them', async () => {
  const { state, runtime, brief, buttons, reload } = briefSession(true);
  const id = await buttons()(2);
  assert.ok(id);
  assert.equal(runtime.proposal(id)!.briefPlanId, undefined);
  assert.equal(await reload()(2), id);
  assert.notEqual(await reload({ ...brief, preparedAt: ++state.clock })(2), id);
  assert.equal(state.text, original);
});

test('a restart never reuses a stale revision of an identical task row', async () => {
  const { runtime, state, buttons, reload } = briefSession();
  const raw = '- [ ] Same';
  const note = state.text = ['# Day', raw, raw].join('\n');
  const saved = await buttons()(2);
  assert.ok(saved);
  assert.equal(await reload()(2), saved);
  const edited = state.text = note + '\nUser edit';
  const next = await reload()(2);
  assert.ok(next);
  assert.notEqual(next, saved);
  assert.equal(await reload()(2), next);
  assert.equal(state.text, edited);
  const apply = (id: string) => runtime.apply(id, new Set([runtime.proposal(id)!.proposal.changes[0]!.id]));
  assert.equal((await apply(saved)).summary.paused[0]?.reason, 'conflict');
  assert.equal(state.text, edited);
  const applied = await apply(next);
  assert.equal(state.text, note + ' ⏳ 2026-12-26\nUser edit');
  await runtime.undo(applied.changeSetId);
  assert.equal(state.text, edited);
});
