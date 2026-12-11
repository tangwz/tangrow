import assert from 'node:assert/strict';
import test from 'node:test';
import type { App, CachedMetadata, HeadingCache, Pos, ReferenceCache } from 'obsidian';
import { buildWorkbenchCards } from '../src/card-report-data';
import { ContextLoader } from '../src/engine/context';
import { ObsidianKnowledgeIndex } from '../src/engine/obsidian-knowledge';
import { createProvider } from '../src/engine/providers/factory';
import type { Provider } from '../src/engine/providers/types';
import { initialSelection, reviewItems } from '../src/engine/review-model';
import { EngineRuntime } from '../src/engine/runtime';
import { CONNECT_CARD_BUDGET, connectCardContext, createConnectCardTask, hubHeading } from '../src/engine/tasks/connect-card';
import { contextResolver } from '../src/engine/tasks/shared';
import type { EngineHost } from '../src/engine/types';
import type { ValidationHost } from '../src/engine/validate';
import { ReportSource } from '../src/report-source';
import { DEFAULT_SETTINGS } from '../src/types';
import { createMockApp, getFrontMatterInfo, parseYaml, TFile } from './obsidian-mock';

const SOURCE = 'Cards/Retry operation identities.md';
const CARD = 'Cards/Retry operation receipts.md';
const OTHER_CARD = 'Cards/Retry operation recovery.md';
const HUB = 'Topics/Recoverable workflows.md';
const OTHER_HUB = 'Topics/Recovery cases.md';
const PRIVATE = 'Cards/Retry operation secrets.md';
const UNRELATED = 'Topics/Recipes.md';
const PLAIN = 'Notes/Retry operation logs.md';
const NOW = new Date(2026, 11, 10, 12).getTime();
const EXCLUSIONS = { supportFolder: DEFAULT_SETTINGS.supportFolder, archiveFolder: DEFAULT_SETTINGS.archiveFolder };

const NOTES = {
  [SOURCE]: '---\ntangrow_kind: card\n---\n# Retry operation identities\n\nStable identities make retries safe.\n\n## Sources\n\n- [[Notes/Retry operation logs]]\n',
  [CARD]: '---\ntangrow_kind: card\n---\n# Retry operation receipts\n\nA receipt records whether the original write finished.\n',
  [OTHER_CARD]: '---\ntangrow_kind: card\n---\n# Retry operation recovery\n\nInspect state before repeating a write.\n',
  [HUB]: '---\ntangrow_kind: hub\n---\n# Recoverable workflows\n\n## Mechanisms\n\n- [[Cards/Retry operation receipts]]\n\n## Questions\n\nThis private hub prose is never sent.\n',
  [OTHER_HUB]: '---\ntangrow_kind: hub\n---\n# Recovery cases\n\n## Cases\n\n- [[Cards/Retry operation recovery]]\n',
  [PRIVATE]: '---\ntangrow_kind: card\ntangrow_ai: false\n---\nDo not disclose this card body.\n',
  [UNRELATED]: '---\ntangrow_kind: hub\n---\n# Recipes\n\n## Ingredients\n\nUnrelated private instructions.\n',
  [PLAIN]: '# Retry operation logs\n\nExample logs.\n'
};

function split(content: string) {
  const info = getFrontMatterInfo(content);
  return info.exists ? { fields: parseYaml(info.frontmatter), body: content.slice(info.contentStart) } : { fields: null, body: content };
}

