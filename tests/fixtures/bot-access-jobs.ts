import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { IDBFactory } from 'fake-indexeddb';
import { budget, dailyUsage } from '../../src/bot/budget';
import { drafts } from '../../src/bot/drafts';
import { createBot } from '../../src/bot/entry';
import type { BotHost } from '../../src/bot/host';
import { changeFollowUps, type Ledger } from '../../src/bot/storage/follow-up';
import { readBatches } from '../../src/bot/storage/piles';
import { parseTaskDisplay } from '../../src/task-display';

// The organizing engine is only enabled in the owner build.
const bundle = await build({
  entryPoints: ['src/engine/background-organize.ts'], bundle: true, write: false, format: 'cjs', platform: 'node',
  alias: { obsidian: './tests/obsidian-mock.ts' }, define: { __TANGROW_OWNER_BUILD__: 'true' }
});
const owner = { exports: {} as typeof import('../../src/engine/background-organize') };
new Function('module', bundle.outputFiles[0]!.text)(owner);

const day = '2026-12-25';
const path = 'Work/Plan.md';
const route = { id: 'chosen', recipient: 'local', model: 'test', label: 'Example', isDefault: true };
const usage = { input: 2, output: 3 };
type Job = 'organizing' | 'brief preparation task' | 'tagged task' | 'assignment' | 'check-in';
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function ledger(host: BotHost) {
  let value: Ledger | undefined;
  await changeFollowUps(host, stored => { value = stored; });
  return value;
}

async function fixture(job: Job) {
  const db = new IDBFactory();
  const local = new Map<string, unknown>();
  const state = { quiet: true, vault: 'original', connection: { ...route }, excluded: false, calls: 0, edits: 0 };
  const exclusions = () => ({ aiExcludedFolders: state.excluded ? ['Work'] : [] });
  const now = new Date(2026, 11, 25, 10);
  const notes = [
    { path, modified: new Date(2026, 11, 24, 10).getTime(), fields: { tangrow_kind: 'literature' } },
    { path: 'Other/Plan.md', modified: 1 }
  ];
  let line = '- [ ] Outline the launch' + (job === 'tagged task' ? ' #bot' : job === 'check-in' ? ' 📅 2026-12-20' : ' ⏳ 2026-12-25');
  const tasks = () => [{ path, text: line.slice(6), line: 0, done: false }];
  let producers = Promise.resolve();
  const host: BotHost = {
    ownerTrial: true, today: () => day, vaultId: () => state.vault, databases: () => db,
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ ...state.connection }],
    automatic: { desktop: () => true, quiet: () => state.quiet, now: () => now, watch: () => () => {} },
    index: () => ({ ready: true, projects: [], tasks: tasks(), notes, original: () => line, laterTag: 'later', exclusions: exclusions() }),
    taskItems: () => tasks().map(row => ({
      ...row, key: path, label: row.text, noteName: 'Plan', status: ' ', pending: false, modified: 1,
      display: parseTaskDisplay(row.text), projects: [], areas: [], inSortScope: false
    })),
    note: file => ({ fields: notes.find(n => n.path === file)?.fields, exclusions: exclusions(), revision: 'one' }),
    read: async file => ({
      fields: host.note(file)?.fields ?? null,
      body: file === path ? line + (job === 'organizing' ? '\nA launch outline makes dependencies visible.' : '') : ''
    }),
    assignment: {
      destination: tag => ({ overview: path, inbox: 'Inbox', tag }), overview: async () => line,
      async apply(action, _, current) {
        assert.ok(current());
        if (action.kind === 'start') {
          assert.equal(action.patch.original, line);
          state.edits++;
          line = action.patch.after;
        } else {
          assert.equal(action.kind, 'verify');
          assert.equal(action.patch.after, line);
        }
      }
    },
    pile: {
      preparing(work) {
        const next = producers.then(work);
        producers = next.then(() => {}, () => {});
        return next;
      },
      exclusive: work => work(), prepare: owner.exports.prepareBackgroundProposal, exclusions, language: () => 'en',
      settings: () => ({ inboxFolder: 'Inbox', cardFolder: 'Cards', taskOverviewPath: '' }),
      destinations: () => [], avoidNames: () => [], exists: file => notes.some(n => n.path === file),
      resolveLink: link => notes.find(n => n.path === link + '.md')?.path ?? null,
      checkpoint: () => undefined, canUndo: () => false, undo: async () => assert.fail(),
      apply: async () => { state.edits++; return assert.fail(); }
    },
    request: async (_, __, dispatch) => {
      await dispatch();
      state.calls++;
      return { usage, json: { order: [1], planToday: [], prepare: [1] } };
    }
  };
  const bot = createBot(host)!;
  const confirm = async (folders = ['Work', 'Other']) => {
    assert.ok(await bot.confirm(await bot.review(), { folders, memory: false, log: false, connection: route.id },
      false, job === 'check-in', { pile: job === 'organizing', proactive: job === 'brief preparation task', autoTag: job === 'tagged task' }));
  };
  await confirm();
  bot.start();
  await bot.delegate.restore();
  await bot.briefs.restore();
  await producers;
  if (job === 'check-in') {
    assert.equal((await ledger(host))?.count, 0);
    assert.ok(bot.followUps.visible);
  }
  if (job === 'brief preparation task') {
    assert.equal(await bot.briefs.refresh(true), 'prepared');
    assert.ok(bot.briefs.page(true)?.visible[0]?.prepare);
  }
  assert.equal(state.calls, Number(job === 'brief preparation task'));
  state.quiet = false;
  const original = { ...host, vaultId: () => 'original' };
  return { host, original, bot, state, confirm, db, drain: () => producers };
}

