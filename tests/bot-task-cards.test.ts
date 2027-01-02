import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskCards, TaskEditRequest } from '../src/bot/host';
import { translator } from '../src/bot/view/labels';
import { renderTaskCards, taskActions, TaskCardState } from '../src/bot/view/tasks';
import type { TaskCard } from '../src/engine/task-review';
import { ViewElement } from './fixtures/bot-view';
import { forgetTaskForms } from '../src/bot/view/task-picker';

test.beforeEach(() => forgetTaskForms());

const t = translator(() => 'en');
const taskHost = (port: Partial<TaskCards>) => port as TaskCards;
const asElement = (root: ViewElement) => root as unknown as HTMLElement;
const button = (root: ViewElement, name: string) => root.all().find(el => el.tag === 'button' && el.textContent === name)!;
const boxes = (root: ViewElement) => root.all().filter(el => el.attributes.type === 'checkbox') as Array<ViewElement & { checked: boolean }>;
const change = (input: ViewElement, checked: boolean) => {
  Object.assign(input, { checked });
  input.dispatchEvent(new Event('change'));
};
const open = (el: ViewElement, on = true) => {
  Object.assign(el, { open: on });
  el.dispatchEvent(new Event('toggle'));
};
const next = () => new Promise<void>(resolve => setImmediate(resolve));

function taskRows() {
  return Array.from({ length: 80 }, (_, line) => {
    const path = line === 74 ? 'Work/Special.md' : 'Work/Tasks.md';
    const label = (line === 62 ? 'Send #project report' : 'Task ' + line) + '   ⏳  2026-12-24 📅 2026-12-25';
    return { path, line, label, status: ' ', original: '- [ ] ' + label };
  });
}

function picker(rows = taskRows()) {
  const batches: Array<readonly TaskEditRequest[]> = [];
  const tasks = taskHost({ manualRows: () => rows, manualBatch: async requests => { batches.push(requests); } });
  const root = new ViewElement();
  taskActions(asElement(root), t, tasks, rows[0]!, 'later');
  open(root.children[0]!);
  open(root.all().filter(el => el.tag === 'details')[1]!);
  const select = root.all().find(el => el.tag === 'select')!;
  const date = root.all().find(el => el.attributes.type === 'date')!;
  const search = root.all().find(el => el.attributes.type === 'search')!;
  const filter = (query: string) => { search.value = query; search.dispatchEvent(new Event('input')); };
  const choose = (value: string) => { select.value = value; select.dispatchEvent(new Event('change')); };
  return { root, date, filter, choose, batches, tasks };
}

