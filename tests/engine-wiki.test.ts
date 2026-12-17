import assert from 'node:assert/strict';
import test from 'node:test';
import { ContextLoader, type ContextDeps } from '../src/engine/context';
import { KnowledgeIndex } from '../src/engine/knowledge-query';
import { readManagedBlock } from '../src/engine/managed-block';
import type { GenerateRequest, Provider } from '../src/engine/providers/types';
import type { TaskSpec } from '../src/engine/registry';
import { initialSelection, reviewItems } from '../src/engine/review-model';
import { revisionOf } from '../src/engine/revision';
import { EngineRuntime } from '../src/engine/runtime';
import type { StoredProposal } from '../src/engine/runs';
import { classifyWikiTopics } from '../src/engine/tasks/wiki-compile';
import type { ChangeKind, ChangeSetRecord, ContextPlan, EngineHost } from '../src/engine/types';
import { scanWikiQueue, WikiCountNotes } from '../src/engine/wiki-queue';
import { readWikiReceipt } from '../src/engine/wiki-receipt';
import { followWikiSteps, runWikiBatch, type WikiBatchInput } from '../src/engine/wiki-run';
import { DEFAULT_SETTINGS } from '../src/types';
import { linkIndex } from './link-index';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from './obsidian-mock';

const SETTINGS = { ...DEFAULT_SETTINGS, resourcesFolder: 'Resources', wikiFolder: 'Topics' };
const WIKI = 'Resources/Topics';
const NOW = '2026-12-09T08:00:00.000Z';
const USAGE = { input: 20, output: 5 };

class WikiVault implements EngineHost {
  files = new Map<string, string>();
  writes = 0;
  saveRecord: (record: ChangeSetRecord) => Promise<void> = async () => {};

  async read(path: string): Promise<string | null> { return this.files.get(path) ?? null; }
  exists(path: string): boolean { return this.files.has(path); }
  resolveLink(linkpath: string): string | null {
    const wanted = linkpath.replace(/\.md$/u, '');
    for (const path of this.files.keys()) {
      const bare = path.replace(/\.md$/u, '');
      if (bare === wanted || bare.endsWith(`/${wanted}`)) return path;
    }
    return null;
  }
  indexedLinks(path: string) {
    const content = this.files.get(path);
    return content === undefined ? null : linkIndex(this, content);
  }
  split(content: string) {
    const info = getFrontMatterInfo(content);
    return info.exists
      ? { fields: parseYaml(info.frontmatter), body: content.slice(info.contentStart) }
      : { fields: null, body: content };
  }
  serialize(fields: Record<string, unknown>, body: string): string {
    return `---\n${stringifyYaml(fields)}---\n${body}`;
  }
  async create(path: string, content: string): Promise<void> {
    assert.equal(this.exists(path), false);
    this.files.set(path, content);
    this.writes++;
  }
  async replace(path: string, expected: string, next: string): Promise<boolean> {
    if (this.files.get(path) !== expected) return false;
    this.files.set(path, next);
    this.writes++;
    return true;
  }
  async processFrontMatter(): Promise<boolean> { throw new Error('Unexpected wiki frontmatter write'); }
  async trash(path: string, expected: string): Promise<boolean> {
    return this.files.get(path) === expected && this.files.delete(path);
  }
}

function wikiFixture() {
  const vault = new WikiVault();
  const settings = { ...SETTINGS };
  let persisted: ReturnType<EngineRuntime['toJSON']> | undefined;
  // After a simulated crash nothing more reaches plugin data, as if Obsidian had closed at that moment.
  let frozen = false;
  let ids = 0;
  const id = () => `id-${++ids}`;
  const makeEngine = () => new EngineRuntime({
    host: vault, persist: async () => { if (!frozen) persisted = engine.toJSON(); },
    canUse: () => true, device: () => 'device', now: () => Date.parse(NOW), id, locale: () => 'en', notify: () => {}
  });
  let engine = makeEngine();
  vault.saveRecord = (record) => engine.saveRecord(record);

  async function load() {
    const index = new KnowledgeIndex();
    index.build([...vault.files].map(([path, content]) => ({
      path, title: path.slice(path.lastIndexOf('/') + 1, -3), fields: vault.split(content).fields,
      links: [], excerpt: ''
    })));
    const context: ContextDeps = {
      index, loader: new ContextLoader(vault), budget: { limit: 24000, reserved: 3000 },
      exclusions: { supportFolder: settings.supportFolder, archiveFolder: settings.archiveFolder, aiExcludedFolders: ['Private'] }
    };
    const queue = await scanWikiQueue([...vault.files.keys()], settings, context, engine.wikiState());
    return { context, queue };
  }

  return {
    vault, load, settings,
    get engine() { return engine; },
    restart() { assert.ok(persisted); frozen = false; engine = makeEngine(); engine.load(persisted); vault.saveRecord = (record) => engine.saveRecord(record); },
    freeze() { frozen = true; },
    addMaterial(path: string, fields: Record<string, unknown> = { tangrow_kind: 'literature' }): void {
      vault.files.set(path, vault.serialize(fields, `Evidence in ${path}.\n`));
    },
    async run(provider: Provider, overrides: Partial<WikiBatchInput> = {}) {
      return runWikiBatch({
        ...(await load()), engine, provider, locale: 'en', signal: new AbortController().signal, id, now: () => NOW,
        exists: (path) => vault.exists(path), preview: async () => ({ send: true, omit: new Set() }),
        confirm: async (assignments) => assignments,
        check: async (plan) => {
          for (const { path, revision } of [...plan.sources, ...plan.targets]) {
            assert.equal(revisionOf(vault, await vault.read(path)), revision, path);
          }
        },
        ...overrides
      });
    }
  };
}

function classifier(sources: string[], destination: { topicId: string } | { newTitle: string }) {
  return { topicId: '', newTitle: '', sources, reason: 'Shared subject', confidence: 'high', ...destination };
}

function compiled(sources: string[], text: string, relatedTopics: string[] = []) {
  return { summary: { text, sources }, points: [], disagreements: [], relatedTopics, reason: 'Cited synthesis', confidence: 'high' };
}

function scriptedProvider(...replies: Array<(data: string, request: GenerateRequest) => unknown>) {
  let calls = 0;
  const provider: Provider = {
    id: 'openai-compatible',
    async generate(request) {
      const reply = replies[calls++];
      assert.ok(reply, 'Unexpected provider request');
      return { json: reply(request.messages.map(({ content }) => content).join('\n'), request), usage: USAGE };
    }
  };
  return { provider, get calls() { return calls; } };
}

async function applyAll(engine: EngineRuntime, stored: StoredProposal | undefined) {
  assert.ok(stored);
  const { proposal } = stored;
  const ids = proposal.changes.map(({ id }) => id);
  const result = await engine.apply(proposal.id, new Set(ids));
  assert.deepEqual(result.summary.paused, []);
  assert.deepEqual(new Set(result.summary.done), new Set(ids));
  return result.changeSetId;
}

function managedParts(vault: WikiVault, path: string) {
  const file = vault.files.get(path);
  assert.ok(file, path);
  const { body } = vault.split(file);
  const block = readManagedBlock(body);
  assert.ok(block?.intact, path);
  const start = file.length - body.length + block.start;
  return {
    prefix: file.slice(0, start), suffix: file.slice(start + block.raw.length),
    ...readWikiReceipt(block.content)
  };
}

