import assert from 'node:assert/strict';
import test from 'node:test';
import { ExternalInbox, externalDigest, type ExternalOutcome } from '../src/engine/external-inbox';
import { prepareExternalProposal } from '../src/engine/external-proposal';
import { PROPOSAL_TTL_MS, type EngineRuns } from '../src/engine/runs';
import { EngineRuntime } from '../src/engine/runtime';
import type { EngineHost } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { DEFAULT_SETTINGS } from '../src/types';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

const FOLDER = `${DEFAULT_SETTINGS.supportFolder}/proposals`;
const FILE = `${FOLDER}/file-three.json`;
const CAPTURES = ['Alpha', 'Bravo', 'Charlie'].map((name) => `${DEFAULT_SETTINGS.inboxFolder}/${name}.md`);
const DESTINATIONS = ['Alpha', 'Bravo', 'Charlie'].map((name) => `${DEFAULT_SETTINGS.projectFolder}/Launch/${name}.md`);

function submission(id = 'file-three') {
  const changes = CAPTURES.flatMap((source, index) => [
    { id: `file-${index}`, kind: 'create-note', target: DESTINATIONS[index], reason: 'File under Launch', sources: [source],
      fields: { tangrow_kind: 'note', tangrow_sources: [`[[${source.slice(0, -3)}]]`] }, body: `Filed capture ${index + 1}.\n` },
    { id: `done-${index}`, kind: 'mark-processed', target: source, reason: 'Filed the capture', sources: [source] }
  ]);
  return { id, source: 'external', taskVersion: 1, changes: [...changes,
    { id: 'outside', kind: 'create-note', target: '../Outside.md', reason: 'Out of range', sources: [], fields: {}, body: 'Forbidden.' }] };
}

function fixture() {
  const notes = new Map(CAPTURES.map((path, index) => [path, `---\ntangrow_kind: "capture"\n---\nCapture ${index + 1}.\n`]));
  const inbox = new Map<string, string>();
  const done = new Map<string, string>();
  const receipts = new Map<string, ExternalOutcome>();
  const events: unknown[] = [];
  let runtime: EngineRuntime;
  let watcher: ExternalInbox;
  let count = 0;
  let saved: EngineRuns | undefined;
  let failPersist = false;
  let failOutcome = false;
  let failArchiveAfterMove = false;
  let canUse = true;
  let folder: string | null = FOLDER;
  let scope = 'default-settings';
  let now = Date.parse('2026-12-10T11:00:00Z');
  let validations = 0;
  const id = () => `local-${++count}`;
  const split = (content: string) => {
    const info = getFrontMatterInfo(content);
    return info.exists ? { fields: parseYaml(info.frontmatter), body: content.slice(info.contentStart) } : { fields: null, body: content };
  };
  const host: EngineHost & ValidationHost = {
    read: async (path) => notes.get(path) ?? null,
    split,
    // The submission files into an existing project folder.
    exists: (path) => notes.has(path) || path === `${DEFAULT_SETTINGS.projectFolder}/Launch`,
    resolveLink: (link) => [...notes.keys()].find((path) => path === `${link.replace(/\.md$/iu, '')}.md`) ?? null,
    create: async (path, content) => { assert.ok(!notes.has(path)); notes.set(path, content); },
    processFrontMatter: async (path, update, unchanged) => {
      const content = notes.get(path);
      if (content === undefined || unchanged && !unchanged(content)) return false;
      const { fields, body } = split(content);
      const next = { ...fields };
      update(next);
      notes.set(path, host.serialize(next, body));
      return true;
    },
    serialize: (fields, body) => `---\n${stringifyYaml(fields)}---\n${body}`,
    replace: async (path, expected, next) => {
      if (notes.get(path) !== expected) return false;
      notes.set(path, next);
      return true;
    },
    trash: async (path, expected) => notes.get(path) === expected && notes.delete(path),
    saveRecord: (record) => runtime.saveRecord(record)
  };
  const restart = () => {
    watcher?.dispose();
    runtime = new EngineRuntime({ host, persist: async () => {
      if (failPersist) { failPersist = false; throw new Error('simulated persistence failure'); }
      const snapshot = runtime.activeRuns();
      if (failOutcome && snapshot.external?.submissions.some(({ decision }) => decision === 'applied')) {
        failOutcome = false;
        throw new Error('simulated interruption before the outcome was saved');
      }
      saved = snapshot;
    }, notify: () => undefined, canUse: () => canUse, externalScope: () => scope, now: () => now,
    id, device: () => 'test-device', locale: () => 'en' });
    runtime.load(saved);
    watcher = new ExternalInbox({
      runtime, folder: () => folder, scope: () => scope, list: async () => [...inbox.keys()], read: async (path) => inbox.get(path) ?? null,
      validate: (raw) => {
        validations++;
        return prepareExternalProposal(raw, host, DEFAULT_SETTINGS, { id: id(), now: new Date(now).toISOString(), newObjectId: id });
      },
      archive: async (entry, outcome) => {
        const content = inbox.get(entry.path);
        assert.ok(!done.has(entry.proposalId) || externalDigest(done.get(entry.proposalId)!) === entry.digest);
        if (content !== undefined && externalDigest(content) === entry.digest) {
          done.set(entry.proposalId, content);
          inbox.delete(entry.path);
        }
        if (failArchiveAfterMove) { failArchiveAfterMove = false; throw new Error('simulated interruption after archival move'); }
        receipts.set(entry.proposalId, outcome);
        return true;
      },
      onError: (error) => events.push(error)
    });
  };
  restart();
  return {
    notes, inbox, done, receipts, events, restart,
    get runtime() { return runtime; }, get validations() { return validations; }, scan: () => watcher.scan(),
    setUsable: (on: boolean) => { canUse = on; }, setScope: (value: string) => { scope = value; },
    setFolder: (path: string | null) => { folder = path; }, advance: (ms: number) => { now += ms; },
    failNextPersist: () => { failPersist = true; }, failAfterArchiveMove: () => { failArchiveAfterMove = true; },
    failOutcomeSave: () => { failOutcome = true; }
  };
}

