import assert from 'node:assert/strict';
import test from 'node:test';
import { connections, matchesRoute, matchesSelection } from '../src/bot/connections';
import { accessNow, approved, assignmentGrant, automaticChoice, briefAccess, preparationChoices,
  readGrant, route, running, sameFollowUp, sameGrant, waitingRoute } from '../src/bot/gate';
import type { BotHost, Connection } from '../src/bot/host';
import type { Schedule } from '../src/bot/scheduler';
import type { Authorization } from '../src/bot/store';

const selected: Connection = { id: 'local', recipient: 'here', model: 'one', label: 'Local', isDefault: false };
function fixture(patch: Partial<Authorization> = {}) {
  const saved: Authorization = {
    version: 1, connection: selected.id, model: selected.model, recipient: selected.recipient, folders: ['Work'],
    questions: true, memory: true, log: true, journal: true, briefConsent: 'day', followUps: true,
    memoryGrant: crypto.randomUUID(), journalGrant: crypto.randomUUID(), ...patch
  };
  const session = { vault: 'one', stopped: false, removing: false, saved };
  const calls: string[] = [];
  const host: BotHost = {
    vaultId: () => 'one', today: () => '2026-12-25', databases: () => undefined,
    loadLocal() { calls.push('read'); return structuredClone(saved); },
    saveLocal: () => assert.fail(), connections() { calls.push('route'); return [selected]; },
    index: () => assert.fail(), note: () => assert.fail(), read: async () => assert.fail(), request: async () => assert.fail()
  };
  return { saved, session, host, calls, gate: accessNow(host, session) };
}

test('queued saves require the original object and distinguish stop, removal and a failed read', () => {
  const { host, saved, gate, session } = fixture();
  assert.equal(gate.persisted({ ...saved }), null);
  assert.equal(gate.question({ ...saved }), undefined);
  session.stopped = true;
  assert.equal(gate.persisted(saved), saved);
  assert.equal(gate.active(), null);
  assert.equal(gate.project(), null);
  session.stopped = false;
  session.removing = true;
  assert.equal(gate.project(), null);
  assert.equal(gate.persisted(), null);
  session.removing = false;
  host.vaultId = () => 'other';
  assert.equal(gate.project(), null);
  assert.equal(gate.persisted(), null);
  host.vaultId = () => 'one';
  assert.equal(gate.project(), saved);
  host.loadLocal = () => { throw Error('busy'); };
  assert.equal(gate.persisted(), undefined);
  assert.equal(gate.active(), null);
  host.loadLocal = () => ({ version: 1, removing: true });
  assert.equal(readGrant(host), null);
  assert.equal(gate.persisted(), null);
});

test('the final authorization read is independent of the previous connection and session checks', () => {
  const { host, gate, saved, calls } = fixture();
  const ask = ['read', 'read', 'route'];
  const connected = ['read', 'route'];
  const delegated = [...connected, ...ask];
  for (const [operation, expected] of [
    [gate.task, [...ask, 'read']], [gate.delegate, delegated], [gate.questionGrant, [...delegated, 'read']],
    [gate.connectedGrant, [...connected, 'read']], [() => gate.recheck(saved), [...connected, 'read']],
    [() => gate.currentQuestion(saved), [...connected, 'read']], [gate.readLog, [...connected, 'read']],
    [() => gate.writeGrant(false), [...delegated, 'read']]
  ] as const) {
    assert.ok(operation());
    assert.deepEqual(calls.splice(0), expected);
  }
  host.connections = () => { host.loadLocal = () => null; return [selected]; };
  assert.equal(gate.task(), false);
  assert.equal(gate.connected(), false);
});

test('strict snapshots keep unknown fields, field order and independent legacy permissions', () => {
  const { saved, host, gate } = fixture({ questions: undefined, briefConsent: undefined });
  assert.equal(assignmentGrant(host, saved), null);
  assert.equal(gate.question(), undefined);
  assert.equal(briefAccess(host), undefined);
  assert.ok(gate.connected());
  saved.questions = true;
  assert.equal(assignmentGrant(host, saved), saved);
  host.loadLocal = () => Object.fromEntries(Object.entries(saved).reverse());
  assert.equal(sameGrant(host, saved), false);
  host.loadLocal = () => ({ ...saved, future: true });
  assert.equal(assignmentGrant(host, saved), null);
  assert.equal(gate.recheck(saved), false);
});

test('requests match all three fields while delivery checks the first matching id', () => {
  const { host, saved, gate } = fixture();
  const other = { ...selected, id: 'other' };
  for (const changed of [other, { ...selected, model: 'two' }, { ...selected, recipient: 'there' }]) {
    host.connections = () => [changed];
    assert.equal(matchesSelection(changed, saved), false);
    assert.equal(matchesRoute(changed, saved), false);
    assert.equal(gate.connected(), false);
    assert.equal(gate.plan('day'), false);
    assert.equal(gate.currentQuestion(saved), false);
    assert.equal(briefAccess(host), undefined);
    assert.equal(waitingRoute(host, saved), changed === other ? undefined : 'changed');
    host.connections = () => [changed, selected];
    assert.deepEqual(route(host, saved), selected);
    assert.deepEqual(waitingRoute(host, saved), changed === other ? selected : 'changed');
  }
  host.connections = () => ['', 'doubao-cli'].map(id => ({ ...selected, id })).concat({ ...selected, recipient: '' }, selected);
  assert.deepEqual(connections(host), [selected]);
  assert.equal(gate.plan('other'), false);
  assert.equal(gate.task('other'), false);
  delete host.request;
  assert.equal(gate.task(), false);
  assert.equal(gate.delegate(), null);
  assert.equal(gate.questionGrant(), null);
  assert.equal(gate.writeGrant(true), undefined);
});

