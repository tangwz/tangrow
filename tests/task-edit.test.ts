import assert from 'node:assert/strict';
import test from 'node:test';
import { editTaskLabel, editTaskLine, normalizeTag } from '../src/task-edit';
import { parseTaskDisplay } from '../src/task-display';

const at = (content: string, line: number) => {
  const text = content.split('\n')[line]!.replace(/\r$/, '');
  const match = /\[(.)\](?:[ \t]+(.*))?$/.exec(text)!;
  return { line, status: match[1]!, label: match[2] ?? '' };
};

test('completing and reopening only swap the checkbox character', () => {
  const content = '# Plan\r\n> 1. [ ] Call the printer ⏳ 2026-12-08 ^call\r\n';
  const done = editTaskLine(content, at(content, 1), { kind: 'status', done: true });
  assert.equal(done.content, '# Plan\r\n> 1. [x] Call the printer ⏳ 2026-12-08 ^call\r\n');
  assert.equal(done.status, 'x');
  const reopened = editTaskLine(done.content, at(done.content, 1), { kind: 'status', done: false });
  assert.equal(reopened.content, content);
  const progress = '- [/] Draft';
  assert.equal(editTaskLine(progress, at(progress, 0), { kind: 'status', done: true }).content, '- [x] Draft');
});

test('writes are refused when the line no longer matches what the user saw', () => {
  const content = '- [ ] Draft\n- [x] Old';
  assert.throws(() => editTaskLine(content, { line: 0, status: ' ', label: 'Draft chapter' }, { kind: 'status', done: true }), /changed in its note/);
  assert.throws(() => editTaskLine(content, { line: 1, status: ' ', label: 'Old' }, { kind: 'status', done: true }), /changed in its note/);
  assert.throws(() => editTaskLine(content, { line: 4, status: ' ', label: 'Draft' }, { kind: 'status', done: true }), /changed in its note/);
  assert.throws(() => editTaskLine('Plain text', { line: 0, status: ' ', label: 'Plain text' }, { kind: 'status', done: true }), /changed in its note/);
});

test('dates are replaced in place, inserted in field order, and removed without touching other text', () => {
  assert.equal(editTaskLabel('Draft 📅 2026-12-11', { kind: 'date', marker: '⏳', date: '2026-12-09' }), 'Draft ⏳ 2026-12-09 📅 2026-12-11');
  assert.equal(editTaskLabel('Draft #写作 [[雾港]] 🔁 every week ✅ 2026-12-01', { kind: 'date', marker: '⏳', date: '2026-12-09' }),
    'Draft #写作 [[雾港]] 🔁 every week ⏳ 2026-12-09 ✅ 2026-12-01');
  assert.equal(editTaskLabel('Draft ⏳ 2026-12-01 📅 2026-12-11', { kind: 'date', marker: '⏳', date: '2026-12-09' }), 'Draft ⏳ 2026-12-09 📅 2026-12-11');
  assert.equal(editTaskLabel('Draft ⏳ 2026-12-01 📅 2026-12-11', { kind: 'date', marker: '⏳', date: null }), 'Draft 📅 2026-12-11');
  assert.equal(editTaskLabel('Draft ^block', { kind: 'date', marker: '📅', date: '2026-12-11' }), 'Draft 📅 2026-12-11 ^block');
  assert.equal(editTaskLabel('Use `⏳ 2026-01-01` here', { kind: 'date', marker: '⏳', date: '2026-12-09' }), 'Use `⏳ 2026-01-01` here ⏳ 2026-12-09');
  assert.equal(editTaskLabel('Twice ⏳ 2026-12-01 ⏳ 2026-12-02', { kind: 'date', marker: '⏳', date: '2026-12-09' }), 'Twice ⏳ 2026-12-09');
  assert.throws(() => editTaskLabel('Draft', { kind: 'date', marker: '⏳', date: '2026-02-30' }), /ISO calendar date/);
  const rewritten = editTaskLabel('Draft 🔺 📅 2026-12-11', { kind: 'date', marker: '⏳', date: '2026-12-09' });
  assert.deepEqual(parseTaskDisplay(rewritten).scheduled, new Date('2026-12-09T00:00:00Z'));
  assert.equal(parseTaskDisplay(rewritten).priority, 'highest');
});