test('ten new materials update existing wiki topics incrementally and preserve the user area through undo', async () => {
  const fixture = wikiFixture();
  const { vault } = fixture;
  const seeds = ['Resources/Seed alpha.md', 'Resources/Seed beta.md'];
  const topics = [`${WIKI}/Alpha.md`, `${WIKI}/Beta.md`];
  for (const path of seeds) fixture.addMaterial(path);
  const first = scriptedProvider(
    () => ({ topics: [classifier([seeds[0]!], { newTitle: 'Alpha' }), classifier([seeds[1]!], { newTitle: 'Beta' })] }),
    () => compiled([seeds[0]!], 'Existing Alpha finding'),
    () => compiled([seeds[1]!], 'Existing Beta finding')
  );
  const created = await fixture.run(first.provider);
  assert.equal(created.status, 'ready');
  assert.equal(vault.writes, 0);
  assert.deepEqual(created.proposal?.proposal.changes.map(({ kind, target }) => [kind, target]),
    topics.map((path) => ['create-note', path]));
  await applyAll(fixture.engine, created.proposal);
  assert.equal(first.calls, 3);
  assert.equal((await fixture.load()).queue.count, 0);

  for (const path of topics) {
    const file = vault.files.get(path)!;
    vault.files.set(path, `${file.replace('<!-- tangrow:wiki:start', '私有前言  \r\n\r\n<!-- tangrow:wiki:start')}\r\n我的私有注记 📝\t \r\n`);
  }
  const previous = topics.map((path) => managedParts(vault, path));
  const newSources = Array.from({ length: 10 }, (_, index) => `Resources/New source ${String(index + 1).padStart(2, '0')}.md`);
  for (const path of newSources) fixture.addMaterial(path);
  const originalMaterials = new Map([...seeds, ...newSources].map((path) => [path, vault.files.get(path)]));
  fixture.restart();
  const { queue } = await fixture.load();
  assert.deepEqual(queue.unclassified.map(({ path }) => path), newSources);
  assert.deepEqual([...queue.topics.keys()], topics);

  const second = scriptedProvider(
    (data) => {
      assert.match(data, /"id":"topic-1","title":"Alpha"/u);
      assert.match(data, /"id":"topic-2","title":"Beta"/u);
      for (const path of topics) assert.equal(data.includes(path), false, 'classification knows existing titles only');
      for (const path of seeds) assert.equal(data.includes(`Evidence in ${path}`), false, 'unchanged materials are not sent again');
      for (const path of newSources) assert.ok(data.includes(`Evidence in ${path}`));
      assert.doesNotMatch(data, /私有|Existing (Alpha|Beta) finding/u);
      return { topics: [classifier(newSources.slice(0, 5), { topicId: 'topic-1' }), classifier(newSources.slice(5), { topicId: 'topic-2' })] };
    },
    (data) => {
      assert.match(data, /role="wiki-block" sent="section"/u);
      assert.match(data, /Existing Alpha finding/u);
      assert.doesNotMatch(data, /私有|Existing Beta finding|tangrow:wiki-sources/u);
      assert.equal(data.includes(`Evidence in ${seeds[0]!}`), false);
      return compiled([seeds[0]!, ...newSources.slice(0, 5)], 'Updated Alpha finding', ['topic-2']);
    },
    (data) => {
      assert.match(data, /Existing Beta finding/u);
      assert.doesNotMatch(data, /私有|Existing Alpha finding|tangrow:wiki-sources/u);
      return compiled([seeds[1]!, ...newSources.slice(5)], 'Updated Beta finding', ['topic-1']);
    }
  );
  const updated = await fixture.run(second.provider);
  assert.equal(updated.status, 'ready');
  assert.equal(vault.writes, 2, 'generation and confirmations did not change notes');
  assert.ok(updated.proposal);
  assert.deepEqual(updated.proposal.proposal.changes.map(({ kind, target }) => [kind, target]),
    topics.map((path) => ['update-managed-block', path]));
  assert.equal(initialSelection(reviewItems(updated.proposal)).size, 0, 'existing managed-block changes require explicit selection');
  const changeSetId = await applyAll(fixture.engine, updated.proposal);
  for (const [index, path] of topics.entries()) {
    const { prefix, suffix, content, revisions } = managedParts(vault, path);
    assert.equal(prefix, previous[index]!.prefix);
    assert.equal(suffix, previous[index]!.suffix);
    assert.match(content, /Updated (Alpha|Beta) finding/u);
    assert.ok(content.includes(`[[${topics[1 - index]!.slice(0, -3)}|`), 'verified link to the related topic');
    const sources = [seeds[index]!, ...newSources.slice(index * 5, index * 5 + 5)];
    assert.deepEqual(Object.keys(revisions).sort(), sources.sort());
    for (const source of sources) assert.equal(revisions[source], revisionOf(vault, originalMaterials.get(source)!));
  }
  for (const [path, content] of originalMaterials) assert.equal(vault.files.get(path), content);
  assert.deepEqual(fixture.engine.wikiState().usage, { input: 120, output: 30 });
  assert.equal((await fixture.load()).queue.count, 0);
  assert.equal((await fixture.run(second.provider)).status, 'empty');
  assert.equal(second.calls, 3);

  const userEdit = '\r\n确认后自己补的一句  ';
  vault.files.set(topics[0]!, vault.files.get(topics[0]!) + userEdit);
  fixture.restart();
  const undo = await fixture.engine.undo(changeSetId);
  assert.equal(undo.undone.length, 2);
  assert.deepEqual(undo.skipped, []);
  assert.deepEqual(managedParts(vault, topics[0]!), { ...previous[0], suffix: previous[0]!.suffix + userEdit });
  assert.deepEqual(managedParts(vault, topics[1]!), previous[1]);
  const requeued = (await fixture.load()).queue;
  assert.equal(requeued.count, 10);
  assert.deepEqual(requeued.unclassified, []);
  assert.deepEqual(requeued.ready.flatMap(({ sources }) => sources).sort(), [...newSources].sort());
});

test('a compile reply that cites the topic page itself keeps its cited claims and drops only the self-citation', async () => {
  const fixture = wikiFixture();
  const { vault } = fixture;
  const seed = 'Resources/Seed alpha.md';
  const topic = `${WIKI}/Alpha.md`;
  fixture.addMaterial(seed);
  await applyAll(fixture.engine, (await fixture.run(scriptedProvider(
    () => ({ topics: [classifier([seed], { newTitle: 'Alpha' })] }),
    () => compiled([seed], 'Existing Alpha finding')
  ).provider)).proposal);
  const paper = 'Resources/Retry paper.md';
  fixture.addMaterial(paper);
  fixture.restart();
  // Shape of a recorded deepseek-flash reply (engine smoke): the summary and one point cite the topic page,
  // which the model was given as its current managed block.
  const update = await fixture.run(scriptedProvider(
    () => ({ topics: [classifier([paper], { topicId: 'topic-1' })] }),
    (_data, request) => {
      assert.match(request.system, /Never cite the topic page itself/u);
      return {
        summary: { text: 'Retries need server-side deduplication.', sources: [topic, paper] },
        points: [
          { text: 'Writes should be repeatable.', sources: [topic] },
          { text: 'Receipts expire to bound storage.', sources: [paper.replace(/\.md$/u, '')] }
        ],
        disagreements: [], relatedTopics: ['topic-1'], reason: 'Kept the still-supported finding.', confidence: 'medium'
      };
    }
  ).provider);
  assert.equal(update.status, 'ready');
  const [change] = update.proposal!.proposal.changes;
  assert.equal(change?.kind, 'update-managed-block');
  const content = (change as { content: string }).content;
  assert.match(content, /Retries need server-side deduplication\./u);
  assert.match(content, /Receipts expire to bound storage\./u);
  assert.doesNotMatch(content, /Writes should be repeatable/u, 'a claim citing only the topic page has no source left');
  assert.equal(content.includes(`[[${topic.slice(0, -3)}|`), false, 'the page never cites itself');
  assert.ok(vault.files.has(topic));
});

