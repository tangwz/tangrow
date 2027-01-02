import assert from 'node:assert/strict';
import test from 'node:test';
import { ViewElement } from './fixtures/bot-view';
import { build } from 'esbuild';
import type { App } from 'obsidian';

const bundle = await build({
  stdin: { contents: `
    export { mountMainReceipt } from './src/bot/view/pile';
    export { mountMainReceipts } from './src/bot/view/main-receipts';
    export { fixture } from './tests/pile-fixture';
    export { createMockApp } from './tests/obsidian-mock';
  `, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'node', alias: { obsidian: './tests/obsidian-mock.ts' },
  define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('../src/bot/view/pile') & typeof import('../src/bot/view/main-receipts')
  & typeof import('./pile-fixture') & typeof import('./obsidian-mock') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

async function setup(plain = false) {
  const app = owner.exports.createMockApp();
  app.metadataCache.getFirstLinkpathDest = link => app.vault.getMarkdownFiles()
    .find(file => file.path === link || file.path === link + '.md' || file.basename === link) ?? null;
  for (let n = 1; n <= 6; n++) app.vault.seedFile('Inbox/Idea ' + n + '.md', '---\ntangrow_kind: capture\n---\nIdea ' + n);
  app.vault.seedFile('Work/Launch.md', 'Launch');
  if (plain) for (const name of ['Plain', 'Another']) app.vault.seedFile('Inbox/' + name + '.md', name);
  return { app, ...await owner.exports.fixture(app as unknown as App, plain) };
}

test('authorized preparation → one approval per card → six captures together → individual and reverse undo', async () => {
  const { pile, decisions, undos, host, app } = await setup();
  assert.equal(pile.total, 4);
  assert.equal(app.vault.getMarkdownFiles().length, 7);
  const first = pile.current!;
  assert.equal(first.kind, 'card');
  const run = pile.decide(first, true, [{ id: first.card.id, body: 'My words' }]);
  await pile.decide(first, true);
  await run;
  await pile.decide(first, true);
  assert.equal(decisions.length, 1);
  assert.match((await host.read('Cards/Limits.md'))!, /My words/u);
  assert.match((await host.read('Cards/Limits.md'))!, /tangrow_origin: "?ai/u);
  await pile.decide(pile.current!, false);
  assert.ok(!host.exists('Cards/Timing.md'));
  await pile.decide(pile.current!, true);
  const batch = pile.current!;
  assert.equal(batch.kind, 'filing');
  assert.equal(batch.rows.length, 6);
  assert.ok(batch.rows.every(row => !row.checked));
  for (const row of batch.rows) pile.choose(batch, row, true);
  const note = batch.rows[0]!.changes.find(change => change.kind === 'create-note')!;
  await pile.decide(batch, true, [{ id: note.id, body: 'My budget' }]);
  assert.match((await host.read('Work/Budget.md'))!, /My budget/u);
  assert.equal(pile.current, undefined);
  assert.equal(new Set(pile.receipts.map(row => row.id)).size, 3);
  assert.equal(pile.receipts[2]!.count, 6);
  await pile.undo(pile.receipts[0]);
  assert.ok(!host.exists('Cards/Limits.md') && host.exists('Cards/Queues.md') && host.exists('Work/Budget.md'));
  await pile.undo();
  await pile.undo();
  assert.deepEqual(undos, [0, 2, 1].map(index => pile.receipts[index]!.id));
  assert.equal(app.vault.getMarkdownFiles().length, 7);
  for (let n = 1; n <= 6; n++) assert.doesNotMatch((await host.read('Inbox/Idea ' + n + '.md'))!, /processed/u);
});

test('ordinary notes start unchecked and only link to an existing project, skip causes no write', async () => {
  const { pile, host } = await setup(true);
  while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  const item = pile.current!;
  assert.equal(item.kind, 'filing');
  assert.equal(item.rows.length, 8);
  const plain = item.rows.filter(row => row.plain);
  assert.equal(plain.length, 2);
  for (const row of plain) {
    assert.equal(row.checked, false);
    assert.equal(row.changes.length, 1);
    assert.equal(row.changes[0]?.kind, 'set-property');
  }
  await pile.decide(item, false);
  assert.equal(pile.receipts.length, 0);
  assert.equal(await host.read('Inbox/Plain.md'), 'Plain');
});

test('undo skips an edited card and expired credentials, continuing through the rest', async () => {
  const { pile, app, bridge, undos, host } = await setup();
  while (pile.current?.kind === 'card') await pile.decide(pile.current, true);
  await pile.decide(pile.current!, false);
  const edited = app.vault.getMarkdownFiles().find(file => file.path === 'Cards/Timing.md')!;
  edited.content += 'Changed';
  bridge.canUndo = id => id !== pile.receipts[2]!.id;
  await pile.undo();
  assert.equal(undos.length, 2);
  assert.equal(pile.receipts[1]?.state, 'kept');
  assert.ok(!host.exists('Cards/Limits.md') && host.exists('Cards/Timing.md') && host.exists('Cards/Queues.md'));
});

test('revocation and failed decisions cannot advance the pile or apply a different item', async () => {
  const { pile, bridge, decisions } = await setup();
  const first = pile.current!;
  bridge.available = () => false;
  await pile.decide(first, true);
  assert.equal(decisions.length, 0);
  bridge.available = () => true;
  bridge.decide = async () => { throw new Error('stale'); };
  await pile.decide(first, true);
  assert.equal(pile.current, first);
  assert.equal(pile.error, 'decision');
  assert.equal(pile.busy, false);
});

test('marked drafts stop preparation at ten and rejected versions do not resurface', async () => {
  const { cardDraftStatus } = await import('../src/bot/pile');
  assert.equal(cardDraftStatus(9, false), 'ready');
  assert.equal(cardDraftStatus(10, false), 'rewrite-first');
  assert.equal(cardDraftStatus(11, false), 'rewrite-first');
  assert.equal(cardDraftStatus(0, true), 'already-seen');
});

test('an expired next item does not trap earlier receipts and a paused item is never counted', async () => {
  const { pile, bridge, host } = await setup();
  await pile.decide(pile.current!, true);
  bridge.decide = async () => ({ changeSetId: 'paused', summary: { done: [], paused: [{ id: 'card-2' }] } });
  await pile.decide(pile.current!, true);
  assert.equal(pile.error, 'paused');
  assert.equal(pile.receipts.length, 1);
  bridge.available = () => false;
  await pile.undo();
  assert.ok(!host.exists('Cards/Limits.md'));
  assert.equal(pile.receipts[0]?.state, 'undone');
});

test('skip an expired card proposal locally and recheck the remaining filing batch', async () => {
  const { pile, bridge, decisions } = await setup();
  const expired = pile.current!;
  bridge.available = id => id !== expired.proposalId;
  await pile.decide(expired, true);
  assert.equal(pile.current, expired);
  await pile.decide(expired, false);
  assert.equal(pile.current?.kind, 'filing');
  assert.equal(pile.available, true);
  assert.deepEqual(decisions, []);
  await pile.decide(pile.current!, false);
  assert.equal(decisions.length, 1);
});

function receiptRoot() {
  const root = Object.assign(new ViewElement(), { ownerDocument: { activeElement: null } });
  const create = root.createDiv.bind(root);
  root.createDiv = options => {
    const box = create(options);
    return Object.assign(box, { contains: (node: ViewElement) => box.all().includes(node) });
  };
  return root;
}

test('main receipt waits for the last decision, stays unique, tracks undo, and unsubscribes on navigation', async () => {
  const { pile } = await setup();
  const root = receiptRoot();
  const source = Object.assign(new EventTarget(), { todayReview: pile as typeof pile | undefined });
  const off = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'en');
  await pile.decide(pile.current!, true);
  await pile.decide(pile.current!, false);
  await pile.decide(pile.current!, true);
  assert.equal(root.text, '');
  await pile.decide(pile.current!, false);
  source.dispatchEvent(new Event('change'));
  assert.equal(root.children.length, 1);
  assert.match(root.text, /Yesterday’s notes · Filing skipped/);
  assert.doesNotMatch(root.text, /Yesterday’s notes are ready/);
  root.all().find(e => e.text === 'See details')!.click();
  await pile.undo(pile.receipts[0]);
  assert.equal(root.all().filter(e => e.tag === 's').length, 1);
  await pile.undo();
  assert.match(root.text, /All changes undone/);
  assert.ok(!root.all().some(e => e.text === 'Undo'));
  source.todayReview = undefined;
  source.dispatchEvent(new Event('change'));
  assert.equal(root.text, '');
  off();
  source.todayReview = pile;
  source.dispatchEvent(new Event('change'));
  pile.refresh();
  assert.equal(root.text, '');
});

test('a paused decision does not hide a written card or claim the whole review succeeded', async () => {
  const { pile, bridge, host } = await setup();
  await pile.decide(pile.current!, true);
  bridge.decide = async ({ selected }) => selected.length
    ? { changeSetId: 'paused', summary: { done: [], paused: [{ id: 'card-2' }] } } : null;
  await pile.decide(pile.current!, true);
  while (pile.current) await pile.decide(pile.current, false);
  const root = receiptRoot();
  const source = Object.assign(new EventTarget(), { todayReview: pile });
  const off = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'en');
  assert.match(root.text, /Some changes are paused/);
  assert.doesNotMatch(root.text, /Captures filed/);
  assert.doesNotMatch(root.text, /Yesterday’s notes are ready/);
  root.all().find(e => e.text === 'See details')!.click();
  assert.match(root.text, /Cards\/Limits.md/);
  assert.equal(root.querySelectorAll('.tangrow-bot-pile-row').length, 1);
  root.all().find(e => e.text === 'Undo')!.click();
  assert.ok(pile.busy);
  await new Promise<void>(resolve => {
    const stop = pile.subscribe(() => { if (!pile.busy) { stop(); resolve(); } });
  });
  assert.ok(!host.exists('Cards/Limits.md'));
  assert.match(root.text, /All changes undone/);
  off();
});

test('skipping a retryable filing does not claim the whole batch is ready or resubmit the capture', async () => {
  const { pile, bridge, host } = await setup();
  await pile.decide(pile.current!, true);
  while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  const capture = filing.rows[1]!;
  const before = await host.read(capture.path);
  pile.choose(filing, capture, true);
  const selections: string[][] = [];
  bridge.decide = async ({ selected }) => {
    selections.push(selected);
    return selected.length ? { changeSetId: 'locked', retryable: true,
      summary: { done: [], paused: selected.map(id => ({ id })) } } : null;
  };
  await pile.decide(filing, true);
  assert.equal(pile.retryCheckpoint, 'locked');
  await pile.decide(filing, false);
  assert.deepEqual(selections, [capture.changes.map(change => change.id), []]);
  assert.equal(await host.read(capture.path), before);
  const root = receiptRoot();
  const source = Object.assign(new EventTarget(), { todayReview: pile });
  const off = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'zh-CN');
  assert.doesNotMatch(root.text, /理好了|都有了去处/);
  assert.match(root.text, /昨天的笔记 · 已跳过归档/);
  assert.match(root.text, /新建了 1 张卡片。/);
  assert.deepEqual(root.querySelectorAll('button').map(e => e.text), ['看看', '撤销']);
  off();
});

test('a blocked capture mark leaves only the confirmed card in the main summary', async () => {
  const { pile, host } = await setup();
  await pile.decide(pile.current!, true);
  while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  const capture = filing.rows[1]!;
  const before = await host.read(capture.path);
  pile.choose(filing, capture, true);
  host.processFrontMatter = async () => false;
  await pile.decide(filing, true);
  assert.equal(await host.read(capture.path), before);
  assert.equal(pile.error, 'paused');
  assert.deepEqual(pile.receipts.map(row => row.kind), ['card']);
  const root = receiptRoot();
  const source = Object.assign(new EventTarget(), { todayReview: pile });
  const off = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'zh-CN');
  assert.match(root.text, /部分改动已暂停/);
  assert.doesNotMatch(root.text, /速记|都有了去处|昨天的笔记理好了/);
  assert.match(root.text, /新建了 1 张卡片。/);
  assert.deepEqual(root.querySelectorAll('button').map(e => e.text), ['看看', '撤销']);
  off();
});