test('a rebuilt task form keeps the unsent search, selection, change and date until it is submitted (#367)', async () => {
  const rows = taskRows().map(row => ({ ...row, path: 'Rebuild/' + row.path }));
  const first = picker(rows);
  first.filter('special.md');
  change(boxes(first.root)[0]!, true);
  first.choose('due');
  first.date.value = '2027-02-01';
  first.date.dispatchEvent(new Event('input'));
  const batches: Array<readonly TaskEditRequest[]> = [];
  const root = new ViewElement();
  taskActions(asElement(root), t, taskHost({ manualRows: () => rows, manualBatch: async requests => { batches.push(requests); } }), rows[0]!, 'later');
  const [menu] = root.all().filter(el => el.tag === 'details') as Array<ViewElement & { open: boolean }>;
  assert.equal(menu!.open, true, 'the form reopens where the user left it');
  open(menu!);
  const inner = root.all().filter(el => el.tag === 'details')[1] as ViewElement & { open: boolean };
  assert.equal(inner.open, true);
  open(inner);
  assert.equal((root.all().find(el => el.attributes.type === 'search') as ViewElement & { value: string }).value, 'special.md');
  assert.ok(boxes(root)[0]?.checked, 'the other task stays selected');
  assert.equal((root.all().find(el => el.tag === 'select') as ViewElement & { value: string }).value, 'due');
  assert.equal((root.all().find(el => el.attributes.type === 'date') as ViewElement & { value: string }).value, '2027-02-01');
  button(root, 'Review task changes · 2').click();
  await next();
  assert.deepEqual(batches[0]?.map(r => [r.line, r.edit.kind === 'date' && r.edit.marker, r.edit.kind === 'date' && r.edit.date]), [[0, '📅', '2027-02-01'], [74, '📅', '2027-02-01']]);
  const fresh = () => {
    const view = new ViewElement();
    taskActions(asElement(view), t, taskHost({ manualRows: () => rows }), rows[0]!, 'later');
    return (view.all().find(el => el.tag === 'details') as ViewElement & { open?: boolean }).open ?? false;
  };
  assert.equal(fresh(), false, 'a submitted form starts fresh');
  const select = root.all().find(el => el.tag === 'select')! as ViewElement & { value: string };
  select.value = 'plan';
  select.dispatchEvent(new Event('change'));
  assert.equal(fresh(), true, 'new choices after a submit are kept again');
  select.value = 'due';
  select.dispatchEvent(new Event('change'));
  assert.equal(fresh(), false, 'going back to the submitted choices drops the draft');
  forgetTaskForms();
  const shifted = picker(rows);
  change(boxes(shifted.root).find(box => box.parent?.text.startsWith('Task 1 '))!, true);
  const moved = rows.filter(row => row.line !== 1).map(row => row.line > 1 ? { ...row, line: row.line - 1 } : row);
  const after = new ViewElement();
  taskActions(asElement(after), t, taskHost({ manualRows: () => moved }), moved[0]!, 'later');
  open(after.children[0]!);
  assert.ok(after.all().some(el => el.text === 'Review task changes · 1'), 'a task that moved into a saved line is not selected');
});

