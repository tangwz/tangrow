import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBDatabase } from 'fake-indexeddb';
import { createBot } from '../src/bot/entry';
import { accessNow, briefAccess } from '../src/bot/gate';
import { collectEvidence } from '../src/bot/completion-evidence';
import { schedule } from '../src/bot/scheduler';
import { Scheduler } from './bot-scheduler';
import { briefLinks } from '../src/bot/setup';
import { saveLookup } from '../src/bot/store';
import { accessFixture, accessKey, question, settle, suspend, type AccessFixture } from './fixtures/bot-access-brief';

for (const point of ['dispatch', 'reply'] as const) {
  test('undoing an addition cannot revive the original brief before ' + point, async t => {
    const f = await accessFixture(t);
    const before = f.saved();
    const hold = await suspend(t, f, point, () => f.bot.start());
    const q = f.bot.questions;
    const plan = await q.prepare(question);
    let pending!: ReturnType<typeof q.send>;
    const queued = await suspend(t, f, 'dispatch', () => {
      pending = q.send(plan, { folders: ['Journal'], remember: true });
    });
    assert.ok(q.undo(q.folderChange!));
    assert.deepEqual(f.saved(), before);
    await hold.finish();
    await queued.finish();
    await pending;
    assert.equal(f.sent.length, Number(point === 'reply'));
    assert.equal((await f.bot.briefs.usage()).used, f.sent.length);
    const { brief, waiting } = await f.stored();
    assert.equal(brief ?? waiting, undefined);
  });
}

const invalidate = {
  'unused exclusion': f => { f.exclusions.aiExcludedFolders.push('Extra'); },
  'changed connection id': f => { f.connection.id = 'other'; },
  'changed model': f => { f.connection.model = 'other'; },
  'changed recipient': f => { f.connection.recipient = 'other'; },
  'changed label': f => { f.connection.label = 'other'; },
  'unknown legacy setting': f => f.host.saveLocal(accessKey, { ...f.saved(), legacySettings: { extra: true } }),
  'a field removed by the v1 decoder': f => f.host.saveLocal(accessKey, { ...f.saved(), autoMemory: true }),
  'observed revocation and restoration': f => {
    const saved = f.saved();
    f.host.saveLocal(accessKey, null);
    assert.equal(f.bot.established, false);
    f.host.saveLocal(accessKey, saved);
  }
} satisfies Record<string, (f: AccessFixture) => void>;

for (const [name, change] of Object.entries(invalidate)) {
  test('an addition cannot excuse ' + name + ' during the provider wait', async t => {
    const f = await accessFixture(t);
    const hold = await suspend(t, f, 'reply', () => f.bot.start());
    await f.lookup();
    change(f);
    await hold.finish();
    assert.equal(f.sent.length, 1);
    assert.equal((await f.bot.briefs.usage()).used, 1);
    const { brief, waiting } = await f.stored();
    assert.equal(brief ?? waiting, undefined);
    assert.equal(f.bot.briefs.held || f.bot.briefs.unread, false);
  });
}

// Only an added folder brings the stricter check. Every other brief keeps the rule it always had.
for (const [name, change] of Object.entries({
  'an unused folder is excluded': f => { f.exclusions.aiExcludedFolders.push('Extra'); },
  'another window changes access and puts it back': f => {
    const saved = f.saved();
    f.host.saveLocal(accessKey, null);
    assert.equal(f.bot.established, false);
    f.host.saveLocal(accessKey, saved);
  }
} satisfies Record<string, (f: AccessFixture) => void>)) {
  test('without an added folder, a paid brief still arrives when ' + name, async t => {
    const f = await accessFixture(t);
    const hold = await suspend(t, f, 'reply', () => f.bot.start());
    change(f);
    await hold.finish();
    assert.ok((await f.stored()).brief);
    assert.equal(f.bot.briefs.unread, true);
    assert.equal((await f.bot.briefs.usage()).used, 1);
  });
}

