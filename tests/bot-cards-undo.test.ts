// Checks an assumption of docs/PERSONAL-AGENT-BUILD.md (section 6) against the engine as it is: accepting the cards of
// one pile one at a time gives one change set per card, so each can be undone alone and the pile can be undone whole.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CREATED_PER_APPLY } from '../src/engine/apply';
import type { TaskSpec } from '../src/engine/registry';
import { revisionOf } from '../src/engine/revision';
import { MAX_CHANGE_SETS } from '../src/engine/runs';
import { EngineRuntime } from '../src/engine/runtime';
import type { ChangeKind, ChangeSetRecord, ContextPlan, EngineHost } from '../src/engine/types';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

const NOW = Date.parse('2026-12-24T00:30:00.000Z');
const CAPTURE = 'Inbox/idea.md';

class Vault implements EngineHost {
  readonly files = new Map<string, string>([[CAPTURE, '---\ntangrow_kind: "capture"\n---\nSpread retries and give them a budget.\n']]);
  runtime?: EngineRuntime;
  async read(path: string) { return this.files.get(path) ?? null; }
  async create(path: string, content: string) { if (this.files.has(path)) throw new Error('exists'); this.files.set(path, content); }
  async replace(path: string, expected: string, next: string) { if (this.files.get(path) !== expected) return false; this.files.set(path, next); return true; }
  async processFrontMatter(path: string, update: (fields: Record<string, unknown>) => void, unchanged?: (content: string) => boolean) {
    const content = this.files.get(path)!;
    if (unchanged && !unchanged(content)) return false;
    const { fields, body } = this.split(content);
    const next = { ...(fields ?? {}) };
    update(next);
    this.files.set(path, this.serialize(next, body));
    return true;
  }
  async trash(path: string, expected: string) { return this.files.get(path) === expected && this.files.delete(path); }
  split(content: string) {
    const info = getFrontMatterInfo(content);
    return info.exists ? { fields: parseYaml(info.frontmatter) as Record<string, unknown>, body: content.slice(info.contentStart) } : { fields: null, body: content };
  }
  serialize(fields: Record<string, unknown>, body: string) { return `---\n${stringifyYaml(fields)}---\n${body}`; }
  async saveRecord(record: ChangeSetRecord) { await this.runtime!.saveRecord(record); }
  exists(path: string) { return this.files.has(path); }
  resolveLink(link: string) { return [...this.files.keys()].find((path) => path === link || path === `${link}.md` || path.endsWith(`/${link}.md`)) ?? null; }
}

function setup() {
  const vault = new Vault();
  let ids = 0;
  const runtime = new EngineRuntime({
    host: vault, persist: async () => undefined, canUse: () => true, device: () => 'd', now: () => NOW, id: () => `id${++ids}`, locale: () => 'en', notify: () => undefined
  });
  vault.runtime = runtime;
  const propose = async (allowedChanges: ChangeKind[], changes: Array<Record<string, unknown>>) => {
    const plan: ContextPlan = {
      taskId: 'distill-cards', taskVersion: 1, sources: [{ path: CAPTURE, revision: revisionOf(vault, vault.files.get(CAPTURE)!) }], targets: [],
      createFolders: ['Cards', 'Notes'], allowedChanges
    };
    const task: TaskSpec = {
      id: 'distill-cards', version: 1, allowedChanges, buildPrompt: () => ({ system: '', messages: [], schema: {}, maxTokens: 1 }),
      toChanges: () => changes.map((change) => ({ reason: 'r', sources: [CAPTURE], confidence: 'high', ...change }))
    };
    const provider = { id: 'openai-compatible' as const, generate: async () => ({ json: {}, usage: { input: 1, output: 1 } }) };
    const stored = await runtime.run({ task, plan, provider });
    assert.deepEqual(stored!.proposal.dropped, []);
    return stored!.proposal.id;
  };
  return { vault, runtime, propose };
}
const card = (n: number, body = `# Card ${n}\n\nOne idea.\n`) => ({
  id: `card-${n}`, kind: 'create-note', target: `Cards/Card ${n}.md`, objectId: `o${n}`,
  fields: { tangrow_kind: 'card', tangrow_origin: 'ai', tangrow_sources: ['[[idea]]'] }, body
});
const FILING = [
  { id: 'note-1', kind: 'create-note', target: 'Notes/Retry budget.md', objectId: 'n1', fields: {}, body: '# Retry budget\n\n[[idea]]\n' },
  { id: 'processed-1', kind: 'mark-processed', target: CAPTURE, at: '2026-12-24T00:30:00.000Z', requires: ['note-1'] }
];