/** Supplies Obsidian metadata for the ATX headings and WikiLinks used in these fixtures. */
function metadataFor(file: TFile): CachedMetadata {
  const { fields, body } = split(file.content);
  const bodyOffset = file.content.length - body.length;
  const bodyLine = file.content.slice(0, bodyOffset).split('\n').length - 1;
  const links: ReferenceCache[] = [];
  const headings: HeadingCache[] = [];
  let offset = bodyOffset;
  for (const [index, line] of body.split('\n').entries()) {
    const position = (from: number, to: number): Pos => ({
      start: { line: bodyLine + index, col: from, offset: offset + from },
      end: { line: bodyLine + index, col: to, offset: offset + to }
    });
    const heading = /^(#{1,6}) (.+)$/u.exec(line);
    if (heading) headings.push({ heading: heading[2]!, level: heading[1]!.length, position: position(0, line.length) });
    for (const match of line.matchAll(/\[\[([^|\]]+)(?:\|([^\]]+))?\]\]/gu)) {
      links.push({ link: match[1]!, original: match[0], displayText: match[2] ?? match[1]!, position: position(match.index, match.index + match[0].length) });
    }
    offset += line.length + 1;
  }
  return { ...(fields ? { frontmatter: fields } : {}), headings, links };
}

function fixture(extra: Record<string, string> = {}) {
  const app = createMockApp();
  const files = new Map(Object.entries({ ...NOTES, ...extra }).map(([path, content]) => [path, app.vault.seedFile(path, content)]));
  const resolveFile = (link: string) => {
    const linkPath = `${link.replace(/\.md$/iu, '')}.md`;
    return files.get(linkPath) ?? [...files.values()].find((file) => file.name === linkPath) ?? null;
  };
  const metadataCache = Object.assign(app.metadataCache, { getFirstLinkpathDest: resolveFile, getFileCache: metadataFor, resolvedLinks: {} });
  const obsidian = app as unknown as App;
  const knowledge = new ObsidianKnowledgeIndex(obsidian);
  const report = new ReportSource(obsidian);
  const locale = 'en';
  const host: EngineHost & ValidationHost = {
    read: async (path) => files.get(path)?.content ?? null,
    split,
    exists: (path) => files.has(path),
    resolveLink: (link) => resolveFile(link)?.path ?? null,
    replace: async (path, expected, next) => {
      const file = files.get(path);
      if (!file || file.content !== expected) return false;
      await app.vault.process(file, () => next);
      return true;
    },
    saveRecord: (record) => runtime.saveRecord(record),
    create: async () => { assert.fail('Connecting never creates notes'); },
    processFrontMatter: async () => { assert.fail('Connecting never changes properties'); },
    serialize: () => { assert.fail('Connecting never serializes properties'); },
    trash: async () => { assert.fail('Undoing a connection never trashes a note'); }
  };
  let id = 0;
  const runtime = new EngineRuntime({ host, persist: async () => undefined, notify: () => undefined, now: () => NOW,
    canUse: () => true, device: () => 'test-device', id: () => `id-${++id}`, locale: () => locale });
  const refreshIndex = () => {
    metadataCache.resolvedLinks = Object.fromEntries([...files].map(([path, file]) => [path,
      Object.fromEntries((metadataFor(file).links ?? []).flatMap(({ link }) => {
        const target = resolveFile(link)?.path;
        return target ? [[target, 1]] : [];
      }))
    ]));
    knowledge.invalidate();
    report.markLinksResolved();
  };
  const workbench = async () => {
    refreshIndex();
    const { records, linksReady } = await report.collectKnowledge(DEFAULT_SETTINGS);
    assert.equal(linksReady, true);
    return buildWorkbenchCards(records, DEFAULT_SETTINGS, linksReady, NOW).workspace;
  };
  const generate = async (json: unknown, omit?: Set<string>, real?: Provider) => {
    refreshIndex();
    const selection = await connectCardContext({ path: SOURCE, resolveLink: host.resolveLink }, {
      loader: new ContextLoader(host), index: knowledge.ready(), exclusions: EXCLUSIONS, budget: CONNECT_CARD_BUDGET, omit
    });
    let prompt = '';
    const provider: Provider = real ?? { id: 'anthropic', generate: async ({ messages }) => {
      prompt = messages.map(({ content }) => content).join('\n');
      return { json, usage: { input: 100, output: 20 } };
    } };
    const stored = await runtime.run({ task: createConnectCardTask({ selection, source: SOURCE, locale }), plan: selection.plan, provider });
    return { stored, selection, prompt };
  };
  const contents = () => Object.fromEntries([...files].map(([path, file]) => [path, file.content]));
  return { files, runtime, workbench, generate, contents, processed: app.vault.processedPaths };
}

