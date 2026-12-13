import assert from 'node:assert/strict';
import test from 'node:test';
import { remainingProposal, settleProposal, type StoredProposal } from '../src/engine/runs';
import { externalSubmissionId, EXTERNAL_PROPOSAL_VERSION, prepareExternalProposal, type ExternalProposalScope } from '../src/engine/external-proposal';
import { revisionOf } from '../src/engine/revision';

const CAPTURE = 'Inbox/Raw idea.md';
const CARD = 'Cards/An idea.md';
const OTHER_CARD = 'Cards/Another idea.md';
const HUB = 'Cards/Topic.md';
const PROJECT = 'Projects/Launch/Launch.md';
const TASKS = 'Tasks.md';
const OUTSIDE = 'Other/Notes.md';
const NOW = '2026-12-10T10:00:00.000Z';

const scope: ExternalProposalScope = {
  inboxFolder: 'Inbox', projectFolder: 'Projects', areaFolder: 'Areas', resourcesFolder: 'Resources', cardFolder: 'Cards',
  journalFolder: 'Journal', supportFolder: 'Companion', archiveFolder: 'Archive', taskOverviewPath: TASKS,
  aiExcludedFolders: ['Private'], reportExcludedFolders: ['Logs']
};

function file(fields: Record<string, unknown>, body = 'Body.'): string { return `---\n${JSON.stringify(fields)}\n---\n${body}`; }

function vault() {
  const contents = new Map([
    [CAPTURE, file({ tangrow_kind: 'capture' })], [CARD, file({ tangrow_kind: 'card' })], [OTHER_CARD, file({ tangrow_kind: 'card' })],
    [HUB, file({ tangrow_kind: 'hub' }, '## Cards\n')], [PROJECT, file({ tangrow_kind: 'project' })], [TASKS, '# Tasks'], [OUTSIDE, '# Outline'],
    ['Other/Opted out.md', file({ tangrow_ai: false })], ['Other/Unfinished.md', file({ tangrow_kind: 'note', tangrow_derivation: { version: 1 } })],
    ['Companion/Records/Hidden.md', 'A managed record'], ['Archive/Past.md', 'An archived note'], ['Private/Quiet.md', 'Excluded'],
    ['Logs/Activity.md', 'Excluded'], ['Records/Old.md', 'A stored record'], ['.obsidian/Not a note.md', 'Hidden']
  ]);
  const reads: string[] = [];
  return {
    contents, reads,
    async read(path: string) { reads.push(path); return contents.get(path) ?? null; },
    split(content: string): { fields: Record<string, unknown> | null; body: string } {
      const parts = /^---\n(.*?)\n---\n(.*)$/su.exec(content);
      return parts ? { fields: JSON.parse(parts[1]!), body: parts[2]! } : { fields: null, body: content };
    },
    // Like the vault: a folder exists while it holds a note.
    exists: (path: string) => contents.has(path) || [...contents.keys()].some((key) => key.startsWith(`${path}/`)),
    resolveLink: (path: string) => [...contents.keys()].find((candidate) => candidate === path || candidate.slice(0, -3) === path) ?? null
  };
}

function change(id: string, target: string, spec: Record<string, unknown>, sources: readonly string[] = []) {
  return { id, target, reason: 'Organize the source.', confidence: 'high', sources, ...spec };
}

function submission(changes: unknown[], linkNotes: string[] = []) {
  return { id: 'submitted', source: 'external', taskVersion: EXTERNAL_PROPOSAL_VERSION, changes, linkNotes };
}

function intake(host: ReturnType<typeof vault>, raw: unknown) {
  return prepareExternalProposal(raw, host, scope, { id: 'local-proposal', now: NOW, newObjectId: () => 'local-object' });
}