test('tags are added before fields, removed exactly, and never duplicated', () => {
  assert.equal(editTaskLabel('Draft 📅 2026-12-11', { kind: 'tag', tag: '#以后', present: true }), 'Draft #以后 📅 2026-12-11');
  assert.equal(editTaskLabel('Draft #以后 📅 2026-12-11', { kind: 'tag', tag: '以后', present: true }), 'Draft #以后 📅 2026-12-11');
  assert.equal(editTaskLabel('Draft #Later #later/soon', { kind: 'tag', tag: 'later', present: false }), 'Draft #later/soon');
  assert.equal(editTaskLabel('Read #写作 in [[A#写作]] `#写作`', { kind: 'tag', tag: '写作', present: false }), 'Read in [[A#写作]] `#写作`');
  assert.equal(editTaskLabel('', { kind: 'tag', tag: '写作/初稿', present: true }), '#写作/初稿');
  // A date inside a double-backtick code span with an embedded backtick is code, never a field.
  const code = 'Run ``a ` b 📅 2026-12-11`` now';
  assert.equal(editTaskLabel(code, { kind: 'date', marker: '📅', date: '2026-12-12' }), `${code} 📅 2026-12-12`);
  assert.equal(editTaskLabel(code, { kind: 'date', marker: '📅', date: null }), code);
  // A date in the title of a link whose destination has parentheses is part of the link.
  const link = 'Read [docs](https://example.com/(x) "📅 2026-12-11")';
  assert.equal(editTaskLabel(link, { kind: 'date', marker: '📅', date: '2026-12-12' }), `${link} 📅 2026-12-12`);
  assert.equal(editTaskLabel(link, { kind: 'date', marker: '📅', date: null }), link);
  // Canonically equal spellings are one tag: the note keeps its own spelling, and no duplicate is added.
  const decomposed = 'Visit #cafe\u0301 soon';
  assert.equal(editTaskLabel(decomposed, { kind: 'tag', tag: 'caf\u00e9', present: false }), 'Visit soon');
  assert.equal(editTaskLabel(decomposed, { kind: 'tag', tag: 'caf\u00e9', present: true }), decomposed);
  assert.equal(normalizeTag(' #写作/初稿 '), '写作/初稿');
  for (const bad of ['', '#', '123', 'a b', '写作/', '/写作', 'a//b']) assert.throws(() => normalizeTag(bad), /Use a tag/, bad);
});

test('label edits keep list markers, quotes, indentation, and line endings', () => {
  // A two-space hard break before a continuation line survives date and tag edits.
  const broken = '- [ ] Read the report 📅 2026-12-11  \n  continued';
  const task = { line: 0, status: ' ', label: 'Read the report 📅 2026-12-11  ' };
  assert.equal(editTaskLine(broken, task, { kind: 'date', marker: '📅', date: '2026-12-12' }).content, '- [ ] Read the report 📅 2026-12-12  \n  continued');
  assert.equal(editTaskLine(broken, task, { kind: 'date', marker: '📅', date: null }).content, '- [ ] Read the report  \n  continued');
  assert.equal(editTaskLine(broken, task, { kind: 'tag', tag: '写作', present: true }).content, '- [ ] Read the report #写作 📅 2026-12-11  \n  continued');
  assert.equal(editTaskLine('- [ ] Plan  ', { line: 0, status: ' ', label: 'Plan  ' }, { kind: 'date', marker: '⏳', date: '2026-12-12' }).content, '- [ ] Plan ⏳ 2026-12-12  ');
  const content = 'a\r\n\t  * [ ]  Draft ^id\r\nb';
  const result = editTaskLine(content, at(content, 1), { kind: 'tag', tag: '写作', present: true });
  assert.equal(result.content, 'a\r\n\t  * [ ]  Draft #写作 ^id\r\nb');
  assert.equal(result.label, 'Draft #写作 ^id');
  const empty = '- [ ]';
  assert.equal(editTaskLine(empty, { line: 0, status: ' ', label: '' }, { kind: 'date', marker: '📅', date: '2026-12-11' }).content, '- [ ] 📅 2026-12-11');
  const unchanged = editTaskLine('- [ ] Draft', at('- [ ] Draft', 0), { kind: 'date', marker: '⏳', date: null });
  assert.equal(unchanged.content, '- [ ] Draft');
});