test('partial filing shows the created note that undo removes even when marking failed', async () => {
  const { pile, host } = await setup();
  await pile.decide(pile.current!, true);
  while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  pile.choose(filing, filing.rows[0]!, true);
  host.processFrontMatter = async () => false;
  await pile.decide(filing, true);
  assert.ok(host.exists('Work/Budget.md'));
  assert.doesNotMatch((await host.read('Inbox/Idea 1.md'))!, /tangrow_processed_at/);
  const root = receiptRoot();
  const source = Object.assign(new EventTarget(), { todayReview: pile });
  const off = owner.exports.mountMainReceipt(root as unknown as HTMLElement, source as unknown as import('../src/bot/piles').Piles, () => 'en');
  root.all().find(e => e.text === 'See details')!.click();
  assert.match(root.text, /Some changes are paused/);
  assert.match(root.text, /Created note: Work\/Budget.md/);
  assert.doesNotMatch(root.text, /Capture destinations \(0\)|Captures filed: 0|Inbox\/Idea|Draft text/);
  root.querySelectorAll('.tangrow-bot-pile-row')[1]!.querySelectorAll('button')[0]!.click();
  assert.ok(pile.busy);
  await new Promise<void>(resolve => {
    const stop = pile.subscribe(() => { if (!pile.busy) { stop(); resolve(); } });
  });
  assert.ok(!host.exists('Work/Budget.md'));
  assert.match(root.text, /Filing undone/);
  assert.ok(host.exists('Cards/Limits.md'));
  assert.match(root.text, /New cards: 1. Filing undone/);
  assert.doesNotMatch(root.text, /Filing partially applied|All changes undone/);
  const card = root.querySelectorAll('.tangrow-bot-pile-row')[0]!;
  assert.match(card.text, /Cards\/Limits.md/);
  assert.equal(card.querySelectorAll('button')[0]?.text, 'Undo');
  off();
});

