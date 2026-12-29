import assert from 'node:assert/strict';
import test from 'node:test';
import { AccessChanged } from '../src/bot/access';
import { prepareBrief } from '../src/bot/brief';
import { dailyUsage } from '../src/bot/budget';
import { createBot } from '../src/bot/entry';
import { accessFixture, accessKey, question, settle, suspend, type AccessFixture } from './fixtures/bot-access-brief';
import { registerJobCases } from './fixtures/bot-access-jobs';
import { registerUiCases } from './fixtures/bot-access-ui-now';
import { registerWriteCases } from './fixtures/bot-access-writes';

type Change = (f: AccessFixture) => void | Promise<void>;
const changes = {
  revoke: f => f.host.saveLocal(accessKey, null),
  reconfirm: f => f.confirm(),
  connection: async f => {
    f.connection.id = 'another';
    await f.confirm({ connection: f.connection.id });
  },
  'only another id available': f => { f.connection.id = 'another'; },
  model: f => { f.connection.model = 'two'; },
  recipient: f => { f.connection.recipient = 'elsewhere'; },
  narrow: f => f.confirm({ folders: ['Work/Part'] }),
  exclude: f => { f.exclusions.aiExcludedFolders.push('Work'); },
  pause: f => f.bot.briefs.setActive(false),
  stop: f => f.bot.stop(),
  remove: f => f.bot.remove(),
  vault: f => { f.state.vault = 'other'; }
} satisfies Record<string, Change>;

// A lookup keeps its own foreground accounting. A pause affects only automatic work.
const lookupCases = {
  revoke: 'excluded', reconfirm: 'stopped', connection: 'stopped', model: 'excluded', recipient: 'excluded',
  'only another id available': 'excluded', narrow: 'stopped', exclude: 'excluded', pause: 'done',
  stop: 'stopped', remove: 'stopped', vault: 'excluded'
} as const satisfies Record<keyof typeof changes, string>;

for (const key of Object.keys(lookupCases) as (keyof typeof changes)[]) {
  for (const point of ['dispatch', 'reply'] as const) {
    test('main lookup · ' + key + ' before ' + point, async t => {
      const f = await accessFixture(t, ['Work']);
      const q = f.bot.questions;
      const plan = await q.prepare(key === 'narrow' ? question : { ...question, selected: ['Work/List.md'] });
      if (key === 'narrow') assert.equal(plan.kind, 'direct');
      let pending!: ReturnType<typeof q.send>;
      const hold = await suspend(t, f, point, () => { pending = q.send(plan); });
      await changes[key](f);
      const expected = lookupCases[key];
      assert.equal(hold.signal.aborted, expected === 'stopped');
      await hold.finish();
      const outcome = (await pending).outcome!;
      const sent = point === 'reply' || expected === 'done' ? 1 : 0;
      assert.equal(outcome.state, expected);
      assert.equal(outcome.requests, sent);
      assert.equal(f.foreground.length, sent);
      assert.deepEqual(outcome.blocks.map(b => b.text), expected === 'done' ? ['Found it'] : []);
      assert.equal((await dailyUsage(f.originalHost, f.host.today())).used, 0);
    });
  }
}