const CONNECTION = { path: CARD, relation: 'supports', reason: 'A receipt makes the previous write observable.', confidence: 'high' };
const MEMBERSHIP = { path: HUB, section: 'Mechanisms', reason: 'This card explains one recovery mechanism.', confidence: 'high' };

test('applying a card connection lowers the workbench awaiting count and leaves both hubs and the linked card unchanged', async () => {
  const state = fixture();
  const before = await state.workbench();
  assert.ok(before.rows.find(({ note }) => note.path === SOURCE)?.groups.has('isolated'));
  const { stored } = await state.generate({ connections: [CONNECTION], hub: MEMBERSHIP });
  assert.ok(stored);
  assert.deepEqual(state.contents(), NOTES, 'the proposal has not touched any note');
  assert.deepEqual(stored.proposal.changes.map(({ kind, target }) => [kind, target]), [['add-connection', SOURCE], ['append-section', HUB]]);
  const [connection] = stored.proposal.changes;
  assert.deepEqual([...initialSelection(reviewItems(stored))], [connection!.id], 'hub membership requires an explicit check');
  const result = await state.runtime.apply(stored.proposal.id, new Set([connection!.id]));
  assert.deepEqual(result.summary, { done: [connection!.id], paused: [] });
  assert.deepEqual(state.processed, [SOURCE]);
  const after = await state.workbench();
  assert.equal(after.counts.isolated, before.counts.isolated - 1);
  assert.equal(after.reasonedEdges, before.reasonedEdges + 1);
  const row = after.rows.find(({ note }) => note.path === SOURCE)!;
  assert.deepEqual(row.outgoing.map(({ path, relation, reason }) => [path, relation, reason]), [[CARD, 'supports', CONNECTION.reason]]);
  const { [SOURCE]: changed, ...rest } = state.contents();
  assert.match(changed!, /## Connections\n\n- \[\[Cards\/Retry operation receipts(?:\|[^\]]+)?\]\] — supports: A receipt makes the previous write observable\. <!-- tangrow:change:/u);
  assert.deepEqual(rest, Object.fromEntries(Object.entries(NOTES).filter(([path]) => path !== SOURCE)));
  await state.runtime.undo(result.changeSetId);
  assert.deepEqual(state.contents(), NOTES);
  assert.equal((await state.workbench()).counts.isolated, before.counts.isolated);
});

test('selecting only hub membership appends within the chosen hub section and lowers the awaiting count', async () => {
  const state = fixture();
  const before = await state.workbench();
  const { stored, selection, prompt } = await state.generate({ connections: [CONNECTION], hub: MEMBERSHIP });
  assert.ok(stored);
  assert.deepEqual(state.contents(), NOTES);
  assert.ok(selection.plan.sources.some(({ path, role }) => path === HUB && role === 'candidate-hub'));
  assert.ok(selection.plan.sources.some(({ path, role }) => path === OTHER_HUB && role === 'candidate-hub'));
  assert.match(prompt, /Mechanisms/u);
  assert.match(prompt, /Questions/u);
  assert.doesNotMatch(prompt, /private hub prose|Unrelated private instructions|Do not disclose/u);
  const membership = stored.proposal.changes.find(({ kind }) => kind === 'append-section');
  assert.ok(membership);
  const result = await state.runtime.apply(stored.proposal.id, new Set([membership.id]));
  assert.deepEqual(result.summary, { done: [membership.id], paused: [] });
  assert.deepEqual(state.processed, [HUB]);
  const { [HUB]: changed, ...rest } = state.contents();
  assert.match(changed!, /## Mechanisms[\s\S]+\[\[Cards\/Retry operation identities(?:\|[^\]]+)?\]\][\s\S]+\n## Questions\n\nThis private hub prose is never sent\.\n$/u);
  assert.deepEqual(rest, Object.fromEntries(Object.entries(NOTES).filter(([path]) => path !== HUB)));
  const after = await state.workbench();
  assert.equal(after.counts.isolated, before.counts.isolated - 1);
  assert.equal(after.counts.inHub, before.counts.inHub + 1);
  assert.equal(after.edges, before.edges);
  await state.runtime.undo(result.changeSetId);
  assert.deepEqual(state.contents(), NOTES);
});

test('card connection output cannot write to self, omit choices, excluded notes, other roles or out-of-context hubs', async () => {
  const state = fixture();
  const { stored, selection } = await state.generate({
    connections: [CONNECTION, CONNECTION, ...[SOURCE, PRIVATE, OTHER_CARD].map((path) => ({ ...CONNECTION, path }))],
    hub: { ...MEMBERSHIP, path: UNRELATED, section: 'Ingredients' }
  }, new Set([OTHER_CARD]));
  assert.ok(stored);
  assert.ok(!selection.plan.sources.some(({ path }) => path === OTHER_CARD || path === PRIVATE || path === UNRELATED));
  assert.deepEqual(stored.proposal.changes.map((change) => [change.kind, change.target, change.sources]), [
    ['add-connection', SOURCE, [SOURCE, CARD]]
  ]);
  assert.deepEqual(state.contents(), NOTES);
  const noChanges = await state.generate({
    connections: [HUB, PLAIN, '../Outside.md'].map((path) => ({ ...CONNECTION, path })).concat([{ ...CONNECTION, relation: 'invented' }]),
    hub: { ...MEMBERSHIP, section: 'Invented section' }
  });
  assert.equal(noChanges.stored, null);
});

test('an already-linked card and an existing hub membership cannot be proposed again', async () => {
  const state = fixture();
  state.files.get(SOURCE)!.content += '\n## 关联\n\n- [[Cards/Retry operation receipts]] — 支撑：已有理由。\n';
  state.files.get(HUB)!.content += '\n- [[Cards/Retry operation identities]]\n';
  const withLinks = state.contents();
  const { stored } = await state.generate({ connections: [CONNECTION], hub: MEMBERSHIP });
  assert.equal(stored, null);
  assert.deepEqual(state.contents(), withLinks);
});

test('citing a card in Sources still allows a distinct card connection', async () => {
  const state = fixture();
  const source = state.files.get(SOURCE)!;
  const cited = `${source.content}- [[Cards/Retry operation receipts]]\n`;
  source.content = cited;
  const { stored } = await state.generate({ connections: [CONNECTION], hub: null });
  assert.ok(stored);
  const [change] = stored.proposal.changes;
  assert.equal(change?.kind, 'add-connection');
  const result = await state.runtime.apply(stored.proposal.id, new Set([change!.id]));
  assert.deepEqual(result.summary, { done: [change!.id], paused: [] });
  assert.ok(source.content.startsWith(cited), 'adding the connection preserves the existing Sources section');
  assert.match(source.content.slice(cited.length), /## Connections[\s\S]* — supports: A receipt makes the previous write observable\./u);
});

test('changing a linked card pauses the dependent connection while leaving an independent hub membership applicable', async () => {
  const state = fixture();
  const { stored } = await state.generate({ connections: [CONNECTION], hub: MEMBERSHIP });
  assert.ok(stored);
  const [connection, membership] = stored.proposal.changes;
  assert.ok(connection && membership);
  const card = state.files.get(CARD)!;
  const edited = `${card.content}\nI changed what this card argues.\n`;
  card.content = edited;
  const { summary } = await state.runtime.apply(stored.proposal.id, new Set([connection.id, membership.id]));
  assert.deepEqual(summary, { done: [membership.id], paused: [{ id: connection.id, reason: 'source-changed' }] });
  assert.deepEqual(state.processed, [HUB]);
  assert.equal(state.contents()[SOURCE], NOTES[SOURCE]);
  assert.equal(state.contents()[CARD], edited);
});

test('editing the selected hub after the proposal pauses only its append and preserves the edit', async () => {
  const state = fixture();
  const { stored } = await state.generate({ connections: [CONNECTION], hub: MEMBERSHIP });
  assert.ok(stored);
  const [connection, membership] = stored.proposal.changes;
  assert.ok(connection && membership);
  const hub = state.files.get(HUB)!;
  const edited = hub.content.replace('## Mechanisms', '## Historical examples');
  hub.content = edited;
  const { summary } = await state.runtime.apply(stored.proposal.id, new Set([connection.id, membership.id]));
  assert.deepEqual(summary, { done: [connection.id], paused: [{ id: membership.id, reason: 'conflict' }] });
  assert.deepEqual(state.processed, [SOURCE]);
  assert.equal(state.contents()[HUB], edited);
});

/** A JSON-mode reply as DeepSeek-style services return it: fenced, padded with prose, extra and missing fields. */
function deepseekReply(content: string): Provider {
  return createProvider({ preset: 'deepseek', baseUrl: '', model: 'deepseek-v4-pro', apiKey: 'sk-test-only' }, {
    transport: async (request) => {
      assert.equal(JSON.parse(request.body).response_format.type, 'json_object');
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 80 } }) };
    }
  });
}