test('the picker searches all paths and titles, retains hidden selections and previews the precise diff before review', async () => {
  const { root, date, filter, choose, batches } = picker();
  assert.equal(boxes(root).length, 50);
  assert.match(root.text, /Showing 1–50 of 79 matches/);
  filter('sEND reP');
  assert.equal(boxes(root).length, 1);
  assert.match(root.text, /Matching tasks · 1/);
  change(boxes(root)[0]!, true);
  filter('special.md');
  change(boxes(root)[0]!, true);
  filter('missing');
  assert.match(root.text, /No matching tasks/);
  filter('send');
  assert.ok(boxes(root)[0]?.checked);
  date.value = '2026-12-29';
  date.dispatchEvent(new Event('input'));
  const diffs = () => root.all().filter(el => el.tag === 'pre');
  assert.equal(diffs().length, 3);
  assert.match(diffs()[1]!.text, /\+ - \[ \] Send #project report   ⏳  2026-12-29 📅 2026-12-25/);
  assert.match(root.text, /The plan is after the deadline/);
  assert.doesNotMatch(root.text, / · Still overdue/);
  assert.equal(batches.length, 0);
  choose('due');
  assert.match(diffs()[0]!.text, /⏳  2026-12-24 📅 2026-12-29/);
  choose('clear-plan');
  assert.doesNotMatch(diffs()[0]!.text.split('\n')[1]!, /⏳/);
  choose('clear-due');
  assert.doesNotMatch(diffs()[0]!.text.split('\n')[1]!, /📅/);
  button(root, 'Review task changes · 3').click();
  await next();
  assert.deepEqual(batches[0]?.map(r => r.line), [0, 62, 74]);
  assert.ok(batches[0]?.every(r => r.edit.kind === 'date' && r.edit.marker === '📅' && r.edit.date === null));
});

test('paging reaches a shorter title behind 100 matches and retains selections when the search resets', context => {
  let focused: ViewElement | undefined;
  context.mock.method(ViewElement.prototype, 'focus', function (this: ViewElement) { focused = this; });
  const rows = Array.from({ length: 102 }, (_, line) => {
    const label = line === 0 ? 'Primary' : line === 101 ? 'Review' : 'Review draft ' + line;
    return { path: 'Work/Review.md', line, label, status: ' ', original: '- [ ] ' + label };
  });
  const { root, filter, choose, batches } = picker(rows);
  const status = root.all().find(el => el.attributes.role === 'status')!;
  const back = button(root, 'Previous page');
  const forward = button(root, 'Next page');
  const pages = back.parent as ViewElement & { hidden: boolean };
  filter('review');
  assert.equal(status.text, 'Showing 1–50 of 101 matches');
  assert.ok(back.disabled);
  change(boxes(root)[0]!, true);
  forward.click();
  assert.equal(status.text, 'Showing 51–100 of 101 matches');
  assert.equal(focused, boxes(root)[0]);
  assert.equal(boxes(root).length, 50);
  forward.click();
  assert.equal(boxes(root).length, 1);
  assert.equal(boxes(root)[0]!.parent!.text, 'Review · Work/Review.md · 102');
  assert.ok(forward.disabled);
  change(boxes(root)[0]!, true);
  back.click();
  assert.equal(status.text, 'Showing 51–100 of 101 matches');
  const search = root.all().find(el => el.attributes.type === 'search')!;
  search.focus();
  filter('Review draft');
  assert.equal(focused, search);
  assert.equal(status.text, 'Showing 1–50 of 100 matches');
  assert.ok(boxes(root)[0]!.checked);
  forward.click();
  assert.equal(status.text, 'Showing 51–100 of 100 matches');
  assert.ok(forward.disabled);
  filter('absent');
  assert.equal(boxes(root).length, 0);
  assert.match(status.text, /No matching tasks/);
  assert.ok(pages.hidden);
  filter('');
  assert.equal(pages.hidden, false);
  assert.ok(back.disabled);
  forward.click();
  forward.click();
  assert.ok(boxes(root)[0]!.checked);
  choose('done');
  button(root, 'Review task changes · 3').click();
  assert.deepEqual(batches[0]?.map(request => request.line), [0, 1, 101]);
});

test('the picker distinguishes unchanged, missing, invalid and ambiguous dates from a failed submission', async () => {
  const rows = taskRows().slice(0, 2);
  const { root, date, choose, batches, tasks } = picker(rows);
  const review = () => button(root, 'Review task changes · 1');
  date.value = '2026-12-24';
  choose('plan');
  assert.match(root.text, /The planned date is the same as the original/);
  assert.ok(review().disabled);
  date.value = '2026-12-25';
  choose('due');
  assert.match(root.text, /The deadline is the same as the original/);
  assert.ok(review().disabled);
  tasks.manualRows = () => [];
  choose('due');
  assert.match(root.text, /Cannot preview/);
  assert.doesNotMatch(root.text, /same as the original/);
  tasks.manualRows = () => rows;
  date.value = '2026-02-30';
  choose('due');
  assert.match(root.text, /Choose a valid date/);
  date.value = '2026-12-27';
  choose('due');
  const submit = tasks.manualBatch;
  tasks.manualBatch = async () => { throw Error('changed'); };
  review().click();
  await next();
  assert.match(root.text, /Could not submit/);
  assert.equal(batches.length, 0);
  tasks.manualBatch = submit;
  review().click();
  await next();
  review().click();
  await next();
  assert.equal(batches.length, 1);
  choose('done');
  assert.equal(review().disabled, false);
  const first = rows[0]!;
  const empty = picker([{ ...first, label: 'Plain', original: '- [ ] Plain' }, rows[1]!]);
  empty.choose('clear-plan');
  assert.match(empty.root.text, /There is no planned date to clear/);
  empty.choose('clear-due');
  change(boxes(empty.root)[0]!, true);
  assert.match(empty.root.text, /There is no deadline to clear/);
  assert.equal(empty.root.all().filter(el => el.tag === 'pre').length, 1);
  assert.ok(button(empty.root, 'Review task changes · 2').disabled);
  const label = 'Check 📅 2026-12-25 📅 2026-12-25';
  const ambiguous = picker([{ ...first, label, original: '- [ ] ' + label }]);
  ambiguous.date.value = '2026-12-25';
  ambiguous.choose('due');
  assert.match(ambiguous.root.text, /Cannot preview/);
});

test('the primary task counts against the limit even when the search changes, and no-op and invalid dates block submission', () => {
  const { root, date, filter, batches } = picker();
  date.value = '2026-12-24';
  date.dispatchEvent(new Event('input'));
  assert.ok(button(root, 'Review task changes · 1').disabled);
  date.value = '2026-02-30';
  date.dispatchEvent(new Event('input'));
  assert.ok(button(root, 'Review task changes · 1').disabled);
  date.value = '2026-12-28';
  date.dispatchEvent(new Event('input'));
  for (const box of boxes(root).slice(0, 49)) change(box, true);
  button(root, 'Next page').click();
  change(boxes(root)[0]!, true);
  assert.equal(boxes(root)[0]!.checked, false);
  filter('special.md');
  change(boxes(root)[0]!, true);
  assert.equal(boxes(root)[0]!.checked, false);
  assert.match(root.text, /Select up to 50 tasks/);
  filter('');
  assert.equal(boxes(root).filter(box => box.checked).length, 49);
  button(root, 'Review task changes · 50').click();
  assert.equal(batches[0]?.length, 50);
});

function receipt(id: string, state: TaskCard['state'] = 'applied'): TaskCard {
  const original = '- [ ] Task ' + id;
  return { id, state, undoable: state === 'applied', edits: [{ paused: false, skipped: false, change: {
    id, target: 'Tasks.md', line: 1, kind: 'edit-task', original, replacement: original + ' ⏳ 2026-12-28',
    reason: '', sources: [], confidence: 'high', edit: { kind: 'date', marker: '⏳', date: '2026-12-28' }
  } }] };
}

test('only applied plans from the current brief can return, including a partially successful group', async () => {
  const source = { day: '2026-12-28', consent: 'grant', proposals: new Set(['plan']) };
  const bot: { taskBrief: typeof source | undefined } = { taskBrief: source };
  const card = receipt('result');
  card.proposalId = 'plan';
  const row = card.edits[0]!;
  row.change.briefConsent = source.consent;
  let visits = 0;
  let cards = [card];
  const tasks = taskHost({ list: () => cards, conflict: async () => ({ current: '- [ ] Updated' }) });
  function draw() {
    const root = new ViewElement();
    renderTaskCards(asElement(root), t, tasks, cards, undefined, { bot, see: () => { visits++; } });
    return root;
  }
  const label = 'Back to brief';
  for (const state of ['pending', 'expired', 'undoing', 'undone'] as const) {
    cards = [{ ...card, state }];
    assert.equal(button(draw(), label), undefined);
  }
  cards = [receipt('manual'), { ...card, proposalId: 'older' }];
  assert.equal(button(draw(), label), undefined);
  const paused = { ...row, change: { ...row.change, id: 'blocked' }, paused: true, reason: 'conflict' as const };
  cards = [{ ...card, edits: [paused] }];
  const blocked = draw();
  await next();
  assert.equal(button(blocked, label), undefined);
  cards = [{ ...card, edits: [row, paused], retryable: true }];
  const root = draw();
  await next();
  assert.ok(button(root, 'Retry failed changes') && button(root, 'Undo') && button(root, 'Skip this task'));
  assert.equal(visits, 0);
  const back = button(root, label);
  assert.ok(back);
  back.click();
  assert.equal(visits, 1);
  bot.taskBrief = undefined;
  back.click();
  bot.taskBrief = { ...source, proposals: new Set(['fresh']) };
  back.click();
  bot.taskBrief = source;
  cards = [];
  back.click();
  assert.equal(visits, 1);
});

test('a task card starts unchecked and restores only the explicit review selection on redraw', () => {
  const card = receipt('first', 'pending');
  card.edits.push(...receipt('second').edits);
  for (const selected of [undefined, new Set(['second']), new Set<string>()]) {
    const root = new ViewElement();
    renderTaskCards(asElement(root), t, taskHost({}), [{ ...card, selected }]);
    assert.deepEqual(boxes(root).map(box => box.checked), [false, !!selected?.size]);
    assert.equal(button(root, 'Allow once').disabled, !selected?.size);
  }
});

test('pending checkboxes preserve review selections, detect identical results and only apply the shown subset', async () => {
  const root = new ViewElement();
  const card = receipt('first', 'pending');
  card.edits.push(...receipt('second').edits);
  card.edits[1]!.change.replacement = card.edits[0]!.change.replacement;
  card.selected = new Set();
  const selected: string[][] = [];
  const applied: string[][] = [];
  const tasks = taskHost({
    check: (_id, before, after) => {
      assert.deepEqual([...before], selected.at(-1) ?? []);
      selected.push([...after]);
      return true;
    },
    apply: async (_id, checked) => {
      applied.push([...checked]);
      return { changeSetId: 'result', summary: { done: [...checked], paused: [] } };
    }
  });
  renderTaskCards(asElement(root), t, tasks, [card]);
  const allow = button(root, 'Allow once');
  assert.deepEqual(boxes(root).map(box => box.checked), [false, false]);
  assert.ok(allow.disabled);
  assert.ok(button(root, 'Expand review'));
  change(boxes(root)[0]!, true);
  assert.equal(allow.disabled, false);
  change(boxes(root)[1]!, true);
  assert.ok(allow.disabled);
  assert.match(root.text, /identical lines/);
  change(boxes(root)[0]!, false);
  allow.click();
  await next();
  assert.deepEqual(applied, [['second']]);
});

test('only clean results fold, while pending, failed and conflicting rows stay visible with distinct actions', async () => {
  const cards = ['old', 'prior', 'a', 'b', 'c'].map(id => receipt(id));
  const failure = receipt('failure');
  Object.assign(failure.edits[0]!, { paused: true, reason: 'error' });
  failure.retryable = true;
  const conflict = receipt('conflict');
  Object.assign(conflict.edits[0]!, { paused: true, reason: 'conflict' });
  cards.unshift(receipt('pending', 'pending'), failure, conflict, receipt('expired', 'expired'), receipt('undo', 'undoing'));
  const root = new ViewElement();
  const events: string[] = [];
  const tasks = taskHost({
    conflict: async () => ({ current: '- [ ] Task conflict with Ana', preview: async () => { events.push('preview'); } }),
    retry: async id => { events.push('retry ' + id); },
    apply: async () => { events.push('apply'); return assert.fail('Unexpected approval'); }
  });
  const state = new TaskCardState();
  renderTaskCards(asElement(root), t, tasks, cards, state);
  await next();
  assert.match(root.text, /Earlier task results · 2/);
  assert.doesNotMatch(root.text, /Task old|Task prior/);
  assert.match(root.text, /Task pending/);
  assert.match(root.text, /Task expired/);
  assert.match(root.text, /Undo in progress/);
  assert.match(root.text, /Write failed/);
  assert.match(root.text, /When approved.*Task conflict.*Current line.*Task conflict with Ana/s);
  const older = root.children[0]!;
  open(older);
  assert.match(older.text, /Task old/);
  assert.ok(button(older, 'Undo'));
  open(older, false);
  assert.doesNotMatch(root.text, /Task old/);
  button(root, 'Retry failed changes').click();
  button(root, 'Review current version').click();
  await next();
  assert.deepEqual(events, ['retry failure', 'preview']);
  const other = new ViewElement();
  renderTaskCards(asElement(other), t, tasks, [conflict]);
  await next();
  button(other, 'Skip this task').click();
  assert.doesNotMatch(other.text, /Review current version/);
  const revisit = new ViewElement();
  renderTaskCards(asElement(revisit), t, tasks, [conflict]);
  await next();
  assert.match(revisit.text, /Skipped. Check the current task/);
  assert.doesNotMatch(revisit.text, /Review current version/);
  assert.deepEqual(events, ['retry failure', 'preview']);
});

test('a new task view remembers the superseded plan only for its own Bot session', async () => {
  const conflict = receipt('changed');
  Object.assign(conflict.edits[0]!, { paused: true, reason: 'conflict' });
  const port = () => taskHost({ conflict: async () => ({ current: '- [ ] Task changed now', preview: async () => {} }) });
  const tasks = port();
  async function view(host: TaskCards) {
    const root = new ViewElement();
    renderTaskCards(asElement(root), t, host, [conflict]);
    await next();
    return root;
  }
  button(await view(tasks), 'Review current version').click();
  await next();
  const fresh = await view(tasks);
  assert.match(fresh.text, /A new preview used the current task line/);
  assert.doesNotMatch(fresh.text, /Review current version/);
  assert.ok(button(await view(port()), 'Review current version'));
});

test('mixed undo separates restored rows, approval conflicts and actual undo skips (#399)', () => {
  const card = receipt('written', 'undone');
  card.edits[0]!.restored = true;
  const conflict = receipt('private').edits[0]!;
  conflict.change.target = 'Private.md';
  const skipped = receipt('edited').edits[0]!;
  skipped.change.line = 3;
  card.edits.push({ ...conflict, paused: true, reason: 'conflict' }, { ...skipped, skipped: true });
  const root = new ViewElement();
  renderTaskCards(asElement(root), t, taskHost({}), [card]);
  const rows = root.querySelectorAll('.tangrow-bot-task-row');
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.text, /Tasks\.md · 2 · Restored/);
  assert.match(rows[0]!.text, /− - \[ \] Task written ⏳ 2026-12-28\n\+ - \[ \] Task written/);
  assert.doesNotMatch(rows[0]!.text, /skipped/i);
  assert.match(rows[1]!.text, /Tasks\.md · 4.*Undo skipped/s);
  assert.doesNotMatch(rows[1]!.text, /Restored/);
  assert.match(root.text, /Other changes not applied due to conflicts at approval: 1\./);
  assert.doesNotMatch(root.text, /private/i);
});