// Besides the scheduler-only checks, exercise the complete controller, with a
// real saved grant, live sources, an uncooperative provider and durable delivery.
const invalidations = {
  ...changes,
  'folder removed': f => f.confirm({ folders: [] }),
  'also background': async f => {
    const prior = f.saved().briefConsent;
    await f.lookup(true);
    assert.deepEqual(f.saved().folders, ['Journal']);
    assert.notEqual(f.saved().briefConsent, prior);
  },
  'time changed': f => f.bot.briefs.configure({ time: '10:00' }),
  'weekends changed': f => f.bot.briefs.configure({ weekends: false }),
  'brief off': f => f.bot.briefs.configure({ brief: false }),
  'automatic consent off': f => f.confirm({}, false),
  'memory off': f => f.confirm({ memory: false }),
  'log off': f => f.confirm({ log: false }),
  'undo latest addition': f => {
    assert.ok(f.bot.questions.undo(f.bot.questions.folderChange!));
    assert.deepEqual(f.bot.grants?.folders, []);
  },
  'second addition undone during preparation': async f => {
    await f.lookup();
    await f.extendAgain();
    assert.ok(f.bot.questions.undo(f.bot.questions.folderChange!));
    assert.deepEqual(f.bot.grants?.folders, ['Journal']);
  },
  'lookup plus another field': async f => {
    await f.lookup();
    f.host.saveLocal(accessKey, { ...f.saved(), log: false });
  },
  'lookup plus unknown field': async f => {
    await f.lookup();
    f.host.saveLocal(accessKey, { ...f.saved(), futureChoice: true });
  },
  'lookup plus unknown prior scope field': async f => {
    await f.lookup();
    const value = f.saved();
    f.host.saveLocal(accessKey, { ...value, scopeBefore: { ...value.scopeBefore, futureChoice: true } });
  },
  'another window adds only a lookup folder': async f => {
    const other = createBot(f.host)!;
    const q = other.questions;
    const turn = await q.send(await q.prepare(question), { remember: true, folders: ['Extra'] });
    assert.equal(turn.outcome?.state, 'done');
    assert.deepEqual(other.grants?.backgroundFolders, []);
    other.stop();
    assert.equal(f.bot.established, false);
  },
  'another window replaces consent': async f => {
    await f.lookup();
    const other = createBot(f.host)!;
    const choice = { ...other.grants!, folders: ['Extra'], backgroundFolders: [] };
    assert.ok(await other.confirm(await other.review(choice), choice, true));
    other.stop();
    assert.equal(f.bot.established, false);
  }
} satisfies Record<string, Change>;
type Invalidation = keyof typeof invalidations;
const passive: Invalidation[] = ['revoke', 'model', 'recipient', 'exclude', 'vault', 'undo latest addition',
  'lookup plus another field', 'lookup plus unknown field', 'another window replaces consent',
  'another window adds only a lookup folder', 'second addition undone during preparation',
  'only another id available', 'lookup plus unknown prior scope field'];

for (const key of Object.keys(invalidations) as Invalidation[]) {
  for (const point of ['dispatch', 'reply'] as const) {
    test('brief preparation · no lookup exception for ' + key + ' before ' + point, async t => {
      const f = await accessFixture(t, ['narrow', 'folder removed'].includes(key) ? ['Work'] : []);
      if (key === 'undo latest addition') await f.lookup();
      const hold = await suspend(t, f, point, () => f.bot.start());
      const charged = Number(point === 'reply');
      assert.equal((await f.bot.briefs.usage()).used, charged);
      const prior = f.saved().briefConsent;
      await invalidations[key](f);
      if (key === 'reconfirm') assert.notEqual(f.saved().briefConsent, prior);
      assert.equal(hold.signal.aborted, !passive.includes(key));
      await hold.finish();
      // A new poll can use the still-free slot immediately. Distinguish its
      // signal from the old one even if the brief time is still due.
      const restarted = !charged && ['reconfirm', 'connection', 'narrow', 'folder removed', 'also background',
        'weekends changed', 'memory off', 'log off'].includes(key);
      assert.equal(f.signals.includes(hold.signal), !!charged);
      assert.equal(f.sent.length, charged + Number(restarted));
      if (charged) {
        assert.match(f.sent[0]!, /Draft outline.*Prefer mornings.*Reviewed estimate/);
        assert.doesNotMatch(f.sent[0]!, /folder marker/);
      }
      const { brief, waiting } = await f.stored();
      if (key === 'only another id available' && charged) assert.equal(waiting?.brief.consent, prior);
      else assert.equal(waiting, undefined);
      assert.equal(f.bot.briefs.unread, restarted);
      assert.equal(!!f.bot.briefs.page(false), restarted);
      if (restarted) {
        assert.equal(brief?.consent, f.saved().briefConsent);
        if (key === 'also background') assert.match(f.sent[0]!, /New folder marker/);
        if (key === 'memory off') assert.doesNotMatch(f.sent[0]!, /Prefer mornings/);
        if (key === 'log off') assert.doesNotMatch(f.sent[0]!, /Reviewed estimate/);
      } else assert.equal(brief, undefined);
      const used = key === 'remove' ? 0 : charged + Number(restarted);
      const ended = ['revoke', 'reconfirm', 'connection', 'narrow', 'remove', 'vault', 'folder removed',
        'also background', 'automatic consent off', 'memory off', 'log off', 'another window replaces consent'];
      const reported = Number(restarted || charged && !ended.includes(key));
      assert.deepEqual(await dailyUsage(f.originalHost, f.host.today()), { used, reported, tokens: reported ? 3 : undefined });
      if (key === 'vault') {
        assert.equal((await f.bot.briefs.usage()).used, 0);
        assert.equal(f.bot.established, false);
      }
    });
  }
}