test('confirmed wiki assignments survive cancellation and restart, and overflow stays queued', async () => {
  const fixture = wikiFixture();
  const paths = Array.from({ length: 11 }, (_, index) => `Resources/Material ${String(index + 1).padStart(2, '0')}.md`);
  for (const path of paths) fixture.addMaterial(path);
  const groups = Array.from({ length: 6 }, (_, index) => index === 0 ? [paths[0]!, ...paths.slice(6, 10)] : [paths[index]!]);
  const assignments = groups.map((sources, index) => classifier(sources, { newTitle: `Topic ${index + 1}` }));
  const first = scriptedProvider((data) => {
    assert.equal(data.includes(paths[10]!), false);
    return { topics: assignments };
  });
  let previews = 0;
  const cancelled = await fixture.run(first.provider, {
    preview: async ({ notes }) => {
      previews++;
      if (previews === 1) {
        assert.deepEqual(notes.map(({ path }) => path), paths.slice(0, 10));
        return { send: true, omit: new Set() };
      }
      return { send: false };
    }
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(previews, 2);
  assert.equal(first.calls, 1);
  assert.equal(fixture.vault.writes, 0);
  fixture.restart();
  const persisted = (await fixture.load()).queue;
  assert.equal(persisted.count, 11);
  assert.equal(persisted.ready.length, 6);
  assert.deepEqual(persisted.unclassified.map(({ path }) => path), [paths[10]]);
  assert.deepEqual(fixture.engine.wikiState().usage, USAGE);

  const second = scriptedProvider(...groups.slice(0, 5).map((sources, index) => () => compiled(sources, `Compiled topic ${index + 1}`)));
  const result = await fixture.run(second.provider);
  assert.equal(result.proposal?.proposal.changes.length, 5);
  await applyAll(fixture.engine, result.proposal);
  assert.equal(second.calls, 5, 'confirmed topics compile without another classifier request');
  let remaining = (await fixture.load()).queue;
  assert.equal(remaining.count, 2);
  assert.deepEqual(remaining.ready.map(({ sources }) => sources), [groups[5]]);
  assert.deepEqual(remaining.unclassified.map(({ path }) => path), [paths[10]]);

  const third = scriptedProvider(() => compiled(groups[5]!, 'Compiled topic 6'));
  await applyAll(fixture.engine, (await fixture.run(third.provider)).proposal);
  remaining = (await fixture.load()).queue;
  assert.equal(remaining.count, 1);
  assert.deepEqual(remaining.ready, []);
  assert.deepEqual(remaining.unclassified.map(({ path }) => path), [paths[10]]);
});

test('a classifier batch with no assignments leaves later material reachable after restart', async () => {
  const fixture = wikiFixture();
  const paths = Array.from({ length: 11 }, (_, index) => `Resources/Material ${String(index + 1).padStart(2, '0')}.md`);
  for (const path of paths) fixture.addMaterial(path);
  const first = scriptedProvider((data) => {
    for (const path of paths.slice(0, 10)) assert.ok(data.includes(path));
    assert.equal(data.includes(paths[10]!), false);
    return { topics: [] };
  });
  assert.equal((await fixture.run(first.provider)).status, 'no-changes');
  assert.equal((await fixture.load()).queue.count, 11);
  fixture.restart();

  const later = paths[10]!;
  const second = scriptedProvider(
    (data) => {
      assert.ok(data.includes(later));
      return { topics: [classifier([later], { newTitle: 'Later material' })] };
    },
    () => compiled([later], 'Finding from the later material')
  );
  await applyAll(fixture.engine, (await fixture.run(second.provider)).proposal);
  assert.match(managedParts(fixture.vault, `${WIKI}/Later material.md`).content, /Finding from the later material/u);
  assert.equal((await fixture.load()).queue.count, 10);
});

test('rejected compilations leave later confirmed pages reachable after restart', async () => {
  const fixture = wikiFixture();
  const paths = Array.from({ length: 6 }, (_, index) => `Resources/Material ${index + 1}.md`);
  for (const path of paths) fixture.addMaterial(path);
  const invalid = Array.from({ length: 5 }, () => () => null);
  const first = scriptedProvider(
    () => ({ topics: paths.map((path, index) => classifier([path], { newTitle: `Topic ${index + 1}` })) }),
    ...invalid
  );
  assert.equal((await fixture.run(first.provider)).status, 'no-changes');
  assert.equal(first.calls, 6);
  assert.equal((await fixture.load()).queue.count, 6);
  fixture.restart();

  const later = paths[5]!;
  const second = scriptedProvider((data) => {
    assert.ok(data.includes(later));
    return compiled([later], 'Finding from the later confirmed page');
  }, ...invalid.slice(1));
  const result = await fixture.run(second.provider);
  assert.deepEqual(result.proposal?.proposal.changes.map(({ target }) => target), [`${WIKI}/Topic 6.md`]);
  await applyAll(fixture.engine, result.proposal);
  assert.equal((await fixture.load()).queue.count, 5);
});

test('the wiki queue and classifier omit excluded notes and unapproved materials', async () => {
  const fixture = wikiFixture();
  const allowed = 'Resources/Allowed.md';
  const unchecked = 'Resources/Unchecked.md';
  const excluded = [
    'Resources/Opted out.md', `${SETTINGS.archiveFolder}/Archived.md`, `${SETTINGS.supportFolder}/Support.md`,
    'Private/Filtered.md', `${WIKI}/Ordinary occupant.md`, 'Resources/Moved wiki.md'
  ];
  fixture.addMaterial(allowed);
  fixture.addMaterial(unchecked);
  fixture.addMaterial(excluded[0]!, { tangrow_kind: 'literature', tangrow_ai: false });
  for (const path of excluded.slice(1, 5)) fixture.addMaterial(path);
  fixture.addMaterial(excluded[5]!, { tangrow_kind: 'wiki' });
  assert.deepEqual([...(await fixture.load()).queue.materials.keys()], [allowed, unchecked]);

  const fake = scriptedProvider(
    (data) => {
      assert.ok(data.includes(allowed));
      for (const path of [...excluded, unchecked]) assert.equal(data.includes(path), false, path);
      return { topics: [classifier([allowed], { newTitle: 'Approved' })] };
    },
    (data) => {
      assert.ok(data.includes(allowed));
      for (const path of [...excluded, unchecked]) assert.equal(data.includes(path), false, path);
      return compiled([allowed, 'Unseen.md'], 'Unverified finding');
    }
  );
  const result = await fixture.run(fake.provider, {
    preview: async ({ notes }) => ({ send: true, omit: new Set(notes.filter(({ path }) => path === unchecked).map(({ path }) => path)) })
  });
  assert.equal(result.status, 'no-changes');
  assert.equal(fixture.vault.writes, 0);
  assert.deepEqual(fixture.engine.proposals(), []);
  const queue = (await fixture.load()).queue;
  assert.deepEqual(queue.unclassified.map(({ path }) => path), [unchecked]);
  assert.deepEqual(queue.ready.map(({ sources }) => sources), [[allowed]]);
});

test('changed material can refresh its previous topic even when the classifier suggests a different topic', async () => {
  const fixture = wikiFixture();
  const source = 'Resources/Mutable.md';
  const oldTopic = `${WIKI}/Original.md`;
  fixture.addMaterial(source);
  const seed = scriptedProvider(
    () => ({ topics: [classifier([source], { newTitle: 'Original' })] }),
    () => compiled([source], 'Finding in the original material')
  );
  await applyAll(fixture.engine, (await fixture.run(seed.provider)).proposal);
  const previous = managedParts(fixture.vault, oldTopic);

  fixture.vault.files.set(source, fixture.vault.files.get(source)! + 'The evidence changed.\n');
  assert.deepEqual((await fixture.load()).queue.unclassified.map(({ path }) => path), [source]);
  const revised = scriptedProvider(
    (data) => {
      assert.match(data, /The evidence changed/u);
      return { topics: [classifier([source], { newTitle: 'Another topic' })] };
    },
    (data) => {
      assert.match(data, /Finding in the original material/u);
      return compiled([source], 'Finding after revision');
    }
  );
  const newResult = await fixture.run(revised.provider, {
    confirm: async (suggested) => {
      assert.deepEqual(suggested.map(({ path }) => path), [`${WIKI}/Another topic.md`, oldTopic]);
      return suggested.filter(({ path }) => path === oldTopic);
    }
  });
  assert.deepEqual(newResult.proposal?.proposal.changes.map(({ target }) => target), [oldTopic]);
  await applyAll(fixture.engine, newResult.proposal);
  const current = managedParts(fixture.vault, oldTopic);
  assert.notEqual(current.revisions[source], previous.revisions[source]);
  assert.match(current.content, /Finding after revision/u);
  assert.equal((await fixture.load()).queue.count, 0);
});

test('changing the Wiki directory preserves existing topics and places only new topics in the new directory', async () => {
  const fixture = wikiFixture();
  const source = 'Resources/Mutable.md';
  const newSource = 'Resources/Other.md';
  const oldTopic = `${WIKI}/Original.md`;
  const newFolder = 'Resources/New topics';
  const newTopic = `${newFolder}/Other.md`;
  fixture.addMaterial(source);
  const seed = scriptedProvider(
    () => ({ topics: [classifier([source], { newTitle: 'Original' })] }),
    () => compiled([source], 'Finding in the original material')
  );
  await applyAll(fixture.engine, (await fixture.run(seed.provider)).proposal);

  fixture.settings.wikiFolder = 'New topics';
  fixture.restart();
  const reconfigured = (await fixture.load()).queue;
  assert.equal(reconfigured.folder, newFolder);
  assert.equal(reconfigured.count, 0, 'a folder-setting change does not make a compiled source pending');
  assert.deepEqual([...reconfigured.topics.keys()], [oldTopic]);

  fixture.vault.files.set(source, fixture.vault.files.get(source)! + 'The evidence changed.\n');
  fixture.addMaterial(newSource);
  const revised = scriptedProvider(
    (data) => {
      assert.match(data, /"id":"topic-1","title":"Original"/u);
      return { topics: [classifier([source], { topicId: 'topic-1' }), classifier([newSource], { newTitle: 'Other' })] };
    },
    (data) => {
      assert.match(data, /Finding in the original material/u);
      return compiled([source], 'Finding after revision');
    },
    () => compiled([newSource], 'Finding from new material')
  );
  const result = await fixture.run(revised.provider);
  assert.deepEqual(new Map(result.proposal?.proposal.changes.map(({ target, kind }) => [target, kind])),
    new Map([[oldTopic, 'update-managed-block'], [newTopic, 'create-note']]));
  await applyAll(fixture.engine, result.proposal);
  assert.match(managedParts(fixture.vault, oldTopic).content, /Finding after revision/u);
  assert.match(managedParts(fixture.vault, newTopic).content, /Finding from new material/u);
  const updated = (await fixture.load()).queue;
  assert.deepEqual([...updated.topics.keys()].sort(), [oldTopic, newTopic].sort());
  assert.equal(updated.count, 0);
});

test('wiki compilation does not resend a synthesis of material that has since opted out', async () => {
  const fixture = wikiFixture();
  const prior = 'Resources/Past evidence.md';
  const next = 'Resources/New evidence.md';
  const topic = `${WIKI}/History.md`;
  fixture.addMaterial(prior);
  const seed = scriptedProvider(
    () => ({ topics: [classifier([prior], { newTitle: 'History' })] }),
    () => compiled([prior], 'Distinctive private finding')
  );
  await applyAll(fixture.engine, (await fixture.run(seed.provider)).proposal);
  const before = fixture.vault.files.get(topic);

  fixture.addMaterial(prior, { tangrow_kind: 'literature', tangrow_ai: false });
  fixture.addMaterial(next);
  const fake = scriptedProvider((data) => {
    assert.doesNotMatch(data, /Distinctive private finding|Past evidence/u);
    return { topics: [classifier([next], { topicId: 'topic-1' })] };
  });
  const protectedTopic = await fixture.run(fake.provider);
  assert.equal(protectedTopic.status, 'no-changes');
  assert.deepEqual(protectedTopic.skipped, [topic]);
  assert.equal(fake.calls, 1);
  assert.equal(fixture.vault.files.get(topic), before);
  assert.equal((await fixture.load()).queue.count, 1);
});

test('wiki compilation rechecks the privacy of every prior source after the send preview', async () => {
  const fixture = wikiFixture();
  const prior = 'Resources/Reclassified evidence.md';
  const next = 'Resources/New evidence.md';
  fixture.addMaterial(prior);
  const seed = scriptedProvider(
    () => ({ topics: [classifier([prior], { newTitle: 'History' })] }),
    () => compiled([prior], 'Distinctive private finding')
  );
  await applyAll(fixture.engine, (await fixture.run(seed.provider)).proposal);

  fixture.addMaterial(prior, { tangrow_kind: 'card' });
  fixture.addMaterial(next);
  assert.deepEqual([...(await fixture.load()).queue.materials.keys()], [next]);
  const fake = scriptedProvider(() => ({ topics: [classifier([next], { topicId: 'topic-1' })] }));
  await assert.rejects(fixture.run(fake.provider, {
    preview: async ({ notes }) => {
      if (notes.some(({ role }) => role === 'wiki-block')) fixture.addMaterial(prior, { tangrow_kind: 'card', tangrow_ai: false });
      return { send: true, omit: new Set() };
    }
  }), /Reclassified evidence/u);
  assert.equal(fake.calls, 1, 'the private synthesis did not reach the provider');
});

test('wiki classification scopes model output to supplied materials and safe topic destinations', () => {
  const material = 'Resources/Material.md';
  const existing = { title: 'Existing', path: `${WIKI}/Existing.md` };
  const output = { topics: [
    classifier([material], { topicId: 'topic-1' }),
    classifier([material], { topicId: 'topic-99' }),
    classifier([material], { newTitle: '../Outside' }),
    classifier([material], { newTitle: 'existing' }),
    classifier([material], { newTitle: 'Occupied' }),
    classifier(['Outside.md'], { newTitle: 'Unknown source' }),
    classifier([material, material], { newTitle: 'New topic' })
  ] };
  const assignments = classifyWikiTopics(output, [material], [existing], WIKI, (path) => path === `${WIKI}/Occupied.md`);
  assert.deepEqual(assignments.map(({ path, sources, existing }) => ({ path, sources, existing })), [
    { path: existing.path, sources: [material], existing: true },
    { path: `${WIKI}/New topic.md`, sources: [material], existing: false }
  ]);
});

test('the wiki batch reports the topic dialog and the second preview as waiting for the user, not generating', async () => {
  const fixture = wikiFixture();
  const material = 'Resources/Seed alpha.md';
  fixture.addMaterial(material);
  const steps: string[] = [];
  const follow = followWikiSteps('DeepSeek · deepseek-v4-pro', (step) => steps.push(step.step));
  const provider = scriptedProvider(
    () => { steps.push('request'); return { topics: [classifier([material], { newTitle: 'Alpha' })] }; },
    () => { steps.push('request'); return compiled([material], 'Alpha finding'); }
  );
  const result = await fixture.run(provider.provider, {
    preview: (preview) => follow.preview(preview, async () => { steps.push('dialog:preview'); return { send: true, omit: new Set() }; }),
    confirm: (assignments) => follow.confirm(async () => { steps.push('dialog:topics'); return assignments; })
  });
  assert.equal(result.status, 'ready');
  assert.deepEqual(steps, [
    'dialog:preview', 'context', 'generating', 'request',
    'waiting', 'dialog:topics',
    'waiting', 'dialog:preview', 'context', 'generating', 'request'
  ]);

  // Cancelling the first preview sends nothing and reports no step at all.
  const quiet: string[] = [];
  const cancelled = followWikiSteps('x', (step) => quiet.push(step.step));
  assert.deepEqual(await cancelled.preview({ notes: [], estimatedTokens: 0 }, async () => ({ send: false })), { send: false });
  assert.deepEqual(quiet, []);
});

test('a Wiki request that reports usage and then fails still counts in the Wiki total, once', async () => {
  const fixture = wikiFixture();
  const provider: Provider = {
    id: 'openai-compatible',
    async generate(request) {
      request.onUsage?.({ input: 70, output: 9 });
      throw new Error('The reply was cut off.');
    }
  };
  const prompt = { system: '', messages: [{ role: 'user' as const, content: 'x' }], schema: {}, maxTokens: 1 };
  await assert.rejects(fixture.engine.generateWikiPrompt(prompt, provider, new AbortController().signal), /cut off/u);
  assert.deepEqual(fixture.engine.wikiState().usage, { input: 70, output: 9 });
  await fixture.engine.generateWikiPrompt(prompt, scriptedProvider(() => ({})).provider, new AbortController().signal);
  assert.deepEqual(fixture.engine.wikiState().usage, { input: 90, output: 14 });
});

test('the Wiki count reads a note again only after it changes, and counts the same as a fresh read', async () => {
  const fixture = wikiFixture();
  const paths = ['Resources/One.md', 'Resources/Two.md', 'Resources/Three.md'];
  for (const path of paths) fixture.addMaterial(path);
  const { context } = await fixture.load();
  const reads: string[] = [];
  const reader = { read: async (path: string) => { reads.push(path); return fixture.vault.read(path); }, split: fixture.vault.split.bind(fixture.vault) };
  const notes = new WikiCountNotes(reader);
  const count = async () => (await scanWikiQueue([...fixture.vault.files.keys()], fixture.settings, { ...context, loader: notes }, fixture.engine.wikiState())).count;
  assert.equal(await count(), (await fixture.load()).queue.count);
  const first = reads.length;
  assert.ok(first >= paths.length);
  assert.equal(await count(), 3);
  assert.equal(reads.length, first, 'unchanged notes are not read again');
  fixture.vault.files.set(paths[1]!, fixture.vault.serialize({ tangrow_kind: 'literature' }, 'Changed evidence.\n'));
  notes.forget(paths[1]);
  assert.equal(await count(), 3);
  assert.deepEqual(reads.slice(first), [paths[1]]);
  notes.forget();
  await count();
  assert.equal(reads.length, first * 2 + 1);
});

// docs/AI-WORKSPACE.md 4.5, acceptance 11 and 12: compiling the materials an answer rests on, from the conversation.

const A = 'Resources/固定间隔压测.md';
const B = 'Resources/随机退避压测.md';
const E = 'Resources/排队素材.md';
const HINT = '随机退避降低了峰值，但没统计重试总量。';

test('acceptance 11: a scoped compile sends only the chosen materials, the answer only as a hint, and leaves the queue as it was', async () => {
  const fixture = wikiFixture();
  for (const path of [A, B, E]) fixture.addMaterial(path);
  const before = fixture.engine.wikiState();
  const previews: string[][] = [];

  // Declining the send preview sends nothing at all.
  const declined = scriptedProvider();
  const cancelled = await fixture.run(declined.provider, { scope: [A, B], focus: HINT, preview: async (preview) => { previews.push(preview.notes.map((note) => note.path)); return { send: false }; } });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(declined.calls, 0);

  const provider = scriptedProvider(
    (data) => {
      assert.ok(data.includes(`Evidence in ${A}`) && data.includes(`Evidence in ${B}`));
      assert.equal(data.includes(E), false, 'E waits in the queue and is never sent');
      assert.equal(data.includes(HINT), false, 'classification does not get the answer');
      return { topics: [classifier([A, B], { newTitle: '重试策略' }), classifier([B], { newTitle: '退避' })] };
    },
    (data, request) => {
      assert.ok(data.includes(HINT), 'the compile request carries the answer as a hint');
      assert.match(data, /id="focus-hint"/u);
      assert.match(request.system, /focus-hint.*not evidence/u);
      assert.equal(data.includes(E), false);
      return compiled([A, B], '随机退避降低峰值');
    },
    (data) => { assert.equal(data.includes(E), false); return compiled([B], '退避的效果'); }
  );
  const result = await fixture.run(provider.provider, { scope: [A, B], focus: HINT, preview: async (preview) => { previews.push(preview.notes.map((note) => note.path)); return { send: true, omit: new Set() }; } });
  assert.equal(result.status, 'ready');
  assert.equal(provider.calls, 3);
  for (const paths of previews) assert.equal(paths.includes(E), false, 'no preview lists E');
  // The compiled claims cite only the materials, never the answer.
  for (const change of result.proposal!.proposal.changes) assert.equal(JSON.stringify(change).includes(HINT), false);
  // The queue's rotation is untouched; E is still waiting to be classified.
  const after = fixture.engine.wikiState();
  assert.deepEqual([after.classificationCursor, after.compileCursor, after.preferClassification], [before.classificationCursor, before.compileCursor, before.preferClassification]);
  assert.ok((await fixture.load()).queue.unclassified.some(({ path }) => path === E));

  // Usage of every request is under manual organizing.
  const kinds = fixture.engine.usageSummary().byKind.map((group) => group.key);
  assert.deepEqual(kinds, ['manual']);
});

test('a scope over one batch compiles the first 10 and says how many wait; asking again after applying compiles the rest', async () => {
  const fixture = wikiFixture();
  const chosen = Array.from({ length: 12 }, (_, index) => `Resources/素材${String(index + 1).padStart(2, '0')}.md`);
  for (const path of chosen) fixture.addMaterial(path);
  const first = chosen.slice(0, 10);
  const rest = chosen.slice(10);
  const sentIn = (data: string) => chosen.filter((path) => data.includes(`Evidence in ${path}`));
  const once = scriptedProvider(
    (data) => { assert.deepEqual(sentIn(data), first, 'the first batch is the first 10 in the order chosen'); return { topics: [classifier(first, { newTitle: '重试策略' })] }; },
    () => compiled(first, '前十份')
  );
  const result = await fixture.run(once.provider, { scope: chosen });
  assert.equal(result.status, 'ready');
  assert.equal(result.deferred, 2, 'the other 2 are said to wait, not dropped');
  await applyAll(fixture.engine, result.proposal);

  const again = scriptedProvider(
    (data) => { assert.deepEqual(sentIn(data), rest, 'asking again goes on with the 2 left, not the same 10'); return { topics: [classifier(rest, { newTitle: '退避' })] }; },
    () => compiled(rest, '其余两份')
  );
  const next = await fixture.run(again.provider, { scope: chosen });
  assert.equal(next.status, 'ready');
  assert.equal(next.deferred, undefined);
  assert.equal(again.calls, 2);
  await applyAll(fixture.engine, next.proposal);
  // Everything chosen is compiled now: asking a third time sends nothing.
  const none = scriptedProvider();
  assert.equal((await fixture.run(none.provider, { scope: chosen })).status, 'empty');
  assert.equal(none.calls, 0);
});

test('a new Wiki page renamed after applying (F2, links elsewhere updated by Obsidian) is still undone: a rename is not an edit', async () => {
  const fixture = wikiFixture();
  fixture.addMaterial(A);
  const provider = scriptedProvider(
    () => ({ topics: [classifier([A], { newTitle: '重试策略' })] }),
    () => compiled([A], '固定间隔')
  );
  const result = await fixture.run(provider.provider, { scope: [A] });
  const changeSetId = await applyAll(fixture.engine, result.proposal);
  const page = result.proposal!.proposal.changes[0]!.target;
  const written = fixture.vault.files.get(page)!;
  // The user renames the page; Obsidian moves the file and rewrites the link in a note that points to it.
  const renamed = `${page.slice(0, page.lastIndexOf('/'))}/重试策略（改名）.md`;
  fixture.vault.files.delete(page);
  fixture.vault.files.set(renamed, written);
  fixture.vault.files.set('Notes/Index.md', '[[重试策略（改名）]]\n');
  await fixture.engine.renamed(page, renamed);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, [], 'nothing is reported as edited');
  assert.equal(undo.undone.length, 1);
  assert.equal(fixture.vault.exists(renamed), false, 'the renamed page goes to the trash');
  assert.equal(fixture.vault.files.get('Notes/Index.md'), '[[重试策略（改名）]]\n', 'the user\'s own note is left alone');
});

test('a page whose folder is renamed after applying is undone where it is now; one edited after the rename is still kept', async () => {
  const fixture = wikiFixture();
  fixture.addMaterial(A);
  const provider = scriptedProvider(
    () => ({ topics: [classifier([A], { newTitle: '重试策略' })] }),
    () => compiled([A], '固定间隔')
  );
  const result = await fixture.run(provider.provider, { scope: [A] });
  const changeSetId = await applyAll(fixture.engine, result.proposal);
  const page = result.proposal!.proposal.changes[0]!.target;
  const folder = page.slice(0, page.lastIndexOf('/'));
  const moved = `Archive/Wiki${page.slice(folder.length)}`;
  fixture.vault.files.set(moved, `${fixture.vault.files.get(page)!}My own line.\n`);
  fixture.vault.files.delete(page);
  await fixture.engine.renamed(folder, 'Archive/Wiki');
  assert.equal(fixture.engine.changeSet(changeSetId)!.record.changes[0]!.target, moved);
  const undo = await fixture.engine.undo(changeSetId);
  assert.equal(undo.skipped.length, 1, 'an edit is still protected');
  assert.ok(fixture.vault.exists(moved));
});

const RETRY = `${WIKI}/重试策略.md`;
const BACKOFF = `${WIKI}/退避.md`;

/** One apply that creates two notes linking to each other: one by full path with its title (Tangrow's own shape), one by bare title. */
async function linkedPages(fixture: ReturnType<typeof wikiFixture>, retryBody = `# 重试策略\n\n间隔见 [[${WIKI}/退避|退避]]。\n`, more: Array<Record<string, unknown>> = []) {
  fixture.addMaterial(A);
  const plan: ContextPlan = {
    taskId: 'distill-cards', taskVersion: 1, sources: [{ path: A, revision: revisionOf(fixture.vault, fixture.vault.files.get(A)!) }],
    targets: [], createFolders: [WIKI], allowedChanges: ['create-note', ...new Set(more.map((change) => change.kind as ChangeKind))]
  };
  const changes = [
    { id: 'retry', kind: 'create-note', target: RETRY, reason: 'r', sources: [A], confidence: 'high', objectId: 'retry-page', fields: { tangrow_kind: 'card' }, body: retryBody },
    { id: 'backoff', kind: 'create-note', target: BACKOFF, reason: 'r', sources: [A], confidence: 'high', objectId: 'backoff-page', fields: { tangrow_kind: 'card' }, body: '# 退避\n\n用于 [[重试策略]]。\n' },
    ...more
  ];
  const task: TaskSpec = {
    id: 'distill-cards', version: 1, allowedChanges: plan.allowedChanges,
    buildPrompt: () => ({ system: '', messages: [], schema: {}, maxTokens: 1 }), toChanges: () => changes
  };
  const provider: Provider = { id: 'openai-compatible', generate: async () => ({ json: {}, usage: USAGE }) };
  const stored = await fixture.engine.run({ task, plan, provider });
  return applyAll(fixture.engine, stored ?? undefined);
}

/** What the user's F2 rename does: the file moves, and Obsidian rewrites the links to it (shortest-path setting). */
async function renameNote(fixture: ReturnType<typeof wikiFixture>, from: string, to: string, rewrites: Record<string, [string, string]>) {
  fixture.vault.files.set(to, fixture.vault.files.get(from)!);
  fixture.vault.files.delete(from);
  for (const [path, [link, rewritten]] of Object.entries(rewrites)) {
    const content = fixture.vault.files.get(path)!;
    assert.ok(content.includes(link), path);
    fixture.vault.files.set(path, content.replace(link, rewritten));
  }
  await fixture.engine.renamed(from, to);
}

test('new notes that link to each other are both undone after one is renamed and Obsidian rewrote the link in the other', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture);
  const renamed = `${WIKI}/指数退避.md`;
  Object.assign(fixture.vault, { linkFormat: () => 'shortest' });
  // The full-path link loses its folder under the shortest-path setting, and its title alias follows the new name.
  await renameNote(fixture, BACKOFF, renamed, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]'] });
  // Then the other note is renamed too: the bare-title link in the first one is rewritten as well.
  const retry = `${WIKI}/重试.md`;
  await renameNote(fixture, RETRY, retry, { [renamed]: ['[[重试策略]]', '[[重试]]'] });
  assert.deepEqual(fixture.engine.changeSet(changeSetId)!.record.renamedFrom, { [renamed]: BACKOFF, [retry]: RETRY });
  assert.deepEqual(fixture.engine.changeSet(changeSetId)!.record.renameLinkFormats, ['shortest']);
  // Where the notes were is saved with the record, so undo after a restart tells the rewrites apart too.
  fixture.restart();
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, [], 'a link rewritten by a rename is not an edit');
  assert.deepEqual(new Set(undo.undone), new Set(['retry', 'backoff']));
  assert.equal(fixture.vault.exists(retry), false);
  assert.equal(fixture.vault.exists(renamed), false);
});