test('an external three-capture filing waits for gated confirmation, moves the submission with a receipt and can be undone', async () => {
  const state = fixture();
  const before = new Map(state.notes);
  const text = JSON.stringify(submission());
  state.inbox.set(FILE, text);
  state.setUsable(false);
  await Promise.all([state.scan(), state.scan()]);
  assert.equal(state.validations, 1);
  const [stored] = state.runtime.proposals();
  assert.ok(stored);
  assert.equal(stored.proposal.source, 'external');
  assert.equal(stored.usage, null);
  assert.deepEqual(stored.proposal.dropped.map(({ id }) => id), ['outside']);
  assert.deepEqual(state.notes, before);
  assert.equal(state.done.size, 0);
  const ids = new Set(stored.proposal.changes.map(({ id }) => id));
  // Three results, three processed markers, and Tangrow's own result receipt on each capture.
  assert.equal(ids.size, 9);
  assert.equal(stored.proposal.changes.filter((change) => change.kind === 'set-property' && change.key === 'tangrow_capture_results').length, 3);
  await assert.rejects(state.runtime.apply(stored.proposal.id, ids), /Activate Tangrow/u);
  assert.deepEqual(state.notes, before);

  state.restart();
  assert.equal(state.runtime.pendingCount(), 1);
  state.setUsable(true);
  const result = await state.runtime.apply(stored.proposal.id, ids);
  assert.equal(result.summary.done.length, 9);
  assert.deepEqual(result.summary.paused, []);
  for (const path of CAPTURES) assert.match(state.notes.get(path)!, /tangrow_processed_at:/u);
  // Reports count a filed capture by its result receipt, as for PARA filing.
  for (const path of CAPTURES) assert.match(state.notes.get(path)!, /tangrow_capture_results:/u);
  for (const path of DESTINATIONS) assert.ok(state.notes.has(path));
  await state.scan();
  assert.equal(state.inbox.has(FILE), false);
  assert.equal(state.done.get(stored.proposal.id), text);
  const receipt = state.receipts.get(stored.proposal.id);
  assert.equal(receipt?.status, 'applied');
  assert.deepEqual(receipt?.batches, [{ changeSetId: result.changeSetId, applied: result.summary.done, paused: [] }]);
  state.setUsable(false);
  assert.deepEqual((await state.runtime.undo(result.changeSetId)).skipped, []);
  assert.deepEqual(state.notes, before);
});

test('a failed intake save rolls back, and restarting after an interrupted move does not queue a replay', async () => {
  const state = fixture();
  const text = JSON.stringify(submission());
  state.inbox.set(FILE, text);
  state.failNextPersist();
  await state.scan();
  assert.equal(state.events.length, 1);
  assert.equal(state.inbox.get(FILE), text);
  assert.equal(state.runtime.pendingCount(), 0);
  await state.scan();
  const [stored] = state.runtime.proposals();
  assert.ok(stored);
  await state.runtime.dismiss(stored.proposal.id);
  state.failAfterArchiveMove();
  await state.scan();
  assert.equal(state.events.length, 2);
  assert.equal(state.inbox.has(FILE), false);
  assert.equal(state.receipts.size, 0);

  state.restart();
  state.inbox.set(`${FOLDER}/copied.json`, text);
  await state.scan();
  assert.equal(state.runtime.pendingCount(), 0);
  assert.equal(state.receipts.get(stored.proposal.id)?.status, 'dismissed');
  assert.equal(state.validations, 2, 'the reloaded intake checks its durable deduplication key');
  state.restart();
  await state.scan();
  assert.equal(state.runtime.pendingCount(), 0);
  assert.equal(state.validations, 2, 'completed submissions also stay deduplicated');
});