test('a late filing receipt keeps the main feed at the end unless reading older messages', async () => {
  const { pile } = await setup();
  while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  pile.choose(filing, filing.rows[0]!, true);
  await pile.decide(filing, true);
  assert.ok(pile.reviewed);
  for (const late of [false, true]) for (const scrollTop of [200, 25]) {
    const feed = Object.assign(new ViewElement(), { clientHeight: 100, scrollTop });
    Object.defineProperty(feed, 'scrollHeight', { get: () => feed.text ? 420 : 300 });
    feed.createDiv = () => {
      const child = receiptRoot();
      feed.children.push(child);
      return child;
    };
    const piles = Object.assign(new EventTarget(), { todayReview: late ? undefined : pile, choice: true });
    const off = owner.exports.mountMainReceipts(feed as unknown as HTMLElement, { piles } as unknown as import('../src/bot/entry').Bot,
      { language: () => 'en' } as import('../src/bot/host').ViewHost, key => key);
    await new Promise(resolve => setImmediate(resolve));
    if (late) {
      assert.equal(feed.text, '');
      piles.todayReview = pile;
      piles.dispatchEvent(new Event('change'));
    }
    assert.match(feed.text, /Yesterday’s notes are ready/);
    assert.match(feed.text, /Captures filed: 1/);
    assert.deepEqual(feed.querySelectorAll('button').map(e => e.text), ['See details', 'Undo']);
    assert.equal(feed.scrollTop, scrollTop === 200 ? 420 : scrollTop);
    off();
  }
});