test('a note the user really edited is kept after a rename rewrote its link, and so is one whose rewritten link they changed', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture);
  const renamed = `${WIKI}/指数退避.md`;
  Object.assign(fixture.vault, { linkFormat: () => 'shortest' });
  await renameNote(fixture, BACKOFF, renamed, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]'] });
  // A note renamed and renamed back keeps its entry, as the links to it may have been rewritten on the way.
  await fixture.engine.renamed(A, 'Resources/改名中.md');
  // Once one rename's link format is unknown, any format may have been used.
  Object.assign(fixture.vault, { linkFormat: () => undefined });
  await fixture.engine.renamed('Resources/改名中.md', A);
  assert.deepEqual(fixture.engine.changeSet(changeSetId)!.record.renamedFrom, { [renamed]: BACKOFF, [A]: A });
  assert.equal(fixture.engine.changeSet(changeSetId)!.record.renameLinkFormats, undefined);
  const edited = `${fixture.vault.files.get(RETRY)!}我自己补了一句。\n`;
  fixture.vault.files.set(RETRY, edited);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, ['retry'], 'the edit is reported');
  assert.deepEqual(undo.undone, ['backoff']);
  assert.equal(fixture.vault.files.get(RETRY), edited, 'the edited note is left as it is');
  assert.equal(fixture.vault.exists(renamed), false, 'the untouched renamed note goes to the trash');

  // Changing the rewritten link itself (its alias here) is an edit too.
  const second = wikiFixture();
  const secondId = await linkedPages(second);
  await renameNote(second, BACKOFF, renamed, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|我的叫法]]'] });
  const kept = second.vault.files.get(RETRY)!;
  const again = await second.engine.undo(secondId);
  assert.deepEqual(again.skipped, ['retry']);
  assert.equal(second.vault.files.get(RETRY), kept);
});