for (const patch of [{ time: '10:00' }, { weekends: false }, { brief: false }]) {
  test('a manual lookup exception expires on a schedule change · ' + JSON.stringify(patch), async t => {
    const f = await accessFixture(t);
    let manual!: Promise<unknown>;
    const hold = await suspend(t, f, 'reply', () => { manual = f.bot.briefs.refresh(true).catch(() => undefined); });
    await f.lookup();
    f.bot.briefs.configure(patch);
    await hold.finish();
    assert.equal(await manual, undefined);
    assert.equal((await f.stored()).brief, undefined);
  });
}

test('a waiting brief keeps its original sources, plan, consent and usage across a restart', async t => {
  const f = await accessFixture(t);
  const before = f.saved();
  const hold = await suspend(t, f, 'reply', () => f.bot.start());
  await f.lookup();
  await f.extendAgain();
  f.state.quiet = true;
  await hold.finish();
  const { waiting } = await f.stored();
  assert.ok(waiting && f.bot.briefs.held);
  assert.equal(waiting.brief.consent, before.briefConsent);
  assert.deepEqual(waiting.sources, ['Work/List.md']);
  assert.deepEqual(waiting.pages.map(p => p.path), ['Helper/Bot memory.md', 'Helper/Bot log/2026-12-24.md']);
  assert.doesNotMatch(f.sent[0]!, /folder marker/);
  f.bot.stop();
  const again = createBot(f.host)!;
  t.after(() => again.stop());
  again.start();
  await settle();
  assert.ok(again.briefs.held);
  f.state.quiet = false;
  f.pulse();
  await settle();
  assert.equal(f.sent.length, 1);
  assert.equal(again.briefs.unreadItem?.planId, waiting.brief.planId);
  assert.equal((await f.stored()).brief?.consent, before.briefConsent);
  assert.equal((await f.stored()).waiting, undefined);
  assert.deepEqual(await again.briefs.usage(), { used: 1, reported: 1, tokens: 3 });
});

test('an addition while waiting for another worker uses the scope at scheduler entry', async t => {
  const f = await accessFixture(t);
  let resume!: (ready: boolean) => void;
  f.bot.briefs.afterPreparation = () => new Promise(resolve => { resume = resolve; });
  f.bot.start();
  await t.waitFor(() => assert.ok(resume));
  await f.lookup();
  resume(true);
  await settle();
  assert.equal(f.bot.briefs.unread, true);
  assert.doesNotMatch(f.sent[0]!, /folder marker/);
  assert.ok(!f.reads.some(path => path.startsWith('Journal/')));
});

for (const manual of [false, true]) {
  test('recheck at the ' + (manual ? 'manual result' : 'waiting') + ' transaction, including in-memory fallback', async t => {
    const f = await accessFixture(t);
    let result: Promise<unknown> | undefined;
    const hold = await suspend(t, f, 'reply', () => {
      if (manual) result = f.bot.briefs.refresh(true).catch(() => undefined);
      else f.bot.start();
    });
    await f.lookup();
    await f.bot.questions.flush();
    await settle();
    const transaction = IDBDatabase.prototype.transaction;
    let changed = false;
    t.mock.method(IDBDatabase.prototype, 'transaction', function(this: IDBDatabase, ...args: Parameters<typeof transaction>) {
      const tx = transaction.apply(this, args);
      if (!changed && args[1] === 'readwrite' && (manual || f.bot.briefs.held)) {
        changed = true;
        f.exclusions.aiExcludedFolders.push('Extra');
      }
      return tx;
    });
    await hold.finish();
    assert.equal(await result, undefined);
    assert.ok(changed);
    const { brief, waiting } = await f.stored();
    assert.equal(brief ?? waiting, undefined);
    assert.equal(f.bot.briefs.held || f.bot.briefs.unread, false);
  });
}