for (const point of ['dispatch', 'reply'] as const) {
  test('brief preparation · no lookup exception for an unchanged unknown field before ' + point, async t => {
    const f = await accessFixture(t);
    f.bot.stop();
    f.host.saveLocal(accessKey, { ...f.saved(), futureChoice: true });
    const bot = createBot(f.host)!;
    t.after(() => bot.stop());
    const hold = await suspend(t, f, point, () => bot.start());
    const q = bot.questions;
    const turn = await q.send(await q.prepare(question), { folders: ['Journal'], remember: true });
    assert.equal(turn.outcome?.state, 'done');
    assert.ok(bot.established);
    assert.deepEqual(f.saved().lookupFolders, ['Journal']);
    assert.deepEqual(f.saved().folders, []);
    assert.equal((f.saved() as { futureChoice?: boolean }).futureChoice, true);
    await hold.finish();
    const { brief, waiting } = await f.stored();
    assert.equal(brief ?? waiting, undefined);
    assert.equal(bot.briefs.unread, false);
    assert.equal(f.sent.length, Number(point === 'reply'));
    assert.equal((await bot.briefs.usage()).used, f.sent.length);
  });
}

for (const key of ['label', 'default', 'unrelated exclusion'] as const) {
  test('brief preparation · ' + key + ' expires the preview before dispatch', async t => {
    const f = await accessFixture(t);
    const hold = await suspend(t, f, 'dispatch', () => f.bot.start());
    if (key === 'label') f.connection.label = 'Renamed';
    else if (key === 'default') f.connection.isDefault = false;
    else f.exclusions.aiExcludedFolders.push('Extra');
    await hold.finish();
    assert.equal(f.bot.authorized(), true);
    assert.deepEqual(f.sent, []);
    assert.equal((await f.stored()).brief, undefined);
    assert.equal((await f.bot.briefs.usage()).used, 0);
  });
}

test('brief preparation · one-off lookup keeps the paid reply and excludes the new folder', async t => {
  const f = await accessFixture(t);
  const hold = await suspend(t, f, 'reply', () => f.bot.start());
  await f.lookup(false, false);
  assert.deepEqual(f.bot.grants?.folders, []);
  await hold.finish();
  assert.equal(f.bot.briefs.unread, true);
  assert.equal(f.sent.length, 1);
  assert.doesNotMatch(f.sent[0]!, /folder marker/);
  assert.equal((await f.bot.briefs.usage()).used, 1);
});

// Pause, removal, model, exclusion and restart are directly exercised in bot-brief-waiting.
for (const key of ['revoke', 'reconfirm', 'connection', 'recipient', 'narrow', 'stop', 'vault', 'temporarily offline', 'lookup only'] as const) {
  test('waiting brief · ' + key + ' before idle', async t => {
    const f = await accessFixture(t, key === 'narrow' ? ['Work'] : []);
    const hold = await suspend(t, f, 'reply', () => f.bot.start());
    f.state.quiet = true;
    await hold.finish();
    const before = (await f.stored()).waiting;
    assert.ok(before && f.bot.briefs.held);
    assert.equal(f.bot.briefs.unread, false);
    const connections = f.host.connections;
    if (key === 'temporarily offline') f.host.connections = () => [];
    else if (key === 'lookup only') await f.lookup();
    else await changes[key](f);
    f.state.quiet = false;
    f.pulse();
    await settle();
    const saved = await f.stored();
    const retained = ['revoke', 'vault', 'stop', 'temporarily offline'].includes(key);
    assert.equal(saved.waiting?.id, retained ? before.id : undefined);
    assert.equal(f.bot.briefs.unread, key === 'lookup only');
    assert.equal(saved.brief?.planId, key === 'lookup only' ? before.brief.planId : undefined);
    if (key === 'temporarily offline') {
      f.host.connections = connections;
      f.pulse();
      await settle();
      assert.equal((await f.stored()).brief?.planId, before.brief.planId);
      assert.equal(f.bot.briefs.unread, true);
    }
    assert.equal(f.sent.length, 1);
    assert.equal((await dailyUsage(f.originalHost, f.host.today())).used, 1);
  });
}