test('no completion receipt for skipped or partially paused work', async () => {
  for (const paused of [false, true]) {
    const { pile, bridge } = await setup();
    if (paused) {
      await pile.decide(pile.current!, true);
      bridge.decide = async () => ({ changeSetId: 'paused', summary: { done: [], paused: [{ id: 'card-2' }] } });
      await pile.decide(pile.current!, true);
    }
    while (pile.current) await pile.decide(pile.current, false);
    assert.equal(pile.reviewed, false);
  }
});

async function journalPile() {
  const fixture = await setup();
  fixture.host.allowTaskEdit = () => false; // Owner host, with no task edit permission.
  const { bridge, runtime, prepared } = fixture;
  let next = 0;
  bridge.decide = async ({ proposalId, selected, edits }) => !selected.length ? null : runtime.applyPile({
    prepared: prepared.find(entry => entry.proposal.id === proposalId)!, selected, edits,
    checkpoint: 'review-' + ++next, valid: () => true
  });
  return fixture;
}

function captureUndo(host: Awaited<ReturnType<typeof setup>>['host']) {
  type Row = import('../src/engine/journal').JournalEvent;
  const sent: string[] = [];
  const queue = Object.assign(async () => {}, {
    token: 'grant',
    make: (event: Row['event']) => ({
      id: crypto.randomUUID().slice(0, 8), path: 'Bot log/2026-12-26.md', grant: 'grant', event,
      day: '2026-12-26', time: '12:00:00.000'
    }),
    send: async (row: Row) => { sent.push(row.event); }
  });
  host.journal = () => queue;
  return sent;
}