test('a model reply adds the card to a hub section even with a fenced reply, a path without .md and a loose section title', async () => {
  const state = fixture();
  const reply = '好的，结果如下：\n```json\n' + JSON.stringify({
    connections: [],
    hub: { path: 'Topics/Recoverable workflows', section: '## mechanisms：', reason: '这张卡片讲的是「可恢复」的一种机制。', extra: '多余字段' },
    summary: '模型额外附带的说明'
  }) + '\n```';
  const { stored } = await state.generate(null, undefined, deepseekReply(reply));
  assert.ok(stored);
  assert.equal(stored.usage?.input, 900);
  const [membership, ...rest] = stored.proposal.changes;
  assert.deepEqual(rest, []);
  assert.equal(membership?.kind, 'append-section');
  assert.equal(membership.target, HUB);
  assert.equal(membership.kind === 'append-section' && membership.heading, 'Mechanisms');
  // A missing confidence reads as low, and a hub write is never more than medium.
  assert.equal(membership.confidence, 'low');
  assert.equal(membership.reason, '这张卡片讲的是「可恢复」的一种机制。');
  const result = await state.runtime.apply(stored.proposal.id, new Set([membership.id]));
  assert.deepEqual(result.summary, { done: [membership.id], paused: [] });
  assert.match(state.contents()[HUB]!, /## Mechanisms\n\n- \[\[Cards\/Retry operation receipts\]\]\n- \[\[Cards\/Retry operation identities(?:\|[^\]]+)?\]\][^\n]*\n[\s\S]*## Questions/u);
  await state.runtime.undo(result.changeSetId);
  assert.deepEqual(state.contents(), NOTES);
});

test('connection paths the model wrote by title or without .md resolve only to candidates in the context', async () => {
  const state = fixture();
  const { stored } = await state.generate({
    connections: [
      { path: 'Cards/Retry operation receipts', relation: 'extends', reason: 'Receipts record the outcome.', confidence: 'high' },
      { path: 'Retry operation secrets', relation: 'supports', reason: 'Opted-out card, never a target.', confidence: 'high' },
      { path: 'Recipes', relation: 'related', reason: 'Not a candidate card.', confidence: 'high' }
    ],
    hub: { path: 'Recovery cases.md', section: 'Unknown section', reason: 'No such section.', confidence: 'high' }
  });
  assert.ok(stored);
  assert.deepEqual(stored.proposal.changes.map(({ kind, target }) => [kind, target]), [['add-connection', SOURCE]]);
  const [connection] = stored.proposal.changes;
  assert.ok(connection?.kind === 'add-connection' && connection.link.startsWith('[[Cards/Retry operation receipts'));
});

test('a link shown inside code is not a connection, so the card it names is still a candidate', async () => {
  const source = NOTES[SOURCE].replace('Stable identities make retries safe.\n', 'Stable identities make retries safe.\n\n```md\n- [[Cards/Retry operation receipts]]\n```\n\nWrite `[[Cards/Retry operation recovery]]` to link. %% [[Topics/Recovery cases]] %%\n');
  const state = fixture({ [SOURCE]: source });
  const { selection } = await state.generate({ connections: [], hub: null });
  const paths = selection.notes.map((note) => note.path);
  assert.ok(paths.includes(CARD), paths.join(', '));
  assert.ok(paths.includes(OTHER_CARD), paths.join(', '));
  // Inline code that shows a comment opener does not hide a real link after it.
  const shown = NOTES[SOURCE].replace('Stable identities make retries safe.\n', 'Write `%%` or `<!--` for comments. See [[Cards/Retry operation receipts]].\n');
  const linked = await fixture({ [SOURCE]: shown }).generate({ connections: [], hub: null });
  assert.ok(!linked.selection.notes.some((note) => note.path === CARD), 'a linked card is not proposed again');
});

test('cards excluded from AI do not take the places of cards that can be sent', async () => {
  const hidden = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`Cards/Retry operation identities stable retries ${index + 1}.md`,
    `---\ntangrow_kind: card\ntangrow_ai: false\n---\n# Retry operation identities stable retries ${index + 1}\n\nStable identities make retries safe. Stable identities make retries safe.\n`]));
  const state = fixture(hidden);
  const { selection } = await state.generate({ connections: [], hub: null });
  const paths = selection.notes.map((note) => note.path);
  assert.ok(paths.includes(CARD), paths.join(', '));
  assert.ok(!paths.some((path) => path.startsWith('Cards/Retry operation identities stable')), paths.join(', '));
});