test('older fact grants still allow ordinary briefs but never prove a lookup addition', async t => {
  const f = await accessFixture(t);
  f.bot.stop();
  const grant = f.saved();
  f.host.saveLocal(accessKey, { ...grant, autoMemory: true, journal: true, journalGrant: crypto.randomUUID(),
    factConsent: 'facts-v1:' + grant.briefConsent });
  const bot = createBot(f.host)!;
  t.after(() => bot.stop());
  assert.equal(bot.grants?.autoMemory, undefined);
  assert.equal(await bot.briefs.refresh(true), 'prepared');
  const id = bot.briefs.unreadItem?.planId;
  let result!: Promise<unknown>;
  const hold = await suspend(t, f, 'reply', () => { result = bot.briefs.refresh(true).catch(() => undefined); });
  const q = bot.questions;
  await q.send(await q.prepare(question), { remember: true, folders: ['Extra'] });
  await hold.finish();
  assert.equal(await result, undefined);
  assert.equal((await f.stored()).brief?.planId, id);
});

test('a failed grant read at manual startup leaves the next request available', async t => {
  const f = await accessFixture(t);
  const load = f.host.loadLocal;
  const index = f.host.index;
  f.host.index = () => {
    f.host.index = index;
    f.host.loadLocal = () => { f.host.loadLocal = load; throw Error('read failed'); };
    return index();
  };
  await assert.rejects(f.bot.briefs.refresh(true));
  assert.equal(f.bot.briefs.busy, false);
  assert.equal(await f.bot.briefs.refresh(true), 'prepared');
});

test('losing the model while checking task fields prevents further memory or log reads', async t => {
  const f = await accessFixture(t);
  f.host.currentFields = async () => { f.connection.model = 'other'; return { fields: null }; };
  await assert.rejects(f.bot.briefs.refresh(true));
  assert.deepEqual(f.reads, []);
});

async function sessionFor(t: Parameters<typeof accessFixture>[0]) {
  const f = await accessFixture(t);
  const { host } = f;
  const session = { saved: f.saved(), vault: host.vaultId(), stopped: false, removing: false };
  const gate = accessNow(host, session);
  const begin = () => gate.beginBrief(() => schedule(host));
  const add = (path = 'Journal', main = true) => {
    const change = crypto.randomUUID();
    const track = gate.trackLookup(session.saved, [path], change, false, main);
    session.saved = saveLookup(host, session.saved, [path], change);
    return () => track(session.saved);
  };
  return { ...f, session, gate, begin, add };
}

test('two proven advances keep the start snapshot, including a local tool with its default model', async t => {
  const f = await sessionFor(t);
  f.session.saved.model = f.connection.model = '';
  f.host.saveLocal(accessKey, f.session.saved);
  const scope = f.begin();
  const first = f.session.saved;
  assert.notEqual(scope.grants.folders, first.folders);
  assert.ok(f.add()());
  assert.ok(scope.current());
  assert.ok(f.add('Extra')());
  assert.ok(scope.current());
  assert.deepEqual(scope.grants, first);
  assert.deepEqual(briefAccess(f.host, scope)?.grants, first);
  assert.deepEqual(f.session.saved.lookupFolders, ['Journal', 'Extra']);
});

for (const reason of ['chat', 'missing', 'index', 'disconnected', 'stale', 'before', 'after', 'read failure'] as const) {
  test('no lookup proof for ' + reason, async t => {
    const f = await sessionFor(t);
    const scope = f.begin();
    if (reason === 'index') {
      const index = f.host.index;
      f.host.index = () => ({ ...index(), ready: false });
    }
    if (reason === 'disconnected') f.connection.model = 'elsewhere';
    if (reason === 'stale') f.session.saved = structuredClone(f.session.saved);
    if (reason === 'before') f.host.saveLocal(accessKey, { ...f.saved(), autoMemory: true });
    const finish = f.add(reason === 'missing' ? 'Absent' : 'Journal', reason !== 'chat');
    const saved = f.saved();
    if (reason === 'after') f.host.saveLocal(accessKey, { ...saved, future: true });
    if (reason === 'read failure') {
      const load = f.host.loadLocal;
      f.host.loadLocal = () => { f.host.loadLocal = load; throw Error('unavailable'); };
    }
    assert.equal(finish(), reason === 'stale');
    f.host.saveLocal(accessKey, saved);
    f.connection.model = 'one';
    assert.equal(scope.current(), false);
  });
}