test('external intake uses local identity, revisions and timestamps and does not write', async () => {
  const host = vault();
  const before = new Map(host.contents);
  const target = 'Projects/Launch/Related note.md';
  const raw = { ...submission([
    change('make', target, { kind: 'create-note', objectId: 'spoofed', fields: { tangrow_project: `[[${PROJECT.slice(0, -3)}]]` }, body: 'A new note.' }, [CAPTURE]),
    change('processed', CAPTURE, { kind: 'mark-processed', at: '1991-01-01', requires: ['make'] }, [CAPTURE])
  ], [PROJECT]), taskId: 'daily-review', createdAt: '1991-01-01', revisions: { [CAPTURE]: 'spoofed' }, dropped: [{ reason: 'anything' }] };
  const result = await intake(host, raw);
  assert.equal(result.submissionId, 'submitted');
  assert.equal(result.proposal.id, 'local-proposal');
  assert.equal(result.proposal.taskId, 'external');
  assert.equal(result.proposal.source, 'external');
  assert.equal(result.proposal.createdAt, NOW);
  assert.equal(result.proposal.revisions[CAPTURE], revisionOf(host, before.get(CAPTURE)!));
  assert.deepEqual(result.proposal.dropped, []);
  const [created, processed] = result.proposal.changes;
  assert.ok(created?.kind === 'create-note' && processed?.kind === 'mark-processed');
  assert.equal(created.objectId, 'local-object');
  assert.equal(created.fields.tangrow_kind, 'note');
  assert.equal(created.fields.created, NOW);
  assert.deepEqual(created.sources, [CAPTURE, PROJECT]);
  assert.deepEqual(processed.requires, ['make']);
  assert.equal(processed.at, NOW);
  assert.deepEqual(host.contents, before);
});

test('external intake blocks writes to protected paths and keeps unrelated allowed appends', async () => {
  const host = vault();
  const append = { kind: 'append-section', heading: 'Notes', text: 'An additive paragraph.' };
  const blocked = ['companion/Records/Hidden.md', 'Archive/Past.md', 'Private/Quiet.md', 'Logs/Activity.md', 'Records/Old.md',
    '.obsidian/Not a note.md', 'Other/../Outside.md', '/Other/Notes.md', 'Other\\Notes.md'];
  const result = await intake(host, submission([
    ...blocked.map((path, index) => change(`denied-${index}`, path, append)),
    change('opted-out', 'Other/Opted out.md', append), change('busy', 'Other/Unfinished.md', append), change('allowed', OUTSIDE, append)
  ]));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['allowed']);
  assert.equal(result.proposal.dropped.length, blocked.length + 2);
  assert.deepEqual(host.reads, ['Other/Opted out.md', 'Other/Unfinished.md', OUTSIDE]);
});

test('external changes use the current note roles and explicit link scope', async () => {
  const host = vault();
  const connection = { kind: 'add-connection', heading: 'Connections', relation: 'related', note: 'Same idea.', link: `[[${OTHER_CARD.slice(0, -3)}]]` };
  const result = await intake(host, submission([
    change('connect', CARD, connection), change('ordinary-connect', OUTSIDE, connection),
    change('self-connect', CARD, { ...connection, link: `[[${CARD.slice(0, -3)}]]` }),
    change('hub', HUB, { kind: 'append-section', heading: 'Cards', text: `- [[${CARD.slice(0, -3)}]]` }),
    change('hub-body', HUB, { kind: 'append-section', heading: 'Cards', text: 'Unrelated prose' }),
    change('task', TASKS, { kind: 'add-task', text: `Review [[${CAPTURE.slice(0, -3)}]]` }, [CAPTURE]),
    change('wrong-task', OUTSIDE, { kind: 'add-task', text: 'A checkbox.' }),
    change('wrong-capture', CARD, { kind: 'mark-processed' }),
    change('overwrite', CARD, { kind: 'update-managed-block', content: 'Arbitrary overwrite.' }),
    change('unknown-link', OUTSIDE, { kind: 'append-section', heading: 'Notes', text: `[[${PROJECT.slice(0, -3)}]]` })
  ], [OTHER_CARD]));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['connect', 'hub', 'task']);
  assert.deepEqual(result.proposal.changes.find(({ id }) => id === 'connect')?.sources, [OTHER_CARD]);
  assert.equal(result.proposal.dropped.length, 7);
});

test('external changes cannot supply protected fields or incomplete capture filing receipts', async () => {
  const host = vault();
  const result = await intake(host, submission([
    change('forged-field', CARD, { kind: 'set-property', key: 'tangrow_derivation', value: { version: 1 } }),
    change('forged-note', 'Inbox/Copy.md', { kind: 'create-note', fields: { tangrow_capture_action_id: 'old-action' }, body: '' }, [CAPTURE]),
    change('protected-marker', OUTSIDE, { kind: 'append-section', heading: 'Notes', text: '<!-- tangrow:change:reserved -->' }),
    change('loose', 'Other/New card.md', { kind: 'create-note', fields: { tangrow_kind: 'card' }, body: '' }),
    change('bad-stage', OUTSIDE, { kind: 'set-property', key: 'tangrow_stage', value: 'seed' }),
    change('stage', CARD, { kind: 'set-property', key: 'tangrow_stage', value: 'growing' }),
    change('processed', CAPTURE, { kind: 'mark-processed' })
  ]));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['stage']);
  assert.deepEqual(new Map(result.proposal.dropped.map(({ id, reason }) => [id, reason])), new Map([
    ['forged-field', 'property-not-allowed'], ['forged-note', 'property-not-allowed'], ['protected-marker', 'malformed'], ['loose', 'create-outside-folder'],
    ['bad-stage', 'property-not-allowed'], ['processed', 'target-outside-context']
  ]));
});

