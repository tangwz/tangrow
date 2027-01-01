import assert from 'node:assert/strict';
import test from 'node:test';
import { editRecurringTaskLine, nextTaskLabel, parseRecurrence, recurrenceUnreadable, shiftedLine } from '../src/task-recurrence';

const TODAY = new Date(2026, 11, 10, 23, 30); // Thursday, late in the local day
const next = (label: string, today = TODAY) => nextTaskLabel(label, today);
const at = (content: string, line: number) => {
  const match = /\[(.)\](?:[ \t]+(.*))?$/.exec(content.split('\n')[line]!.replace(/\r$/, ''))!;
  return { line, status: match[1]!, label: match[2] ?? '' };
};
const complete = (content: string, line: number, today = TODAY) => editRecurringTaskLine(content, at(content, line), { kind: 'status', done: true }, today);

test('supported rules advance from the deadline, across month ends and leap years', () => {
  for (const [rule, from, to] of [
    ['every day', '2026-12-31', '2027-01-01'],
    ['every 3 days', '2028-02-27', '2028-03-01'],
    ['every 1 day', '2026-02-28', '2026-03-01'],
    ['every week', '2026-12-28', '2027-01-04'],
    ['every 2 weeks', '2026-12-07', '2026-12-21'],
    ['every month', '2026-01-31', '2026-02-28'],
    ['every month', '2028-01-31', '2028-02-29'],
    ['every 2 months', '2026-12-31', '2027-02-28'],
    ['every month', '2026-12-15', '2027-01-15'],
    ['every year', '2028-02-29', '2029-02-28'],
    ['every year', '2026-12-10', '2027-12-10'],
    ['every weekday', '2026-12-11', '2026-12-14'],
    ['every weekday', '2026-12-12', '2026-12-14'],
    ['every weekday', '2026-12-09', '2026-12-10'],
    ['every week on Monday', '2026-12-07', '2026-12-14'],
    ['every week on sunday', '2026-12-07', '2026-12-13'],
    ['EVERY  Month', '2026-03-31', '2026-04-30']
  ] as const) assert.equal(next(`Report 🔁 ${rule} 📅 ${from}`), `Report 🔁 ${rule} 📅 ${to}`, `${rule} from ${from}`);
});

test('every other date keeps its distance from the first of due, plan and start', () => {
  assert.equal(next('Report 🔁 every month 🛫 2026-01-25 ⏳ 2026-01-29 📅 2026-01-31'), 'Report 🔁 every month 🛫 2026-02-22 ⏳ 2026-02-26 📅 2026-02-28');
  assert.equal(next('Report 🔁 every week 🛫 2026-12-08 ⏳ 2026-12-09'), 'Report 🔁 every week 🛫 2026-12-15 ⏳ 2026-12-16');
  assert.equal(next('Report 🔁 every day ➕ 2026-01-01 🛫 2026-12-09'), 'Report 🔁 every day ➕ 2026-01-01 🛫 2026-12-10', 'the creation date stays');
});

test('"when done" counts from the day of completion, and an undated task gets a planned day', () => {
  assert.equal(next('Water 🔁 every 3 days when done ⏳ 2026-11-29 📅 2026-12-01'), 'Water 🔁 every 3 days when done ⏳ 2026-12-11 📅 2026-12-13');
  assert.equal(next('Water 🔁 every month when done 📅 2026-01-05', new Date(2027, 0, 31)), 'Water 🔁 every month when done 📅 2027-02-28');
  assert.equal(next('周报 🔁 every week'), '周报 🔁 every week ⏳ 2026-12-17');
  assert.equal(next('周报 🔁 every week when done'), '周报 🔁 every week when done ⏳ 2026-12-17');
});

test('the next occurrence keeps text, tags, links and priority but not the block ID, completion dates or Tangrow markers', () => {
  assert.equal(next('Write #写作/初稿 [[雾港]] 🔺 🔁 every week 📅 2026-12-10 ❌ 2026-12-01 ✅ 2026-12-10 ^weekly'),
    'Write #写作/初稿 [[雾港]] 🔺 🔁 every week 📅 2026-12-17');
  assert.equal(next('Write 🔁 every week ^weekly'), 'Write 🔁 every week ⏳ 2026-12-17');
  assert.equal(next('Call 🔁 every day 📅 2026-12-10 <!-- tangrow-capture:0d0c2b0e-0000-4000-8000-000000000000 -->'), 'Call 🔁 every day 📅 2026-12-11');
  assert.equal(next('Use `📅 2026-01-01` 🔁 every day 📅️ 2026-12-10'), 'Use `📅 2026-01-01` 🔁 every day 📅️ 2026-12-11', 'dates in code are text');
});