interface Change {
  name: string;
  apply(f: Fixture): void | Promise<void>;
  abort: 'all' | 'automatic' | 'none';
  report: boolean;
  local: boolean;
}

// A route changes independently of the stored selection. Local check-ins never use it.
const changes: Change[] = [
  { name: 'unchanged', apply() {}, abort: 'none', report: true, local: true },
  { name: 'revoked', apply: f => f.host.saveLocal('tangrow-bot-v1', null), abort: 'none', report: false, local: false },
  { name: 'confirmed again', apply: f => f.confirm(), abort: 'all', report: false, local: false },
  ...(['id', 'model', 'recipient'] as const).map(field => ({
    name: 'changed ' + field, apply(f: Fixture) { f.state.connection[field] = 'other'; }, abort: 'none' as const, report: true, local: true
  })),
  { name: 'narrowed', apply: f => f.confirm(['Other']), abort: 'all', report: false, local: false },
  { name: 'excluded', apply(f) { f.state.excluded = true; f.bot.followUps.invalidate(); }, abort: 'none', report: true, local: false },
  { name: 'paused', apply: f => f.bot.briefs.setActive(false), abort: 'automatic', report: true, local: false },
  { name: 'stopped', apply: f => f.bot.stop(), abort: 'all', report: true, local: false },
  { name: 'removed', apply: f => f.bot.remove(), abort: 'all', report: false, local: false },
  { name: 'switched vault', apply(f) { f.state.vault = 'next'; }, abort: 'none', report: false, local: false }
];

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function checkJob(job: Exclude<Job, 'check-in'>, change: Change, sent: boolean) {
  const f = await fixture(job);
  const { bot, host, state, original } = f;
  const automatic = job !== 'assignment';
  const delivered = change.name === 'unchanged' || !automatic && change.name === 'paused';
  // A new consent can start a fresh run for a note the previous run never sent.
  const restarted = job === 'organizing' && !sent && change.name === 'confirmed again';
  const reached = barrier(), resume = barrier();
  const calls: { automatic: boolean; original: boolean }[] = [];
  let signal: AbortSignal | undefined;
  host.request = async (_, request, dispatch, background) => {
    signal ??= request.signal;
    const send = async () => {
      await dispatch();
      calls.push({ automatic: !!background, original: signal === request.signal });
    };
    if (sent) await send();
    reached.release();
    await resume.wait;
    if (!sent) await send();
    return { usage, json: job === 'organizing'
      ? { cards: [{ title: 'Launch', body: 'Draft received.', confidence: 'high', reason: 'Useful' }] }
      : { action: 'finish', complete: true, missing: '', blocks: [{ text: 'Draft received.', evidence: [] }] } };
  };
  const run = async () => {
    if (job === 'organizing') return bot.piles.tick();
    if (automatic) return bot.proactive.tick();
    const row = bot.delegate.candidates('Outline')[0];
    assert.ok(row);
    const plan = await bot.delegate.preview('Outline the launch', row);
    const decision = plan.decide('once', []);
    if (delivered) assert.equal((await decision).draft?.state, 'returned');
    else await assert.rejects(decision);
  };
  const work = run();
  try {
    await Promise.race([reached.wait, work.then(() => assert.fail('request was never reached'))]);
    assert.ok(signal && !signal.aborted);
    assert.equal((await budget(original, day)).used, Number(sent && automatic));
    await change.apply(f);
    assert.equal(signal.aborted, change.abort === 'all' || change.abort === 'automatic' && automatic);
    resume.release();
    await work;
    await f.drain();
    assert.deepEqual(calls, sent || delivered || restarted ? [{ automatic, original: !restarted }] : []);
    assert.equal(state.edits, Number(!automatic));
    assert.equal(bot.delegate.unread, Number(job !== 'organizing' && delivered));
    assert.equal(bot.piles.screens.length, Number(job === 'organizing' && (delivered || restarted)));
    if (change.name === 'removed') {
      assert.deepEqual(await f.db.databases(), []);
      return;
    }
    if (change.name === 'switched vault') assert.equal((await budget(host, day)).used, 0);
    const used = Number(automatic && (sent || delivered || restarted));
    assert.equal((await budget(original, day)).knowledge, job === 'organizing' ? used : 0);
    const reported = Number(used && (change.report || restarted));
    assert.deepEqual(await dailyUsage(original, day), { used, reported, tokens: reported ? 5 : undefined });
    if (job === 'organizing') {
      assert.equal((await readBatches(original)).flatMap(b => b.prepared).length, Number(delivered || restarted));
    } else {
      const saved = (await drafts(original)).items;
      assert.deepEqual(saved.map(d => [d.state, d.outcome?.blocks[0]?.text]),
        delivered ? [['returned', 'Draft received.']] : automatic && !sent ? [] : [['decision', undefined]]);
    }
  } finally {
    resume.release();
    bot.stop();
  }
}