for (const mixed of [false, true]) for (const count of [1, 2]) test(
  `approval conflict summary hides task details: mixed=${mixed}, count=${count}`, () => {
    const card = receipt('written', 'undone');
    const conflicts = Array.from({ length: count }, (_, i) => ({
      ...receipt('private' + i).edits[0]!, paused: true, reason: 'conflict' as const
    }));
    card.edits = mixed ? [...conflicts, ...card.edits] : conflicts;
    const root = new ViewElement();
    renderTaskCards(asElement(root), t, taskHost({}), [card]);
    const summary = (mixed ? 'Other changes' : 'Changes') + ' not applied due to conflicts at approval: ' + count + '.';
    assert.ok(root.text.endsWith(summary));
    assert.equal(root.text.match(/conflicts at approval/g)?.length, 1);
    assert.doesNotMatch(root.text, /private|skipped/i);
    if (!mixed) assert.doesNotMatch(root.text, /Other changes|Tasks\.md|Restored/);
  });

for (const state of ['undoing', 'undone'] as const) test('paused task text stays hidden during ' + state, async () => {
  const card = receipt('written');
  const paused = receipt('unreadable').edits[0]!;
  paused.change.target = 'Other.md';
  paused.paused = true;
  paused.reason = 'conflict';
  card.edits.push(paused);
  const tasks = taskHost({
    conflictReader: () => async () => ({ rows: new Map(), unavailable: new Set(['Other.md']) })
  });
  const before = new ViewElement();
  renderTaskCards(asElement(before), t, tasks, [card]);
  await next();
  assert.ok(button(before, 'Undo'));
  assert.doesNotMatch(before.text, /Other\.md|Task unreadable/);
  const root = new ViewElement();
  renderTaskCards(asElement(root), t, tasks, [{ ...card, state, undoable: state === 'undoing' }]);
  await next();
  assert.match(root.text, /Task written/);
  assert.match(root.text, /Other changes not applied due to conflicts at approval: 1\./);
  assert.doesNotMatch(root.text, /skipped/i);
  assert.doesNotMatch(root.text, /Other\.md|Task unreadable|Review current version/);
  assert.equal(!!button(root, 'Undo'), state === 'undoing');
});