test('only the original live session can advance, even for equal authorization values', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  const change = crypto.randomUUID();
  const track = f.gate.trackLookup(structuredClone(f.session.saved), ['Journal'], change, false, true);
  f.session.saved = saveLookup(f.host, f.session.saved, ['Journal'], change);
  assert.equal(track(f.session.saved), false);
  assert.equal(scope.current(), false);
});

test('a failed check cannot recover by restoring the bytes or by starting another preparation', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  assert.ok(f.add()());
  const original = f.saved();
  f.host.saveLocal(accessKey, { ...original, autoMemory: true });
  assert.equal(scope.current(), false);
  f.host.saveLocal(accessKey, original);
  assert.equal(scope.current(), false);
  const second = f.begin();
  assert.equal(scope.current(), false);
  assert.ok(f.add('Extra')());
  assert.equal(second.current(), true);
  f.session.saved = f.saved();
  assert.equal(second.current(), false);
});

test('unchanged index revisions avoid rebuilding the vault, unrelated revisions still recheck exclusions', async t => {
  const f = await sessionFor(t);
  let revision = 'one', scans = 0;
  const index = f.host.index;
  f.host.index = () => { scans++; return index(); };
  f.host.indexRevision = () => revision;
  const scope = f.begin();
  assert.ok(f.add()());
  const initial = scans;
  assert.ok(scope.current());
  assert.equal(scans, initial);
  revision = 'two';
  assert.ok(scope.current());
  assert.ok(scans > initial);
  revision = 'three';
  f.exclusions.aiExcludedFolders.push('Extra');
  assert.equal(scope.current(), false);
});

test('an initially unavailable connection cannot establish a later exception', async t => {
  const f = await sessionFor(t);
  f.connection.id = 'other';
  const scope = f.begin();
  f.connection.id = 'custom';
  assert.ok(f.add()());
  f.connection.id = 'other';
  assert.equal(scope.current(), false);
});

test('a brief needs both an active session and a readable original record', async t => {
  const f = await sessionFor(t);
  f.session.stopped = true;
  assert.throws(f.begin, /Access changed/);
  f.session.stopped = false;
  const load = f.host.loadLocal;
  let count = 0;
  f.host.loadLocal = key => {
    if (key === accessKey && ++count === 2) throw Error('no raw record');
    return load(key);
  };
  assert.throws(f.begin, /Access changed/);
  const scope = f.begin();
  f.connection.id = 'missing';
  assert.equal(scope.current(), true);
});

test('a stale original record cannot be advanced through an intervening in-place edit', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  f.session.saved.log = false;
  f.host.saveLocal(accessKey, f.session.saved);
  assert.ok(f.add()());
  assert.equal(scope.current(), false);
});

test('a matching disk write is insufficient if it includes another change', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  const finish = f.add();
  f.session.saved.memory = false;
  f.host.saveLocal(accessKey, f.session.saved);
  assert.equal(finish(), false);
  assert.equal(scope.current(), false);
});

test('a failed controller read ends the current preparation even if storage recovers', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  assert.ok(f.add()());
  const load = f.host.loadLocal;
  f.host.loadLocal = () => { throw Error('temporary'); };
  assert.equal(f.gate.persisted(), undefined);
  f.host.loadLocal = load;
  assert.equal(scope.current(), false);
});

test('reading a frozen scope cannot return grants once it fails its own check', async t => {
  const f = await sessionFor(t);
  const scope = f.begin();
  assert.ok(f.add()());
  assert.ok(briefAccess(f.host, scope));
  f.exclusions.aiExcludedFolders.push('Extra');
  assert.equal(briefAccess(f.host, scope), undefined);
});

test('the scheduler checks the scope before preparing and before accepting the reply', async t => {
  const f = await sessionFor(t);
  const scheduler = new Scheduler(f.host, f.host.automatic!);
  let checked = false;
  const result = await scheduler.tick('brief', async permit => {
    checked = true;
    await permit.dispatch();
    assert.ok(f.add()());
    f.exclusions.aiExcludedFolders.push('Extra');
    return 'stale';
  }, undefined, f.begin);
  assert.equal(checked, true);
  assert.equal(result, undefined);
});