test('a hub heading that really ends in a colon is matched as written before the colon is dropped', () => {
  assert.equal(hubHeading('Mechanisms:', 'Mechanisms:\nQuestions', 'en'), 'Mechanisms:');
  assert.equal(hubHeading('Mechanisms:', 'Mechanisms\nMechanisms:', 'en'), 'Mechanisms:');
  assert.equal(hubHeading('## mechanisms：', 'Mechanisms\nQuestions', 'en'), 'Mechanisms');
  assert.equal(hubHeading('Mechanisms', 'Mechanisms:\nQuestions', 'en'), null);
  assert.equal(hubHeading('', 'Questions', 'en'), 'Cards');
  // The writer matches headings case-insensitively, so headings differing only in case are ambiguous.
  assert.equal(hubHeading('Mechanisms', 'mechanisms\nMechanisms', 'en'), null);
});

test('hubs excluded from AI do not take the places of hubs that can be sent', async () => {
  const hidden = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`Topics/A hidden hub ${index + 1}.md`,
    `---\ntangrow_kind: hub\ntangrow_ai: false\n---\n# Hidden hub ${index + 1}\n\n## Cards\n\n- [[Cards/Retry operation receipts]]\n`]));
  const state = fixture(hidden);
  const { selection } = await state.generate({ connections: [], hub: null });
  const paths = selection.notes.map((note) => note.path);
  assert.ok(paths.includes(HUB), paths.join(', '));
  assert.ok(!paths.some((path) => path.startsWith('Topics/A hidden hub')), paths.join(', '));
});

test('exact candidate paths win over case-insensitive matches, and a case collision resolves to nothing', () => {
  const plan = { sources: [{ path: 'Cards/Retry.md', revision: 'a' }, { path: 'Cards/retry.md', revision: 'b' }], targets: [] };
  const resolve = contextResolver(plan);
  assert.equal(resolve('Cards/Retry.md'), 'Cards/Retry.md');
  assert.equal(resolve('Cards/retry'), 'Cards/retry.md');
  assert.equal(resolve('cards/RETRY'), null);
  assert.equal(contextResolver({ sources: [{ path: 'Cards/Only.md', revision: 'a' }], targets: [] })('cards/only'), 'Cards/Only.md');
});
