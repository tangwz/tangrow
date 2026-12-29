import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { AccessChanged } from '../src/bot/access';
import { createBot } from '../src/bot/entry';
import type { BotHost } from '../src/bot/host';

const question = { thread: 'main', goal: 'Who did I promise what this week?', selected: [] };

async function fixture(folders: string[]) {
  const local = new Map<string, unknown>();
  const db = new IDBFactory();
  const route = { id: 'fixture', model: 'stub', recipient: 'offline', label: 'Fixture', isDefault: true };
  const sent: string[] = [];
  const writes: string[] = [];
  const host: BotHost = {
    ownerTrial: true, vaultId: () => 'task11', databases: () => db, today: () => '2026-12-26',
    automatic: { now: () => new Date(2026, 11, 26, 7), quiet: () => true, desktop: () => true, watch: () => () => {} },
    loadLocal: key => structuredClone(local.get(key)),
    saveLocal: (key, data) => local.set(key, structuredClone(data)),
    connections: () => [route],
    index: () => ({
      ready: true, projects: [], tasks: [], original: () => undefined, laterTag: 'later', exclusions: {},
      notes: ['Work/Amber.md', 'Other/Birch.md'].map(path => ({ path, modified: 1 }))
    }),
    note: () => ({ exclusions: {} }),
    read: async () => ({ fields: null, body: 'promise' }),
    assignment: {
      destination: tag => ({ overview: 'Work/Tasks.md', inbox: 'Inbox', tag }),
      overview: async () => null,
      apply: async action => { writes.push(action.kind); }
    },
    request: async (_, request, dispatch) => {
      await dispatch();
      sent.push(JSON.stringify(request.messages));
      const json = request.messages.length === 1 ? { action: 'look', calls: [{ tool: 'search', query: 'promise' }] }
        : { action: 'finish', complete: true, blocks: [{ text: 'Done' }] };
      return { json, usage: { input: 1, output: 1 } };
    }
  };
  const bot = createBot(host)!;
  const approve = async (paths: string[]) => {
    const review = await bot.review();
    assert.ok(await bot.confirm(review, { connection: route.id, folders: paths, memory: false, log: false }, true, true));
  };
  await approve(folders);
  return { bot, host, route, sent, writes, approve };
}

test('35 · reverting a question grant after restart also invalidates an open assignment preview', async () => {
  for (const background of [false, true]) {
    const { bot, host, sent, writes } = await fixture([]);
    const plan = await bot.questions.prepare(question);
    assert.equal(plan.kind, 'folders');
    assert.equal(sent.length, 0);
    const turn = await bot.questions.send(plan, { folders: ['Work'], remember: true, background });
    assert.equal(turn.outcome?.state, 'done');
    assert.equal(sent.length, 2);
    assert.match(sent[1]!, /Amber/);
    assert.doesNotMatch(sent[1]!, /Birch/);
    bot.stop();

    const reopened = createBot(host)!;
    const grants = reopened.grants!;
    assert.deepEqual(grants.folders, ['Work']);
    assert.deepEqual(grants.backgroundFolders ?? grants.folders, background ? ['Work'] : []);
    const preview = await reopened.delegate.preview('Prepare an outline');
    assert.deepEqual(preview.allowed.map(folder => folder.path), ['Work']);
    const receipt = reopened.questions.folderChange!;
    assert.equal(receipt.change, turn.change);
    assert.ok(reopened.questions.undo(receipt));
    await assert.rejects(preview.decide('always', ['Other'], false, true), AccessChanged);
    assert.deepEqual(writes, []);
    assert.equal(sent.length, 2);
    assert.deepEqual(reopened.grants!.folders, []);
    assert.equal((await reopened.questions.prepare(question)).kind, 'folders');
    assert.equal(reopened.briefs.consentChoice, true);
    assert.equal(reopened.followUps.choice, true);
    reopened.stop();
  }
});

test('37 · narrowing access or changing the recipient or model blocks the next pending dispatch', async () => {
  for (const change of ['folders', 'recipient', 'model'] as const) {
    const { bot, host, route, sent, approve } = await fixture(['Work', 'Other']);
    const request = host.request!;
    const attempts: string[] = [];
    host.request = async (...args) => {
      attempts.push(JSON.stringify(args[1].messages));
      if (attempts.length === 2) {
        if (change === 'folders') await approve(['Work']);
        else route[change] = 'replacement';
      }
      return request(...args);
    };
    const interrupted = await bot.questions.send(await bot.questions.prepare(question));
    assert.equal(attempts.length, 2);
    assert.match(attempts[1]!, /Birch/);
    assert.equal(sent.length, 1, change);
    assert.equal(interrupted.outcome?.state, change === 'folders' ? 'stopped' : 'excluded');
    if (change !== 'folders') {
      assert.equal(bot.authorized(), false);
      await assert.rejects(bot.questions.prepare(question), AccessChanged);
      await approve(['Work']);
    }
    const fresh = await bot.questions.send(await bot.questions.prepare(question));
    assert.equal(fresh.outcome?.state, 'done');
    assert.equal(sent.length, 3);
    assert.match(sent[2]!, /Amber/);
    assert.doesNotMatch(sent[2]!, /Birch/);
    bot.stop();
  }
});