async function checkLocal(change: Change) {
  const f = await fixture('check-in');
  const { bot, state, original } = f;
  try {
    const before = await ledger(original);
    assert.ok(before?.rows.length);
    const opened = barrier();
    f.host.databases = () => { opened.release(); return f.db; };
    const pending = bot.followUps.poll();
    await Promise.race([opened.wait, pending.then(() => assert.fail('the scan never reached storage'))]);
    await change.apply(f);
    await pending;
    assert.equal(state.calls, 0);
    assert.equal(bot.followUps.question?.title, change.local ? 'Outline the launch' : undefined);
    if (change.name === 'removed') {
      assert.deepEqual(await f.db.databases(), []);
      return;
    }
    const after = await ledger(original);
    if (change.local) assert.equal(after?.count, 1);
    else assert.deepEqual(after, before);
    assert.equal((await budget(original, day)).used, 0);
  } finally { bot.stop(); }
}

export function registerJobCases() {
  test('split receipts and undo require the current tag even after approval', async t => {
    const { host, bot } = await fixture('assignment');
    t.after(() => bot.stop());
    const row = bot.delegate.candidates('Outline')[0]!;
    const port = host.assignment!;
    const index = host.index;
    const apply = port.apply;
    let rows = [row.original];
    host.index = () => ({
      ...index(), tasks: rows.map((raw, line) => ({ path, line, done: false, text: raw.slice(6) })),
      original: task => rows[task.line]
    });
    port.overview = async () => rows.join('\n');
    port.retained = () => true;
    port.apply = async (action, destination, current) => {
      if (action.kind !== 'split' && action.kind !== 'undo-split') return apply(action, destination, current);
      assert.ok(current());
      rows = action.kind === 'split' ? [row.original, ...action.lines] : [row.original];
    };
    host.request = async (_, __, dispatch) => {
      await dispatch();
      return { usage, json: { tasks: ['Collect notes', 'Write summary'] } };
    };
    const { group } = await (await bot.splits.preview(row)).approve();
    assert.deepEqual(bot.splits.receipts().map(g => g.id), [group.id]);
    bot.delegate.rename('helper');
    assert.deepEqual(bot.splits.receipts(), []);
    await assert.rejects(bot.splits.undo(group));
    assert.equal(rows.length, 3);
    bot.delegate.rename('bot');
    assert.deepEqual(bot.splits.receipts().map(g => g.id), [group.id]);
    await bot.splits.undo(group);
    assert.deepEqual(rows, [row.original]);
  });
  for (const change of changes) {
    test('local check-in during ledger read · ' + change.name, () => checkLocal(change));
    for (const job of ['organizing', 'brief preparation task', 'tagged task', 'assignment'] as const) {
      // Both handoff boundaries for these three cases are covered by bot-pile-plan.
      if (job === 'organizing' && ['paused', 'stopped', 'excluded'].includes(change.name)) continue;
      for (const sent of [false, true]) {
        test(job + (sent ? ' awaiting reply · ' : ' before dispatch · ') + change.name, () => checkJob(job, change, sent));
      }
    }
  }
}