test('approval rechecks the live session after reading a nonempty consent', () => {
  const { host, calls, saved } = fixture();
  const consent = () => { calls.push('session'); return saved.briefConsent; };
  assert.ok(approved(host, consent));
  assert.deepEqual(calls.splice(0), ['session', 'read', 'session']);
  assert.equal(approved(host, () => undefined), false);
  assert.deepEqual(calls, []);
  assert.equal(approved(host, () => 'other'), false);
  assert.deepEqual(calls.splice(0), ['read']);
  saved.briefConsent = undefined;
  let attempts = 0;
  assert.equal(approved(host, () => ++attempts === 1 ? 'day' : undefined), false);
  assert.equal(attempts, 1);
});

test('local check-ins bind both choices and the same nonempty consent', () => {
  const { host, saved } = fixture();
  assert.ok(sameFollowUp(host, saved));
  assert.equal(sameFollowUp(host, { ...saved, followUps: undefined }), false);
  assert.equal(sameFollowUp(host, { ...saved, briefConsent: 'other' }), false);
  const initial = { ...saved };
  saved.followUps = undefined;
  assert.equal(sameFollowUp(host, initial), false);
  saved.followUps = true;
  saved.briefConsent = undefined;
  assert.equal(sameFollowUp(host, saved), false);
});

test('preparation needs all three capabilities before reading the two saved choices', () => {
  const { host, calls } = fixture({ autoTag: true });
  const full = { ...host, automatic: {}, pile: {}, assignment: {} } as BotHost;
  for (const key of ['automatic', 'pile', 'assignment']) {
    assert.equal(preparationChoices({ ...full, [key]: undefined }), undefined);
  }
  assert.equal(automaticChoice(host, 'followUps'), undefined);
  assert.deepEqual(calls, []);
  assert.equal(automaticChoice(full, 'followUps'), true);
  assert.equal(automaticChoice(full, 'automaticBrief'), false);
  assert.deepEqual(preparationChoices(full), { proactive: false, autoTag: true });
});

test('each schedule check uses only its own switches and epochs, including an absent initial epoch', () => {
  const initial: Schedule = { active: true, brief: true, time: '08:30', weekends: true, limit: 40 };
  let now = initial;
  const state = running(() => now, initial);
  assert.ok(state.active && state.brief && state.ask);
  for (const change of [{ active: false }, { epoch: 'new' }, { brief: false }, { briefEpoch: 'new' }]) {
    now = { ...initial, ...change };
    assert.equal(state.brief, false);
    assert.equal(state.active, !('active' in change || 'epoch' in change));
  }
  now = { ...initial, questionEpoch: 'new' };
  assert.ok(state.brief);
  assert.equal(state.ask, false);
  assert.equal(running(() => initial, { questions: false }).ask, false);
});

test('committed log and memory choices are required even with retained grant ids', () => {
  const { gate, saved } = fixture();
  assert.equal(gate.writeGrant(false), saved.memoryGrant);
  assert.equal(gate.writeGrant(true), saved.journalGrant);
  assert.ok(gate.readLog());
  saved.log = saved.memory = saved.journal = false;
  assert.equal(gate.writeGrant(false), undefined);
  assert.equal(gate.writeGrant(true), undefined);
  assert.equal(gate.readLog(), false);
});

test('learning and renames need both writing grants and check them in opposite order', () => {
  const { gate, saved, host, calls } = fixture({ trialConsent: 'owner-v2:day', factConsent: 'facts-v2:day', autoMemory: true });
  host.ownerTrial = true;
  assert.equal(gate.factConsent(), 'day');
  assert.equal(gate.renameGrant(saved), saved.memoryGrant);
  assert.equal(gate.renameGrant({ ...saved }), undefined);
  for (const key of ['journalGrant', 'memoryGrant', 'autoMemory'] as const) {
    const previous = { ...saved };
    delete saved[key];
    calls.length = 0;
    assert.equal(gate.factConsent(), undefined);
    assert.equal(calls.length, key === 'autoMemory' ? 0 : key === 'memoryGrant' ? 6 : 12);
    calls.length = 0;
    assert.equal(gate.renameGrant(saved), undefined);
    assert.equal(calls.length, key === 'autoMemory' ? 0 : key === 'journalGrant' ? 6 : 12);
    Object.assign(saved, previous);
  }
});

test('the last change in history, a reversible folder choice and a legacy receipt stay distinct', () => {
  const { gate, host, saved } = fixture();
  assert.equal(gate.latestChange(), false);
  saved.scopeChange = 'last';
  assert.ok(gate.latestChange('last'));
  assert.equal(gate.latestChange('first'), false);
  saved.scopeBefore = { folders: [] };
  assert.equal(gate.undoChange()?.change, 'last');
  host.connections = () => [];
  assert.ok(gate.latestChange('last'));
  assert.equal(gate.undoChange(), undefined);
  host.connections = () => [selected];
  delete saved.scopeBefore;
  assert.equal(gate.undoChange(), undefined);
});

test('a prior scope alone cannot supply a change id', () => {
  const { gate, saved } = fixture();
  // The decoder already rejects an incomplete stored receipt. Isolate the
  // independent controller check with a scope present only in memory.
  Object.defineProperty(saved, 'scopeBefore', { value: { folders: [] } });
  assert.equal(gate.active(), saved);
  assert.equal(gate.undoChange(), undefined);
});