test('an external note under the project root goes into an existing project folder, never beside it', async () => {
  const note = { kind: 'create-note', fields: {}, body: 'Filed.' };
  const result = await intake(vault(), submission([
    change('root', 'Projects/Loose.md', note, [CAPTURE]), change('new-folder', 'Projects/Fresh/Start.md', note, [CAPTURE]),
    change('project', 'Projects/Launch/Filed.md', note, [CAPTURE]), change('deeper', 'Projects/Launch/Research/Filed.md', note, [CAPTURE]),
    change('inbox', 'Inbox/Filed.md', note, [CAPTURE])
  ]));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['project', 'deeper', 'inbox']);
  assert.deepEqual(new Map(result.proposal.dropped.map(({ id, reason }) => [id, reason])), new Map([
    ['root', 'create-outside-folder'], ['new-folder', 'create-outside-folder']
  ]));
});

test('an external note under the area root goes into an existing area folder, and cannot join a standalone area', async () => {
  const host = vault();
  host.contents.set('Areas/Health/Health.md', file({ tangrow_kind: 'area' }));
  host.contents.set('Areas/Money.md', file({ tangrow_kind: 'area' }));
  host.contents.set('Resources/Topic.md', file({ tangrow_kind: 'note' }));
  const note = { kind: 'create-note', fields: {}, body: 'Filed.' };
  // Only the built-in filing writes `tangrow_area_member`; external proposals cannot set it anywhere.
  const member = { ...note, fields: { tangrow_area_member: '[[Areas/Money]]' } };
  const result = await intake(host, submission([
    change('area-root', 'Areas/Loose.md', note, [CAPTURE]), change('area-member', 'Areas/Budget.md', member, [CAPTURE]),
    change('new-area', 'Areas/Fresh/Start.md', note, [CAPTURE]), change('area', 'Areas/Health/Filed.md', note, [CAPTURE]),
    change('deeper', 'Areas/Health/Runs/Filed.md', note, [CAPTURE]), change('member-inside', 'Areas/Health/Member.md', member, [CAPTURE]),
    // A new resource entry is intended: resources have no status or completion rate.
    change('resource-root', 'Resources/New topic.md', note, [CAPTURE]), change('new-resource', 'Resources/Fresh/Start.md', note, [CAPTURE])
  ], ['Areas/Money.md']));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['area', 'deeper', 'resource-root', 'new-resource']);
  assert.deepEqual(new Map(result.proposal.dropped.map(({ id, reason }) => [id, reason])), new Map([
    ['area-root', 'create-outside-folder'], ['area-member', 'create-outside-folder'], ['new-area', 'create-outside-folder'],
    ['member-inside', 'property-not-allowed']
  ]));
});

test('an external note cannot take a project or area folder\'s canonical note name', async () => {
  const host = vault();
  host.contents.set('Areas/Health/Plan.md', file({ tangrow_kind: 'note' }));
  host.contents.set('Resources/Topic/Source.md', file({ tangrow_kind: 'note' }));
  const note = { kind: 'create-note', fields: {}, body: 'Filed.' };
  const result = await intake(host, submission([
    // Rejected even though none of these files exists yet: the name alone makes a note the entity's canonical note.
    change('readme', 'Projects/Launch/README.md', note, [CAPTURE]), change('folder-name', 'Projects/Launch/launch.md', note, [CAPTURE]),
    change('index', 'Projects/Launch/Index.md', note, [CAPTURE]), change('overview', 'Areas/Health/OVERVIEW.md', note, [CAPTURE]),
    change('area-name', 'Areas/Health/health.md', note, [CAPTURE]),
    change('numbered', 'Projects/Launch/README (2).md', note, [CAPTURE]), change('longer', 'Areas/Health/Readme notes.md', note, [CAPTURE]),
    // Deeper folders have no canonical note, and a resource's canonical note carries no status.
    change('deeper', 'Projects/Launch/Research/README.md', note, [CAPTURE]), change('resource', 'Resources/Topic/README.md', note, [CAPTURE]),
    change('inbox', 'Inbox/README.md', note, [CAPTURE])
  ]));
  assert.deepEqual(result.proposal.changes.map(({ id }) => id), ['numbered', 'longer', 'deeper', 'resource', 'inbox']);
  assert.deepEqual(new Map(result.proposal.dropped.map(({ id, reason }) => [id, reason])), new Map([
    ['readme', 'create-outside-folder'], ['folder-name', 'create-outside-folder'], ['index', 'create-outside-folder'],
    ['overview', 'create-outside-folder'], ['area-name', 'create-outside-folder']
  ]));
});

