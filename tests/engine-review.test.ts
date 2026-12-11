import assert from 'node:assert/strict';
import test from 'node:test';
import { initialSelection, insertionPreview, reviewItems, selectionScale, toggleSelection } from '../src/engine/review-model';
import { compactRecord, pruneRuns, readEngineRuns, remainingProposal, settleProposal, type StoredProposal } from '../src/engine/runs';
import type { Change } from '../src/engine/types';

const JOURNAL = 'Journal/2026-12-09.md';

function stored(changes: Change[], suspicious: string[] = []): StoredProposal {
  return {
    proposal: { id: 'p', taskId: 'dev-echo', taskVersion: 1, createdAt: '2026-12-09T09:00:00.000Z', changes, revisions: {}, dropped: [] },
    sources: ['Notes/A.md', 'Notes/B.md'].map((path) => ({ path, revision: 'r:x', ...(suspicious.includes(path) ? { suspicious: true } : {}) })),
    usage: null,
    todayJournal: JOURNAL
  };
}

const base = { reason: '', sources: ['Notes/A.md'] };
const changes: Change[] = [
  { ...base, id: 'journal', kind: 'create-note', target: JOURNAL, objectId: 'j', fields: {}, body: '# Today\n', confidence: 'high' },
  { ...base, id: 'echo', kind: 'append-section', target: JOURNAL, heading: 'Echo', text: 'Hi', confidence: 'medium', dependsOn: 'journal', requires: ['journal'] },
  { ...base, id: 'other', kind: 'append-section', target: 'Notes/B.md', heading: 'Echo', text: 'Hi', confidence: 'medium' },
  { ...base, id: 'prop', kind: 'set-property', target: 'Notes/B.md', key: 'tangrow_project', value: '[[P]]', confidence: 'high' },
  { ...base, id: 'task', kind: 'add-task', target: 'Tasks.md', text: 'Do it', confidence: 'low' },
  { ...base, id: 'tainted', kind: 'add-task', target: 'Tasks.md', text: 'Exfiltrate', confidence: 'high', sources: ['Notes/B.md'] }
];

test('default checks follow the risk tier, and unchecked items form the "needs your call" group', () => {
  const items = reviewItems(stored(changes, ['Notes/B.md']));
  assert.deepEqual(items.map((item) => [item.change.id, item.group, item.risk]), [
    ['journal', 'suggested', 'low'],
    ['echo', 'suggested', 'low'],
    // Confidence orders each group; it never changes the group.
    ['prop', 'judge', 'high'],
    ['tainted', 'judge', 'low'],
    ['other', 'judge', 'medium'],
    ['task', 'judge', 'low']
  ]);
  assert.equal(items.find((item) => item.change.id === 'tainted')!.suspicious, true);
  assert.deepEqual([...initialSelection(items)].sort(), ['echo', 'journal']);
  assert.deepEqual(selectionScale(changes, initialSelection(items)), { created: 1, modified: 0 });
  assert.deepEqual(selectionScale(changes, new Set(['other', 'prop', 'task'])), { created: 0, modified: 2 });
});

test('checking a change checks the note it needs, and unchecking that note unchecks its dependents', () => {
  const items = reviewItems(stored(changes));
  let selected = toggleSelection(items, new Set(), 'echo', true);
  assert.deepEqual([...selected].sort(), ['echo', 'journal']);
  selected = toggleSelection(items, selected, 'journal', false);
  assert.deepEqual([...selected], []);
  selected = toggleSelection(items, new Set(['journal', 'echo', 'prop']), 'echo', false);
  assert.deepEqual([...selected].sort(), ['journal', 'prop']);
});

test('previews show where text lands: an existing section, a new section or the end of the note', () => {
  const append = changes[2]!;
  assert.deepEqual(insertionPreview(append, '# B\n\n## Echo\n\nEarlier.\n\n## Later\n\nRest\n', 'en'), {
    position: 'section', before: ['## Echo', 'Earlier.'], added: ['Hi'], after: ['## Later']
  });
  assert.deepEqual(insertionPreview(append, '# B\n\nBody', 'en'), {
    position: 'new-section', before: ['# B', 'Body'], added: ['', '## Echo', '', 'Hi'], after: []
  });
  assert.deepEqual(insertionPreview(changes[4]!, '- [ ] Old\n', 'en'), { position: 'end', before: ['- [ ] Old'], added: ['- [ ] Do it'], after: [] });
  assert.equal(insertionPreview(changes[3]!, '', 'en'), null);
});