test('a partial batch remains pending and a later dismissal records the applied subset', async () => {
  const state = fixture();
  state.inbox.set(FILE, JSON.stringify(submission()));
  await state.scan();
  const [stored] = state.runtime.proposals();
  assert.ok(stored);
  const result = await state.runtime.apply(stored.proposal.id, new Set(['file-0', 'done-0']));
  await state.scan();
  assert.equal(state.runtime.pendingCount(), 1);
  assert.equal(state.receipts.size, 0);
  await state.runtime.dismiss(stored.proposal.id);
  await state.scan();
  const receipt = state.receipts.get(stored.proposal.id);
  assert.equal(receipt?.status, 'dismissed');
  assert.deepEqual(receipt?.batches, [{ changeSetId: result.changeSetId, applied: ['file-0', 'done-0'], paused: [] }]);
  assert.deepEqual(state.notes.has(DESTINATIONS[1]!), false);
});

test('recovery records an applied proposal after a failed outcome save even after its proposal lifetime', async () => {
  const state = fixture();
  state.inbox.set(FILE, JSON.stringify(submission()));
  await state.scan();
  const [stored] = state.runtime.proposals();
  assert.ok(stored);
  state.failOutcomeSave();
  await assert.rejects(state.runtime.apply(stored.proposal.id, new Set(stored.proposal.changes.map(({ id }) => id))), /outcome was saved/u);
  const applied = new Map(state.notes);
  assert.ok(applied.has(DESTINATIONS[0]!));
  state.advance(PROPOSAL_TTL_MS + 1);
  state.restart();
  await state.scan();
  assert.equal(state.receipts.size, 0, 'expiry cannot overtake an applied change set awaiting its summary');
  await state.runtime.recover();
  await state.scan();
  assert.equal(state.receipts.get(stored.proposal.id)?.status, 'applied');
  assert.equal(state.receipts.get(stored.proposal.id)?.batches[0]?.applied.length, 9);
  assert.deepEqual(state.notes, applied, 'recovery only records the outcome and does not repeat writes');
});

test('invalid submissions get a rejection receipt, partial JSON is kept and pending proposals expire', async () => {
  const state = fixture();
  state.inbox.set(FILE, '{"id":');
  state.inbox.set(`${FOLDER}/invalid.json`, JSON.stringify({ id: 'invalid', source: 'external', taskVersion: 1, changes: [] }));
  await state.scan();
  assert.deepEqual([...state.receipts.values()].map(({ status }) => status), ['rejected']);
  assert.equal(state.inbox.get(FILE), '{"id":');
  assert.equal(state.runtime.pendingCount(), 0);
  state.inbox.set(FILE, JSON.stringify(submission()));
  await state.scan();
  assert.equal(state.runtime.pendingCount(), 1);
  state.advance(PROPOSAL_TTL_MS + 1);
  await state.scan();
  assert.deepEqual([...state.receipts.values()].map(({ status }) => status), ['rejected', 'expired']);
  assert.equal(state.runtime.pendingCount(), 0);
});

test('settings drift blocks application and a changed inbox file survives archival of the previous decision', async () => {
  const state = fixture();
  state.inbox.set(FILE, JSON.stringify(submission()));
  await state.scan();
  const [stored] = state.runtime.proposals();
  assert.ok(stored);
  state.setScope('changed-folders');
  await assert.rejects(state.runtime.apply(stored.proposal.id, new Set(['file-0'])), /collaboration contract changed/u);
  await state.runtime.dismiss(stored.proposal.id);
  const replacement = JSON.stringify(submission('replacement'));
  state.inbox.set(FILE, replacement);
  state.setFolder(null);
  await state.scan();
  assert.equal(state.receipts.size, 0);
  state.setFolder(FOLDER);
  await state.scan();
  assert.equal(state.receipts.get(stored.proposal.id)?.status, 'dismissed');
  assert.equal(state.done.has(stored.proposal.id), false);
  assert.equal(state.inbox.get(FILE), replacement);
  assert.equal(state.runtime.pendingCount(), 1);
});