test('cards accepted one at a time are separate change sets: one can be undone alone, then the rest of the pile', async () => {
  const { vault, runtime, propose } = setup();
  const before = vault.files.get(CAPTURE);
  const cards = await propose(['create-note'], [card(1), card(2), card(3)]);
  const filing = await propose(['create-note', 'mark-processed'], FILING);
  const sets: string[] = [];
  for (const id of ['card-1', 'card-2', 'card-3']) sets.push((await runtime.apply(cards, new Set([id]))).changeSetId);
  sets.push((await runtime.apply(filing, new Set(['note-1', 'processed-1']))).changeSetId);
  assert.equal(new Set(sets).size, 4);
  assert.equal(runtime.proposal(cards), undefined, 'nothing is left of the pile');
  assert.equal(vault.files.size, 5);
  assert.notEqual(vault.files.get(CAPTURE), before);

  await runtime.undo(sets[1]!);
  assert.ok(!vault.files.has('Cards/Card 2.md'));
  assert.ok(vault.files.has('Cards/Card 1.md') && vault.files.has('Cards/Card 3.md') && vault.files.has('Notes/Retry budget.md'));

  for (const id of [sets[3]!, sets[2]!, sets[0]!]) await runtime.undo(id);
  assert.deepEqual([...vault.files.keys()], [CAPTURE]);
  assert.deepEqual(vault.split(vault.files.get(CAPTURE)!), vault.split(before!));
});

test('filing the capture first pauses the cards drafted from it, so the pile goes cards first', async () => {
  const { vault, runtime, propose } = setup();
  const cards = await propose(['create-note'], [card(1)]);
  const filing = await propose(['create-note', 'mark-processed'], FILING);
  await runtime.apply(filing, new Set(['note-1', 'processed-1']));
  const { changeSetId } = await runtime.apply(cards, new Set(['card-1']));
  assert.equal(runtime.changeSet(changeSetId)!.record.items['card-1']!.pause, 'source-changed');
  assert.ok(!vault.files.has('Cards/Card 1.md'));
});

test('limits that shape the pile: 8 new notes per apply, 50 finished change sets kept', async () => {
  const { vault, runtime, propose } = setup();
  const nine = await propose(['create-note'], Array.from({ length: 9 }, (_, index) => card(index + 1)));
  assert.equal(MAX_CREATED_PER_APPLY, 8);
  await assert.rejects(runtime.apply(nine, new Set(Array.from({ length: 9 }, (_, index) => `card-${index + 1}`))));

  const first = (await runtime.apply(nine, new Set(['card-1']))).changeSetId;
  for (let n = 0; n < MAX_CHANGE_SETS; n++) {
    const id = await propose(['create-note'], [card(100 + n)]);
    await runtime.apply(id, new Set([`card-${100 + n}`]));
  }
  // Left out of what is saved, though it is minutes old: after a restart it can no longer be undone.
  const saved = runtime.activeRuns().changeSets.map((entry) => entry.record.id);
  assert.equal(saved.length, MAX_CHANGE_SETS);
  assert.ok(!saved.includes(first));
  assert.ok(vault.files.has('Cards/Card 1.md'));
});