test('a task whose line, before or after the change, appears elsewhere in the note is named and never submitted', async () => {
  const original = '- [ ] Water plants';
  const rows = [0, 1].map(line => ({ path: 'Work/Tasks.md', line, label: ['Water plants', 'Call Ann'][line]!, status: ' ',
    original: [original, '- [ ] Call Ann'][line]! }));
  const reason = /The same line appears elsewhere in this note/;
  const show = (extra: Array<{ path: string; line: number; original: string }>) => {
    const root = new ViewElement();
    const batches: Array<readonly TaskEditRequest[]> = [];
    taskActions(asElement(root), t, taskHost({ manualRows: () => rows, taskLines: () => [...rows, ...extra],
      manualBatch: async requests => { batches.push(requests); } }), rows[0]!, 'later');
    open(root.children[0]!);
    const select = root.all().find(el => el.tag === 'select')!;
    select.value = 'done';
    select.dispatchEvent(new Event('change'));
    return { root, batches, submit: button(root, 'Review task changes · 1') };
  };
  for (const copy of [original, '- [x] Water plants']) {
    const { root, submit, batches } = show([{ path: 'Work/Tasks.md', line: 9, original: copy }]);
    assert.match(root.text, reason);
    assert.equal(submit.disabled, true);
    submit.click();
    await next();
    assert.deepEqual(batches, []);
  }
  const { root, submit, batches } = show([{ path: 'Work/Other.md', line: 0, original }]);
  assert.doesNotMatch(root.text, reason);
  submit.click();
  await next();
  assert.equal(batches.length, 1);
});