test('after a note is renamed twice, only links to it without an alias are read back: how Obsidian carried the alias depends on the renames in between', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture);
  Object.assign(fixture.vault, { linkFormat: () => 'shortest' });
  // The first rename drops the folder and the alias follows the new name; the second leaves the alias, as the link
  // no longer has a folder.
  const first = `${WIKI}/指数退避.md`;
  const last = `${WIKI}/退避规则.md`;
  await renameNote(fixture, BACKOFF, first, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]'] });
  await renameNote(fixture, first, last, { [RETRY]: ['[[指数退避|指数退避]]', '[[退避规则|指数退避]]'] });
  const record = fixture.engine.changeSet(changeSetId)!.record;
  assert.deepEqual(record.renamedFrom, { [last]: BACKOFF });
  assert.deepEqual(record.renamedAgain, [last]);
  // The user makes the alias the note's name now: what one rename from the first path would have left. It is an edit.
  const edited = fixture.vault.files.get(RETRY)!.replace('[[退避规则|指数退避]]', '[[退避规则|退避规则]]');
  fixture.vault.files.set(RETRY, edited);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, ['retry']);
  assert.equal(fixture.vault.files.get(RETRY), edited);

  // A link with no alias reads the same whatever the renames in between: the note renamed twice is still undone.
  const plain = wikiFixture();
  const plainId = await linkedPages(plain);
  Object.assign(plain.vault, { linkFormat: () => 'shortest' });
  await renameNote(plain, RETRY, `${WIKI}/重试.md`, { [BACKOFF]: ['[[重试策略]]', '[[重试]]'] });
  await renameNote(plain, `${WIKI}/重试.md`, `${WIKI}/重试规则.md`, { [BACKOFF]: ['[[重试]]', '[[重试规则]]'] });
  assert.deepEqual(plain.engine.changeSet(plainId)!.record.renamedAgain, [`${WIKI}/重试规则.md`]);
  const plainUndo = await plain.engine.undo(plainId);
  assert.deepEqual(plainUndo.skipped, []);
  assert.equal(plain.vault.exists(BACKOFF), false);
});