test('two lookup additions stay out of the next brief, undo restores only the last lookup scope', async t => {
  const f = await accessFixture(t);
  const first = await f.lookup();
  await f.extendAgain();
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
  const request = f.foreground.at(-1)!;
  assert.match(request, /Prefer mornings.*Reviewed estimate/);
  assert.doesNotMatch(request, /folder marker/);
  assert.ok(!f.reads.some(path => /^(Journal|Extra)\//.test(path)));
  assert.equal(f.bot.questions.undo(first), false);
  assert.ok(f.bot.questions.undo(f.bot.questions.folderChange!));
  assert.deepEqual(f.bot.grants?.folders, ['Journal']);
  assert.deepEqual(f.bot.grants?.backgroundFolders, []);
  assert.equal((await f.bot.briefs.usage()).used, 0);
});

test('a new default and display label leave lookup bound to the saved route but expire the open review', async t => {
  const f = await accessFixture(t, ['Work']);
  const { bot, host, connection } = f;
  const review = await bot.review();
  const plan = await bot.questions.prepare(question);
  const original = host.request!;
  const routes: string[] = [];
  host.request = (...args) => { routes.push(args[0].id); return original(...args); };
  host.connections = () => [{ ...connection, id: 'other' }, { ...connection, isDefault: false, label: 'Renamed' }];
  assert.equal((await bot.questions.send(plan)).outcome?.state, 'done');
  assert.deepEqual(routes, ['custom']);
  assert.equal(await bot.confirm(review, bot.grants!), false);
  assert.ok(bot.authorized());
});

test('no request capability leaves history and log reading available but disables questions and task edits', async t => {
  const { bot, host } = await accessFixture(t, ['Work']);
  const q = bot.questions;
  await q.send(await q.prepare(question));
  await q.flush();
  delete host.request;
  assert.ok(bot.established && bot.authorized() && bot.briefs.approved);
  assert.equal(q.ready(), false);
  assert.equal(bot.taskAccess(), false);
  assert.equal((await q.load('main')).turns[0]?.outcome?.blocks[0]?.text, 'Found it');
  assert.equal(bot.memory.previousLog()?.path, 'Helper/Bot log/2026-12-24.md');
  await assert.rejects(q.prepare(question));
});

test('saved scopes reject broken nesting and invalid prior folders, old receipts still restore empty access', async t => {
  const { host, saved } = await accessFixture(t, ['Work']);
  const valid = saved();
  for (const patch of [
    { lookupFolders: ['Work/Part'] }, { pileFolders: ['Extra'] }, { scopeBefore: { folders: [] } },
    { scopeChange: 'x', scopeBefore: { folders: ['Extra'] } },
    { scopeChange: 'x', scopeBefore: { folders: [], lookupFolders: ['Extra'] } },
    { pileFolders: ['Work/Part'], scopeChange: 'x', scopeBefore: { folders: ['Work'] } }
  ]) {
    host.saveLocal(accessKey, { ...valid, ...patch });
    const bot = createBot(host)!;
    assert.equal(bot.established, false, JSON.stringify(patch));
    assert.equal(bot.grants, null);
    bot.stop();
  }
  host.saveLocal(accessKey, { ...valid, scopeChange: 'old' });
  const old = createBot(host)!;
  assert.ok(old.questions.undo({ change: 'old' }));
  assert.deepEqual(old.grants?.folders, []);
  old.stop();
});

test('a brief stops reading as soon as the saved authorization changes, even without the scheduler', async t => {
  const f = await accessFixture(t, ['Work']);
  const read = f.host.read;
  f.host.read = async path => {
    const result = await read(path);
    f.host.saveLocal(accessKey, { ...f.saved(), later: true });
    return result;
  };
  await assert.rejects(prepareBrief(f.host, { day: f.host.today(), signal: new AbortController().signal }), AccessChanged);
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.sent.concat(f.foreground), []);
});

registerJobCases();
registerWriteCases();
registerUiCases();