test('changing a date or searching cannot reveal a revoked task in an open picker', () => {
  const { tasks, date, choose, root, filter } = picker(taskRows().slice(0, 2));
  tasks.manualRows = () => [];
  date.value = '2026-12-27';
  choose('due');
  assert.match(root.text, /Cannot preview/);
  assert.doesNotMatch(root.text, /Work\/Tasks|Task 0|Task 1/);
  assert.ok(button(root, 'Review task changes · 1').disabled);
  filter('Task');
  assert.equal(boxes(root).length, 0);
  assert.doesNotMatch(root.text, /Work\/Tasks|Task 0|Task 1/);
});

test('a memory draft that prevents navigation reports that task review did not open', async () => {
  const { BotPanel } = await import('../src/bot/view/panel');
  let guarded = 0;
  const panel: InstanceType<typeof BotPanel> = Object.assign(Object.create(BotPanel.prototype), {
    mounted: true, page: 'memory', bot: { established: true }, memoryEditing: () => { guarded++; return true; }
  });
  assert.equal(panel.showTasks(), false);
  assert.equal(guarded, 1);
});

test('search and paging do not re-enable a saved selection in the same picker', async () => {
  const { root, filter, choose, batches } = picker();
  const submit = button(root, 'Review task changes · 1');
  choose('done');
  submit.click();
  await next();
  assert.ok(submit.disabled);
  filter('Task');
  assert.ok(submit.disabled);
  button(root, 'Next page').click();
  submit.click();
  assert.equal(batches.length, 1);
  choose('clear-plan');
  assert.equal(submit.disabled, false);
});

test('the manual picker shows the selected line of an indexed duplicate and keeps its revision (#218)', async () => {
  const raw = '- [ ] 回邮件';
  const text = '# A\n' + raw + '\n# B\n' + raw;
  const { revisionOfParts } = await import('../src/engine/revision');
  const rowRevision = revisionOfParts(null, text, text);
  const rows = [1, 3].map(line => ({ path: 'Work/Tasks.md', line, label: '回邮件', status: ' ', original: raw, rowRevision }));
  const root = new ViewElement();
  const batches: Array<readonly TaskEditRequest[]> = [];
  taskActions(asElement(root), t, taskHost({ manualRows: () => rows, taskLines: () => rows,
    manualBatch: async requests => { batches.push(requests); } }), rows[1]!, 'later');
  open(root.children[0]!);
  assert.match(root.text, /Work\/Tasks.md · 4/);
  const submit = button(root, 'Review task changes · 1');
  assert.equal(submit.disabled, false);
  submit.click();
  await next();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0]!.map(({ line, original, rowRevision }) => ({ line, original, rowRevision })),
    [{ line: 3, original: raw, rowRevision }]);
});