test('undo resumed after an interruption decides as it would have, though it already trashed the note a link leads to', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture);
  const renamed = `${WIKI}/指数退避.md`;
  Object.assign(fixture.vault, { linkFormat: () => 'shortest' });
  await renameNote(fixture, BACKOFF, renamed, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]'] });
  // Obsidian closes right after undo trashed the renamed note, before the note linking to it is checked.
  const trash = fixture.vault.trash.bind(fixture.vault);
  const save = fixture.vault.saveRecord;
  let trashed = false;
  fixture.vault.trash = async (path, expected) => { trashed = await trash(path, expected); return trashed; };
  fixture.vault.saveRecord = async (record) => {
    if (trashed) { fixture.freeze(); throw new Error('Simulated crash'); }
    return save(record);
  };
  await assert.rejects(fixture.engine.undo(changeSetId), /Simulated crash/u);
  assert.equal(fixture.vault.exists(renamed), false);
  assert.ok(fixture.vault.exists(RETRY));
  fixture.restart();
  assert.deepEqual(await fixture.engine.recover(), [changeSetId]);
  const record = fixture.engine.changeSet(changeSetId)!.record;
  assert.equal(record.state, 'undone');
  assert.deepEqual([record.items.retry!.undo, record.items.backoff!.undo], ['done', 'done']);
  assert.equal(fixture.vault.exists(RETRY), false, 'the link to the trashed note was rewritten by the rename, not edited');
  assert.equal(record.undoLinks, undefined, 'where links led is dropped once undo is done');

  // A link that leads to another note by the time undo resumes is looked up again: the user pointed it there.
  const second = wikiFixture();
  const secondId = await linkedPages(second);
  Object.assign(second.vault, { linkFormat: () => 'shortest' });
  await renameNote(second, BACKOFF, renamed, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|参考]]'] });
  const secondTrash = second.vault.trash.bind(second.vault);
  const secondSave = second.vault.saveRecord;
  let gone = false;
  second.vault.trash = async (path, expected) => { gone = await secondTrash(path, expected); return gone; };
  second.vault.saveRecord = async (record) => {
    if (gone) { second.freeze(); throw new Error('Simulated crash'); }
    return secondSave(record);
  };
  await assert.rejects(second.engine.undo(secondId), /Simulated crash/u);
  // Meanwhile the user writes a note of that name and names the link after it.
  second.vault.files.set('Notes/指数退避.md', '# 指数退避\n');
  const pointed = second.vault.files.get(RETRY)!.replace('[[指数退避|参考]]', '[[指数退避|指数退避]]');
  second.vault.files.set(RETRY, pointed);
  second.restart();
  await second.engine.recover();
  assert.equal(second.engine.changeSet(secondId)!.record.items.retry!.undo, 'skipped');
  assert.equal(second.vault.files.get(RETRY), pointed);
});