test('two cards and six captures log one undo per decision across restart, never memory events', async () => {
  const { pile, host, runtime } = await journalPile();
  while (pile.current?.kind === 'card') await pile.decide(pile.current, pile.receipts.length < 2);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  for (const row of filing.rows) pile.choose(filing, row, true);
  await pile.decide(filing, true);
  const sent = captureUndo(host);
  await pile.undo(pile.receipts[0]);
  assert.deepEqual(sent, ['cardUndo']);
  runtime.load(runtime.toJSON());
  await runtime.recover();
  await pile.undo();
  await pile.undo();
  runtime.load(runtime.toJSON());
  await runtime.recover();
  assert.deepEqual(sent, ['cardUndo', 'filingUndo', 'cardUndo']);
});

test('a skipped card has no undo event and a partially reverted filing does not claim full undo', async () => {
  const { pile, host, app } = await journalPile();
  while (pile.current?.kind === 'card') await pile.decide(pile.current, !pile.receipts.length);
  const filing = pile.current!;
  assert.equal(filing.kind, 'filing');
  for (const row of filing.rows) pile.choose(filing, row, true);
  await pile.decide(filing, true);
  for (const path of ['Cards/Limits.md', 'Work/Budget.md']) {
    app.vault.getMarkdownFiles().find(file => file.path === path)!.content += 'Changed';
  }
  const sent = captureUndo(host);
  await pile.undo();
  assert.deepEqual(sent, ['filingPartialUndo']);
});

test('an interrupted filing waits for recovery and never logs under a replacement grant', async () => {
  for (const revoke of [false, true]) {
    const { pile, host, runtime } = await journalPile();
    while (pile.current?.kind === 'card') await pile.decide(pile.current, false);
    const filing = pile.current!;
    assert.equal(filing.kind, 'filing');
    for (const row of filing.rows) pile.choose(filing, row, true);
    await pile.decide(filing, true);
    const sent = captureUndo(host);
    const save = host.saveRecord.bind(host);
    host.saveRecord = async record => {
      if (record.state === 'undone') throw Error('interrupted');
      await save(record);
    };
    await assert.rejects(runtime.undo(pile.receipts[0]!.id), /interrupted/);
    assert.deepEqual(sent, []);
    host.saveRecord = save;
    if (revoke) host.journal!()!.token = 'replacement';
    runtime.load(runtime.toJSON());
    await runtime.recover();
    await runtime.recover();
    assert.deepEqual(sent, revoke ? [] : ['filingUndo']);
  }
});