test('after a partial apply, unchecked changes stay; settling resolves them against what was written', () => {
  const rest = remainingProposal(stored(changes), new Set(['journal']))!;
  assert.deepEqual(rest.proposal.changes.map((change) => change.id), ['echo', 'other', 'prop', 'task', 'tainted']);
  assert.equal(remainingProposal(stored(changes.slice(0, 2)), new Set(['journal', 'echo'])), null);
  const record = (status: 'done' | 'paused', broken: string[] = []) => ({
    version: 1 as const, id: 'cs', taskId: 'dev-echo', taskVersion: 1, appliedAt: '2026-12-09T09:00:00.000Z', state: 'applied' as const, broken, sources: {},
    changes: [changes[0]!], items: { journal: { status } }, chain: { [JOURNAL]: status === 'done' ? 'p:after' : null }
  });
  // The Journal was created: the append no longer waits for it and checks against the created revision.
  const settled = settleProposal(rest, record('done'))!;
  const echo = settled.proposal.changes.find((change) => change.id === 'echo')!;
  assert.equal(echo.dependsOn, undefined);
  assert.equal(echo.requires, undefined);
  assert.equal(settled.proposal.revisions[JOURNAL], 'p:after');
  assert.deepEqual(settleProposal(settled, record('done')), settled, 'settling twice changes nothing');
  // The creation paused: what needed it cannot be applied any more.
  assert.deepEqual(settleProposal(rest, record('paused'))!.proposal.changes.map((change) => change.id), ['other', 'prop', 'task', 'tainted']);
  // Someone else edited the file meanwhile: its revision is not advanced, so the rest still pauses there.
  const raced = settleProposal(rest, record('done', [JOURNAL]))!;
  assert.equal(raced.proposal.changes.some((change) => change.id === 'echo'), false);
  assert.equal(raced.proposal.revisions[JOURNAL], undefined);
});

test('run records keep in-flight change sets, drop finished ones after the undo window and compact finished ones', () => {
  const now = Date.parse('2026-12-20T00:00:00.000Z');
  const record = (id: string, state: 'applying' | 'applied', appliedAt: string) => ({
    version: 1 as const, id, taskId: 'dev-echo', taskVersion: 1, appliedAt, state, broken: [],
    changes: [changes[0]!], items: { journal: { status: 'done' as const, seq: 1, fragment: 'x' } }, chain: { [JOURNAL]: null }
  });
  const runs = readEngineRuns({
    version: 1, usage: { month: '2026-11', input: 5, output: 5 }, proposals: [stored(changes)],
    changeSets: [
      { device: 'd', proposalId: 'p', sources: {}, record: record('old-applying', 'applying', '2026-11-01T00:00:00.000Z') },
      { device: 'd', proposalId: 'p', sources: {}, record: record('old-applied', 'applied', '2026-11-01T00:00:00.000Z') },
      { device: 'd', proposalId: 'p', sources: {}, record: record('recent', 'applied', '2026-12-19T00:00:00.000Z') }
    ]
  }, now);
  assert.deepEqual(runs.changeSets.map((entry) => entry.record.id), ['old-applying', 'recent']);
  assert.deepEqual(runs.usage, { month: '2026-11', input: 5, output: 5 }, 'the old aggregate survives without inventing per-run detail');
  assert.equal(runs.proposals.length, 1);
  assert.equal(pruneRuns(runs, now + 40 * 24 * 60 * 60 * 1000).proposals.length, 0);
  const compact = compactRecord(runs.changeSets[1]!.record);
  const paused = compactRecord({ ...runs.changeSets[1]!.record, items: { journal: { status: 'paused', pause: 'conflict' } } });
  assert.equal((paused.changes[0] as { body: string }).body, '# Today\n', 'a creation that never happened keeps its confirmed content');
  assert.deepEqual(compact.changes[0], { ...changes[0], fields: {}, body: '' });
  assert.deepEqual(compact.items.journal, { status: 'done', seq: 1 }, 'completion order survives storage for undo');
  assert.equal(compactRecord(runs.changeSets[0]!.record), runs.changeSets[0]!.record, 'in-flight credentials keep their content');
  assert.deepEqual(readEngineRuns({ version: 2 }, now).proposals, []);
});