test('links are checked before undo trashes anything, so a link to a note it trashes first still counts as the user\'s edit', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture, '# 重试策略\n\n间隔见 [[退避]]。\n');
  // Moved to another folder, the note keeps its title, so Obsidian leaves [[退避]] alone; the user spells it out.
  const moved = 'Resources/归档/退避.md';
  await renameNote(fixture, BACKOFF, moved, {});
  const edited = '[[Resources/归档/退避]]';
  fixture.vault.files.set(RETRY, fixture.vault.files.get(RETRY)!.replace('[[退避]]', edited));
  // Undo trashes the moved note first, then checks the edited one.
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.undone, ['backoff']);
  assert.deepEqual(undo.skipped, ['retry']);
  assert.ok(fixture.vault.files.get(RETRY)!.includes(edited));
});

test('a new note the same change set appended to is undone once the append is, though a rename rewrote its link', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture, undefined, [
    { id: 'retry-more', kind: 'append-section', target: RETRY, reason: 'r', sources: [A], confidence: 'high', heading: '补充', text: '最多重试三次。', requires: ['retry'] }
  ]);
  assert.ok(fixture.vault.files.get(RETRY)!.includes('最多重试三次。'));
  await renameNote(fixture, BACKOFF, `${WIKI}/指数退避.md`, { [RETRY]: [`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]'] });
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, []);
  assert.equal(fixture.vault.files.has(RETRY), false);
});

/** Text, a connection and a task inserted into the material, each linking to a new note of the same change set. */
const INSERTIONS: Array<Record<string, unknown>> = [
  { id: 'see-also', kind: 'append-section', target: A, reason: 'r', sources: [A], confidence: 'high', heading: '延伸', text: `间隔见 [[${WIKI}/退避|退避]]。` },
  { id: 'link-backoff', kind: 'add-connection', target: A, reason: 'r', sources: [A], confidence: 'high', heading: 'Connections', link: `[[${WIKI}/退避]]`, relation: 'related', note: '同一主题' },
  { id: 'read-backoff', kind: 'add-task', target: A, reason: 'r', sources: [A], confidence: 'high', text: `读 [退避](${WIKI}/退避.md)` }
];
const INSERTION_IDS = ['see-also', 'link-backoff', 'read-backoff'];

/** Renames the new note under the shortest-path setting; Obsidian rewrites every link to it, in the material too. */
async function renameBackoff(fixture: ReturnType<typeof wikiFixture>, edit: (material: string) => string = (material) => material) {
  for (const path of [A, RETRY]) {
    const rewritten = fixture.vault.files.get(path)!.replaceAll(`[[${WIKI}/退避|退避]]`, '[[指数退避|指数退避]]')
      .replaceAll(`[[${WIKI}/退避]]`, '[[指数退避]]').replaceAll(`[退避](${WIKI}/退避.md)`, '[指数退避](指数退避.md)');
    assert.ok(!rewritten.includes(`${WIKI}/退避`), 'every link to the note was rewritten');
    fixture.vault.files.set(path, path === A ? edit(rewritten) : rewritten);
  }
  Object.assign(fixture.vault, { linkFormat: () => 'shortest' });
  await renameNote(fixture, BACKOFF, `${WIKI}/指数退避.md`, {});
}

/** Obsidian indexes a note some time after it is written: during undo, the index is of each note as undo found it. */
function indexAsUndoFindsIt(fixture: ReturnType<typeof wikiFixture>) {
  const indexed = new Map([...fixture.vault.files].map(([path, content]) => [path, linkIndex(fixture.vault, content)]));
  Object.assign(fixture.vault, { indexedLinks: (path: string) => indexed.get(path) ?? null });
}

test('text inserted into a note is undone after a note it links to is renamed and Obsidian rewrote the link in it', async () => {
  const fixture = wikiFixture();
  const material = fixture.vault.serialize({ tangrow_kind: 'literature' }, `Evidence in ${A}.\n`);
  const changeSetId = await linkedPages(fixture, undefined, INSERTIONS);
  for (const text of [`[[${WIKI}/退避|退避]]`, `- [[${WIKI}/退避]] — related`, `- [ ] 读 [退避](${WIKI}/退避.md)`]) {
    assert.ok(fixture.vault.files.get(A)!.includes(text), text);
  }
  await renameBackoff(fixture);
  indexAsUndoFindsIt(fixture);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, [], 'a link rewritten by a rename is not an edit of the inserted text');
  assert.deepEqual(new Set(undo.undone), new Set(['retry', 'backoff', ...INSERTION_IDS]));
  assert.equal(fixture.vault.files.get(A), material, 'the material reads as before the change set');
  assert.equal(fixture.vault.exists(`${WIKI}/指数退避.md`), false);
});

test('inserted text the user really edited is kept after a rename rewrote its link, and so is one whose rewritten link they changed', async () => {
  const fixture = wikiFixture();
  const changeSetId = await linkedPages(fixture, undefined, INSERTIONS);
  // A word changed next to the rewritten link, and an alias given to the rewritten connection link.
  await renameBackoff(fixture, (material) => material.replace('间隔见 [[指数退避|指数退避]]', '间隔参见 [[指数退避|指数退避]]')
    .replace('- [[指数退避]] — related', '- [[指数退避|退避算法]] — related'));
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(new Set(undo.skipped), new Set(['see-also', 'link-backoff']), 'the edits are reported');
  assert.deepEqual(new Set(undo.undone), new Set(['retry', 'backoff', 'read-backoff']));
  const kept = fixture.vault.files.get(A)!;
  assert.ok(kept.includes('间隔参见 [[指数退避|指数退避]]。'), 'the edited text is left as it is');
  assert.ok(kept.includes('- [[指数退避|退避算法]] — related'), 'the changed link is left as it is');
  assert.ok(!kept.includes('读 [指数退避]'), 'the untouched task is removed');
});

test('a new note is undone after undo took text out of it, though Obsidian has not indexed the note again yet', async () => {
  const fixture = wikiFixture();
  // The new note links to the other one, and so does what the same change set appended to it.
  const changeSetId = await linkedPages(fixture, undefined, [
    { id: 'retry-more', kind: 'append-section', target: RETRY, reason: 'r', sources: [A], confidence: 'high', heading: '补充', text: `退避上限见 [[${WIKI}/退避]]。`, requires: ['retry'] },
    INSERTIONS[0]!
  ]);
  await renameBackoff(fixture);
  assert.ok(fixture.vault.files.get(RETRY)!.includes('退避上限见 [[指数退避]]。'));
  indexAsUndoFindsIt(fixture);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, []);
  assert.deepEqual(new Set(undo.undone), new Set(['retry', 'backoff', 'retry-more', 'see-also']));
  assert.equal(fixture.vault.exists(RETRY), false, 'the new note goes to the trash once what was appended to it is gone');
});

test('inserted text is undone after undo restored a property of the same note, though Obsidian has not indexed it again yet', async () => {
  const fixture = wikiFixture();
  const material = fixture.vault.serialize({ tangrow_kind: 'literature' }, `Evidence in ${A}.\n`);
  // Properties are written out again whole, as Obsidian's frontmatter update does.
  Object.assign(fixture.vault, {
    async processFrontMatter(path: string, update: (fields: Record<string, unknown>) => void, unchanged?: (content: string) => boolean) {
      const content = fixture.vault.files.get(path)!;
      if (unchanged && !unchanged(content)) return false;
      const { fields, body } = fixture.vault.split(content);
      const next = { ...(fields ?? {}) };
      update(next);
      fixture.vault.files.set(path, fixture.vault.serialize(next, body));
      return true;
    }
  });
  // The property, written last, is undone first and makes the properties shorter: the inserted text moves up.
  const changeSetId = await linkedPages(fixture, undefined, [
    INSERTIONS[0]!, INSERTIONS[2]!,
    { id: 'status', kind: 'set-property', target: A, reason: 'r', sources: [A], confidence: 'high', key: 'tangrow_status', value: 'read-and-linked' }
  ]);
  await renameBackoff(fixture);
  indexAsUndoFindsIt(fixture);
  const undo = await fixture.engine.undo(changeSetId);
  assert.deepEqual(undo.skipped, []);
  assert.deepEqual(new Set(undo.undone), new Set(['retry', 'backoff', 'see-also', 'read-backoff', 'status']));
  assert.equal(fixture.vault.files.get(A), material);
});

test('a chosen material the user leaves out of the preview takes the answer hint with it', async () => {
  const fixture = wikiFixture();
  for (const path of [A, B]) fixture.addMaterial(path);
  const provider = scriptedProvider(
    (data) => {
      assert.equal(data.includes(`Evidence in ${B}`), false, 'B was unchecked');
      return { topics: [classifier([A], { newTitle: '重试策略' })] };
    },
    (data) => {
      assert.equal(data.includes(HINT), false, 'the answer may repeat B, so it does not go along');
      assert.equal(data.includes('focus-hint'), false);
      return compiled([A], '固定间隔');
    }
  );
  let first = true;
  const result = await fixture.run(provider.provider, { scope: [A, B], focus: HINT, preview: async () => {
    const omit = first ? new Set([B]) : new Set<string>();
    first = false;
    return { send: true, omit };
  } });
  assert.equal(result.status, 'ready');
  assert.equal(provider.calls, 2);
});

test('acceptance 11: the conversation and the review share one proposal; checks made in one apply from the other, and only accepted changes land', async () => {
  const fixture = wikiFixture();
  for (const path of [A, B]) fixture.addMaterial(path);
  const provider = scriptedProvider(
    () => ({ topics: [classifier([A, B], { newTitle: '重试策略' }), classifier([B], { newTitle: '退避' })] }),
    () => compiled([A, B], '随机退避降低峰值'),
    () => compiled([B], '退避的效果')
  );
  const { proposal } = await fixture.run(provider.provider, { scope: [A, B] });
  assert.ok(proposal);
  const engine = fixture.engine;
  const id = proposal.proposal.id;
  const [keep, skip] = proposal.proposal.changes;
  assert.ok(keep && skip);
  // Checked in the conversation's block; the review reads the same checked items.
  engine.check(id, new Set([keep.id]));
  assert.deepEqual([...engine.checkedItems(id)!], [keep.id]);
  // Applied from the review with what it reads.
  const applied = await engine.apply(id, engine.checkedItems(id)!);
  assert.deepEqual(applied.summary.done, [keep.id]);
  assert.ok(fixture.vault.exists(keep.target));
  assert.equal(fixture.vault.exists(skip.target), false, 'the unchecked page is not written');
  assert.equal(engine.checkedItems(id), undefined, 'what is left starts from the risk defaults again');
  // The conversation reads the same state from the run records.
  const { changeSetSummary } = await import('../src/chat-runs');
  const left = engine.proposal(id);
  assert.deepEqual(left?.proposal.changes.map((change) => change.id), [skip.id]);
  assert.deepEqual(engine.changeSets().map(changeSetSummary).map((set) => [set.done, set.undone, set.targets]), [[1, false, [keep.target]]]);
});

test('acceptance 12: an interrupted apply resumes from the fixed content after the conversation is deleted, without the model; undo keeps a hand-edited page', async () => {
  const fixture = wikiFixture();
  for (const path of [A, B]) fixture.addMaterial(path);
  const provider = scriptedProvider(
    () => ({ topics: [classifier([A, B], { newTitle: '重试策略' }), classifier([B], { newTitle: '退避' })] }),
    () => compiled([A, B], '随机退避降低峰值'),
    () => compiled([B], '退避的效果')
  );
  const { proposal } = await fixture.run(provider.provider, { scope: [A, B] });
  assert.ok(proposal);
  const usage = fixture.engine.usageSummary().total;

  // The conversation that held the run.
  const { ChatSessions } = await import('../src/chat-sessions');
  const { memoryChatStore } = await import('../src/chat-store');
  const sessions = new ChatSessions({
    store: () => memoryChatStore(), askChat: async () => ({ state: 'cancelled' }), read: async () => null, allowed: () => () => true,
    exists: () => true, kind: () => '', t: (source) => source, describeError: String,
    organize: async () => ({ state: 'proposal', proposalId: proposal.proposal.id })
  });
  const session = sessions.create();
  await sessions.runTask(session, { task: 'wiki-compile', path: null, name: 'A · B', title: 't', scope: [A, B] });

  // Obsidian closes right after the first page is written, before that write is registered.
  const save = fixture.vault.saveRecord;
  fixture.vault.saveRecord = async (record) => {
    if (fixture.vault.writes === 1) { fixture.freeze(); throw new Error('Simulated crash'); }
    return save(record);
  };
  const ids = proposal.proposal.changes.map((change) => change.id);
  await assert.rejects(fixture.engine.apply(proposal.proposal.id, new Set(ids)), /Simulated crash/u);
  assert.equal(fixture.vault.writes, 1);

  // Deleting the conversation does not touch recovery.
  await sessions.remove(session);
  assert.equal(sessions.list().length, 0);
  fixture.restart();
  const resumed = await fixture.engine.recover();
  assert.equal(resumed.length, 1);
  assert.equal(provider.calls, 3, 'recovery never calls the model');
  assert.deepEqual(fixture.engine.usageSummary().total, usage, 'nothing more is billed');
  const targets = proposal.proposal.changes.map((change) => change.target);
  for (const path of targets) assert.ok(fixture.vault.exists(path), path);
  assert.equal(fixture.vault.writes, targets.length, 'no page is written twice');
  const entry = fixture.engine.changeSets()[0]!;
  assert.equal(entry.record.state, 'applied');

  // The user edits one page by hand; undo leaves it and lists it.
  const edited = targets[0]!;
  fixture.vault.files.set(edited, `${fixture.vault.files.get(edited)!}\n我的补充\n`);
  const undone = await fixture.engine.undo(entry.record.id);
  assert.deepEqual(undone.skipped, [proposal.proposal.changes[0]!.id]);
  assert.match(fixture.vault.files.get(edited)!, /我的补充/u);
  assert.equal(fixture.vault.exists(targets[1]!), false);
  const { changeSetSummary } = await import('../src/chat-runs');
  assert.deepEqual(changeSetSummary(fixture.engine.changeSets()[0]!).skippedItems, [{ kind: 'create-note', target: edited }]);
});