test('a capture is not marked processed when its write was rejected before validation', async () => {
  for (const rejected of [
    change('filed', 'Projects/Launch/Filed.md', { kind: 'create-note', fields: {}, body: 'Kept <!-- tangrow:change:reserved -->' }, [CAPTURE]),
    change('filed', 'Projects/Launch/Filed.md', { kind: 'update-managed-block', content: 'Wiki' }, [CAPTURE]),
    change('filed', 'Projects/Launch/Filed.md', { kind: 'create-note', fields: {} }, [CAPTURE])
  ]) {
    const result = await intake(vault(), submission([rejected, change('processed', CAPTURE, { kind: 'mark-processed' })]));
    assert.deepEqual(result.proposal.changes, []);
    assert.deepEqual(result.proposal.dropped.map(({ id }) => id).sort(), ['filed', 'processed']);
  }
});

test('marking a capture processed depends on every result proposed from it', async () => {
  const result = await intake(vault(), submission([
    change('filed', 'Projects/Launch/Filed.md', { kind: 'create-note', fields: {}, body: 'Filed.' }, [CAPTURE]),
    change('task', TASKS, { kind: 'add-task', text: 'Call the venue' }, [CAPTURE]),
    change('other', TASKS, { kind: 'add-task', text: 'Unrelated' }, [CARD]),
    change('processed', CAPTURE, { kind: 'mark-processed' })
  ], [TASKS]));
  const processed = result.proposal.changes.find((item) => item.id === 'processed');
  assert.equal(processed?.requires, undefined);
  assert.deepEqual(result.hints?.processed?.needs?.slice().sort(), ['filed', 'task']);
  // The task applied in an earlier batch still counts when the marker is applied later: settling keeps the marker.
  const stored: StoredProposal = { proposal: result.proposal, sources: result.sources, usage: null, ...(result.hints ? { hints: result.hints } : {}) };
  const rest = remainingProposal(stored, new Set(['task']))!;
  const task = result.proposal.changes.find((item) => item.id === 'task')!;
  const settled = settleProposal(rest, { version: 1, id: 'cs', taskId: 'external', taskVersion: 1, appliedAt: NOW, state: 'applied', broken: [],
    sources: {}, changes: [task], items: { task: { status: 'done' } }, chain: {} })!;
  assert.ok(settled.proposal.changes.some((item) => item.id === 'processed'));
  assert.deepEqual(settled.hints?.processed?.needs, ['filed']);
});

test('malformed submission envelope is reportable without reading a note', async () => {
  const host = vault();
  const raw = { ...submission([change('review', OUTSIDE, { kind: 'append-section', heading: 'Notes', text: 'draft' })]), taskVersion: 99 };
  const result = await intake(host, raw);
  assert.equal(externalSubmissionId(raw), result.submissionId);
  assert.equal(result.submissionId, 'submitted');
  assert.deepEqual(result.proposal.changes, []);
  assert.deepEqual(result.proposal.dropped, [{ id: '', kind: '', reason: 'malformed' }]);
  assert.deepEqual(host.reads, []);
});