test('a lost grant during memory collection prevents the next log read', async t => {
  const f = await accessFixture(t);
  const read = f.host.read;
  f.host.read = async path => {
    const source = await read(path);
    f.host.saveLocal(accessKey, null);
    return source;
  };
  await assert.rejects(f.bot.briefs.refresh(true));
  assert.deepEqual(f.reads, ['Helper/Bot memory.md']);
  assert.deepEqual(f.foreground, []);
});

test('evidence selection requires the live grant before opening any file', async t => {
  const f = await accessFixture(t, ['Work']);
  await assert.rejects(collectEvidence(f.host, f.saved(), new AbortController().signal, () => false));
  assert.deepEqual(f.reads, []);
});

test('revocation while checking the offered folders cannot be overwritten by a lookup', async t => {
  const f = await accessFixture(t);
  const q = f.bot.questions;
  const plan = await q.prepare(question);
  const index = f.host.index;
  let calls = 0;
  f.host.index = () => {
    if (++calls === 2) f.host.saveLocal(accessKey, null);
    return index();
  };
  await assert.rejects(q.send(plan, { folders: ['Journal'], remember: true }));
  assert.equal(f.saved(), null);
  assert.equal(f.bot.established, false);
  assert.deepEqual(f.foreground, []);
});

test('an expired preparation cannot inspect or add a linked source', async t => {
  const f = await sessionFor(t);
  const path = 'Work/Part/Outline.md';
  const inspected: string[] = [];
  const visible = new Set<string>();
  const scope = f.begin();
  f.host.currentFields = async target => { inspected.push(target); return { fields: null }; };
  const links = briefLinks(f.host, f.host.index(), new Map([[path, 1]]), new Set(), visible, scope.current);
  assert.ok(f.add()());
  f.host.saveLocal(accessKey, null);
  await links('Work/List.md', '[[Work/Part/Outline]]');
  assert.deepEqual(inspected, []);
  assert.deepEqual([...visible], []);
});

for (const lost of ['vault', 'removing', 'saved'] as const) {
  test('an observed session change invalidates the preparation permanently · ' + lost, async t => {
    const f = await sessionFor(t);
    const scope = f.begin();
    assert.ok(f.add()());
    const original = { ...f.session };
    if (lost === 'vault') f.state.vault = 'other';
    else if (lost === 'removing') f.session.removing = true;
    else {
      Object.assign(f.session, { saved: null });
      f.host.saveLocal(accessKey, null);
    }
    assert.equal(f.gate.persisted(), null);
    f.state.vault = 'original';
    Object.assign(f.session, original);
    if (lost === 'saved') f.host.saveLocal(accessKey, original.saved);
    assert.equal(scope.current(), false);
  });
}

test('a folder added from a side conversation still ends the brief being prepared', async t => {
  const f = await accessFixture(t);
  const hold = await suspend(t, f, 'reply', () => f.bot.start());
  const q = f.bot.questions;
  const turn = await q.send(await q.prepare({ thread: 'chat/A', goal: 'Find the outline', selected: [] }), { folders: ['Journal'], remember: true });
  assert.ok(turn.change);
  await hold.finish();
  const { brief, waiting } = await f.stored();
  assert.equal(brief ?? waiting, undefined);
});

for (const patch of [{ limit: 60, brief: false }, { limit: 60, active: false }, { questions: false, weekends: true }] as const) {
  test('a limit or question change cannot carry another setting past the running brief · ' + JSON.stringify(patch), async t => {
    const f = await accessFixture(t);
    f.bot.briefs.configure({ weekends: false });
    const hold = await suspend(t, f, 'reply', () => f.bot.start());
    f.bot.briefs.configure(patch);
    assert.equal(hold.signal.aborted, true);
    await hold.finish();
    const { brief, waiting } = await f.stored();
    assert.equal(brief ?? waiting, undefined);
  });
}
