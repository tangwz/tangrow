import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import type { App } from 'obsidian';
import type { BotHost, PilePort, ViewHost } from '../src/bot/host';
import { candidates } from '../src/bot/pile-preparation';
import { ViewElement } from './fixtures/bot-view';

const bundle = await build({
  stdin: { contents: `
    export { mountMainReceipt, mountReviews } from './src/bot/view/pile';
    export { fixture } from './tests/pile-fixture';
    export { createMockApp } from './tests/obsidian-mock';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: './tests/obsidian-mock.ts' },
  define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('../src/bot/view/pile') & typeof import('./pile-fixture') & typeof import('./obsidian-mock') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

test('25 · at ten AI drafts the review panel asks for rewrites while filing still runs', () => {
  const fields = { tangrow_kind: 'card', tangrow_origin: 'ai' };
  const notes = Array.from({ length: 9 }, (_, i) => ({ path: 'Cards/' + i + '.md', fields, modified: 0 }));
  const host = {
    index: () => ({ notes, exclusions: {} }),
    automatic: { now: () => new Date(120_000) }
  } as unknown as BotHost;
  const port = {
    settings: () => ({ cardFolder: 'Cards', inboxFolder: 'Inbox', taskOverviewPath: '' }),
    destinations: () => [], avoidNames: () => []
  } as unknown as PilePort;
  const plan = () => candidates(host, port, {
    version: 1, folders: ['Cards', 'Inbox'], connection: 'custom', recipient: 'fixture', model: 'test', memory: false, log: false
  }, {
    scope: 'test', from: '1970-01-01', through: '1970-01-01',
    items: [{ path: 'Inbox/New.md', modified: 0, card: true, filing: true }]
  });
  const before = plan();
  assert.deepEqual(before.jobs.map(job => job.task), ['distill-cards', 'para-file']);
  const root = new ViewElement();
  const reviews = Object.assign(new EventTarget(), { screens: [], rewrite: before.rewrite });
  assert.equal(before.rewrite, undefined);
  const ui: Partial<ViewHost> = { language: () => 'en' };
  const release = owner.exports.mountReviews(root as unknown as HTMLElement, reviews as unknown as import('../src/bot/piles').Piles,
    ui as ViewHost, key => key, () => assert.fail());
  assert.doesNotMatch(root.text, /Rewrite three cards first/);
  notes.push({ path: 'Cards/9.md', fields, modified: 0 });
  const { jobs, rewrite } = plan();
  assert.deepEqual(jobs.map(job => job.task), ['para-file']);
  assert.ok(rewrite);
  assert.equal(rewrite.count, 10);
  assert.equal(new Set(rewrite.paths).size, 3);
  assert.ok(rewrite.paths.every(path => notes.some(note => note.path === path)));
  reviews.rewrite = rewrite;
  reviews.dispatchEvent(new Event('change'));
  assert.match(root.text, /Rewrite three cards first/);
  assert.match(root.text, /10 AI drafts/);
  release();
});

async function review(mixed: boolean) {
  const app = owner.exports.createMockApp();
  const { vault } = app;
  app.metadataCache.getFirstLinkpathDest = link => vault.getMarkdownFiles()
    .find(file => file.path === link || file.path === link + '.md' || file.basename === link) ?? null;
  vault.seedFile('Work/Launch.md', 'Launch');
  for (let n = 1; n <= 6; n++) vault.seedFile('Inbox/Idea ' + n + '.md', '---\ntangrow_kind: "capture"\n---\nIdea ' + n);
  if (mixed) {
    vault.seedFile('Inbox/Plain.md', 'Original\n');
    vault.seedFile('Inbox/Another.md', '---\ntangrow_kind: "note"\ncustom: "untouched"\n---\nAnother\n');
  }
  const snapshot = () => Object.fromEntries(vault.getMarkdownFiles().map(f => [f.path, f.content]));
  const original = snapshot();
  const { pile, host } = await owner.exports.fixture(app as unknown as App, mixed);
  // The shared fixture proposes three cards. Keep only two for the grouped receipt.
  while (pile.current?.kind === 'card') {
    await pile.decide(pile.current, !mixed && pile.receipts.length < 2);
    assert.equal(pile.error, undefined);
  }
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  return { vault, original, snapshot, pile, filing, host };
}

test('26 · applying mixed destinations only links ordinary notes, and undo retains a later body edit', async () => {
  const { vault, original, snapshot, pile, filing, host } = await review(true);
  assert.equal(filing.rows.length, 8);
  const plain = filing.rows.filter(row => row.plain);
  assert.equal(plain.length, 2);
  for (const row of plain) {
    assert.equal(row.checked, false);
    assert.deepEqual(row.changes.map(c => c.kind === 'set-property' && c.key), ['tangrow_project']);
  }
  for (const row of filing.rows) pile.choose(filing, row, true);
  assert.deepEqual(snapshot(), original);
  await pile.decide(filing, true);
  assert.deepEqual(pile.receipts.map(r => [r.kind, r.count, r.state]), [['filing', 8, 'applied']]);
  const after = snapshot();
  assert.deepEqual(Object.keys(after).sort(), [...Object.keys(original), 'Work/Budget.md'].sort());
  assert.equal(after['Work/Launch.md'], original['Work/Launch.md']);
  for (const { path } of plain) {
    const { fields, body } = host.split(after[path]!);
    const source = host.split(original[path]!);
    assert.equal(body, source.body);
    assert.deepEqual(fields, { ...source.fields, tangrow_project: '[[Work/Launch|Launch]]' });
  }
  const edited = vault.getMarkdownFiles().find(f => f.path === 'Inbox/Plain.md')!;
  edited.content += 'Added by hand\n';
  await pile.undo();
  assert.deepEqual(snapshot(), { ...original, [edited.path]: original[edited.path] + 'Added by hand\n' });
});

test('63 · one chat receipt exposes two cards and one filing group, then undoes only the remaining untouched work', async () => {
  const { vault, snapshot, original, pile, filing } = await review(false);
  const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null } });
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    const box = create(options);
    return Object.assign(box, { contains: (node: ViewElement) => box.all().includes(node) });
  };
  const source = Object.assign(new EventTarget(), { todayReview: pile });
  const release = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'en');
  for (const row of filing.rows) pile.choose(filing, row, true);
  assert.equal(root.text, '');
  await pile.decide(filing, true);
  assert.equal(root.children.length, 1);
  root.all().find(el => el.text === 'See details')!.click();
  const rows = root.querySelectorAll('.tangrow-bot-pile-row');
  assert.deepEqual(rows.map(row => row.children[0]?.text), ['Cards/Limits.md', 'Cards/Timing.md', 'Capture destinations (6)']);
  const expected = snapshot();
  assert.ok(expected['Cards/Limits.md'] && expected['Cards/Timing.md'] && expected['Work/Budget.md']);
  for (const row of filing.rows) assert.match(expected[row.path]!, /tangrow_processed_at/);
  const undo = async (button: ViewElement) => {
    button.click();
    assert.ok(pile.busy);
    await new Promise<void>(resolve => {
      const off = pile.subscribe(() => { if (!pile.busy) { off(); resolve(); } });
    });
  };
  await undo(rows[0]!.querySelectorAll('button')[0]!);
  delete expected['Cards/Limits.md'];
  assert.deepEqual(snapshot(), expected);
  const edited = vault.getMarkdownFiles().find(f => f.path === 'Cards/Timing.md')!;
  edited.content += '\nLater edit';
  const kept = edited.content;
  await undo(root.querySelectorAll('.tangrow-bot-pile-actions')[0]!.all().find(el => el.text === 'Undo')!);
  assert.deepEqual(snapshot(), { ...original, [edited.path]: kept });
  assert.deepEqual(pile.receipts.map(r => r.state), ['undone', 'kept', 'undone']);
  assert.match(root.text, /Edited cards kept: 1/);
  release();
});