test('a task that does not repeat has no next occurrence; an unreadable rule or date is refused', () => {
  for (const label of ['Plain 📅 2026-12-10', 'Press 🔁 to resend', 'Use `🔁 every day`']) assert.equal(next(label), null, label);
  for (const label of ['A 🔁 every blue moon', 'A 🔁 every 0 days', 'A 🔁 every days', 'A 🔁 every week on Monday, Friday', 'A 🔁 every week call',
    'A 🔁 every day 🔁 every week', 'A 🔁 every day 📅 2026-02-30', 'A 🔁 every year 📅 9999-12-31']) {
    assert.throws(() => next(label), /cannot read this repeat rule/, label);
    assert.equal(recurrenceUnreadable(label), true);
  }
  assert.equal(recurrenceUnreadable('A 🔁 every day'), false);
  assert.equal(parseRecurrence('every fortnight'), null);
});

test('completing inserts the next occurrence above, and undoing restores the exact original', () => {
  for (const content of [
    '# Plan\n- [ ] Review 🔁 every week 📅 2026-12-10 ^r\n  - [ ] Step\n- [ ] Other\n',
    '# Plan\r\n> 1) [/]  Review 🔁 every week 📅 2026-12-10  \r\n> text\r\n',
    '# Plan\r\n- [ ] Review 🔁 every week 📅 2026-12-10',
    '# Plan\n\t* [ ] Review 🔁 every week 📅 2026-12-10'
  ]) {
    const done = complete(content, 1);
    const [before, after] = [content.split('\n'), done.content.split('\n')];
    assert.equal(after.length, before.length + 1);
    assert.match(after[1]!, /\[ \] +Review 🔁 every week 📅 2026-12-17\s*$/);
    assert.equal(after[1]!.endsWith('\r'), content.includes('\r'));
    assert.equal(after[2], before[1]!.replace(/\[[ /]\]/, '[x]'));
    assert.deepEqual(after.slice(3), before.slice(2));
    assert.deepEqual(done.shift, { from: 1, delta: 1 });
    const undone = editRecurringTaskLine(done.content, at(done.content, 2), { kind: 'status', done: false }, TODAY, [done.generated!]);
    assert.equal(undone.content, content.replace('[/]', '[ ]'));
    assert.deepEqual(undone.shift, { from: 2, delta: -1 });
  }
});

test('undoing is refused once the next occurrence was edited, moved or completed', () => {
  const done = complete('- [ ] Review 🔁 every week 📅 2026-12-10\n', 0);
  for (const changed of [done.content.replace('12-17', '12-18'), done.content.replace('- [ ]', '- [x]'), done.content.replace('\n', '\nNote\n')]) {
    const line = changed.split('\n').findIndex((text) => text.includes('2026-12-10'));
    assert.throws(() => editRecurringTaskLine(changed, at(changed, line), { kind: 'status', done: false }, TODAY, [done.generated!]), /next occurrence has changed/);
  }
  // Without a record of this session's write only the checkbox is restored.
  assert.equal(editRecurringTaskLine(done.content, at(done.content, 1), { kind: 'status', done: false }, TODAY).content, done.content.replace('[x]', '[ ]'));
});

test('a changed line, an unreadable rule and ordinary tasks never insert anything', () => {
  const content = '- [ ] A 🔁 every blue moon\n- [ ] B\n';
  assert.throws(() => complete(content, 0), /cannot read/);
  assert.equal(complete(content, 1).content, content.replace('[ ] B', '[x] B'));
  assert.throws(() => editRecurringTaskLine(content, { line: 0, status: ' ', label: 'Old' }, { kind: 'status', done: true }, TODAY), /changed in its note/);
});

test('line positions follow insertions and removals', () => {
  assert.deepEqual([0, 2, 5].map((line) => shiftedLine(line, [{ from: 2, delta: 1 }])), [0, 3, 6]);
  assert.equal(shiftedLine(2, [{ from: 2, delta: 1 }, { from: 3, delta: -1 }]), 2);
});
