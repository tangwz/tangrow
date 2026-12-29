import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createBot } from '../../src/bot/entry';
import type { BotHost, PilePort } from '../../src/bot/host';
import { readBriefs } from '../../src/bot/storage/briefs';
import type { Authorization, Grants } from '../../src/bot/store';

Object.assign(globalThis, { IDBKeyRange });

export const accessKey = 'tangrow-bot-v1';
export const question = { thread: 'main', goal: 'Find the outline', selected: [] };
const journal = 'Journal/Yesterday.md';
const task = 'Work/List.md';

// Consent and evidence selection need the organizing capability, but neither
// should prepare or apply a card while the user is reviewing access.
export function idlePile(exclusions: PilePort['exclusions'], exists: PilePort['exists'], taskOverviewPath: string): PilePort {
  return {
    preparing: work => work(), exclusive: work => work(), exclusions, exists,
    settings: () => ({ cardFolder: 'Cards', inboxFolder: 'Inbox', taskOverviewPath }),
    destinations: () => [], avoidNames: () => [], resolveLink: () => null,
    language: () => 'en', canUndo: () => false, checkpoint: () => undefined, undo: async () => assert.fail(),
    prepare: async () => assert.fail(), apply: async () => assert.fail()
  };
}

export async function accessFixture(t: TestContext, folders: string[] = [], follow = false) {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const files = new Map([
    [task, '- [ ] Draft outline 📅 2026-12-25'], ['Work/Part/Outline.md', 'Outline source'],
    [journal, '## Review\n**Three things for tomorrow**\n- New folder marker'],
    ['Extra/Note.md', 'Second folder marker'], ['Work/Overview.md', '# Tasks'],
    ['Helper/Bot memory.md', '## Your rules\n- Prefer mornings'],
    ['Helper/Bot log/2026-12-24.md', '## What happened today\n- Reviewed estimate']
  ]);
  const connection = { id: 'custom', label: 'Offline', model: 'one', recipient: 'here', isDefault: true };
  const state = { vault: 'original', quiet: false };
  const watchers = new Set<() => void>();
  const exclusions = { supportFolder: 'Helper', aiExcludedFolders: [] as string[] };
  const sent: string[] = [];
  const signals: AbortSignal[] = [];
  const foreground: string[] = [];
  const reads: string[] = [];
  const host: BotHost = {
    ownerTrial: true, vaultId: () => state.vault, databases: () => db, today: () => '2026-12-25',
    loadLocal: key => structuredClone(local.get(key)), saveLocal: (key, value) => local.set(key, structuredClone(value)),
    connections: () => [{ ...connection }], yesterdayJournal: () => journal,
    index: () => ({
      ready: true, laterTag: 'later', exclusions, projects: [],
      notes: [...files.keys()].map(path => ({ path, modified: 1 })),
      tasks: [{ path: task, line: 0, text: files.get(task)!.slice(6), done: false }],
      original: row => files.get(row.path)
    }),
    note: path => files.has(path) ? { revision: '1', exclusions } : null,
    read: async path => { reads.push(path); return { fields: null, body: files.get(path)! }; },
    memory: {
      path: date => date ? 'Helper/Bot log/' + date + '.md' : 'Helper/Bot memory.md',
      read: async path => files.get(path) ?? null, folder: async () => {}, receipts: () => [],
      submit: async () => assert.fail(), undo: async () => assert.fail(), log: async () => assert.fail()
    },
    automatic: {
      now: () => new Date(2026, 11, 25, 9), quiet: () => state.quiet, desktop: () => true,
      watch(tick) { watchers.add(tick); return () => { watchers.delete(tick); }; }
    },
    request: async (_, req, dispatch, background) => {
      await dispatch();
      req.signal.throwIfAborted();
      const input = req.messages[0]!.content;
      if (background) { signals.push(req.signal); sent.push(input); }
      else foreground.push(input);
      const json = Object.hasOwn(req.schema.properties ?? {}, 'order') ? { order: [1], planToday: [1], firstTask: 1, firstStep: 'Open the outline' }
        : { action: 'finish', complete: true, blocks: [{ text: 'Found it' }], missing: '' };
      return { usage: { input: 2, output: 1 }, json };
    }
  };
  const bot = createBot(host)!;
  t.after(() => bot.stop());
  const choice = { connection: connection.id, memory: true, log: true, folders };
  async function confirm(patch: Partial<Grants> = {}, automatic = true) {
    const next = { ...(bot.grants ?? choice), ...patch };
    assert.ok(await bot.confirm(await bot.review(next), next, automatic, follow));
  }
  await confirm();
  reads.length = 0;
  const saved = () => host.loadLocal(accessKey) as Authorization;
  // The old vault's records must be checked even when the controller can no longer display them.
  const originalHost = { ...host, vaultId: () => 'original' };
  const stored = () => readBriefs(originalHost);
  const pulse = () => watchers.forEach(tick => tick());
  async function lookup(background = false, remember = true) {
    const q = bot.questions;
    const plan = await q.prepare(question);
    assert.equal(plan.kind, 'folders');
    const turn = await q.send(plan, { folders: ['Journal'], remember, background });
    assert.equal(turn.outcome?.state, 'done');
    assert.equal(!!turn.change, remember);
    return turn;
  }
  function enableAssignments() {
    host.assignment = {
      destination: tag => ({ tag, overview: 'Work/Overview.md', inbox: 'Inbox' }),
      overview: async path => files.get(path) ?? null,
      apply: async (action, _, valid) => {
        assert.ok(valid());
        if (action.kind === 'start') files.set(action.patch.path, action.patch.after);
      }
    };
  }
  async function extendAgain() {
    // Questions with a saved folder go straight to lookup. A main-thread assignment
    // still offers additional folders, without changing the task quoted in the brief.
    enableAssignments();
    const before = bot.grants!;
    const card = await bot.delegate.preview('Summarize the notes');
    const result = await card.decide('always', ['Extra']);
    assert.equal(result.draft?.state, 'returned');
    assert.deepEqual(bot.grants?.folders, [...before.folders, 'Extra']);
    assert.deepEqual(bot.grants?.backgroundFolders, before.backgroundFolders ?? before.folders);
  }
  return { bot, host, state, connection, exclusions, sent, signals, foreground, reads, saved, stored, originalHost, pulse,
    confirm, lookup, enableAssignments, extendAgain };
}

export type AccessFixture = Awaited<ReturnType<typeof accessFixture>>;

// Block exactly one handoff. Even an aborted provider may resolve, so the
// caller has to discard a stale answer independently of cancellation.
export async function suspend(t: TestContext, f: AccessFixture, point: 'dispatch' | 'reply', start: () => void) {
  const request = f.host.request!;
  let signal: AbortSignal | undefined;
  let resume!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  t.after(resume);
  let returned = false;
  f.host.request = async (...args) => {
    f.host.request = request;
    try {
      if (point === 'dispatch') { signal = args[1].signal; await wait; }
      const result = await request(...args);
      if (point === 'reply') { signal = args[1].signal; await wait; }
      return result;
    } finally { returned = true; }
  };
  start();
  await t.waitFor(() => assert.ok(signal), { interval: 1 });
  return {
    signal: signal!,
    async finish() {
      resume();
      await t.waitFor(() => assert.ok(returned), { interval: 1 });
      await settle();
    }
  };
}

// fake-indexeddb advances transactions on successive turns, independent of wall time.
export async function settle() {
  for (let i = 0; i < 100; i++) await setImmediate();
}
