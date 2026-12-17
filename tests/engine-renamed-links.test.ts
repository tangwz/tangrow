import assert from 'node:assert/strict';
import test from 'node:test';
import { readChangeSetRecord } from '../src/engine/record';
import { onlyRenamedLinksDiffer } from '../src/engine/renamed-links';
import { revisionOf } from '../src/engine/revision';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

const host = {
  split(content: string) {
    const info = getFrontMatterInfo(content);
    return info.exists ? { fields: parseYaml(info.frontmatter), body: content.slice(info.contentStart) } : { fields: null, body: content };
  }
};

/** Whether undo would take `current` for the untouched `written` text of the note now at `notePath`. */
function untouched(written: string, current: string, notePath: string, renamedFrom: Record<string, string>): boolean {
  const want = revisionOf(host, written);
  return onlyRenamedLinksDiffer(current, notePath, renamedFrom, (text) => revisionOf(host, text) === want);
}

const PLAN = 'Cards/Backoff plan.md';
const RULES = 'Cards/Backoff rules.md';

test('links Obsidian rewrites after a rename are read back in every link shape it writes', () => {
  const renamed = { [RULES]: PLAN };
  // Shortest path: Markdown link text and destination (with an encoded space and a heading), an embed, a table cell.
  const written = [
    'See [Backoff plan](Cards/Backoff%20plan.md#Why) and ![[Cards/Backoff plan#Why]].',
    '| Topic | Link |', '| --- | --- |', '| x | [[Cards/Backoff plan\\|Backoff plan]] |',
    'Again [[Backoff plan]] and [[Backoff plan]].', ''
  ].join('\n');
  const shortest = [
    'See [Backoff rules](Backoff%20rules.md#Why) and ![[Backoff rules#Why]].',
    '| Topic | Link |', '| --- | --- |', '| x | [[Backoff rules\\|Backoff plan]] |',
    'Again [[Backoff rules]] and [[Backoff rules]].', ''
  ].join('\n');
  assert.ok(untouched(written, shortest, 'Cards/Retry.md', renamed));
  // Absolute paths, and a link in angle brackets.
  assert.ok(untouched('[[Backoff plan|plan]] [x](<Cards/Backoff plan.md>)\n', '[[Cards/Backoff rules|plan]] [x](<Cards/Backoff rules.md>)\n', 'Cards/Retry.md', renamed));
  // Relative paths, from a note that was itself renamed since.
  assert.ok(untouched('[B](../B.md) and [[../B]]\n', '[B2](../B2.md) and [[../B2]]\n', 'Cards/Deep/A2.md', { 'Cards/B2.md': 'Cards/B.md', 'Cards/Deep/A2.md': 'Cards/Deep/A.md' }));
  // A renamed folder: the full-path link loses its folder, and the alias that repeated the name stays the name.
  assert.ok(untouched('[[Resources/Topics/退避|退避]] [[重试策略]]\n', '[[退避|退避]] [[重试策略]]\n', 'Archive/Topics/重试策略.md', {
    'Archive/Topics/退避.md': 'Resources/Topics/退避.md', 'Archive/Topics/重试策略.md': 'Resources/Topics/重试策略.md'
  }));
});

test('a link in a property rewritten by a rename, with the properties written out again, is not an edit', () => {
  const fields = { tangrow_kind: 'wiki', tangrow_sources: ['[[Resources/固定间隔压测|固定间隔压测]]'], created: '2026-12-09' };
  const written = `---\n${stringifyYaml(fields)}---\n# 重试策略\n\n- 结论 — [[Resources/固定间隔压测|固定间隔压测]]\n`;
  const rewritten = { created: '2026-12-09', tangrow_kind: 'wiki', tangrow_sources: ['[[固定间隔|固定间隔]]'] };
  const current = `---\n${stringifyYaml(rewritten)}---\n# 重试策略\n\n- 结论 — [[固定间隔|固定间隔]]\n`;
  assert.ok(untouched(written, current, 'Resources/Topics/重试策略.md', { 'Resources/固定间隔.md': 'Resources/固定间隔压测.md' }));
});

test('anything besides links rewritten by a rename is still an edit', () => {
  const renamed = { [RULES]: PLAN };
  const written = 'See [[Cards/Backoff plan|Backoff plan]].\n';
  assert.ok(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', renamed));
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]]. Mine.\n', 'Cards/Retry.md', renamed), false, 'added text');
  assert.equal(untouched(written, 'See [[Backoff rules|my name]].\n', 'Cards/Retry.md', renamed), false, 'a changed alias');
  assert.equal(untouched(written, 'See [[Backoff rules#Why|Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a heading added');
  assert.equal(untouched(written, 'See [[Other|Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a link to another note');
  assert.equal(untouched('See [[Other]].\n', 'See [[Backoff rules]].\n', 'Cards/Retry.md', renamed), false, 'a link the user pointed at the renamed note');
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', {}), false, 'no rename was recorded');
  assert.equal(untouched(written, 'See [[Backoff rules|Backoff rules]].\n', 'Cards/Retry.md', { 'Cards/Other.md': 'Cards/Older.md' }), false, 'a different note was renamed');
});

test('where renamed notes were is kept with the change set record and read back strictly', () => {
  const record = {
    version: 1, id: 'set-1', taskId: 'distill-cards', taskVersion: 1, appliedAt: '2026-12-09T10:00:00.000Z', state: 'applied',
    changes: [{ id: 'c1', kind: 'create-note', target: RULES, reason: 'r', sources: [], confidence: 'high', objectId: 'card', fields: {}, body: '' }],
    items: { c1: { status: 'done', after: 'p:0' } }, chain: { [RULES]: 'p:0' }, broken: [], sources: {}
  };
  assert.deepEqual(readChangeSetRecord({ ...record, renamedFrom: { [RULES]: PLAN } })?.renamedFrom, { [RULES]: PLAN });
  assert.equal(readChangeSetRecord(record)?.renamedFrom, undefined);
  assert.equal(readChangeSetRecord({ ...record, renamedFrom: { [RULES]: 1 } }), null);
  assert.equal(readChangeSetRecord({ ...record, renamedFrom: [PLAN] }), null);
});