test('a filed capture gets Tangrow\'s own result receipts, each tied to the write it records', async () => {
  const result = await intake(vault(), submission([
    change('filed', 'Projects/Launch/Filed.md', { kind: 'create-note', fields: {}, body: 'Filed.' }, [CAPTURE]),
    change('task', TASKS, { kind: 'add-task', text: 'Call the venue' }, [CAPTURE]),
    change('other', TASKS, { kind: 'add-task', text: 'Unrelated' }, [CARD]),
    change('processed', CAPTURE, { kind: 'mark-processed' })
  ], [TASKS]));
  const receipts = result.proposal.changes.filter((item) => item.kind === 'set-property')
    .map((item) => item.kind === 'set-property' ? [item.target, item.key, item.value, item.merge, item.requires] : []);
  assert.deepEqual(receipts, [
    [CAPTURE, 'tangrow_capture_results', ['[[Projects/Launch/Filed]]'], true, ['filed']],
    [CAPTURE, 'tangrow_capture_results', ['[[Tasks]]'], true, undefined],
    [CAPTURE, 'tangrow_capture_task_results', ['[[Tasks]]'], true, undefined]
  ]);
  // A task's receipts wait on the task through hints, so a task applied in an earlier batch still satisfies them.
  const taskReceipts = result.proposal.changes.filter((item) => item.kind === 'set-property' && !item.requires).map(({ id }) => id);
  for (const id of taskReceipts) assert.deepEqual(result.hints?.[id]?.needs, ['task']);
  const stored: StoredProposal = { proposal: result.proposal, sources: result.sources, usage: null, ...(result.hints ? { hints: result.hints } : {}) };
  const rest = remainingProposal(stored, new Set(['task']))!;
  const task = result.proposal.changes.find((item) => item.id === 'task')!;
  const settled = settleProposal(rest, { version: 1, id: 'cs', taskId: 'external', taskVersion: 1, appliedAt: NOW, state: 'applied', broken: [],
    sources: {}, changes: [task], items: { task: { status: 'done' } }, chain: {} });
  assert.ok(settled && taskReceipts.every((id) => settled.proposal.changes.some((item) => item.id === id)), 'the receipts outlive the task\'s batch');
  // Without a processed marker nothing is filed, so no receipt is added.
  const unfiled = await intake(vault(), submission([change('filed', 'Projects/Launch/Filed.md', { kind: 'create-note', fields: {}, body: 'Filed.' }, [CAPTURE])]));
  assert.ok(!unfiled.proposal.changes.some((item) => item.kind === 'set-property'));
});

test('generated receipt IDs stay valid when long result IDs collide after shortening', async () => {
  const long = (digit: number) => `task-${'a'.repeat(55)}${digit}`;
  const result = await intake(vault(), submission([
    change(long(1), TASKS, { kind: 'add-task', text: 'One' }, [CAPTURE]),
    change(long(2), TASKS, { kind: 'add-task', text: 'Two' }, [CAPTURE]),
    change('processed', CAPTURE, { kind: 'mark-processed' })
  ], [TASKS]));
  const ids = result.proposal.changes.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{1,64}$/u, id);
  assert.equal(result.proposal.changes.filter((item) => item.kind === 'set-property').length, 4);
});

test('a task filed from a capture ends with a link back to it, as reports read the task\'s capture', async () => {
  const result = await intake(vault(), submission([
    change('task', TASKS, { kind: 'add-task', text: 'Call the venue' }, [CAPTURE]),
    change('linked', TASKS, { kind: 'add-task', text: 'Book it [[Inbox/Raw idea]]' }, [CAPTURE]),
    change('loose', TASKS, { kind: 'add-task', text: 'Unrelated' }, [CARD]),
    change('processed', CAPTURE, { kind: 'mark-processed' })
  ], [TASKS]));
  const text = (id: string) => { const item = result.proposal.changes.find((entry) => entry.id === id); return item?.kind === 'add-task' ? item.text : null; };
  assert.equal(text('task'), 'Call the venue [[Inbox/Raw idea|Raw idea]]');
  assert.equal(text('linked'), 'Book it [[Inbox/Raw idea]]', 'an existing final link to the capture is kept as is');
  assert.equal(text('loose'), 'Unrelated', 'a task not filed from a capture is unchanged');
});

test('a task filed from several captures is rejected, and those captures are not marked processed', async () => {
  const host = vault();
  host.contents.set('Inbox/Second idea.md', file({ tangrow_kind: 'capture' }));
  const result = await intake(host, submission([
    change('both', TASKS, { kind: 'add-task', text: 'Call the venue' }, [CAPTURE, 'Inbox/Second idea.md']),
    change('done-1', CAPTURE, { kind: 'mark-processed' }),
    change('done-2', 'Inbox/Second idea.md', { kind: 'mark-processed' })
  ], [TASKS]));
  assert.deepEqual(result.proposal.changes, []);
  assert.deepEqual(result.proposal.dropped.map(({ id, reason }) => [id, reason]).sort(),
    [['both', 'multiple-captures'], ['done-1', 'target-outside-context'], ['done-2', 'target-outside-context']]);
});
